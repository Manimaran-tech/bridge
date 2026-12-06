'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  DEFAULT_PORT,
  FALLBACK_PORT_COUNT,
  parsePortValue,
  parseCliArgs,
  formatCliHelp,
  choosePort
} = require('./cli-port');

const BRIDGE_PATH = path.join(__dirname, 'bridge.js');

test('parsePortValue accepts valid ports and rejects invalid inputs', () => {
  assert.equal(parsePortValue('1'), 1);
  assert.equal(parsePortValue('3000'), 3000);
  assert.equal(parsePortValue(' 4545 '), 4545);
  assert.equal(parsePortValue('65535'), 65535);

  for (const bad of ['', '0', '-1', '65536', '3000.5', '3000abc', 'abc', null, undefined]) {
    assert.throws(() => parsePortValue(bad, '--port'), /Invalid port for --port/);
  }
});

test('parseCliArgs handles --port, -p, BRIDGE_PORT, and positional arguments', () => {
  const defaultRes = parseCliArgs([], {});
  assert.equal(defaultRes.port, DEFAULT_PORT);
  assert.equal(defaultRes.explicitPort, false);
  assert.equal(defaultRes.subcommand, '');
  assert.equal(defaultRes.projectArg, null);

  const spaceFlag = parseCliArgs(['--port', '4545', '.'], {});
  assert.equal(spaceFlag.port, 4545);
  assert.equal(spaceFlag.explicitPort, true);
  assert.equal(spaceFlag.projectArg, '.');
  assert.equal(spaceFlag.subcommand, '.');

  const shortFlagAfter = parseCliArgs(['/tmp/my-proj', '-p', '8081', '--fast'], {});
  assert.equal(shortFlagAfter.port, 8081);
  assert.equal(shortFlagAfter.explicitPort, true);
  assert.equal(shortFlagAfter.projectArg, '/tmp/my-proj');
  assert.equal(shortFlagAfter.skipAnimation, true);

  const equalsFlags = parseCliArgs(['--port=4999', '--mode=turbo', 'setup'], {});
  assert.equal(equalsFlags.port, 4999);
  assert.equal(equalsFlags.explicitPort, true);
  assert.equal(equalsFlags.mode, 'turbo');
  assert.equal(equalsFlags.subcommand, 'setup');
  assert.equal(equalsFlags.projectArg, null);

  const shortEquals = parseCliArgs(['-p=5123'], {});
  assert.equal(shortEquals.port, 5123);
  assert.equal(shortEquals.explicitPort, true);

  const fromEnv = parseCliArgs(['.'], { BRIDGE_PORT: '4100' });
  assert.equal(fromEnv.port, 4100);
  assert.equal(fromEnv.explicitPort, true);
  assert.equal(fromEnv.projectArg, '.');

  const cliOverridesEnv = parseCliArgs(['--port', '4200'], { BRIDGE_PORT: '4100' });
  assert.equal(cliOverridesEnv.port, 4200);
  assert.equal(cliOverridesEnv.explicitPort, true);

  const helpRes = parseCliArgs(['--help'], {});
  assert.equal(helpRes.showHelp, true);
  assert.equal(parseCliArgs(['-h'], {}).showHelp, true);

  assert.throws(() => parseCliArgs(['--port'], {}), /Missing value for --port/);
  assert.throws(() => parseCliArgs(['-p='], {}), /Missing value for -p/);
  assert.throws(() => parseCliArgs(['--port', '--fast'], {}), /Invalid port for --port/);
  assert.throws(() => parseCliArgs([], { BRIDGE_PORT: '99999' }), /Invalid port for BRIDGE_PORT/);
});

test('formatCliHelp documents --port, -p, BRIDGE_PORT, and --help', () => {
  const help = formatCliHelp('1.2.1');
  assert.match(help, /Bridge v1\.2\.1/);
  assert.match(help, /-p, --port <port>/);
  assert.match(help, /BRIDGE_PORT/);
  assert.match(help, /-h, --help/);
});

test('choosePort preserves default 3000 and 3001-3020 fallback for quick tunnels', async () => {
  const freeDefault = await choosePort({
    basePort: 3000,
    explicitPort: false,
    useNamedTunnel: false,
    isPortFree: async (p) => p === 3000,
    freePort: () => ({ free: false, otherBridge: null }),
    sleep: async () => {}
  });
  assert.deepEqual(freeDefault, { port: 3000, reason: 'ok', otherBridge: null, checkedPort: 3000 });

  const fallback = await choosePort({
    basePort: 3000,
    explicitPort: false,
    useNamedTunnel: false,
    isPortFree: async (p) => p === 3002,
    freePort: () => ({ free: false, otherBridge: null }),
    sleep: async () => {}
  });
  assert.deepEqual(fallback, { port: 3002, reason: 'ok', otherBridge: null, checkedPort: 3000 });

  const exhausted = await choosePort({
    basePort: 3000,
    explicitPort: false,
    useNamedTunnel: false,
    isPortFree: async () => false,
    freePort: () => ({ free: false, otherBridge: null }),
    sleep: async () => {}
  });
  assert.equal(exhausted.port, null);
  assert.equal(exhausted.reason, 'exhausted');
  assert.equal(exhausted.checkedPort, 3000);
});

test('choosePort cleans up stale Bridge servers and fails strictly when explicit port is busy', async () => {
  let checks = 0;
  const staleCleared = await choosePort({
    basePort: 4545,
    explicitPort: true,
    useNamedTunnel: false,
    isPortFree: async (p) => {
      assert.equal(p, 4545);
      checks++;
      return checks >= 3;
    },
    freePort: (p) => {
      assert.equal(p, 4545);
      return { free: true, otherBridge: null };
    },
    sleep: async () => {}
  });
  assert.deepEqual(staleCleared, { port: 4545, reason: 'ok', otherBridge: null, checkedPort: 4545 });

  const checkedPorts = [];
  const busyApp = await choosePort({
    basePort: 4545,
    explicitPort: true,
    useNamedTunnel: false,
    isPortFree: async (p) => {
      checkedPorts.push(p);
      return p === 4546; // would succeed if fallback ran, but explicitPort must fail strictly
    },
    freePort: () => ({ free: false, otherBridge: null }),
    sleep: async () => {}
  });
  assert.deepEqual(checkedPorts, [4545]);
  assert.deepEqual(busyApp, { port: null, reason: 'busy', otherBridge: null, checkedPort: 4545 });

  const liveBridge = await choosePort({
    basePort: 4545,
    explicitPort: true,
    useNamedTunnel: false,
    isPortFree: async () => false,
    freePort: () => ({ free: false, otherBridge: 9876 }),
    sleep: async () => {}
  });
  assert.deepEqual(liveBridge, { port: null, reason: 'other-bridge', otherBridge: 9876, checkedPort: 4545 });
  assert.equal(FALLBACK_PORT_COUNT, 20);
});

test('bridge.js CLI handles --help and invalid --port cleanly without entering TUI', () => {
  const helpRun = spawnSync(process.execPath, [BRIDGE_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /-p, --port <port>/);
  assert.doesNotMatch(helpRun.stdout, /\x1b\[\?1049h/);

  const shortHelpRun = spawnSync(process.execPath, [BRIDGE_PATH, '-h'], { encoding: 'utf8' });
  assert.equal(shortHelpRun.status, 0);
  assert.match(shortHelpRun.stdout, /Usage:/);

  const badPort = spawnSync(process.execPath, [BRIDGE_PATH, '--port', 'notaport'], { encoding: 'utf8' });
  assert.equal(badPort.status, 1);
  assert.match(badPort.stderr, /INVALID PORT/);
  assert.doesNotMatch(badPort.stdout, /\x1b\[\?1049h/);

  const outOfRange = spawnSync(process.execPath, [BRIDGE_PATH, '--port=70000'], { encoding: 'utf8' });
  assert.equal(outOfRange.status, 1);
  assert.match(outOfRange.stderr, /1 and 65535/);
});

test('bridge.js fails strictly with PORT BUSY when explicit --port is occupied', async (t) => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const busyPort = server.address().port;
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cli-home-'));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));

  const run = spawnSync(process.execPath, [BRIDGE_PATH, __dirname, '--port', String(busyPort), '--fast'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome }
  });

  assert.equal(run.status, 1);
  assert.match(run.stderr, new RegExp(`PORT BUSY.*Port ${busyPort}`));
});
