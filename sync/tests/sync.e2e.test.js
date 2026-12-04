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

  /* Evaluate in the page and return the value, throwing what the page threw. */
  async run(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      throw new Error(
        (details.exception && details.exception.description) || details.text || 'evaluation failed'
      );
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
  if (!resolved.startsWith(tempRoot) || !path.basename(resolved).startsWith('ai-extension-sync-')) {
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

test('configuration travels to the cloud and back in a real browser', {
  timeout: 180000,
  skip: findEdge() ? false : 'Microsoft Edge is not installed',
}, async () => {
  const debugPort = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-extension-sync-'));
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

    /* The settings page is opened first: it starts the worker, and the sync
     * panel is what a user actually clicks. */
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

    /* Wait for the page to finish wiring itself up. */
    const ready = await options.run(`(async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        if (document.getElementById('syncEnabled') && document.getElementById('syncStatus')) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return false;
    })()`);
    assert.equal(ready, true, 'the sync panel is not on the settings page');

    /* A configuration worth syncing, with a key in it. */
    await worker.run(`chrome.storage.local.set({
      translateSettings: {
        translateModelId: 'cloud-a',
        subtitleModelId: '',
        models: [{ id: 'cloud-a', name: 'A', kind: 'cloud', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-live-secret', model: 'a' }],
        targetLang: 'zh-CN',
        displayMode: 'replace',
        autoTranslateAll: true,
        blockedSites: ['chatgpt.com'],
        glossary: [{ from: 'Prompt', to: '提示词' }],
        modelStamp: 'local-translategemma-2026-09',
        layoutStamp: 'inline-2026-09'
      },
      bookmarkSettings: { autoEnabled: true, autoDedupeInterval: 6 },
      enabled: false,
      blacklist: [],
      translateCacheV1: { hello: '你好' }
    })`);

    /* The user clicks the switch on the settings page. */
    await options.run(`document.getElementById('syncEnabled').click()`);

    /* The cloud has to end up holding the configuration, and only it. */
    const cloud = await worker.run(`(async () => {
      const deadline = Date.now() + 20000;
      let bag = null;
      while (Date.now() < deadline) {
        bag = await chrome.storage.sync.get(null);
        if (bag && bag.configSync && bag['configSync:0']) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return bag;
    })()`);
    assert.ok(cloud && cloud.configSync, 'nothing reached storage.sync');
    const payload = JSON.parse(cloud['configSync:0']);
    assert.deepEqual(
      Object.keys(payload.sections).sort(),
      ['blacklist', 'bookmarkSettings', 'enabled', 'translateSettings']
    );
    assert.equal('translateCacheV1' in payload.sections, false, 'a runtime key was uploaded');
    assert.equal(payload.sections.translateSettings.targetLang, 'zh-CN');
    assert.equal(payload.sections.translateSettings.models[0].apiKey, 'sk-live-secret');

    /* The panel reports what happened. */
    const panel = await options.run(`(async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const lines = Array.from(document.querySelectorAll('#syncStatus li')).map((item) => item.textContent);
        if (lines.some((line) => line.includes('云端版本'))) return lines;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return Array.from(document.querySelectorAll('#syncStatus li')).map((item) => item.textContent);
    })()`);
    assert.ok(panel.some((line) => line.includes('云端版本')), 'the panel shows no cloud version: ' + panel.join(' | '));

    /* Another device writes a newer configuration into the same cloud. */
    await worker.run(`(async () => {
      const bag = await chrome.storage.sync.get(null);
      const payload = JSON.parse(bag['configSync:0']);
      payload.rev += 1;
      payload.updatedAt = Date.now() + 60000;
      payload.device = 'otherdev';
      payload.sections.translateSettings.targetLang = 'ja';
      payload.sections.translateSettings.blockedSites = ['chatgpt.com', 'example.com'];
      payload.sections.enabled = true;
      payload.sections.blacklist = ['*.example.com'];
      /* The content hash is recomputed the way the extension does it. */
      const canonical = (value) => {
        if (value === null || typeof value !== 'object') return JSON.stringify(value);
        if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
        return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
      };
      const text = canonical(payload.sections);
      let hash = 0x811c9dc5;
      for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      payload.hash = hash.toString(16).padStart(8, '0');
      const next = JSON.stringify(payload);
      await chrome.storage.sync.set({
        'configSync:0': next,
        configSync: Object.assign({}, bag.configSync, { rev: payload.rev, updatedAt: payload.updatedAt, device: payload.device, hash: payload.hash })
      });
    })()`);

    /* The local copy has to follow, and the dark-mode engine with it. */
    const applied = await worker.run(`(async () => {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const bag = await chrome.storage.local.get(['translateSettings', 'enabled', 'blacklist']);
        if (bag.translateSettings && bag.translateSettings.targetLang === 'ja' && bag.enabled === true) {
          return { targetLang: bag.translateSettings.targetLang, enabled: bag.enabled, blacklist: bag.blacklist };
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const bag = await chrome.storage.local.get(['translateSettings', 'enabled', 'blacklist']);
      return { targetLang: bag.translateSettings && bag.translateSettings.targetLang, enabled: bag.enabled, blacklist: bag.blacklist };
    })()`);
    assert.equal(applied.targetLang, 'ja', 'the local copy did not follow the cloud');
    assert.equal(applied.enabled, true);
    assert.deepEqual(applied.blacklist, ['*.example.com']);

    /* The engine has to hold what storage holds, or its next action would
     * write the old value back over the synced one. */
    const engine = await worker.run(`(async () => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if (self.__darklingIsEnabled && self.__darklingIsEnabled() === true) return true;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return self.__darklingIsEnabled ? self.__darklingIsEnabled() : null;
    })()`);
    assert.equal(engine, true, 'the dark-mode engine kept a stale copy');

    /* The open settings page repaints itself from the new values. */
    const repainted = await options.run(`(async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const select = document.getElementById('targetLang');
        if (select && select.value === 'ja') return 'ja';
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const select = document.getElementById('targetLang');
      return select ? select.value : null;
    })()`);
    assert.equal(repainted, 'ja', 'the open settings page still shows the old language');

    /* The replaced copy is kept, so a sync that was not wanted can be undone. */
    const backup = await worker.run(`chrome.storage.local.get('configSyncBackup').then((bag) => bag.configSyncBackup || null)`);
    assert.ok(backup, 'the previous configuration was not kept');
    assert.equal(backup.sections.translateSettings.targetLang, 'zh-CN');

    /* Turning the API key switch off has to take the key out of the cloud
     * copy, not just stop new keys from going up. */
    await options.run(`document.getElementById('syncKeys').click()`);
    const keyless = await worker.run(`(async () => {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const bag = await chrome.storage.sync.get(null);
        const part = bag['configSync:0'];
        if (part && !part.includes('sk-live-secret')) return part;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const bag = await chrome.storage.sync.get(null);
      return bag['configSync:0'] || '';
    })()`);
    assert.ok(keyless, 'the cloud copy disappeared');
    assert.equal(keyless.includes('sk-live-secret'), false, 'the API key is still in the cloud');
    assert.equal(JSON.parse(keyless).keys, false);

    /* The key stays on this machine: it was never asked to leave it. */
    const kept = await worker.run(`chrome.storage.local.get('translateSettings').then((bag) => bag.translateSettings.models[0].apiKey)`);
    assert.equal(kept, 'sk-live-secret', 'the local API key was thrown away');
  } finally {
    if (options) options.close();
    if (worker) worker.close();
    if (browser) browser.close();
    edge.kill();
    await wait(400);
    await safeRemoveProfile(profile);
  }
});
