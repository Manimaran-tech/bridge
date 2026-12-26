'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, rm, mkdir, writeFile, readFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const SERVER_SCRIPT = path.join(__dirname, 'server.js');

async function makeTempWorkspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-tools-'));
  const store = await mkdtemp(path.join(os.tmpdir(), 'bridge-tools-ctx-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(store, { recursive: true, force: true });
  });
  return { root, store };
}

function startStdioServer(t, root, store, extraArgs = []) {
  const child = spawn(process.execPath, [SERVER_SCRIPT, root, '--approval-mode', 'turbo', ...extraArgs], {
    env: { ...process.env, BRIDGE_CONTEXT_DIR: store },
    stdio: ['pipe', 'pipe', 'ignore']
  });
  t.after(() => child.kill());
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch (e) { return; }
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  const rpc = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 10000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const call = async (id, name, args) => {
    const res = await rpc(id, 'tools/call', { name, arguments: args });
    return {
      isError: Boolean(res.result && res.result.isError),
      text: res.result.content[0].text
    };
  };
  return { rpc, call };
}

test('find_files, search_files (regex + hidden), and .env.example policy work', async (t) => {
  const { root, store } = await makeTempWorkspace(t);
  await mkdir(path.join(root, '.worktrees', 'T-1', 'src'), { recursive: true });
  await mkdir(path.join(root, '.git'), { recursive: true });
  await writeFile(path.join(root, '.git', 'config'), 'SECRET_GIT_CONFIG\n');
  await writeFile(path.join(root, '.env'), 'DB_PASSWORD=supersecret\n');
  await writeFile(path.join(root, '.env.example'), 'DB_PASSWORD=changeme\n');
  await writeFile(path.join(root, '.worktrees', 'T-1', 'src', 'auth_route.go'), 'func RegisterAuthRoutes() {}\n');

  const { rpc, call } = startStdioServer(t, root, store);
  await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });

  const envEx = await call(2, 'read_file', { path: '.env.example' });
  assert.equal(envEx.isError, false);
  assert.match(envEx.text, /changeme/);

  const envReal = await call(3, 'read_file', { path: '.env' });
  assert.equal(envReal.isError, true);
  assert.match(envReal.text, /Security Violation/);

  const findOff = await call(4, 'find_files', { pattern: '*.go' });
  assert.match(findOff.text, /No files matching/);

  const findOn = await call(5, 'find_files', { pattern: '*.go', include_hidden: true });
  assert.match(findOn.text, /\.worktrees\/T-1\/src\/auth_route\.go/);

  const findGit = await call(6, 'find_files', { pattern: 'config', include_hidden: true });
  assert.doesNotMatch(findGit.text, /\.git\/config/);

  const searchRes = await call(7, 'search_files', { query: 'registerauth\\w+', regex: true, include_hidden: true });
  assert.match(searchRes.text, /auth_route\.go:1:/);

  const searchGit = await call(8, 'search_files', { query: 'SECRET_GIT_CONFIG', include_hidden: true });
  assert.match(searchGit.text, /No matches found/);
});

test('edit_file supports atomic multi-edit, EOL resilience, and mismatch line hints', async (t) => {
  const { root, store } = await makeTempWorkspace(t);
  const filePath = path.join(root, 'app.js');
  await writeFile(filePath, 'function alpha() {\r\n  return 1;\r\n}\r\nfunction beta() {\r\n  return 2;\r\n}\r\n');

  const { rpc, call } = startStdioServer(t, root, store);
  await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });

  const failed = await call(2, 'edit_file', {
    path: 'app.js',
    edits: [
      { target: 'return 1;', replacement: 'return 10;' },
      { target: 'function beta() {\n  return 999;\n}', replacement: 'function beta() {\n  return 20;\n}' }
    ]
  });
  assert.equal(failed.isError, true);
  assert.match(failed.text, /no changes written/i);
  assert.match(failed.text, /line\(s\): 4/);
  assert.match(await readFile(filePath, 'utf8'), /return 1;/);

  const ok = await call(3, 'edit_file', {
    path: 'app.js',
    edits: [
      { target: 'function alpha() {\n  return 1;\n}', replacement: 'function alpha() {\n  return 10;\n}' },
      { target: 'function beta() {\n  return 2;\n}', replacement: 'function beta() {\n  return 20;\n}' }
    ]
  });
  assert.equal(ok.isError, false);
  const updated = await readFile(filePath, 'utf8');
  assert.match(updated, /return 10;\r\n\}\r\nfunction beta\(\) \{\r\n  return 20;/);
});

test('execute_command caps huge output while keeping head and tail', async (t) => {
  const { root, store } = await makeTempWorkspace(t);
  const { rpc, call } = startStdioServer(t, root, store);
  await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });

  const res = await call(2, 'execute_command', {
    command: 'node -e "console.log(\'START_MARKER\'); console.log(\'x\'.repeat(45000)); console.log(\'END_FAILURE_MARKER\');"'
  });
  assert.equal(res.isError, false);
  assert.match(res.text, /START_MARKER/);
  assert.match(res.text, /END_FAILURE_MARKER/);
  assert.match(res.text, /Output truncated:/);
  assert.ok(res.text.length < 35000, `expected capped output, got ${res.text.length}`);
});

test('--lean-tools hides duplicate aliases, syncs instructions, and detects workspace guides', async (t) => {
  const { root, store } = await makeTempWorkspace(t);
  await writeFile(path.join(root, 'AGENTS.md'), '# Repo rules\n');
  const { rpc } = startStdioServer(t, root, store, ['--lean-tools']);

  const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });
  const instructions = init.result.instructions;
  assert.match(instructions, /DETECTED WORKSPACE GUIDES: AGENTS\.md/);
  assert.doesNotMatch(instructions, /\bexecute_command\b/);
  assert.doesNotMatch(instructions, /\bpwsh\b/);

  const list = await rpc(2, 'tools/list', {});
  const names = list.result.tools.map(x => x.name);
  for (const hidden of ['execute_command', 'pwsh', 'manage_background_job', 'plan_mode', 'read', 'write', 'edit']) {
    assert.ok(!names.includes(hidden), `expected "${hidden}" to be hidden in --lean-tools mode`);
  }
  for (const kept of ['bash', 'jobs', 'manage_plan', 'read_file', 'find_files', 'edit_file']) {
    assert.ok(names.includes(kept), `expected "${kept}" to remain exposed in --lean-tools mode`);
  }
});

test('search_files and find_files skip .GIT case-insensitively and cap regex queries/lines', async (t) => {
  const { root, store } = await makeTempWorkspace(t);
  await mkdir(path.join(root, '.GIT'), { recursive: true });
  await writeFile(path.join(root, '.GIT', 'config'), 'UPPER_GIT_SECRET\n');
  await writeFile(path.join(root, 'bundle.js'), 'x'.repeat(5000) + 'TAIL_NEEDLE\n');
  await writeFile(path.join(root, 'normal.js'), 'HEAD_NEEDLE\n');

  const { rpc, call } = startStdioServer(t, root, store);
  await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });

  const findUpper = await call(2, 'find_files', { pattern: 'config', include_hidden: true });
  assert.doesNotMatch(findUpper.text, /\.GIT\/config/i);

  const searchUpper = await call(3, 'search_files', { query: 'UPPER_GIT_SECRET', include_hidden: true });
  assert.match(searchUpper.text, /No matches found/);

  const tooLong = await call(4, 'search_files', { query: 'a'.repeat(501), regex: true });
  assert.equal(tooLong.isError, true);
  assert.match(tooLong.text, /max 500 characters/i);

  const cappedLine = await call(5, 'search_files', { query: 'HEAD_NEEDLE|TAIL_NEEDLE', regex: true });
  assert.match(cappedLine.text, /normal\.js:1:/);
  assert.doesNotMatch(cappedLine.text, /bundle\.js/);
});
