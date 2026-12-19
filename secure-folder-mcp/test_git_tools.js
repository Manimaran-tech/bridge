const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const SERVER_SCRIPT = path.join(__dirname, 'server.js');

function createTempRepo(t) {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-git-tools-'));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Bridge Test'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

function startServer(t, repoDir) {
  const child = spawn(process.execPath, [SERVER_SCRIPT, repoDir, '--disable-shell'], {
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
  let nextId = 1;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 10000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result.content[0].text;
  return { rpc, call };
}

test('git_status and git_diff work over stdio even with --disable-shell', async (t) => {
  const repoDir = createTempRepo(t);
  const filePath = path.join(repoDir, 'hello.txt');
  fs.writeFileSync(filePath, 'line 1\n', 'utf8');
  execFileSync('git', ['add', '--', 'hello.txt'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(filePath, 'line 1\nline 2\n', 'utf8');

  const { rpc, call } = startServer(t, repoDir);
  await rpc('initialize', { protocolVersion: '2024-11-05' });

  const status = await call('git_status', {});
  assert.match(status, /hello\.txt/);

  const diff = await call('git_diff', { file_path: 'hello.txt' });
  assert.match(diff, /\+line 2/);
});

test('git_diff does not invoke a shell for filenames with shell metacharacters', { skip: process.platform === 'win32' }, async (t) => {
  const repoDir = createTempRepo(t);
  const evilName = '$(touch injected_marker).txt';
  const evilPath = path.join(repoDir, evilName);
  fs.writeFileSync(evilPath, 'before\n', 'utf8');
  execFileSync('git', ['add', '--', evilName], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add special filename'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(evilPath, 'after\n', 'utf8');

  const { rpc, call } = startServer(t, repoDir);
  await rpc('initialize', { protocolVersion: '2024-11-05' });

  const diff = await call('git_diff', { file_path: evilName });
  assert.match(diff, /\+after/);
  assert.equal(fs.existsSync(path.join(repoDir, 'injected_marker')), false);
});
