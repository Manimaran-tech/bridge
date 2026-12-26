'use strict';

const DEFAULT_PORT = 3000;
const FALLBACK_PORT_COUNT = 20;
const MAX_PORT = 65535;

/**
 * Validate and parse a TCP port string/number in the range 1..65535.
 */
function parsePortValue(raw, sourceLabel = '--port') {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid port for ${sourceLabel}: "${raw ?? ''}". Expected an integer between 1 and 65535.`);
  }
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port for ${sourceLabel}: "${raw ?? ''}". Expected an integer between 1 and 65535.`);
  }
  return port;
}

/**
 * Parse Bridge CLI arguments and environment variables without side effects.
 */
function parseCliArgs(argv = [], env = process.env) {
  let cliPortRaw = null;
  let cliPortSource = '--port';
  let mode = '';
  let skipAnimation = false;
  let isLaunchFromBat = false;
  let showHelp = false;
  let leanTools = env && String(env.BRIDGE_LEAN_TOOLS || '').trim() === '1';
  let endOfFlags = false;
  const positionalArgs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);

    if (endOfFlags) {
      positionalArgs.push(arg);
      continue;
    }

    if (arg === '--') {
      endOfFlags = true;
      continue;
    }

    if (arg === '--help' || arg === '-h') {
      showHelp = true;
    } else if (arg === '--launch') {
      isLaunchFromBat = true;
    } else if (arg === '--no-animation' || arg === '--fast') {
      skipAnimation = true;
    } else if (arg === '--lean-tools') {
      leanTools = true;
    } else if (arg === '--port' || arg === '-p') {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}. Expected an integer between 1 and 65535.`);
      }
      cliPortRaw = argv[++i];
      cliPortSource = arg;
    } else if (arg.startsWith('--port=') || arg.startsWith('-p=')) {
      const eqIdx = arg.indexOf('=');
      cliPortSource = arg.slice(0, eqIdx);
      cliPortRaw = arg.slice(eqIdx + 1);
      if (!cliPortRaw) {
        throw new Error(`Missing value for ${cliPortSource}. Expected an integer between 1 and 65535.`);
      }
    } else if (/^-p\d+$/.test(arg)) {
      cliPortSource = '-p';
      cliPortRaw = arg.slice(2);
    } else if (arg === '--mode') {
      if (i + 1 < argv.length) {
        mode = String(argv[++i]);
      }
    } else if (arg.startsWith('--mode=')) {
      mode = arg.slice('--mode='.length);
    } else if (arg === '--tunnel-health-interval') {
      if (i + 1 < argv.length) {
        i++;
      }
    } else if (arg === '--no-tunnel-health-check' || arg.startsWith('--tunnel-health-interval=')) {
      // Handled by parseTunnelCliOptions in tunnel-manager.js.
    } else if (arg.startsWith('-')) {
      // Ignore unrecognized flags without consuming positional arguments.
    } else {
      positionalArgs.push(arg);
    }
  }

  let port = DEFAULT_PORT;
  let explicitPort = false;
  if (!showHelp) {
    if (cliPortRaw !== null) {
      port = parsePortValue(cliPortRaw, cliPortSource);
      explicitPort = true;
    } else if (env && env.BRIDGE_PORT !== undefined && String(env.BRIDGE_PORT).trim() !== '') {
      port = parsePortValue(env.BRIDGE_PORT, 'BRIDGE_PORT');
      explicitPort = true;
    }
  }

  const subcommand = positionalArgs[0] ? positionalArgs[0].toLowerCase() : '';
  const projectArg = positionalArgs[0] && subcommand !== 'setup' && subcommand !== 'rotate-token'
    ? positionalArgs[0]
    : null;

  return {
    port,
    explicitPort,
    mode,
    skipAnimation,
    isLaunchFromBat,
    showHelp,
    leanTools,
    positionalArgs,
    subcommand,
    projectArg
  };
}

/**
 * Format CLI usage text for `--help` / `-h`.
 */
function formatCliHelp(version = '') {
  const header = version ? `Bridge v${version}` : 'Bridge';
  return [
    `${header} — Universal Local-to-Web AI Coding Harness`,
    '',
    'Usage:',
    '  bridge [folder] [options]',
    '  bridge setup [--port <port>]',
    '  bridge rotate-token',
    '',
    'Options:',
    '  -p, --port <port>                 Local MCP HTTP port (1-65535, default: 3000; fails if busy)',
    '      --mode=<mode>                 Approval mode: turbo, review, default, auto',
    '      --lean-tools                  Hide duplicate legacy tool aliases to reduce schema overhead',
    '      --fast                        Skip startup crossing animation (alias: --no-animation)',
    '      --tunnel-health-interval <s>  Quick-tunnel probe interval in seconds (default: 30; 0 disables)',
    '      --no-tunnel-health-check      Disable periodic quick-tunnel health probing',
    '  -h, --help                        Show this help message and exit',
    '',
    'Environment:',
    '  BRIDGE_PORT                       Default local MCP port (overridden by --port / -p)',
    '  BRIDGE_TOKEN                      Custom Bearer authentication token',
    '  BRIDGE_HOST                       Bind host for local MCP server (default: 127.0.0.1)',
    '  BRIDGE_LEAN_TOOLS                 Set to 1 to hide duplicate legacy tool aliases',
    '  BRIDGE_TUNNEL_HEALTH_INTERVAL_MS  Quick-tunnel health probe interval in ms (0 disables)',
    ''
  ].join('\n');
}

/**
 * Resolve listen and local-client connect hosts from BRIDGE_HOST without altering defaults.
 */
function resolveBridgeHosts(env = process.env) {
  const configured = env && typeof env.BRIDGE_HOST === 'string' ? env.BRIDGE_HOST.trim() : '';
  const listenHost = configured || '127.0.0.1';
  const connectHost = listenHost === '0.0.0.0'
    ? '127.0.0.1'
    : listenHost === '::'
      ? '::1'
      : listenHost;
  return {
    configured,
    listenHost,
    connectHost
  };
}

/**
 * Format host:port, wrapping IPv6 addresses in brackets.
 */
function formatHostPort(host, port) {
  const value = String(host || '127.0.0.1').trim() || '127.0.0.1';
  const formattedHost = value.includes(':') && !value.startsWith('[') ? `[${value}]` : value;
  return `${formattedHost}:${port}`;
}

/**
 * Choose a listening port for Bridge.
 * Explicit ports (via --port / -p / BRIDGE_PORT) and named tunnels are strict and fail if busy;
 * default quick-tunnel runs fall back across basePort+1..basePort+20 when basePort is busy.
 */
async function choosePort({
  basePort = DEFAULT_PORT,
  explicitPort = false,
  useNamedTunnel = false,
  isPortFree,
  freePort,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
  if (await isPortFree(basePort)) {
    return { port: basePort, reason: 'ok', otherBridge: null, checkedPort: basePort };
  }

  const result = freePort(basePort) || { free: false, otherBridge: null };
  if (result.free) {
    // A stale Bridge server was stopped: give the OS a moment to release the port.
    for (let i = 0; i < 20 && !(await isPortFree(basePort)); i++) {
      await sleep(100);
    }
    return { port: basePort, reason: 'ok', otherBridge: null, checkedPort: basePort };
  }

  if (explicitPort || useNamedTunnel) {
    return {
      port: null,
      reason: result.otherBridge ? 'other-bridge' : 'busy',
      otherBridge: result.otherBridge || null,
      checkedPort: basePort
    };
  }

  const maxFallbackPort = Math.min(MAX_PORT, basePort + FALLBACK_PORT_COUNT);
  for (let p = basePort + 1; p <= maxFallbackPort; p++) {
    if (await isPortFree(p)) {
      return { port: p, reason: 'ok', otherBridge: null, checkedPort: basePort };
    }
  }

  return {
    port: null,
    reason: 'exhausted',
    otherBridge: result.otherBridge || null,
    checkedPort: basePort
  };
}

module.exports = {
  DEFAULT_PORT,
  FALLBACK_PORT_COUNT,
  parsePortValue,
  parseCliArgs,
  formatCliHelp,
  resolveBridgeHosts,
  formatHostPort,
  choosePort
};
