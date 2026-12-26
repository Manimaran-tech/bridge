'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { createContextCompactor } = require('./context-compactor');

const SERVER_SCRIPT = path.join(__dirname, 'server.js');

async function makeTempWorkspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-sess-'));
  const store = await mkdtemp(path.join(os.tmpdir(), 'bridge-sess-ctx-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(store, { recursive: true, force: true });
  });
  return { root, store };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

function httpRpc(port, token, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/mcp',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        Authorization: `Bearer ${token}`,
        ...headers
      }
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(data) });
        } catch (err) {
          reject(new Error(`Invalid JSON (${res.statusCode}): ${data}`));
        }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function waitForServer(port, token) {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await httpRpc(port, token, { jsonrpc: '2.0', id: 'ping-1', method: 'ping' });
      if (res.status === 200) return;
    } catch (e) {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('HTTP MCP server did not become ready in time');
}

test('contextCompactor isolates meters, touched files, commands, and plans per session', async (t) => {
  const { root, store } = await makeTempWorkspace(t);
  const plans = new Map([
    ['sess-a', [{ id: 1, task: 'Plan A', completed: false }]],
    ['sess-b', [{ id: 1, task: 'Plan B', completed: true }]]
  ]);
  const c = createContextCompactor({
    getRoot: () => root,
    getPlan: (sid) => plans.get(sid) || [],
    storeDir: store,
    budgetTokens: 200
  });

  const noticeA = c.recordCall('write_file', { path: 'a.js', content: 'x'.repeat(800) }, 'ok', false, 'sess-a');
  assert.match(noticeA, /URGENT/);
  const noticeB = c.recordCall('write_file', { path: 'b.js', content: 'ok' }, 'ok', false, 'sess-b');
  assert.equal(noticeB, '');

  assert.ok(c.usage('sess-a').tokens > 170);
  assert.ok(c.usage('sess-b').tokens < 50);

  const cpA = c.compact({ title: 'Task Login', summary: 'Finished login validation helper and unit tests.' }, 'sess-a');
  assert.match(cpA, /- Session: sess-a/);
  assert.match(cpA, /a\.js \(written\)/);
  assert.doesNotMatch(cpA, /b\.js \(written\)/);
  assert.match(cpA, /Plan A/);
  assert.doesNotMatch(cpA, /Plan B/);
  assert.equal(c.usage('sess-a').tokens, 0);
  assert.ok(c.usage('sess-b').tokens > 0);

  const listed = c.resume({ list: true }, 'sess-b');
  assert.match(listed, /— Task Login/);
});

test('HTTP MCP issues Mcp-Session-Id and isolates concurrent task ID prefixes', async (t) => {
  const { root, store } = await makeTempWorkspace(t);
  const port = await getFreePort();
  const token = 'test-token-1234567890abcdef';

  const child = spawn(process.execPath, [
    SERVER_SCRIPT, root, '--http', String(port), '--token', token,
    '--approval-mode', 'turbo', '--context-budget', '200'
  ], {
    env: { ...process.env, BRIDGE_CONTEXT_DIR: store },
    stdio: ['ignore', 'ignore', 'ignore']
  });
  t.after(() => child.kill());
  await waitForServer(port, token);

  const initRes = await httpRpc(port, token, { jsonrpc: '2.0', id: 'aaaa1111-0', method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  assert.equal(initRes.status, 200);
  assert.ok(initRes.headers['mcp-session-id'], 'initialize emits Mcp-Session-Id header');
  assert.equal(initRes.headers['access-control-expose-headers'], 'Mcp-Session-Id');

  // Two concurrent tasks without Mcp-Session-Id header, separated by JSON-RPC ID prefix
  await httpRpc(port, token, {
    jsonrpc: '2.0', id: 'aaaa1111-1', method: 'tools/call',
    params: { name: 'manage_plan', arguments: { action: 'set', plan_items: ['Task A step 1'] } }
  });
  await httpRpc(port, token, {
    jsonrpc: '2.0', id: 'bbbb2222-1', method: 'tools/call',
    params: { name: 'manage_plan', arguments: { action: 'set', plan_items: ['Task B step 1'] } }
  });

  const planA = await httpRpc(port, token, {
    jsonrpc: '2.0', id: 'aaaa1111-2', method: 'tools/call',
    params: { name: 'manage_plan', arguments: { action: 'get' } }
  });
  const planB = await httpRpc(port, token, {
    jsonrpc: '2.0', id: 'bbbb2222-2', method: 'tools/call',
    params: { name: 'manage_plan', arguments: { action: 'get' } }
  });
  assert.match(planA.body.result.content[0].text, /Task A step 1/);
  assert.doesNotMatch(planA.body.result.content[0].text, /Task B step 1/);
  assert.match(planB.body.result.content[0].text, /Task B step 1/);
  assert.doesNotMatch(planB.body.result.content[0].text, /Task A step 1/);

  // Heavy traffic in Task A must NOT trigger context notice in Task B
  const heavyA = await httpRpc(port, token, {
    jsonrpc: '2.0', id: 'aaaa1111-3', method: 'tools/call',
    params: { name: 'write_file', arguments: { path: 'big.txt', content: 'z'.repeat(900) } }
  });
  assert.match(heavyA.body.result.content[0].text, /Bridge context notice: URGENT/);

  const smallB = await httpRpc(port, token, {
    jsonrpc: '2.0', id: 'bbbb2222-3', method: 'tools/call',
    params: { name: 'manage_plan', arguments: { action: 'get' } }
  });
  assert.doesNotMatch(smallB.body.result.content[0].text, /Bridge context notice/);

  // DELETE /mcp enforces auth (401) and cleans up session (204)
  const delStatus = (authHeader, sid) => new Promise((resolve, reject) => {
    const headers = {};
    if (authHeader) headers.Authorization = authHeader;
    if (sid) headers['Mcp-Session-Id'] = sid;
    const req = http.request({ hostname: '127.0.0.1', port, path: '/mcp', method: 'DELETE', headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(await delStatus(null, initRes.headers['mcp-session-id']), 401);
  assert.equal(await delStatus(`Bearer ${token}`, initRes.headers['mcp-session-id']), 204);

  // DELETE /mcp clears both plan and contextCompactor state for long session IDs (>128 chars)
  const longSid = 's'.repeat(160);
  const longHeavy = await httpRpc(port, token, {
    jsonrpc: '2.0', id: 'long-1', method: 'tools/call',
    params: { name: 'write_file', arguments: { path: 'long.txt', content: 'q'.repeat(900) } }
  }, { 'Mcp-Session-Id': longSid });
  assert.match(longHeavy.body.result.content[0].text, /Bridge context notice: URGENT/);
  assert.equal(await delStatus(`Bearer ${token}`, longSid), 204);
  const afterDel = await httpRpc(port, token, {
    jsonrpc: '2.0', id: 'long-2', method: 'tools/call',
    params: { name: 'manage_plan', arguments: { action: 'get' } }
  }, { 'Mcp-Session-Id': longSid });
  assert.doesNotMatch(afterDel.body.result.content[0].text, /Bridge context notice/);
});
