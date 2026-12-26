'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { spawn, execSync } = require('node:child_process');

const DEFAULT_CONFIG_PATH = process.env.BRIDGE_MCP_CONFIG || path.join(os.homedir(), '.bridge', 'mcp_servers.json');
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 5000;
const DEFAULT_MAX_OUTPUT_CHARS = 48000;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const DEFAULT_TOOLS_CACHE_TTL_MS = 60000;
const MAX_STDERR_BYTES = 2048;

const SAFE_BASE_ENV_KEYS = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'TMPDIR', 'TMP', 'TEMP', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'GOPATH', 'GOROOT', 'GOMODCACHE', 'GOCACHE', 'PUB_CACHE', 'FLUTTER_ROOT', 'VIRTUAL_ENV', 'CONDA_PREFIX',
  'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'HOMEDRIVE', 'HOMEPATH', 'WINDIR', 'OS', 'NUMBER_OF_PROCESSORS'
]);

function buildChildEnv(cfg, interpolate, baseEnv = process.env, platform = process.platform) {
  if (cfg.inheritEnv === true) {
    const env = { ...baseEnv };
    if (cfg.env && typeof cfg.env === 'object') {
      for (const [k, v] of Object.entries(cfg.env)) {
        env[k] = interpolate(v);
      }
    }
    return env;
  }

  const env = {};
  const isWin = platform === 'win32';
  const passSet = new Set(
    Array.isArray(cfg.passEnv)
      ? cfg.passEnv.filter(k => typeof k === 'string' && k.trim()).map(k => isWin ? k.trim().toUpperCase() : k.trim())
      : []
  );

  for (const [k, v] of Object.entries(baseEnv || {})) {
    const lookup = isWin ? k.toUpperCase() : k;
    if (SAFE_BASE_ENV_KEYS.has(k.toUpperCase()) || passSet.has(lookup)) {
      env[k] = v;
    }
  }
  if (cfg.env && typeof cfg.env === 'object') {
    for (const [k, v] of Object.entries(cfg.env)) {
      env[k] = interpolate(v);
    }
  }
  return env;
}

function resolveStdioSpawn(command, args, { platform = process.platform, env = process.env, existsSync = fs.existsSync } = {}) {
  if (platform !== 'win32') {
    return { command, args, shell: false };
  }
  if (/\.exe$/i.test(command)) {
    return { command, args, shell: false };
  }
  if (/\.(cmd|bat)$/i.test(command)) {
    return { command, args, shell: true };
  }
  const hasSep = command.includes('\\') || command.includes('/');
  const hasExt = path.win32.extname(command) !== '';
  if (!hasSep && !hasExt) {
    const pathVal = Object.entries(env || {}).find(([k]) => k.toUpperCase() === 'PATH')?.[1] || '';
    for (const dir of String(pathVal).split(';')) {
      const trimmed = dir.trim().replace(/^"|"$/g, '');
      if (!trimmed) continue;
      const exeCandidate = path.win32.join(trimmed, `${command}.exe`);
      try {
        if (existsSync(exeCandidate)) {
          return { command: exeCandidate, args, shell: false };
        }
      } catch (e) {}
    }
    return { command, args, shell: true };
  }
  return { command, args, shell: false };
}

function expandHomePath(p) {
  const s = String(p || '').trim();
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

function mergeServerConfig(baseCfg, overrideCfg) {
  const merged = { ...baseCfg, ...overrideCfg };
  if (baseCfg.env || overrideCfg.env) {
    merged.env = { ...(baseCfg.env || {}), ...(overrideCfg.env || {}) };
  }
  if (baseCfg.headers || overrideCfg.headers) {
    merged.headers = { ...(baseCfg.headers || {}), ...(overrideCfg.headers || {}) };
  }
  if (baseCfg.annotations || overrideCfg.annotations) {
    merged.annotations = { ...(baseCfg.annotations || {}), ...(overrideCfg.annotations || {}) };
  }
  if (Array.isArray(baseCfg.passEnv) || Array.isArray(overrideCfg.passEnv)) {
    merged.passEnv = Array.from(new Set([...(baseCfg.passEnv || []), ...(overrideCfg.passEnv || [])]));
  }
  return merged;
}

function sanitizeSegment(value) {
  const cleaned = String(value || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned || 'mcp';
}

function truncateOutput(text, maxChars) {
  const s = String(text || '');
  if (!(maxChars > 0) || s.length <= maxChars) return s;
  const head = Math.min(12000, Math.floor(maxChars * 0.3));
  const tail = Math.max(0, maxChars - head);
  const omitted = s.length - head - tail;
  return `${s.slice(0, head)}\n\n... [Output truncated: omitted ${omitted} chars of ${s.length} total.] ...\n\n${s.slice(s.length - tail)}`;
}

function normalizeAnnotations(raw, overrides) {
  const a = (raw && typeof raw === 'object') ? raw : {};
  const ov = (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) ? overrides : {};
  const readOnlyHint = typeof ov.readOnlyHint === 'boolean'
    ? ov.readOnlyHint
    : (typeof a.readOnlyHint === 'boolean' ? a.readOnlyHint : false);
  const destructiveHint = typeof ov.destructiveHint === 'boolean'
    ? ov.destructiveHint
    : (readOnlyHint ? false : (typeof a.destructiveHint === 'boolean' ? a.destructiveHint : true));
  const idempotentHint = typeof ov.idempotentHint === 'boolean'
    ? ov.idempotentHint
    : (typeof a.idempotentHint === 'boolean' ? a.idempotentHint : false);
  const openWorldHint = typeof ov.openWorldHint === 'boolean'
    ? ov.openWorldHint
    : (typeof a.openWorldHint === 'boolean' ? a.openWorldHint : true);
  return { readOnlyHint, destructiveHint, idempotentHint, openWorldHint };
}

function flattenContent(result) {
  if (!result || typeof result !== 'object') return String(result ?? '');
  if (Array.isArray(result.content)) {
    return result.content.map((block) => {
      if (!block || typeof block !== 'object') return String(block ?? '');
      if (block.type === 'text') return String(block.text ?? '');
      if (block.type === 'resource' && block.resource) {
        if (typeof block.resource.text === 'string') return block.resource.text;
        return `[Resource: ${block.resource.uri || block.resource.mimeType || 'binary'}]`;
      }
      if (block.type === 'image') {
        return `[Image: ${block.mimeType || 'image/*'}, ${block.data ? Math.ceil(block.data.length * 0.75) : 0} bytes]`;
      }
      try { return JSON.stringify(block); } catch (e) { return String(block); }
    }).join('\n');
  }
  if (typeof result.text === 'string') return result.text;
  try { return JSON.stringify(result, null, 2); } catch (e) { return String(result); }
}

function killProcessTree(proc) {
  if (!proc || proc.exitCode !== null || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /PID ${proc.pid} /T /F`, { stdio: 'ignore', windowsHide: true });
    } else {
      try { process.kill(-proc.pid, 'SIGTERM'); } catch (e) { proc.kill('SIGTERM'); }
    }
  } catch (e) {
    try { proc.kill(); } catch (err) {}
  }
}

function parseSseMessages(rawText) {
  const messages = [];
  const blocks = String(rawText || '').split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (!dataLines.length) continue;
    const joined = dataLines.join('\n').trim();
    if (!joined || joined === '[DONE]') continue;
    try {
      const parsed = JSON.parse(joined);
      if (parsed && typeof parsed === 'object') messages.push(parsed);
    } catch (e) {}
  }
  return messages;
}

function createStdioClient(name, cfg, { interpolate, getRoot, log, timeoutMs, discoveryTimeoutMs, maxResponseBytes }) {
  let proc = null;
  let initialized = false;
  let nextId = 1;
  let buffer = Buffer.alloc(0);
  let stderrTail = '';
  const pending = new Map();
  let closing = false;
  let useContentLength = false;

  function rejectAllPending(err) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  }

  function handleMessage(msg) {
    if (!msg || msg.id === undefined || msg.id === null) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      entry.reject(new Error(msg.error.message || `MCP error ${msg.error.code || ''}`.trim()));
    } else {
      entry.resolve(msg.result);
    }
  }

  function drainBuffer() {
    while (buffer.length > 0) {
      // Detect Content-Length header framing (LSP-style MCP stdio servers).
      const preview = buffer.subarray(0, Math.min(buffer.length, 64)).toString('ascii');
      if (/^content-length\s*:/i.test(preview)) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        const altEnd = headerEnd === -1 ? buffer.indexOf('\n\n') : -1;
        const sepIdx = headerEnd !== -1 ? headerEnd : altEnd;
        const sepLen = headerEnd !== -1 ? 4 : 2;
        if (sepIdx === -1) return;
        const headerText = buffer.subarray(0, sepIdx).toString('ascii');
        const m = headerText.match(/content-length\s*:\s*(\d+)/i);
        if (!m) {
          buffer = buffer.subarray(sepIdx + sepLen);
          continue;
        }
        const len = parseInt(m[1], 10);
        if (!Number.isFinite(len) || len < 0 || len > maxResponseBytes) {
          buffer = Buffer.alloc(0);
          const err = new Error(`Upstream MCP "${name}" exceeded max response buffer (${maxResponseBytes} bytes).`);
          rejectAllPending(err);
          close();
          return;
        }
        const total = sepIdx + sepLen + len;
        if (buffer.length < total) return;
        useContentLength = true;
        const body = buffer.subarray(sepIdx + sepLen, total).toString('utf8');
        buffer = buffer.subarray(total);
        try {
          handleMessage(JSON.parse(body));
        } catch (e) {}
        continue;
      }

      const nlIdx = buffer.indexOf('\n');
      if (nlIdx === -1) return;
      const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (!line) continue;
      if (line[0] !== '{' && line[0] !== '[') continue;
      try {
        const parsed = JSON.parse(line);
        if (Array.isArray(parsed)) parsed.forEach(handleMessage);
        else handleMessage(parsed);
      } catch (e) {}
    }
  }

  function writeMessage(obj) {
    if (!proc || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
      throw new Error(`Upstream MCP "${name}" stdin is not writable.`);
    }
    const json = JSON.stringify(obj);
    if (useContentLength) {
      const byteLen = Buffer.byteLength(json, 'utf8');
      proc.stdin.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      proc.stdin.write(`${json}\n`);
    }
  }

  function sendRequest(method, params, reqTimeout = timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Upstream MCP "${name}" timed out on "${method}" after ${reqTimeout}ms.`));
      }, reqTimeout);
      pending.set(id, { resolve, reject, timer });
      try {
        writeMessage({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  function sendNotification(method, params) {
    try {
      writeMessage({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
    } catch (e) {}
  }

  async function ensureConnected() {
    if (proc && proc.exitCode === null && initialized) return;
    close();
    closing = false;
    buffer = Buffer.alloc(0);
    stderrTail = '';
    useContentLength = false;

    const command = interpolate(cfg.command);
    if (!command) throw new Error(`Upstream MCP "${name}" is missing "command".`);
    const args = Array.isArray(cfg.args) ? cfg.args.map(a => interpolate(a)) : [];
    const cwd = cfg.cwd ? interpolate(cfg.cwd) : (getRoot() || process.cwd());
    const env = buildChildEnv(cfg, interpolate, process.env, process.platform);
    const spawnSpec = resolveStdioSpawn(command, args, { env });

    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd,
      env,
      shell: spawnSpec.shell,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true
    });
    proc = child;

    await new Promise((resolve, reject) => {
      let settled = false;
      const onErr = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      child.once('error', onErr);
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        child.removeListener('error', onErr);
        resolve();
      });
    });

    child.stdout.on('data', (chunk) => {
      if (buffer.length + chunk.length > maxResponseBytes) {
        buffer = Buffer.alloc(0);
        rejectAllPending(new Error(`Upstream MCP "${name}" exceeded max response buffer (${maxResponseBytes} bytes).`));
        close();
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      drainBuffer();
    });
    child.stderr.on('data', (chunk) => {
      stderrTail += chunk.toString('utf8');
      if (stderrTail.length > MAX_STDERR_BYTES) {
        stderrTail = stderrTail.slice(stderrTail.length - MAX_STDERR_BYTES);
      }
    });
    child.on('error', (err) => {
      if (proc !== child) return;
      initialized = false;
      proc = null;
      rejectAllPending(new Error(`Upstream MCP "${name}" error: ${err.message}`));
    });
    child.on('close', (code, signal) => {
      if (proc !== child) return;
      initialized = false;
      proc = null;
      if (!closing) {
        const detail = stderrTail.trim() ? ` — ${stderrTail.trim().split(/\r?\n/).slice(-2).join(' | ')}` : '';
        rejectAllPending(new Error(`Upstream MCP "${name}" exited (${code ?? signal ?? 'unknown'})${detail}`));
      }
    });

    const initTimeout = Number.isFinite(cfg.discoveryTimeoutMs) ? cfg.discoveryTimeoutMs : discoveryTimeoutMs;
    await sendRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'Bridge-Aggregator', version: '1.0.0' }
    }, initTimeout);
    sendNotification('notifications/initialized');
    initialized = true;
    if (log) log(`Connected stdio MCP upstream "${name}"`);
  }

  function close() {
    closing = true;
    initialized = false;
    const old = proc;
    proc = null;
    rejectAllPending(new Error(`Upstream MCP "${name}" closed.`));
    if (old) killProcessTree(old);
  }

  return {
    transport: 'stdio',
    async listTools() {
      await ensureConnected();
      const listTimeout = Number.isFinite(cfg.discoveryTimeoutMs) ? cfg.discoveryTimeoutMs : discoveryTimeoutMs;
      const res = await sendRequest('tools/list', {}, listTimeout);
      return Array.isArray(res && res.tools) ? res.tools : [];
    },
    async callTool(rawName, args) {
      try {
        await ensureConnected();
        return await sendRequest('tools/call', { name: rawName, arguments: args || {} }, Number.isFinite(cfg.timeoutMs) ? cfg.timeoutMs : timeoutMs);
      } catch (err) {
        // Retry once if the upstream process exited unexpectedly between calls.
        if (!proc && !closing && /exited|not writable|closed/i.test(err.message)) {
          await ensureConnected();
          return sendRequest('tools/call', { name: rawName, arguments: args || {} }, Number.isFinite(cfg.timeoutMs) ? cfg.timeoutMs : timeoutMs);
        }
        throw err;
      }
    },
    close
  };
}

function createHttpClient(name, cfg, { interpolate, log, timeoutMs, discoveryTimeoutMs, maxResponseBytes }) {
  let sessionId = null;
  let initialized = false;
  let nextId = 1;

  function getUrl() {
    const raw = cfg.url || cfg.serverUrl;
    const resolved = interpolate(raw);
    if (!resolved) throw new Error(`Upstream MCP "${name}" is missing "url"/"serverUrl".`);
    const parsed = new URL(resolved);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Upstream MCP "${name}" uses unsupported protocol "${parsed.protocol}".`);
    }
    return parsed;
  }

  function buildHeaders(bodyLen) {
    const headers = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Content-Length': String(bodyLen)
    };
    if (cfg.headers && typeof cfg.headers === 'object') {
      for (const [k, v] of Object.entries(cfg.headers)) {
        headers[k] = interpolate(v);
      }
    }
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    return headers;
  }

  function postJsonRpc(msg, isNotification = false, customTimeoutMs = null) {
    const reqTimeout = Number.isFinite(customTimeoutMs)
      ? customTimeoutMs
      : (Number.isFinite(cfg.timeoutMs) ? cfg.timeoutMs : timeoutMs);
    const parsedUrl = getUrl();
    const client = parsedUrl.protocol === 'https:' ? https : http;
    const payload = JSON.stringify(msg);

    return new Promise((resolve, reject) => {
      let settled = false;
      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const req = client.request({
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        headers: buildHeaders(Buffer.byteLength(payload, 'utf8')),
        timeout: reqTimeout
      }, (res) => {
        const sid = res.headers['mcp-session-id'];
        if (typeof sid === 'string' && sid.trim()) sessionId = sid.trim();
        const ct = String(res.headers['content-type'] || '').toLowerCase();
        const isSseHeader = ct.includes('text/event-stream');
        let data = '';
        let receivedBytes = 0;

        const handleSseBlock = (block) => {
          const msgs = parseSseMessages(block);
          const match = msgs.find(m => m.id === msg.id);
          if (!match) return false;
          if (match.error) finishReject(new Error(match.error.message || `MCP error ${match.error.code || ''}`.trim()));
          else finishResolve(match.result);
          try { res.destroy(); } catch (e) {}
          return true;
        };

        res.on('data', (c) => {
          if (settled) return;
          const chunkBuf = Buffer.isBuffer(c) ? c : Buffer.from(c);
          receivedBytes += chunkBuf.length;
          if (receivedBytes > maxResponseBytes) {
            finishReject(new Error(`Upstream MCP "${name}" exceeded max response size (${maxResponseBytes} bytes).`));
            try { req.destroy(); } catch (e) {}
            return;
          }
          data += chunkBuf.toString('utf8');
          if (isSseHeader && res.statusCode < 400 && !isNotification) {
            let matchSep;
            while ((matchSep = /\r?\n\r?\n/.exec(data)) !== null) {
              const block = data.slice(0, matchSep.index);
              data = data.slice(matchSep.index + matchSep[0].length);
              if (handleSseBlock(block)) return;
            }
          }
        });
        res.on('end', () => {
          if (settled) return;
          if (res.statusCode === 202 || res.statusCode === 204 || isNotification) {
            finishResolve(null);
            return;
          }
          if (res.statusCode >= 400) {
            finishReject(new Error(`Upstream MCP "${name}" returned HTTP ${res.statusCode}: ${data.slice(0, 300)}`));
            return;
          }
          if (isSseHeader || data.trimStart().startsWith('event:') || data.trimStart().startsWith('data:')) {
            const messages = parseSseMessages(data);
            const match = messages.find(m => m.id === msg.id) || [...messages].reverse().find(m => 'result' in m || 'error' in m);
            if (!match) {
              finishReject(new Error(`Upstream MCP "${name}" returned an SSE stream without a JSON-RPC response.`));
              return;
            }
            if (match.error) finishReject(new Error(match.error.message || `MCP error ${match.error.code || ''}`.trim()));
            else finishResolve(match.result);
            return;
          }
          try {
            const parsed = JSON.parse(data);
            const match = Array.isArray(parsed) ? (parsed.find(m => m.id === msg.id) || parsed[0]) : parsed;
            if (match && match.error) finishReject(new Error(match.error.message || `MCP error ${match.error.code || ''}`.trim()));
            else finishResolve(match ? match.result : null);
          } catch (e) {
            finishReject(new Error(`Upstream MCP "${name}" returned invalid JSON: ${data.slice(0, 200)}`));
          }
        });
        res.on('error', (err) => finishReject(err));
      });
      req.on('timeout', () => {
        const err = new Error(`Upstream MCP "${name}" timed out after ${reqTimeout}ms.`);
        finishReject(err);
        req.destroy(err);
      });
      req.on('error', (err) => finishReject(err));
      req.write(payload);
      req.end();
    });
  }

  async function ensureConnected() {
    if (initialized) return;
    const initTimeout = Number.isFinite(cfg.discoveryTimeoutMs) ? cfg.discoveryTimeoutMs : discoveryTimeoutMs;
    await postJsonRpc({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'Bridge-Aggregator', version: '1.0.0' }
      }
    }, false, initTimeout);
    await postJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, true, initTimeout).catch(() => {});
    initialized = true;
    if (log) log(`Connected HTTP MCP upstream "${name}"`);
  }

  return {
    transport: 'http',
    async listTools() {
      await ensureConnected();
      const listTimeout = Number.isFinite(cfg.discoveryTimeoutMs) ? cfg.discoveryTimeoutMs : discoveryTimeoutMs;
      const res = await postJsonRpc({ jsonrpc: '2.0', id: nextId++, method: 'tools/list', params: {} }, false, listTimeout);
      return Array.isArray(res && res.tools) ? res.tools : [];
    },
    async callTool(rawName, args) {
      await ensureConnected();
      return postJsonRpc({
        jsonrpc: '2.0',
        id: nextId++,
        method: 'tools/call',
        params: { name: rawName, arguments: args || {} }
      });
    },
    close() {
      initialized = false;
      sessionId = null;
    }
  };
}

function createMcpAggregator(options = {}) {
  const configPath = options.configPath || DEFAULT_CONFIG_PATH;
  const getRoot = options.getRoot || (() => process.cwd());
  const log = typeof options.log === 'function' ? options.log : null;
  const maxOutputChars = Number.isFinite(options.maxOutputChars) ? options.maxOutputChars : DEFAULT_MAX_OUTPUT_CHARS;
  const maxResponseBytes = Number.isFinite(options.maxResponseBytes) ? options.maxResponseBytes : DEFAULT_MAX_RESPONSE_BYTES;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;
  const discoveryTimeoutMs = Number.isFinite(options.discoveryTimeoutMs) ? options.discoveryTimeoutMs : DEFAULT_DISCOVERY_TIMEOUT_MS;
  const toolsCacheTtlMs = Number.isFinite(options.toolsCacheTtlMs) ? options.toolsCacheTtlMs : DEFAULT_TOOLS_CACHE_TTL_MS;

  let configError = null;
  let importWarnings = [];
  const serverEntries = new Map(); // name -> { name, cfg, source, enabled, transport, prefix, client, status, error, tools }
  const toolRoutes = new Map(); // exposedName -> { entry, rawName }
  let loaded = false;
  let cachedTools = null;
  let cachedToolsAt = 0;
  let inFlightList = null;

  function interpolate(value) {
    return String(value ?? '').replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key) => {
      if (key === 'WORKSPACE') return getRoot() || process.cwd();
      return process.env[key] !== undefined ? process.env[key] : '';
    });
  }

  function loadConfig() {
    configError = null;
    importWarnings = [];
    serverEntries.clear();
    toolRoutes.clear();
    cachedTools = null;
    cachedToolsAt = 0;

    if (!configPath || configPath === 'none' || process.env.BRIDGE_NO_MCP === '1' || !fs.existsSync(configPath)) {
      loaded = true;
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
      configError = `Failed to parse ${configPath}: ${err.message}`;
      loaded = true;
      return;
    }

    const resolvedServers = new Map(); // name -> { cfg, source }

    // Selective opt-in imports from external MCP JSON files (e.g. IDE/plugin configs).
    if (parsed && Array.isArray(parsed.imports)) {
      for (const imp of parsed.imports) {
        if (!imp || typeof imp !== 'object') continue;
        const fromRaw = typeof imp.from === 'string' ? imp.from.trim() : '';
        if (!fromRaw) {
          importWarnings.push('Import entry skipped: missing "from" file path.');
          continue;
        }
        if (!Array.isArray(imp.only) || imp.only.length === 0) {
          importWarnings.push(`Import from "${fromRaw}" skipped: "only" must be a non-empty array of server names (explicit opt-in).`);
          continue;
        }
        const importPath = path.resolve(expandHomePath(interpolate(fromRaw)));
        if (!fs.existsSync(importPath)) {
          importWarnings.push(`Import file not found: ${importPath}`);
          continue;
        }
        let impParsed;
        try {
          impParsed = JSON.parse(fs.readFileSync(importPath, 'utf8'));
        } catch (err) {
          importWarnings.push(`Failed to parse import file ${importPath}: ${err.message}`);
          continue;
        }
        const sourceServers = (impParsed && typeof impParsed.mcpServers === 'object' && impParsed.mcpServers)
          ? impParsed.mcpServers
          : (impParsed && typeof impParsed === 'object' ? impParsed : {});
        const overrides = (imp.overrides && typeof imp.overrides === 'object') ? imp.overrides : {};
        for (const srvName of imp.only) {
          if (typeof srvName !== 'string' || !srvName.trim()) continue;
          const baseCfg = sourceServers[srvName];
          if (!baseCfg || typeof baseCfg !== 'object' || Array.isArray(baseCfg)) {
            importWarnings.push(`Server "${srvName}" not found in ${importPath}`);
            continue;
          }
          const ov = overrides[srvName];
          const finalCfg = (ov && typeof ov === 'object' && !Array.isArray(ov))
            ? mergeServerConfig(baseCfg, ov)
            : baseCfg;
          resolvedServers.set(srvName, { cfg: finalCfg, source: importPath });
        }
      }
    }

    // Direct local mcpServers always take precedence over imported entries.
    const servers = (parsed && typeof parsed.mcpServers === 'object' && parsed.mcpServers) ? parsed.mcpServers : {};
    for (const [name, cfg] of Object.entries(servers)) {
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      resolvedServers.set(name, { cfg, source: configPath });
    }

    for (const [name, { cfg, source }] of resolvedServers.entries()) {
      const enabled = cfg.enabled !== false && cfg.disabled !== true;
      const isHttp = Boolean(cfg.url || cfg.serverUrl);
      const transport = isHttp ? 'http' : (cfg.command ? 'stdio' : 'invalid');
      const prefix = sanitizeSegment(cfg.toolPrefix || name);
      const client = !enabled ? null
        : transport === 'http' ? createHttpClient(name, cfg, { interpolate, log, timeoutMs, discoveryTimeoutMs, maxResponseBytes })
        : transport === 'stdio' ? createStdioClient(name, cfg, { interpolate, getRoot, log, timeoutMs, discoveryTimeoutMs, maxResponseBytes })
        : null;
      serverEntries.set(name, {
        name,
        cfg,
        source,
        enabled,
        transport,
        prefix,
        client,
        status: !enabled ? 'disabled' : (client ? 'idle' : 'error'),
        error: (!enabled || client) ? null : 'Server config must specify "command" (stdio) or "url"/"serverUrl" (http).',
        tools: []
      });
    }
    loaded = true;
  }

  function filterRawTools(entry, rawTools) {
    const includeSet = Array.isArray(entry.cfg.includeTools) && entry.cfg.includeTools.length > 0
      ? new Set(entry.cfg.includeTools)
      : null;
    const excludeSet = Array.isArray(entry.cfg.excludeTools) && entry.cfg.excludeTools.length > 0
      ? new Set(entry.cfg.excludeTools)
      : null;
    return rawTools.filter((t) => {
      if (!t || typeof t.name !== 'string' || !t.name) return false;
      if (includeSet && !includeSet.has(t.name)) return false;
      if (excludeSet && excludeSet.has(t.name)) return false;
      return true;
    });
  }

  async function listTools(opts = {}) {
    if (!loaded) loadConfig();
    const force = Boolean(opts && opts.force);
    if (!force && cachedTools !== null && toolsCacheTtlMs > 0 && (Date.now() - cachedToolsAt) < toolsCacheTtlMs) {
      return cachedTools;
    }
    if (inFlightList) return inFlightList;

    inFlightList = (async () => {
      toolRoutes.clear();

      const enabledEntries = Array.from(serverEntries.values()).filter(e => e.enabled && e.client);
      await Promise.allSettled(enabledEntries.map(async (entry) => {
        try {
          const rawTools = await entry.client.listTools();
          const filtered = filterRawTools(entry, rawTools);
          entry.tools = filtered.map((t) => ({
            rawName: t.name,
            schema: {
              name: '',
              description: `[MCP:${entry.name}] ${t.description || t.name}`,
              inputSchema: (t.inputSchema && typeof t.inputSchema === 'object')
                ? t.inputSchema
                : { type: 'object', properties: {} },
              annotations: normalizeAnnotations(t.annotations, entry.cfg.annotations)
            }
          }));
          entry.status = 'connected';
          entry.error = null;
        } catch (err) {
          entry.status = 'error';
          entry.error = err.message;
          entry.tools = [];
          if (log) log(`Upstream MCP "${entry.name}" failed: ${err.message}`);
        }
      }));

      const exposed = [];
      for (const entry of enabledEntries) {
        for (const item of entry.tools) {
          const baseName = `${entry.prefix}__${sanitizeSegment(item.rawName)}`;
          let exposedName = baseName;
          let suffix = 2;
          while (toolRoutes.has(exposedName)) {
            exposedName = `${baseName}_${suffix++}`;
          }
          const toolDef = { ...item.schema, name: exposedName };
          toolRoutes.set(exposedName, { entry, rawName: item.rawName, annotations: item.schema.annotations });
          exposed.push(toolDef);
        }
      }
      cachedTools = exposed;
      cachedToolsAt = Date.now();
      return exposed;
    })().finally(() => {
      inFlightList = null;
    });

    return inFlightList;
  }

  function hasTool(name) {
    return toolRoutes.has(name);
  }

  function getToolMeta(name) {
    const route = toolRoutes.get(name);
    if (!route) return null;
    return {
      serverName: route.entry.name,
      rawName: route.rawName,
      annotations: route.annotations
    };
  }

  async function callTool(name, args) {
    const route = toolRoutes.get(name);
    if (!route) throw new Error(`Unknown upstream MCP tool: ${name}`);
    const result = await route.entry.client.callTool(route.rawName, args);
    const text = truncateOutput(flattenContent(result), maxOutputChars);
    if (result && result.isError) {
      throw new Error(text || `Upstream MCP tool "${name}" returned an error.`);
    }
    return text;
  }

  function status() {
    if (!loaded) loadConfig();
    return {
      configPath,
      configError,
      importWarnings: [...importWarnings],
      servers: Array.from(serverEntries.values()).map((e) => ({
        name: e.name,
        transport: e.transport,
        enabled: e.enabled,
        status: e.status,
        prefix: e.prefix,
        toolCount: e.tools.length,
        source: e.source,
        error: e.error
      }))
    };
  }

  function shutdown() {
    cachedTools = null;
    cachedToolsAt = 0;
    for (const entry of serverEntries.values()) {
      if (entry.client) {
        try { entry.client.close(); } catch (e) {}
      }
    }
  }

  async function reload() {
    shutdown();
    loadConfig();
    await listTools({ force: true });
    return status();
  }

  return {
    configPath,
    listTools,
    hasTool,
    getToolMeta,
    callTool,
    reload,
    status,
    shutdown
  };
}

module.exports = { createMcpAggregator, resolveStdioSpawn, buildChildEnv, DEFAULT_CONFIG_PATH };
