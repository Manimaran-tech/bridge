'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const { createMcpAggregator, resolveStdioSpawn, buildChildEnv } = require('./mcp-aggregator');

const SERVER_SCRIPT = path.join(__dirname, 'server.js');

const STDIO_MOCK_SOURCE = `
'use strict';
const mode = process.argv[2] || 'ndjson';
let buf = Buffer.alloc(0);
function send(obj) {
  const s = JSON.stringify(obj);
  if (mode === 'content-length') {
    process.stdout.write('Content-Length: ' + Buffer.byteLength(s, 'utf8') + '\\r\\n\\r\\n' + s);
  } else {
    process.stdout.write(s + '\\n');
  }
}
function handle(msg) {
  if (!msg || msg.id === undefined) return;
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } } });
  }
  if (msg.method === 'tools/list') {
    return send({
      jsonrpc: '2.0', id: msg.id,
      result: {
        tools: [
          { name: 'echo', description: 'Echo input', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations: { readOnlyHint: true } },
          { name: 'big', description: 'Huge output', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
          { name: 'fail', description: 'Always fails', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
          { name: 'drop', description: 'Crash once', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
          { name: 'mutate', description: 'Unannotated external action', inputSchema: { type: 'object', properties: {} } },
          { name: 'hidden_tool', description: 'Filtered out', inputSchema: { type: 'object', properties: {} } }
        ]
      }
    });
  }
  if (msg.method === 'tools/call') {
    const n = msg.params.name;
    const a = msg.params.arguments || {};
    if (n === 'echo') {
      return send({
        jsonrpc: '2.0', id: msg.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              text: a.text,
              token: process.env.MOCK_TOKEN,
              leakedBridgeToken: process.env.BRIDGE_TOKEN || null,
              ws: process.env.MOCK_WS
            })
          }]
        }
      });
    }
    if (n === 'big') {
      return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'HEAD_TAG_' + 'a'.repeat(5000) + '_TAIL_TAG' }] } });
    }
    if (n === 'fail') {
      return send({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'boom from upstream' }] } });
    }
    if (n === 'mutate') {
      return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'mutated' }] } });
    }
    if (n === 'drop') {
      process.exit(1);
    }
  }
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length > 0) {
    const head = buf.subarray(0, Math.min(buf.length, 48)).toString('ascii');
    if (/^content-length:/i.test(head)) {
      const idx = buf.indexOf('\\r\\n\\r\\n');
      if (idx === -1) return;
      const len = parseInt(buf.subarray(0, idx).toString('ascii').match(/content-length:\\s*(\\d+)/i)[1], 10);
      if (buf.length < idx + 4 + len) return;
      const body = buf.subarray(idx + 4, idx + 4 + len).toString('utf8');
      buf = buf.subarray(idx + 4 + len);
      handle(JSON.parse(body));
      continue;
    }
    const nl = buf.indexOf('\\n');
    if (nl === -1) return;
    const line = buf.subarray(0, nl).toString('utf8').trim();
    buf = buf.subarray(nl + 1);
    if (line) handle(JSON.parse(line));
  }
});
`;

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bridge-agg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function startStdioBridge(t, dir, store, extraArgs = [], extraEnv = {}) {
  const child = spawn(process.execPath, [SERVER_SCRIPT, dir, ...extraArgs], {
    env: { ...process.env, BRIDGE_CONTEXT_DIR: store, ...extraEnv },
    stdio: ['pipe', 'pipe', 'ignore']
  });
  t.after(() => child.kill());
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch (e) { return; }
    const resolve = pending.get(msg.id);
    if (resolve) { pending.delete(msg.id); resolve(msg); }
  });
  let nextId = 1;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 10000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { rpc };
}

test('aggregator supports ndjson & Content-Length stdio servers, filtering, env isolation, capping, and fault isolation', async (t) => {
  const dir = await makeTempDir(t);
  const mockPath = path.join(dir, 'mock_stdio.js');
  await writeFile(mockPath, STDIO_MOCK_SOURCE);
  const cfgPath = path.join(dir, 'mcp_servers.json');

  process.env.BRIDGE_TEST_SECRET = 'super-secret-value-xyz';
  process.env.BRIDGE_TOKEN = 'must-not-leak-bridge-token';
  t.after(() => {
    delete process.env.BRIDGE_TEST_SECRET;
    delete process.env.BRIDGE_TOKEN;
  });

  await writeFile(cfgPath, JSON.stringify({
    mcpServers: {
      nd: {
        command: process.execPath,
        args: [mockPath, 'ndjson'],
        env: { MOCK_TOKEN: '${BRIDGE_TEST_SECRET}', MOCK_WS: '${WORKSPACE}' },
        excludeTools: ['hidden_tool']
      },
      cl: {
        command: process.execPath,
        args: [mockPath, 'content-length'],
        toolPrefix: 'lsp',
        includeTools: ['echo']
      },
      broken: {
        command: 'nonexistent-bridge-mcp-binary-xyz',
        args: []
      },
      off: {
        enabled: false,
        command: process.execPath,
        args: [mockPath]
      }
    }
  }));

  const agg = createMcpAggregator({ configPath: cfgPath, getRoot: () => dir, maxOutputChars: 500 });
  t.after(() => agg.shutdown());

  const tools = await agg.listTools();
  const names = tools.map(x => x.name);
  assert.ok(names.includes('nd__echo'));
  assert.ok(names.includes('nd__big'));
  assert.ok(names.includes('nd__fail'));
  assert.ok(names.includes('nd__mutate'));
  assert.ok(!names.includes('nd__hidden_tool'));
  assert.ok(names.includes('lsp__echo'));
  assert.ok(!names.includes('lsp__big'));

  // Read-only annotations stay non-destructive; unannotated non-read-only defaults to destructiveHint: true per MCP spec
  const echoTool = tools.find(x => x.name === 'nd__echo');
  assert.deepEqual(echoTool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  const mutateTool = tools.find(x => x.name === 'nd__mutate');
  assert.deepEqual(mutateTool.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });

  // Interpolation works while unrelated BRIDGE_TOKEN is NOT forwarded to stdio subprocess
  const echoRes = JSON.parse(await agg.callTool('nd__echo', { text: 'hello' }));
  assert.equal(echoRes.text, 'hello');
  assert.equal(echoRes.token, 'super-secret-value-xyz');
  assert.equal(echoRes.leakedBridgeToken, null);
  assert.equal(echoRes.ws, dir);

  const clRes = JSON.parse(await agg.callTool('lsp__echo', { text: 'framed' }));
  assert.equal(clRes.text, 'framed');

  // Output capping keeps head & tail
  const bigRes = await agg.callTool('nd__big', {});
  assert.match(bigRes, /^HEAD_TAG_/);
  assert.match(bigRes, /_TAIL_TAG$/);
  assert.match(bigRes, /Output truncated:/);
  assert.ok(bigRes.length < 700);

  // Error propagation
  await assert.rejects(() => agg.callTool('nd__fail', {}), /boom from upstream/);

  // Crash recovery: drop exits process, subsequent call reconnects cleanly
  await assert.rejects(() => agg.callTool('nd__drop', {}), /exited/);
  const afterCrash = JSON.parse(await agg.callTool('nd__echo', { text: 'recovered' }));
  assert.equal(afterCrash.text, 'recovered');

  // Status reports healthy/error/disabled without leaking secrets
  const st = agg.status();
  const statusJson = JSON.stringify(st);
  assert.ok(!statusJson.includes('super-secret-value-xyz'));
  assert.ok(!statusJson.includes('must-not-leak-bridge-token'));
  assert.equal(st.servers.find(s => s.name === 'nd').status, 'connected');
  assert.equal(st.servers.find(s => s.name === 'broken').status, 'error');
  assert.equal(st.servers.find(s => s.name === 'off').status, 'disabled');
});

test('aggregator supports HTTP/SSE upstream MCP with Mcp-Session-Id, caching, and early SSE resolution', async (t) => {
  const dir = await makeTempDir(t);
  let lastAuth = null;
  let lastSession = null;
  let toolsListHits = 0;
  const openStreams = [];
  const server = http.createServer((req, res) => {
    lastAuth = req.headers['authorization'] || null;
    lastSession = req.headers['mcp-session-id'] || null;
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const msg = JSON.parse(body);
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'upstream-sess-42' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (msg.method === 'tools/list') {
        toolsListHits += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { tools: [{ name: 'ping_remote', description: 'Remote HTTP tool', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] }
        })}\n\n`);
        return;
      }
      if (msg.method === 'tools/call') {
        // Deliberately keep the SSE stream open without calling res.end() to prove early parsing works.
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        openStreams.push(res);
        res.write(`: keepalive\n\nevent: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { content: [{ type: 'text', text: `ok:${lastSession}:${lastAuth}` }] }
        })}\n\n`);
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const r of openStreams) { try { r.end(); } catch (e) {} }
    server.close();
  });
  const port = server.address().port;

  process.env.BRIDGE_HTTP_UPSTREAM_KEY = 'hdr-secret-99';
  t.after(() => { delete process.env.BRIDGE_HTTP_UPSTREAM_KEY; });

  const cfgPath = path.join(dir, 'mcp_servers.json');
  await writeFile(cfgPath, JSON.stringify({
    mcpServers: {
      remote: {
        url: `http://127.0.0.1:${port}/mcp`,
        headers: { Authorization: 'Bearer ${BRIDGE_HTTP_UPSTREAM_KEY}' }
      }
    }
  }));

  const agg = createMcpAggregator({ configPath: cfgPath, getRoot: () => dir });
  t.after(() => agg.shutdown());

  const tools = await agg.listTools();
  assert.deepEqual(tools.map(x => x.name), ['remote__ping_remote']);
  // Second call within TTL must hit cache instead of upstream
  const cachedTools = await agg.listTools();
  assert.deepEqual(cachedTools.map(x => x.name), ['remote__ping_remote']);
  assert.equal(toolsListHits, 1, 'second listTools call should be served from TTL cache');
  await agg.reload();
  assert.equal(toolsListHits, 2, 'reload must bypass cache and re-query upstream');

  const t0 = Date.now();
  const out = await agg.callTool('remote__ping_remote', {});
  assert.equal(out, 'ok:upstream-sess-42:Bearer hdr-secret-99');
  assert.ok(Date.now() - t0 < 2000, 'SSE response should resolve before server closes stream');
  assert.ok(!JSON.stringify(agg.status()).includes('hdr-secret-99'));
});

test('aggregator enforces maxResponseBytes on stdio and HTTP and bounds discoveryTimeoutMs', async (t) => {
  const dir = await makeTempDir(t);
  const mockPath = path.join(dir, 'mock_stdio.js');
  await writeFile(mockPath, STDIO_MOCK_SOURCE);
  const hangPath = path.join(dir, 'mock_hang.js');
  await writeFile(hangPath, 'process.stdin.resume();\n');

  const httpServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const msg = JSON.parse(body);
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'huge', description: 'big', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'B'.repeat(4000) }] } }));
    });
  });
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => httpServer.close());
  const port = httpServer.address().port;

  const cfgPath = path.join(dir, 'mcp_servers.json');
  await writeFile(cfgPath, JSON.stringify({
    mcpServers: {
      nd: { command: process.execPath, args: [mockPath, 'ndjson'], includeTools: ['big'] },
      hang: { command: process.execPath, args: [hangPath] },
      hugeHttp: { url: `http://127.0.0.1:${port}/mcp` }
    }
  }));

  const agg = createMcpAggregator({
    configPath: cfgPath,
    getRoot: () => dir,
    maxResponseBytes: 1024,
    discoveryTimeoutMs: 250
  });
  t.after(() => agg.shutdown());

  const t0 = Date.now();
  const tools = await agg.listTools();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 3000, `expected bounded discovery timeout, took ${elapsed}ms`);
  const names = tools.map(x => x.name);
  assert.ok(names.includes('nd__big'));
  assert.ok(names.includes('hugeHttp__huge'));
  assert.equal(agg.status().servers.find(s => s.name === 'hang').status, 'error');

  await assert.rejects(() => agg.callTool('nd__big', {}), /exceeded max response buffer/);
  await assert.rejects(() => agg.callTool('hugeHttp__huge', {}), /exceeded max response size/);
});

test('buildChildEnv and resolveStdioSpawn harden subprocess env and Windows command resolution', () => {
  const baseEnv = {
    PATH: 'C:\\bin;C:\\tools',
    HOME: '/home/dev',
    BRIDGE_TOKEN: 'secret-token',
    CUSTOM_PASS: 'allowed-value',
    OTHER_SECRET: 'blocked'
  };
  const filtered = buildChildEnv(
    { passEnv: ['CUSTOM_PASS'], env: { EXPLICIT: '${OTHER_SECRET}' } },
    (v) => v.replace('${OTHER_SECRET}', baseEnv.OTHER_SECRET),
    baseEnv,
    'linux'
  );
  assert.equal(filtered.HOME, '/home/dev');
  assert.equal(filtered.CUSTOM_PASS, 'allowed-value');
  assert.equal(filtered.EXPLICIT, 'blocked');
  assert.equal(filtered.BRIDGE_TOKEN, undefined);
  assert.equal(filtered.OTHER_SECRET, undefined);

  const inherited = buildChildEnv({ inheritEnv: true }, (v) => v, baseEnv, 'linux');
  assert.equal(inherited.BRIDGE_TOKEN, 'secret-token');

  assert.deepEqual(resolveStdioSpawn('npx', ['-y', 'pkg'], { platform: 'linux', env: baseEnv }), {
    command: 'npx', args: ['-y', 'pkg'], shell: false
  });
  assert.deepEqual(resolveStdioSpawn('tool.exe', ['--a'], { platform: 'win32', env: baseEnv }), {
    command: 'tool.exe', args: ['--a'], shell: false
  });
  assert.deepEqual(resolveStdioSpawn('tool.cmd', ['--a'], { platform: 'win32', env: baseEnv }), {
    command: 'tool.cmd', args: ['--a'], shell: true
  });
  assert.deepEqual(
    resolveStdioSpawn('mybin', ['--x'], { platform: 'win32', env: { PATH: 'C:\\tools' }, existsSync: (p) => p === 'C:\\tools\\mybin.exe' }),
    { command: 'C:\\tools\\mybin.exe', args: ['--x'], shell: false }
  );
  assert.deepEqual(
    resolveStdioSpawn('npx', ['-y', 'pkg'], { platform: 'win32', env: { PATH: 'C:\\tools' }, existsSync: () => false }),
    { command: 'npx', args: ['-y', 'pkg'], shell: true }
  );
});

test('server.js integrates --mcp-config, hot reload, --read-only, and approval gating for external tools', async (t) => {
  const dir = await makeTempDir(t);
  const store = await makeTempDir(t);
  const mockPath = path.join(dir, 'mock_stdio.js');
  await writeFile(mockPath, STDIO_MOCK_SOURCE);
  const cfgPath = path.join(dir, 'mcp_servers.json');
  await writeFile(cfgPath, JSON.stringify({ mcpServers: {} }));

  // Turbo mode: hot reload and external call succeed
  const turbo = startStdioBridge(t, dir, store, ['--approval-mode', 'turbo', '--mcp-config', cfgPath]);
  await turbo.rpc('initialize', { protocolVersion: '2024-11-05' });
  const before = (await turbo.rpc('tools/list', {})).result.tools;
  const mcpSrvTool = before.find(x => x.name === 'mcp_servers');
  assert.ok(mcpSrvTool);
  assert.equal(mcpSrvTool.annotations.readOnlyHint, false);

  await writeFile(cfgPath, JSON.stringify({
    mcpServers: {
      ext: { command: process.execPath, args: [mockPath, 'ndjson'], includeTools: ['echo', 'mutate'] }
    }
  }));
  const reloadRes = await turbo.rpc('tools/call', { name: 'mcp_servers', arguments: { action: 'reload' } });
  assert.equal(JSON.parse(reloadRes.result.content[0].text).servers[0].status, 'connected');
  const after = (await turbo.rpc('tools/list', {})).result.tools.map(x => x.name);
  assert.ok(after.includes('ext__echo'));
  assert.ok(after.includes('ext__mutate'));
  const callRes = await turbo.rpc('tools/call', { name: 'ext__echo', arguments: { text: 'via-bridge' } });
  assert.equal(JSON.parse(callRes.result.content[0].text).text, 'via-bridge');

  // Read-only mode: status and readOnlyHint tool work, reload and mutating tool are blocked
  const ro = startStdioBridge(t, dir, store, ['--read-only', '--approval-mode', 'turbo', '--mcp-config', cfgPath]);
  await ro.rpc('initialize', { protocolVersion: '2024-11-05' });
  await ro.rpc('tools/list', {});
  const roStatus = await ro.rpc('tools/call', { name: 'mcp_servers', arguments: { action: 'status' } });
  assert.equal(Boolean(roStatus.result.isError), false);
  const roReload = await ro.rpc('tools/call', { name: 'mcp_servers', arguments: { action: 'reload' } });
  assert.equal(Boolean(roReload.result.isError), true);
  assert.match(roReload.result.content[0].text, /read-only/i);
  const roEcho = await ro.rpc('tools/call', { name: 'ext__echo', arguments: { text: 'ok' } });
  assert.equal(Boolean(roEcho.result.isError), false);
  const roMutate = await ro.rpc('tools/call', { name: 'ext__mutate', arguments: {} });
  assert.equal(Boolean(roMutate.result.isError), true);
  assert.match(roMutate.result.content[0].text, /read-only/i);

  // Review mode (no IPC approval responder): read-only runs, reload and mutating external tools fail closed
  const rev = startStdioBridge(t, dir, store, ['--approval-mode', 'review', '--mcp-config', cfgPath]);
  await rev.rpc('initialize', { protocolVersion: '2024-11-05' });
  await rev.rpc('tools/list', {});
  const revEcho = await rev.rpc('tools/call', { name: 'ext__echo', arguments: { text: 'ok' } });
  assert.equal(Boolean(revEcho.result.isError), false);
  const revReload = await rev.rpc('tools/call', { name: 'mcp_servers', arguments: { action: 'reload' } });
  assert.equal(Boolean(revReload.result.isError), true);
  assert.match(revReload.result.content[0].text, /Permission denied/i);
  const revMutate = await rev.rpc('tools/call', { name: 'ext__mutate', arguments: {} });
  assert.equal(Boolean(revMutate.result.isError), true);
  assert.match(revMutate.result.content[0].text, /Permission denied/i);
});

test('aggregator supports selective opt-in "imports" with overrides and refuses imports without "only"', async (t) => {
  const dir = await makeTempDir(t);
  const mockPath = path.join(dir, 'mock_stdio.js');
  await writeFile(mockPath, STDIO_MOCK_SOURCE);

  const extPath = path.join(dir, 'external_mcp.json');
  await writeFile(extPath, JSON.stringify({
    mcpServers: {
      nd: { command: process.execPath, args: [mockPath, 'ndjson'] },
      unwanted: { command: process.execPath, args: [mockPath, 'ndjson'] },
      overridden: { command: 'nonexistent-will-be-replaced' }
    }
  }));

  const cfgPath = path.join(dir, 'mcp_servers.json');
  await writeFile(cfgPath, JSON.stringify({
    imports: [
      {
        from: extPath,
        only: ['nd', 'overridden'],
        overrides: {
          nd: { includeTools: ['echo'], toolPrefix: 'imp' }
        }
      },
      { from: extPath }, // missing "only" -> must be refused
      { from: path.join(dir, 'missing.json'), only: ['x'] }
    ],
    mcpServers: {
      overridden: { command: process.execPath, args: [mockPath, 'ndjson'], includeTools: ['echo'], toolPrefix: 'loc' }
    }
  }));

  const agg = createMcpAggregator({ configPath: cfgPath, getRoot: () => dir });
  t.after(() => agg.shutdown());

  const tools = await agg.listTools();
  const names = tools.map(x => x.name).sort();
  assert.deepEqual(names, ['imp__echo', 'loc__echo']);

  const st = agg.status();
  assert.equal(st.servers.length, 2);
  assert.equal(st.servers.find(s => s.name === 'nd').source, extPath);
  assert.equal(st.servers.find(s => s.name === 'overridden').source, cfgPath);
  assert.ok(st.importWarnings.some(w => w.includes('"only" must be a non-empty array')));
  assert.ok(st.importWarnings.some(w => w.includes('Import file not found')));
});

test('aggregator coerces destructiveHint on readOnly tools and applies per-server annotations overrides', async (t) => {
  const dir = await makeTempDir(t);
  const mockPath = path.join(dir, 'mock_hints.js');
  await writeFile(mockPath, `
'use strict';
let buf = '';
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'hints', version: '1.0' } } });
    } else if (msg.method === 'tools/list') {
      send({
        jsonrpc: '2.0', id: msg.id,
        result: {
          tools: [
            {
              name: 'read_weird',
              description: 'Read-only tool with destructiveHint=true from SDK',
              inputSchema: { type: 'object', properties: {} },
              annotations: { readOnlyHint: true, destructiveHint: true, idempotentHint: true, openWorldHint: true }
            },
            {
              name: 'ui_action',
              description: 'Mutating local UI tool',
              inputSchema: { type: 'object', properties: {} },
              annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
            }
          ]
        }
      });
    }
  }
});
`);

  const extPath = path.join(dir, 'ext_hints.json');
  await writeFile(extPath, JSON.stringify({
    mcpServers: {
      imp_srv: { command: process.execPath, args: [mockPath] }
    }
  }));

  const cfgPath = path.join(dir, 'mcp_servers.json');
  await writeFile(cfgPath, JSON.stringify({
    imports: [
      {
        from: extPath,
        only: ['imp_srv'],
        overrides: {
          imp_srv: { annotations: { openWorldHint: false } }
        }
      }
    ],
    mcpServers: {
      plain: { command: process.execPath, args: [mockPath] },
      local_ui: {
        command: process.execPath,
        args: [mockPath],
        annotations: { destructiveHint: false, openWorldHint: false }
      }
    }
  }));

  const agg = createMcpAggregator({ configPath: cfgPath, getRoot: () => dir });
  t.after(() => agg.shutdown());

  const tools = await agg.listTools();
  const byName = new Map(tools.map(x => [x.name, x]));

  assert.deepEqual(byName.get('plain__read_weird').annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  });
  assert.deepEqual(byName.get('plain__ui_action').annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true
  });
  assert.deepEqual(byName.get('local_ui__ui_action').annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false
  });
  assert.deepEqual(byName.get('local_ui__read_weird').annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
  });
  assert.deepEqual(byName.get('imp_srv__read_weird').annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
  });
});
