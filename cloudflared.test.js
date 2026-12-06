'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { execFileSync } = require('node:child_process');
const {
  ensureCloudflaredBinary,
  getCloudflaredReleaseSpec,
  installCloudflaredBinary,
  extractTgz,
  downloadBinaryWithRedirects,
  isValidExecutable
} = require('./cloudflared');

const downloadBase = 'https://github.com/cloudflare/cloudflared/releases/latest/download';

function createTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFileWithMode(filePath, contents, mode) {
  fs.writeFileSync(filePath, contents);
  if (process.platform !== 'win32' && mode !== undefined) {
    fs.chmodSync(filePath, mode);
  }
}

function stubEnvPath(t, nextPath) {
  const previousPath = process.env.PATH;
  t.after(() => {
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
  });
  process.env.PATH = nextPath;
}

function createMockGet(handler) {
  const requests = [];
  function get(url, optionsOrCallback, maybeCallback) {
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
    const request = new EventEmitter();
    request.destroyed = false;
    request.timeoutCalls = [];
    request.setTimeout = (ms, onTimeout) => {
      request.timeoutCalls.push({ ms, onTimeout });
      request.timeoutCallback = onTimeout;
      return request;
    };
    request.destroy = error => {
      if (request.destroyed) return request;
      request.destroyed = true;
      if (error) {
        queueMicrotask(() => request.emit('error', error));
      }
      return request;
    };
    request.abort = () => request.destroy();

    const urlString = url instanceof URL ? url.toString() : String(url);
    requests.push({ url: urlString, request });
    queueMicrotask(() => handler({ url: urlString, request, callback, callIndex: requests.length - 1 }));
    return request;
  }
  return { get, requests };
}

function sendMockResponse(callback, { statusCode = 200, headers = {}, body = '', complete = true } = {}) {
  const response = new PassThrough();
  response.statusCode = statusCode;
  response.headers = headers;
  response.complete = complete;
  callback(response);
  if (body) {
    response.write(body);
  }
  response.end();
  return response;
}

test('release specs map supported platform architectures to current assets and formats', () => {
  assert.deepEqual(getCloudflaredReleaseSpec('darwin', 'arm64'), {
    assetName: 'cloudflared-darwin-arm64.tgz',
    format: 'tgz',
    executableName: 'cloudflared',
    downloadUrl: `${downloadBase}/cloudflared-darwin-arm64.tgz`
  });
  assert.deepEqual(getCloudflaredReleaseSpec('darwin', 'x64'), {
    assetName: 'cloudflared-darwin-amd64.tgz',
    format: 'tgz',
    executableName: 'cloudflared',
    downloadUrl: `${downloadBase}/cloudflared-darwin-amd64.tgz`
  });
  assert.equal(getCloudflaredReleaseSpec('linux', 'arm64').assetName, 'cloudflared-linux-arm64');
  assert.equal(getCloudflaredReleaseSpec('linux', 'x64').assetName, 'cloudflared-linux-amd64');
  assert.equal(getCloudflaredReleaseSpec('linux', 'x64').format, 'binary');
  assert.equal(getCloudflaredReleaseSpec('win32', 'x64').assetName, 'cloudflared-windows-amd64.exe');
  assert.equal(getCloudflaredReleaseSpec('win32', 'x64').executableName, 'cloudflared.exe');
  assert.equal(getCloudflaredReleaseSpec('darwin', 'ia32'), null);
  assert.equal(getCloudflaredReleaseSpec('freebsd', 'x64'), null);
});

test('ensureCloudflaredBinary returns a binary beside the supplied script directory', async t => {
  const root = createTempDir(t, 'bridge-cloudflared-local-');
  const executableName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const localPath = path.join(root, executableName);
  writeFileWithMode(localPath, 'fixture', 0o755);

  assert.equal(await ensureCloudflaredBinary({ scriptDir: root }), localPath);
});

test('raw binary install stages the download, sets executable mode, and cleans staging files', async t => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cloudflared-raw-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const releaseSpec = getCloudflaredReleaseSpec('linux', 'x64');
  let requestedUrl;

  const installedPath = await installCloudflaredBinary({
    releaseSpec,
    cacheDir,
    platform: 'linux',
    download: async (url, destination) => {
      requestedUrl = url;
      fs.writeFileSync(destination, 'raw binary fixture');
    }
  });

  assert.equal(requestedUrl, releaseSpec.downloadUrl);
  assert.equal(fs.readFileSync(installedPath, 'utf8'), 'raw binary fixture');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(installedPath).mode & 0o777, 0o755);
  }
  assert.deepEqual(fs.readdirSync(cacheDir), ['cloudflared']);
});

test('tgz install extracts the executable before publishing it to the cache', async t => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cloudflared-tgz-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const releaseSpec = getCloudflaredReleaseSpec('darwin', 'arm64');
  let extractionArgs;

  const installedPath = await installCloudflaredBinary({
    releaseSpec,
    cacheDir,
    platform: 'darwin',
    download: async (url, destination) => fs.writeFileSync(destination, 'compressed archive fixture'),
    extractArchive: async (archivePath, destinationDir, executableName) => {
      extractionArgs = { archivePath, destinationDir, executableName };
      assert.equal(fs.readFileSync(archivePath, 'utf8'), 'compressed archive fixture');
      fs.writeFileSync(path.join(destinationDir, executableName), 'extracted executable fixture');
    }
  });

  assert.equal(extractionArgs.executableName, 'cloudflared');
  assert.equal(path.basename(extractionArgs.archivePath), releaseSpec.assetName);
  assert.equal(fs.readFileSync(installedPath, 'utf8'), 'extracted executable fixture');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(installedPath).mode & 0o777, 0o755);
  }
  assert.deepEqual(fs.readdirSync(cacheDir), ['cloudflared']);
});

test('tgz extraction selects only the root executable member', { skip: process.platform === 'win32' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cloudflared-extract-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'source');
  const outputDir = path.join(root, 'output');
  const archivePath = path.join(root, 'fixture.tgz');
  fs.mkdirSync(sourceDir);
  fs.mkdirSync(outputDir);
  fs.writeFileSync(path.join(sourceDir, 'cloudflared'), 'expected executable');
  fs.writeFileSync(path.join(sourceDir, 'unrelated.txt'), 'not extracted');
  execFileSync('tar', ['-czf', archivePath, '-C', sourceDir, 'cloudflared', 'unrelated.txt']);

  extractTgz(archivePath, outputDir, 'cloudflared');

  assert.equal(fs.readFileSync(path.join(outputDir, 'cloudflared'), 'utf8'), 'expected executable');
  assert.deepEqual(fs.readdirSync(outputDir), ['cloudflared']);
});

test('tgz extraction rejects a symlink in place of the executable', { skip: process.platform === 'win32' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cloudflared-symlink-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'source');
  const outputDir = path.join(root, 'output');
  const archivePath = path.join(root, 'symlink.tgz');
  fs.mkdirSync(sourceDir);
  fs.mkdirSync(outputDir);
  fs.writeFileSync(path.join(sourceDir, 'target'), 'outside target');
  fs.symlinkSync('target', path.join(sourceDir, 'cloudflared'));
  execFileSync('tar', ['-czf', archivePath, '-C', sourceDir, 'cloudflared']);

  assert.throws(() => extractTgz(archivePath, outputDir, 'cloudflared'), /not a regular file/);
  assert.equal(fs.lstatSync(path.join(outputDir, 'cloudflared')).isSymbolicLink(), true);
});

test('failed downloads remove partial staging data and leave no installed binary', async t => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cloudflared-fail-download-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const releaseSpec = getCloudflaredReleaseSpec('linux', 'x64');

  await assert.rejects(
    installCloudflaredBinary({
      releaseSpec,
      cacheDir,
      download: async (_url, destination) => {
        fs.writeFileSync(destination, 'partial');
        throw new Error('HTTP 404');
      }
    }),
    /HTTP 404/
  );
  assert.deepEqual(fs.readdirSync(cacheDir), []);
});

test('archive extraction failures clean up both archive and staging directory', async t => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cloudflared-fail-extract-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

  await assert.rejects(
    installCloudflaredBinary({
      releaseSpec: getCloudflaredReleaseSpec('darwin', 'x64'),
      cacheDir,
      download: async (_url, destination) => fs.writeFileSync(destination, 'malformed archive'),
      extractArchive: async () => { throw new Error('invalid archive'); }
    }),
    /invalid archive/
  );
  assert.deepEqual(fs.readdirSync(cacheDir), []);
});

test('missing executable after extraction fails without publishing an archive as the binary', async t => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cloudflared-missing-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

  await assert.rejects(
    installCloudflaredBinary({
      releaseSpec: getCloudflaredReleaseSpec('darwin', 'arm64'),
      cacheDir,
      download: async (_url, destination) => fs.writeFileSync(destination, 'archive'),
      extractArchive: async () => {}
    }),
    /did not produce cloudflared/
  );
  assert.deepEqual(fs.readdirSync(cacheDir), []);
});

test('downloadBinaryWithRedirects rejects invalid and non-https URLs', async t => {
  const root = createTempDir(t, 'bridge-cloudflared-url-');
  const { get, requests } = createMockGet(({ callback }) => {
    sendMockResponse(callback, { statusCode: 200, body: 'unexpected' });
  });

  await assert.rejects(
    downloadBinaryWithRedirects('not a valid url', path.join(root, 'a'), { get }),
    /Invalid|URL/i
  );
  await assert.rejects(
    downloadBinaryWithRedirects('http://example.com/cloudflared', path.join(root, 'b'), { get }),
    /https|protocol/i
  );
  await assert.rejects(
    downloadBinaryWithRedirects('file:///tmp/cloudflared', path.join(root, 'c'), { get }),
    /https|protocol/i
  );
  assert.equal(requests.length, 0);

  const downgrade = createMockGet(({ callback }) => {
    sendMockResponse(callback, {
      statusCode: 302,
      headers: { location: 'http://example.com/downgrade' }
    });
  });
  await assert.rejects(
    downloadBinaryWithRedirects('https://example.com/start', path.join(root, 'd'), { get: downgrade.get }),
    /https|protocol/i
  );
  assert.equal(downgrade.requests.length, 1);
});

test('downloadBinaryWithRedirects follows 3xx and relative Location headers up to 10 redirects', async t => {
  const root = createTempDir(t, 'bridge-cloudflared-redirect-');
  const destPath = path.join(root, 'cloudflared');

  const { get, requests } = createMockGet(({ callIndex, callback }) => {
    if (callIndex === 0) {
      sendMockResponse(callback, { statusCode: 301, headers: { location: '/releases/v1/asset' } });
    } else if (callIndex === 1) {
      sendMockResponse(callback, { statusCode: 302, headers: { location: 'nested/bin' } });
    } else if (callIndex === 2) {
      sendMockResponse(callback, { statusCode: 307, headers: { location: 'https://cdn.example.net/final' } });
    } else {
      sendMockResponse(callback, { statusCode: 200, body: 'redirected binary' });
    }
  });

  const result = await downloadBinaryWithRedirects('https://example.com/start', destPath, { get });
  assert.equal(result, destPath);
  assert.equal(fs.readFileSync(destPath, 'utf8'), 'redirected binary');
  assert.deepEqual(
    requests.map(entry => entry.url),
    [
      'https://example.com/start',
      'https://example.com/releases/v1/asset',
      'https://example.com/releases/v1/nested/bin',
      'https://cdn.example.net/final'
    ]
  );

  const tenHopPath = path.join(root, 'cloudflared-10');
  const tenHops = createMockGet(({ callIndex, callback }) => {
    if (callIndex < 10) {
      sendMockResponse(callback, { statusCode: 302, headers: { location: `/hop-${callIndex + 1}` } });
    } else {
      sendMockResponse(callback, { statusCode: 200, body: 'ten hops ok' });
    }
  });
  await downloadBinaryWithRedirects('https://example.com/hop-0', tenHopPath, { get: tenHops.get });
  assert.equal(tenHops.requests.length, 11);
  assert.equal(fs.readFileSync(tenHopPath, 'utf8'), 'ten hops ok');
});

test('downloadBinaryWithRedirects rejects cleanly on malformed Location headers', async t => {
  const root = createTempDir(t, 'bridge-cloudflared-bad-location-');
  const { get } = createMockGet(({ callback }) => {
    sendMockResponse(callback, { statusCode: 302, headers: { location: 'http://[invalid' } });
  });

  await assert.rejects(
    downloadBinaryWithRedirects('https://example.com/start', path.join(root, 'bin'), { get }),
    Error
  );
});

test('downloadBinaryWithRedirects rejects on >10 redirects and non-200 status codes', async t => {
  const root = createTempDir(t, 'bridge-cloudflared-redirect-limit-');
  const tooMany = createMockGet(({ callIndex, callback }) => {
    sendMockResponse(callback, { statusCode: 302, headers: { location: `/hop-${callIndex + 1}` } });
  });

  await assert.rejects(
    downloadBinaryWithRedirects('https://example.com/hop-0', path.join(root, 'limit'), { get: tooMany.get }),
    /redirect/i
  );
  assert.equal(tooMany.requests.length, 11);

  for (const statusCode of [404, 500, 302]) {
    const nonOk = createMockGet(({ callback }) => {
      sendMockResponse(callback, { statusCode, headers: {} });
    });
    await assert.rejects(
      downloadBinaryWithRedirects('https://example.com/bin', path.join(root, `http-${statusCode}`), { get: nonOk.get }),
      new RegExp(`${statusCode}`)
    );
  }
});

test('downloadBinaryWithRedirects rejects truncated responses without leaving an open file stream', async t => {
  const root = createTempDir(t, 'bridge-cloudflared-truncated-');
  const destPath = path.join(root, 'truncated');
  const originalCreateWriteStream = fs.createWriteStream;
  let capturedStream;

  t.mock.method(fs, 'createWriteStream', (...args) => {
    capturedStream = originalCreateWriteStream.apply(fs, args);
    return capturedStream;
  });

  const { get } = createMockGet(({ callback }) => {
    sendMockResponse(callback, { statusCode: 200, body: 'partial payload', complete: false });
  });

  await assert.rejects(
    downloadBinaryWithRedirects('https://example.com/bin', destPath, { get }),
    Error
  );

  assert.ok(capturedStream, 'expected download to open a file write stream');
  if (!capturedStream.closed) {
    await Promise.race([
      once(capturedStream, 'close'),
      new Promise(resolve => setTimeout(resolve, 100))
    ]);
  }
  assert.equal(capturedStream.closed || capturedStream.destroyed, true);
});

test('downloadBinaryWithRedirects rejects when request times out via timeoutMs', async t => {
  const root = createTempDir(t, 'bridge-cloudflared-timeout-');
  const { get, requests } = createMockGet(({ request }) => {
    assert.equal(request.timeoutCalls.length, 1);
    assert.equal(request.timeoutCalls[0].ms, 250);
    request.timeoutCallback();
  });

  await assert.rejects(
    downloadBinaryWithRedirects('https://example.com/slow', path.join(root, 'slow'), {
      get,
      timeoutMs: 250
    }),
    /time/i
  );
  assert.equal(requests[0].request.destroyed, true);
});

test('extractTgz throws an Error with stderr detail on corrupt archives without writing to process.stderr', { skip: process.platform === 'win32' }, t => {
  const root = createTempDir(t, 'bridge-cloudflared-corrupt-');
  const archivePath = path.join(root, 'corrupt.tgz');
  const outputDir = path.join(root, 'out');
  fs.mkdirSync(outputDir);
  fs.writeFileSync(archivePath, 'not a valid gzip tar archive');

  const stderrWrites = [];
  t.mock.method(process.stderr, 'write', chunk => {
    stderrWrites.push(String(chunk));
    return true;
  });

  assert.throws(
    () => extractTgz(archivePath, outputDir, 'cloudflared'),
    error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /tar|gzip|format|archive|unrecognized|error/i);
      return true;
    }
  );
  assert.equal(stderrWrites.length, 0);
});

test('ensureCloudflaredBinary skips empty or non-executable local files and falls back to install', async t => {
  const root = createTempDir(t, 'bridge-cloudflared-invalid-local-');
  const scriptDir = path.join(root, 'script');
  const cacheDir = path.join(root, 'cache');
  const emptyPathDir = path.join(root, 'empty-path');
  fs.mkdirSync(scriptDir);
  fs.mkdirSync(cacheDir);
  fs.mkdirSync(emptyPathDir);
  stubEnvPath(t, emptyPathDir);

  const executableName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const localPath = path.join(scriptDir, executableName);
  const installedPath = path.join(cacheDir, executableName);

  writeFileWithMode(localPath, '', 0o755);
  let installCalls = 0;
  const install = async () => {
    installCalls += 1;
    writeFileWithMode(installedPath, 'installed', 0o755);
    return installedPath;
  };

  assert.equal(
    await ensureCloudflaredBinary({ scriptDir, cacheDir, onStatus: () => {}, install }),
    installedPath
  );
  assert.equal(installCalls, 1);

  if (process.platform !== 'win32') {
    fs.rmSync(installedPath, { force: true });
    writeFileWithMode(localPath, 'non-executable', 0o644);
    assert.equal(
      await ensureCloudflaredBinary({ scriptDir, cacheDir, onStatus: () => {}, install }),
      installedPath
    );
    assert.equal(installCalls, 2);
  }
});

test('ensureCloudflaredBinary validates cached executables and falls back to install when invalid', async t => {
  const root = createTempDir(t, 'bridge-cloudflared-cache-validation-');
  const scriptDir = path.join(root, 'script');
  const cacheDir = path.join(root, 'cache');
  const emptyPathDir = path.join(root, 'empty-path');
  fs.mkdirSync(scriptDir);
  fs.mkdirSync(cacheDir);
  fs.mkdirSync(emptyPathDir);
  stubEnvPath(t, emptyPathDir);

  const executableName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const cachedPath = path.join(cacheDir, executableName);

  writeFileWithMode(cachedPath, 'valid cached binary', 0o755);
  assert.equal(
    await ensureCloudflaredBinary({
      scriptDir,
      cacheDir,
      onStatus: () => { throw new Error('unexpected status update'); },
      install: async () => { throw new Error('should not install when cache is valid'); }
    }),
    cachedPath
  );

  writeFileWithMode(cachedPath, '', 0o755);
  let installCalls = 0;
  const install = async () => {
    installCalls += 1;
    writeFileWithMode(cachedPath, 'reinstalled', 0o755);
    return cachedPath;
  };
  assert.equal(
    await ensureCloudflaredBinary({ scriptDir, cacheDir, onStatus: () => {}, install }),
    cachedPath
  );
  assert.equal(installCalls, 1);

  if (process.platform !== 'win32') {
    writeFileWithMode(cachedPath, 'not executable', 0o644);
    assert.equal(
      await ensureCloudflaredBinary({ scriptDir, cacheDir, onStatus: () => {}, install }),
      cachedPath
    );
    assert.equal(installCalls, 2);
  }
});

test('ensureCloudflaredBinary validates PATH binaries before accepting them', async t => {
  const root = createTempDir(t, 'bridge-cloudflared-path-validation-');
  const scriptDir = path.join(root, 'script');
  const cacheDir = path.join(root, 'cache');
  const pathDir = path.join(root, 'bin');
  fs.mkdirSync(scriptDir);
  fs.mkdirSync(cacheDir);
  fs.mkdirSync(pathDir);

  if (process.platform === 'win32') {
    const systemBinDir = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    stubEnvPath(t, `${pathDir}${path.delimiter}${systemBinDir}`);
  } else {
    const whichOnlyDir = path.join(root, 'which-only');
    fs.mkdirSync(whichOnlyDir);
    const whichBin = execFileSync('which', ['which'], { stdio: 'pipe' }).toString().trim();
    fs.symlinkSync(whichBin, path.join(whichOnlyDir, 'which'));
    stubEnvPath(t, `${pathDir}${path.delimiter}${whichOnlyDir}`);
  }

  const executableName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const pathBinary = path.join(pathDir, executableName);
  const installedPath = path.join(cacheDir, executableName);

  writeFileWithMode(pathBinary, 'path binary', 0o755);
  assert.equal(
    await ensureCloudflaredBinary({
      scriptDir,
      cacheDir,
      onStatus: () => {},
      install: async () => { throw new Error('should not install when PATH binary is valid'); }
    }),
    pathBinary
  );

  writeFileWithMode(pathBinary, '', 0o755);
  let installCalls = 0;
  const resolved = await ensureCloudflaredBinary({
    scriptDir,
    cacheDir,
    onStatus: () => {},
    install: async () => {
      installCalls += 1;
      writeFileWithMode(installedPath, 'installed fallback', 0o755);
      return installedPath;
    }
  });
  assert.equal(resolved, installedPath);
  assert.equal(installCalls, 1);
});

test('isValidExecutable rejects non-exe files such as .js on win32', t => {
  const root = createTempDir(t, 'bridge-cloudflared-win32-ext-');
  const scriptFile = path.join(root, 'cloudflared.js');
  const exeFile = path.join(root, 'cloudflared.exe');
  const upperExeFile = path.join(root, 'cloudflared.EXE');
  const emptyExeFile = path.join(root, 'empty.exe');

  fs.writeFileSync(scriptFile, 'console.log("not a binary");');
  fs.writeFileSync(exeFile, 'binary');
  fs.writeFileSync(upperExeFile, 'binary');
  fs.writeFileSync(emptyExeFile, '');

  assert.equal(isValidExecutable(scriptFile, 'win32'), false);
  assert.equal(isValidExecutable(exeFile, 'win32'), true);
  assert.equal(isValidExecutable(upperExeFile, 'win32'), true);
  assert.equal(isValidExecutable(emptyExeFile, 'win32'), false);
});

test('ensureCloudflaredBinary calls onStatus before and after install', async t => {
  const root = createTempDir(t, 'bridge-cloudflared-status-');
  const scriptDir = path.join(root, 'script');
  const cacheDir = path.join(root, 'cache');
  const emptyPathDir = path.join(root, 'empty-path');
  fs.mkdirSync(scriptDir);
  fs.mkdirSync(cacheDir);
  fs.mkdirSync(emptyPathDir);
  stubEnvPath(t, emptyPathDir);

  const executableName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const installedPath = path.join(cacheDir, executableName);
  const events = [];

  const result = await ensureCloudflaredBinary({
    scriptDir,
    cacheDir,
    onStatus: message => events.push({ type: 'status', message }),
    install: async options => {
      events.push({ type: 'install', options });
      writeFileWithMode(installedPath, 'installed', 0o755);
      return installedPath;
    }
  });

  assert.equal(result, installedPath);
  assert.equal(events.length, 3);
  assert.equal(events[0].type, 'status');
  assert.equal(typeof events[0].message, 'string');
  assert.ok(events[0].message.length > 0);
  assert.equal(events[1].type, 'install');
  assert.equal(events[1].options.cacheDir, cacheDir);
  assert.equal(events[1].options.platform, process.platform);
  assert.deepEqual(events[1].options.releaseSpec, getCloudflaredReleaseSpec());
  assert.equal(events[2].type, 'status');
  assert.equal(typeof events[2].message, 'string');
  assert.ok(events[2].message.length > 0);
});
