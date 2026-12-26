'use strict';

// Context compaction for chat-based LLMs that drive Bridge.
//
// Bridge cannot see or shrink the chat history of a cloud LLM, but it does see every
// tool call and result that flows into that chat. This module:
//   1. Meters the tool traffic (arguments + results) as an estimate of how much of the
//      model's context Bridge has filled.
//   2. When the meter crosses a threshold, returns a short notice that the server appends
//      to the tool result, asking the model to call `compact_context`.
//   3. `compact` stores a checkpoint: the model's own summary plus facts Bridge collects
//      itself (plan, files changed, commands run, running jobs, git status). The meter resets.
//   4. `resume` returns the latest checkpoint so a fresh chat can continue the work.
//
// Checkpoints live outside the project: ~/.bridge/context/<project-hash>/<id>.md
// (override the base folder with BRIDGE_CONTEXT_DIR).

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const CHARS_PER_TOKEN = 4;
const WARN_RATIO = 0.6;
const URGENT_RATIO = 0.85;
const URGENT_REPEAT_EVERY = 5; // calls between repeated urgent notices
const MAX_CHECKPOINTS = 20;
const MAX_SUMMARY_CHARS = 20000;
const MAX_LIST_ITEMS = 60;
const MAX_COMMANDS = 15;
const MAX_SESSIONS = 100;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function normalizeSessionId(sessionId) {
  if (typeof sessionId !== 'string') return 'default';
  const trimmed = sessionId.trim();
  return trimmed ? trimmed.slice(0, 128) : 'default';
}

const WRITE_TOOLS = new Set([
  'write', 'write_file', 'edit', 'edit_file', 'str_replace_editor',
  'write_files', 'write_multiple_files', 'delete_file', 'revert_file'
]);
const COMMAND_TOOLS = new Set(['execute_command', 'bash', 'pwsh']);

function estimateTokens(text) {
  return Math.ceil(String(text || '').length / CHARS_PER_TOKEN);
}

function clip(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? s.slice(0, max) + `\n…(truncated, ${s.length - max} more chars)` : s;
}

function toList(value) {
  if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
  if (typeof value === 'string' && value.trim()) return value.split(/\r?\n/).map(s => s.replace(/^\s*[-*]\s*/, '').trim()).filter(Boolean);
  return [];
}

function newCheckpointId(now) {
  // Sortable, filename-safe: 20261123T101500Z-ab12
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${stamp}-${crypto.randomBytes(2).toString('hex')}`;
}

function createContextCompactor(options = {}) {
  const getRoot = options.getRoot || (() => process.cwd());
  const getPlan = options.getPlan || (() => []);
  const getJobs = options.getJobs || (() => []);
  const now = options.now || (() => Date.now());
  const baseDir = options.storeDir || process.env.BRIDGE_CONTEXT_DIR || path.join(os.homedir(), '.bridge', 'context');

  const envBudget = parseInt(process.env.BRIDGE_CONTEXT_BUDGET, 10);
  let budgetTokens = Number.isFinite(options.budgetTokens) ? options.budgetTokens
    : Number.isFinite(envBudget) ? envBudget : 100000;
  const envIdle = parseInt(process.env.BRIDGE_CONTEXT_IDLE_RESET_MIN, 10);
  const idleResetMs = (Number.isFinite(options.idleResetMinutes) ? options.idleResetMinutes
    : Number.isFinite(envIdle) ? envIdle : 60) * 60000;

  const sessions = new Map(); // sessionId -> { meter, touchedByRoot, commands, updatedAt }

  function createSessionState() {
    return {
      meter: { tokens: 0, calls: 0, lastCallAt: 0, warned: false, urgentAtCall: 0, sinceCheckpoint: null },
      touchedByRoot: new Map(), // root -> Map(relPath -> last op)
      commands: [], // { command, ok, at }
      updatedAt: now()
    };
  }

  function pruneSessions() {
    const t = now();
    for (const [key, state] of sessions) {
      if (key === 'default') continue;
      if (t - state.updatedAt > SESSION_TTL_MS) sessions.delete(key);
    }
    if (sessions.size <= MAX_SESSIONS) return;
    const candidates = Array.from(sessions.entries())
      .filter(([key]) => key !== 'default')
      .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    while (sessions.size > MAX_SESSIONS && candidates.length) {
      const [oldestKey] = candidates.shift();
      sessions.delete(oldestKey);
    }
  }

  function getSession(sessionId = 'default') {
    const key = normalizeSessionId(sessionId);
    let state = sessions.get(key);
    if (!state) {
      pruneSessions();
      state = createSessionState();
      sessions.set(key, state);
    } else {
      state.updatedAt = now();
    }
    return { key, state };
  }

  function storeDir() {
    const root = getRoot();
    const hash = crypto.createHash('sha256').update(String(root).toLowerCase()).digest('hex').slice(0, 16);
    return path.join(baseDir, hash);
  }

  function resetMeter(meter) {
    meter.tokens = 0;
    meter.calls = 0;
    meter.warned = false;
    meter.urgentAtCall = 0;
  }

  function touched(state) {
    const root = getRoot();
    if (!state.touchedByRoot.has(root)) state.touchedByRoot.set(root, new Map());
    return state.touchedByRoot.get(root);
  }

  function recordFiles(state, name, args) {
    if (!WRITE_TOOLS.has(name)) return;
    if (name === 'str_replace_editor' && args.command === 'view') return;
    const op = name === 'delete_file' ? 'deleted' : name === 'revert_file' ? 'reverted' : 'written';
    const paths = (name === 'write_files' || name === 'write_multiple_files')
      ? (Array.isArray(args.files) ? args.files.map(f => f && (f.path || f.file_path)) : [])
      : [args.path || args.file_path];
    for (const p of paths) {
      if (typeof p === 'string' && p) {
        const map = touched(state);
        map.delete(p); // keep most recent last
        map.set(p, op);
      }
    }
  }

  function recordCommand(state, name, args, ok) {
    let command = null;
    if (COMMAND_TOOLS.has(name)) command = args.command;
    else if (name === 'manage_background_job' && args.action === 'start') command = `[background] ${args.command}`;
    if (typeof command !== 'string' || !command) return;
    state.commands.push({ command: clip(command, 300), ok, at: now() });
    while (state.commands.length > MAX_COMMANDS) state.commands.shift();
  }

  function usage(sessionId = 'default') {
    const { state } = getSession(sessionId);
    return {
      tokens: state.meter.tokens,
      budget: budgetTokens,
      ratio: budgetTokens > 0 ? state.meter.tokens / budgetTokens : 0,
      calls: state.meter.calls
    };
  }

  function noticeFor(state) {
    if (!(budgetTokens > 0)) return '';
    const meter = state.meter;
    const ratio = budgetTokens > 0 ? meter.tokens / budgetTokens : 0;
    const tokens = meter.tokens;
    const pct = Math.round(ratio * 100);
    if (ratio >= URGENT_RATIO) {
      if (meter.urgentAtCall && meter.calls - meter.urgentAtCall < URGENT_REPEAT_EVERY) return '';
      meter.urgentAtCall = meter.calls;
      return `\n\n[Bridge context notice: URGENT] About ${tokens} tokens of tool traffic (~${pct}% of the ${budgetTokens}-token budget) are in this chat. ` +
        'Before doing anything else, call `compact_context` with a summary of the goal, decisions made, progress, and next steps. ' +
        'Then tell the user they can start a new chat and call `resume_context` to continue with a clean context.';
    }
    if (ratio >= WARN_RATIO && !meter.warned) {
      meter.warned = true;
      return `\n\n[Bridge context notice] About ${tokens} tokens of tool traffic (~${pct}% of the ${budgetTokens}-token budget) are in this chat. ` +
        'At the next natural stopping point, call `compact_context` to save a checkpoint. Prefer targeted reads (search_files, line ranges) over re-reading whole files.';
    }
    return '';
  }

  // Called after every tools/call. Returns text to append to the result ('' for none).
  function recordCall(name, args, resultText, isError, sessionId = 'default') {
    args = args || {};
    const { state } = getSession(sessionId);
    const meter = state.meter;
    const t = now();
    if (idleResetMs > 0 && meter.lastCallAt && t - meter.lastCallAt > idleResetMs) resetMeter(meter); // likely a new chat
    meter.lastCallAt = t;
    meter.calls += 1;
    let argText = '';
    try { argText = JSON.stringify(args); } catch (e) {}
    meter.tokens += estimateTokens(argText) + estimateTokens(resultText);
    if (!isError) recordFiles(state, name, args);
    recordCommand(state, name, args, !isError);
    if (name === 'compact_context' || name === 'resume_context') return '';
    return noticeFor(state);
  }

  function gitStatus(root) {
    try {
      const out = execFileSync('git', ['status', '--short', '--branch'], {
        cwd: root, timeout: 3000, encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
      });
      const lines = out.split(/\r?\n/).filter(Boolean);
      return lines.length > 40 ? [...lines.slice(0, 40), `… ${lines.length - 40} more`] : lines;
    } catch (e) {
      return null; // not a git repo or git missing
    }
  }

  function section(title, lines) {
    return lines && lines.length ? `## ${title}\n${lines.map(l => `- ${l}`).join('\n')}\n` : '';
  }

  function readCheckpointTitle(id) {
    try {
      const text = fs.readFileSync(path.join(storeDir(), `${id}.md`), 'utf-8');
      const m = text.match(/^- Title:\s*(.+)$/m);
      return m ? m[1].trim() : '';
    } catch (e) {
      return '';
    }
  }

  function buildCheckpoint(id, input, key, state) {
    const root = getRoot();
    const plan = (getPlan(key) || []).map(p => `[${p.completed ? 'x' : ' '}] ${p.id}. ${p.task}`);
    const files = Array.from(touched(state).entries()).slice(-MAX_LIST_ITEMS).map(([p, op]) => `${p} (${op})`);
    const cmds = state.commands.map(c => `${c.ok ? 'ok' : 'failed'}: ${c.command}`);
    const jobs = (getJobs() || []).map(j => `#${j.id} [${j.status}] ${j.command}`);
    const git = gitStatus(root);

    let md = `# Bridge context checkpoint ${id}\n\n`;
    md += `- Created: ${new Date(now()).toISOString()}\n`;
    md += `- Project: ${root}\n`;
    if (key !== 'default') md += `- Session: ${key}\n`;
    if (input.title) md += `- Title: ${clip(input.title, 200)}\n`;
    md += `- Tool traffic before compaction: ~${state.meter.tokens} tokens over ${state.meter.calls} calls\n\n`;
    md += `## Summary\n${clip(input.summary, MAX_SUMMARY_CHARS).trim()}\n\n`;
    md += section('Next steps', toList(input.next_steps).slice(0, MAX_LIST_ITEMS));
    md += section('Open questions', toList(input.open_questions).slice(0, MAX_LIST_ITEMS));
    md += section('Key files', toList(input.key_files).slice(0, MAX_LIST_ITEMS));
    md += `\n---\n_Collected by Bridge_\n\n`;
    md += section('Plan', plan) || '## Plan\n- (no plan set)\n';
    md += section('Files changed through Bridge this session', files) || '## Files changed through Bridge this session\n- (none)\n';
    md += section('Recent commands', cmds);
    md += section('Background jobs', jobs);
    if (git) md += `## git status\n\`\`\`\n${git.join('\n') || '(clean)'}\n\`\`\`\n`;
    return md;
  }

  function listCheckpoints() {
    const dir = storeDir();
    try {
      return fs.readdirSync(dir).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)).sort();
    } catch (e) {
      return [];
    }
  }

  function prune() {
    const ids = listCheckpoints();
    for (const id of ids.slice(0, Math.max(0, ids.length - MAX_CHECKPOINTS))) {
      try { fs.unlinkSync(path.join(storeDir(), `${id}.md`)); } catch (e) {}
    }
  }

  function compact(input = {}, sessionId = 'default') {
    const { key, state } = getSession(sessionId);
    const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
    if (summary.length < 20) {
      throw new Error('summary is required: describe the goal, key decisions, what is done, and what is left (at least a few sentences).');
    }
    const id = newCheckpointId(now());
    const md = buildCheckpoint(id, { ...input, summary }, key, state);
    const dir = storeDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.md`);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, md, 'utf-8');
    fs.renameSync(tmp, file);
    prune();
    const before = state.meter.tokens;
    resetMeter(state.meter);
    state.meter.sinceCheckpoint = id;
    return `Context compacted. Checkpoint ${id} saved (${before} tokens of tool traffic summarized).\n\n` +
      'From now on, treat the checkpoint below as the source of truth for earlier work; do not re-read files you have already summarized unless you need exact contents. ' +
      'If this chat is getting slow or long, tell the user to open a new chat and call `resume_context` to continue from this checkpoint.\n\n' + md;
  }

  function resume(input = {}, sessionId = 'default') {
    const { state } = getSession(sessionId);
    const ids = listCheckpoints();
    if (input.list) {
      if (!ids.length) return `No checkpoints saved for ${getRoot()}.`;
      return `Checkpoints for ${getRoot()} (newest last):\n` + ids.map(id => {
        const title = readCheckpointTitle(id);
        return title ? `- ${id} — ${title}` : `- ${id}`;
      }).join('\n') +
        `\n\nCurrent tool traffic in this chat: ~${state.meter.tokens}/${budgetTokens} tokens.`;
    }
    const id = input.checkpoint_id || ids[ids.length - 1];
    if (!id) return `No checkpoints saved for ${getRoot()} yet. Start fresh; call compact_context later to save one.`;
    if (!/^[0-9A-Za-z-]+$/.test(id)) throw new Error('Invalid checkpoint_id.');
    let md;
    try {
      md = fs.readFileSync(path.join(storeDir(), `${id}.md`), 'utf-8');
    } catch (e) {
      throw new Error(`Checkpoint ${id} not found. Call resume_context with list=true to see saved checkpoints.`);
    }
    resetMeter(state.meter);
    state.meter.sinceCheckpoint = id;
    return `Resuming from checkpoint ${id}. Continue the work from "Next steps"; verify the current state (git_status, read only the files you need) before editing.\n\n` + md;
  }

  function clearSession(sessionId) {
    const key = normalizeSessionId(sessionId);
    if (key !== 'default') {
      sessions.delete(key);
    }
  }

  return {
    recordCall,
    compact,
    resume,
    usage,
    clearSession,
    listCheckpoints,
    setBudget(tokens) { if (Number.isFinite(tokens) && tokens >= 0) budgetTokens = tokens; },
    get storeDir() { return storeDir(); }
  };
}

module.exports = { createContextCompactor, estimateTokens };
