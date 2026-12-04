const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const EDGE_PATHS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

function findEdge() {
  return EDGE_PATHS.find((candidate) => fs.existsSync(candidate)) || '';
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForJson(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch (error) {
      lastError = error;
    }
    await wait(150);
  }
  throw lastError || new Error('Timed out waiting for ' + url);
}

class CdpClient {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }

  async open() {
    this.ws = new WebSocket(this.url);
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (!message.id) return;
      const job = this.pending.get(message.id);
      if (!job) return;
      this.pending.delete(message.id);
      if (message.error) job.reject(new Error(message.error.message || 'CDP error'));
      else job.resolve(message.result);
    });
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    return this;
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async run(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      throw new Error((details.exception && details.exception.description) || details.text || 'evaluation failed');
    }
    return result.result.value;
  }

  close() {
    if (this.ws) this.ws.close();
  }
}

async function safeRemoveProfile(profile) {
  const resolved = path.resolve(profile);
  const tempRoot = path.resolve(os.tmpdir()) + path.sep;
  if (!resolved.startsWith(tempRoot) || !path.basename(resolved).startsWith('ai-extension-update-')) {
    throw new Error('Refusing to remove unexpected profile path: ' + resolved);
  }
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      fs.rmSync(resolved, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error.code !== 'EPERM' && error.code !== 'EBUSY') throw error;
      await wait(250);
    }
  }
}

test('a newer release is found, offered and downloaded in a real browser', {
  timeout: 240000,
  skip: findEdge() ? false : 'Microsoft Edge is not installed',
}, async () => {
  const debugPort = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-extension-update-'));
  const edge = spawn(findEdge(), [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--enable-unsafe-extension-debugging',
    '--remote-debugging-port=' + debugPort,
    '--user-data-dir=' + profile,
    'about:blank',
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let edgeLog = '';
  edge.stdout.on('data', (chunk) => { edgeLog += chunk; });
  edge.stderr.on('data', (chunk) => { edgeLog += chunk; });

  let browser = null;
  let worker = null;
  let options = null;
  try {
    await waitForJson('http://127.0.0.1:' + debugPort + '/json/version', 15000);
    const version = await waitForJson('http://127.0.0.1:' + debugPort + '/json/version', 1000);
    browser = await new CdpClient(version.webSocketDebuggerUrl).open();
    const loaded = await browser.send('Extensions.loadUnpacked', { path: REPO_ROOT });
    const extensionId = loaded && loaded.id;
    assert.ok(extensionId, 'Edge did not return an extension id\n' + edgeLog.slice(-2000));

    await browser.send('Target.createTarget', {
      url: 'chrome-extension://' + extensionId + '/translate/options.html',
      background: true,
    });

    let workerTarget = null;
    const workerDeadline = Date.now() + 20000;
    while (Date.now() < workerDeadline && !workerTarget) {
      const targets = await waitForJson('http://127.0.0.1:' + debugPort + '/json/list', 2000);
      workerTarget = targets.find((target) =>
        target.type === 'service_worker' &&
        target.url.startsWith('chrome-extension://' + extensionId + '/')
      );
      if (!workerTarget) await wait(150);
    }
    assert.ok(workerTarget, 'extension service worker did not start\n' + edgeLog.slice(-2000));
    worker = await new CdpClient(workerTarget.webSocketDebuggerUrl).open();
    await worker.send('Runtime.enable');

    let optionsTarget = null;
    const optionsDeadline = Date.now() + 20000;
    while (Date.now() < optionsDeadline && !optionsTarget) {
      const targets = await waitForJson('http://127.0.0.1:' + debugPort + '/json/list', 2000);
      optionsTarget = targets.find((target) =>
        target.type === 'page' &&
        target.url.startsWith('chrome-extension://' + extensionId + '/translate/options.html')
      );
      if (!optionsTarget) await wait(150);
    }
    assert.ok(optionsTarget, 'the settings page did not open\n' + edgeLog.slice(-2000));
    options = await new CdpClient(optionsTarget.webSocketDebuggerUrl).open();
    await options.send('Runtime.enable');

    /* The panel has to be on the page and wired up. */
    const ready = await options.run(`(async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        if (document.getElementById('updateCheck') && document.getElementById('updateStatus')) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return false;
    })()`);
    assert.equal(ready, true, 'the update panel is not on the settings page');

    /* The real release list, exactly as the extension will read it. */
    const reply = await worker.run(`(async () => {
      const result = await checkForUpdate();
      return {
        ok: result.ok,
        action: result.action,
        reason: result.reason,
        localVersion: result.localVersion,
        release: result.release ? {
          version: result.release.version,
          downloadUrl: result.release.downloadUrl,
          assetName: result.release.assetName,
          digest: result.release.digest,
        } : null,
        lines: result.lines,
      };
    })()`);

    assert.equal(reply.ok, true, 'the release list could not be read: ' + JSON.stringify(reply));
    assert.equal(reply.localVersion, '1.2.0');
    assert.ok(reply.release, 'no release with a packaged asset was found');
    /* The asset name follows the tag, so it is checked against the release the
     * check actually found rather than against a version written down here:
     * publishing a new release must not turn this into a failing test. */
    assert.equal(reply.release.assetName, 'AI-extension-' + reply.release.version + '.zip');
    assert.match(reply.release.digest, /^[0-9a-f]{64}$/, 'the release carries no usable digest');
    /* The newest published release is what is installed, so nothing is
     * announced - which is the honest answer for this repository today. */
    assert.equal(reply.action, 'none');
    assert.equal(reply.reason, 'current');
    assert.ok(reply.lines.some((line) => line.includes('当前版本：1.2.0')));
    assert.ok(reply.lines.some((line) => line.includes('已是最新')));

    /* The panel shows the installed version and no download button. */
    const panel = await options.run(`(async () => {
      document.getElementById('updateCheck').click();
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const result = document.getElementById('updateResult').textContent;
        if (result) {
          const lines = Array.from(document.querySelectorAll('#updateStatus li')).map((item) => item.textContent);
          return {
            lines,
            current: document.getElementById('updateCurrent').textContent,
            downloadHidden: document.getElementById('updateDownload').hidden,
            result,
          };
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return { lines: [], current: null, downloadHidden: null, result: null };
    })()`);
    assert.equal(panel.current, '1.2.0');
    assert.equal(panel.downloadHidden, true, 'a download was offered for an older release');
    assert.match(panel.result || '', /已经是最新版本/, 'panel state: ' + JSON.stringify(panel));

    /* A newer release does get offered: the same pipeline, with the release
     * the check really found, announced as a version that is newer than the
     * installed one. The archive and its digest are the real published ones,
     * so the download below is a real download and a real verification. */
    const published = reply.release;
    const newerRelease = {
      version: 'v9.9.9',
      name: 'v9.9.9 - test',
      notes: '## 更新内容\n\n- 测试第一条\n- 测试第二条',
      publishedAt: '',
      pageUrl: '',
      downloadUrl: published.downloadUrl,
      assetName: published.assetName,
      size: 0,
      digest: published.digest,
    };
    const offered = await worker.run(`(async () => {
      const stored = await chrome.storage.local.get('updateState');
      const state = stored.updateState || {};
      const release = ${JSON.stringify(newerRelease)};
      const decision = decideOnRelease(state, release, '1.2.0');
      const result = await downloadRelease(release);
      return { decision, ok: result.ok, verified: result.verified, bytes: result.bytes, error: result.error, nextStep: result.nextStep };
    })()`);
    assert.equal(offered.decision.action, 'notify');
    assert.equal(offered.ok, true, 'the real release archive could not be downloaded: ' + offered.error);
    assert.equal(offered.verified, true, 'the downloaded archive did not match the published digest');
    assert.ok(offered.bytes > 0, 'the downloaded archive is empty');
    assert.match(offered.nextStep, /加载已解压/);
  } finally {
    if (options) options.close();
    if (worker) worker.close();
    if (browser) browser.close();
    edge.kill();
    await wait(400);
    await safeRemoveProfile(profile);
  }
});
