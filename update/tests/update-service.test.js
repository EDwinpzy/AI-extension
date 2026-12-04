const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const DIR = path.join(__dirname, '..');
const RULES = fs.readFileSync(path.join(DIR, 'update-rules.js'), 'utf8');
const SERVICE = fs.readFileSync(path.join(DIR, 'update-service.js'), 'utf8');

function same(actual, expected) {
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
}

function release(tag, extra) {
  return Object.assign(
    {
      tag_name: tag,
      name: tag + ' - notes',
      body: '## 更新内容\n\n- 第一条\n- 第二条',
      published_at: '2026-12-01T08:32:28Z',
      html_url: 'https://github.com/EDwinpzy/AI-extension/releases/tag/' + tag,
      draft: false,
      prerelease: false,
      assets: [{
        name: 'AI-extension-' + tag + '.zip',
        browser_download_url: 'https://github.com/EDwinpzy/AI-extension/releases/download/' + tag + '/AI-extension-' + tag + '.zip',
        size: 708619,
        digest: 'sha256:c6289f262a29dd0210cb1b5c70167e8e81ba031eb8032d05bd094c238ae3c17b',
      }],
    },
    extra || {}
  );
}

/*
 * A service worker with the pieces the update controller uses. Everything it
 * writes or shows is observable, so a test can ask what actually happened
 * rather than what was meant to.
 */
function createWorker(options) {
  const settings = options || {};
  const local = Object.assign({}, settings.local);
  const listeners = { message: [], alarm: [], notification: [], button: [], clicked: [] };
  const alarms = new Map();
  const notifications = [];
  const downloads = [];
  const fetched = [];
  let openedOptions = 0;

  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const pick = (bag, keys) => {
    const out = {};
    const list = keys === null || keys === undefined ? Object.keys(bag) : [].concat(keys);
    list.forEach((key) => {
      if (key in bag) out[key] = clone(bag[key]);
    });
    return out;
  };

  const chrome = {
    runtime: {
      getManifest: () => ({ version: settings.version || '1.1.0' }),
      getURL: (relative) => 'chrome-extension://test/' + relative,
      lastError: null,
      onMessage: { addListener(listener) { listeners.message.push(listener); } },
      openOptionsPage() {
        openedOptions += 1;
      },
    },
    storage: {
      local: {
        async get(keys) {
          return pick(local, keys);
        },
        async set(patch) {
          Object.assign(local, clone(patch));
        },
      },
    },
    alarms: {
      create(name, alarmOptions) {
        alarms.set(name, clone(alarmOptions));
      },
      async clear(name) {
        alarms.delete(name);
        return true;
      },
      onAlarm: { addListener(listener) { listeners.alarm.push(listener); } },
    },
    notifications: {
      create(id, notificationOptions, callback) {
        notifications.push({ id, options: clone(notificationOptions) });
        if (typeof callback === 'function') callback();
      },
      onButtonClicked: { addListener(listener) { listeners.button.push(listener); } },
      onClicked: { addListener(listener) { listeners.clicked.push(listener); } },
    },
    downloads: {
      async download(downloadOptions) {
        downloads.push(clone(downloadOptions));
        return 42;
      },
    },
  };

  const context = vm.createContext({
    chrome,
    console,
    clearTimeout,
    setTimeout: (fn, ms) => {
      /* The startup check is not part of what these tests drive. */
      if (ms >= 5000) return 0;
      return setTimeout(fn, ms);
    },
    Math,
    Date,
    JSON,
    Promise,
    btoa: (binary) => Buffer.from(binary, 'binary').toString('base64'),
    crypto: {
      subtle: {
        async digest(algorithm, buffer) {
          /* The real digest is computed by the e2e test; here the bytes
           * decide what the digest comes out as. */
          const bytes = new Uint8Array(buffer);
          const out = new Uint8Array(32);
          for (let index = 0; index < 32; index += 1) out[index] = bytes[index % bytes.length] || 0;
          return out.buffer;
        },
      },
    },
    fetch: async (url) => {
      fetched.push(String(url));
      if (settings.fetch) return settings.fetch(url);
      if (String(url).includes('api.github.com')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return settings.releases || [release('v1.0.17')];
          },
        };
      }
      throw new Error('unexpected fetch ' + url);
    },
  });
  context.self = context;

  vm.runInContext(RULES, context, { filename: 'update-rules.js' });
  vm.runInContext(SERVICE, context, { filename: 'update-service.js' });

  const ask = (message) =>
    new Promise((resolve) => {
      listeners.message.forEach((listener) => listener(message, {}, resolve));
    });

  return { local, alarms, notifications, downloads, fetched, listeners, ask, getOpened: () => openedOptions };
}

test('a newer release is announced once', async () => {
  const worker = createWorker({ releases: [release('v1.2.0')] });
  const reply = await worker.ask({ type: 'update:check' });
  assert.equal(reply.ok, true);
  assert.equal(reply.action, 'notify');
  assert.equal(reply.release.version, 'v1.2.0');
  assert.equal(worker.notifications.length, 1);
  assert.equal(worker.notifications[0].options.title, 'AI-extension 有新版本 v1.2.0');
  assert.match(worker.notifications[0].options.message, /第一条/);
});

test('the same version is not announced twice', async () => {
  const worker = createWorker({ releases: [release('v1.2.0')] });
  await worker.ask({ type: 'update:check' });
  const second = await worker.ask({ type: 'update:check' });
  assert.equal(second.action, 'silent');
  assert.equal(worker.notifications.length, 1, 'a second notification was shown');
});

test('the installed version being current says so and stays quiet', async () => {
  const worker = createWorker({ releases: [release('v1.1.0')] });
  const reply = await worker.ask({ type: 'update:check' });
  assert.equal(reply.action, 'none');
  assert.equal(reply.reason, 'current');
  assert.equal(worker.notifications.length, 0);
  assert.ok(reply.lines.some((line) => line.includes('已是最新')));
});

test('a dismissed version stays dismissed', async () => {
  const worker = createWorker({ releases: [release('v1.2.0')] });
  await worker.ask({ type: 'update:dismiss', version: 'v1.2.0' });
  const reply = await worker.ask({ type: 'update:check' });
  assert.equal(reply.action, 'silent');
  assert.equal(worker.notifications.length, 0);
});

test('a failed check is reported and nothing is announced', async () => {
  const worker = createWorker({
    fetch: async () => ({ ok: false, status: 403, async json() { return {}; } }),
  });
  const reply = await worker.ask({ type: 'update:check' });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /403/);
  assert.equal(worker.notifications.length, 0);
  const status = await worker.ask({ type: 'update:status' });
  assert.ok(status.lines.some((line) => line.includes('403')));
});

test('a network error does not throw out of the check', async () => {
  const worker = createWorker({
    fetch: async () => {
      throw new Error('网络不可用');
    },
  });
  const reply = await worker.ask({ type: 'update:check' });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /网络不可用/);
});

test('the alarm is scheduled when checks are on and cleared when off', async () => {
  const worker = createWorker();
  /* The schedule is restored asynchronously at startup. */
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(worker.alarms.has('codex-update-check'), true);
  await worker.ask({ type: 'update:set-enabled', enabled: false });
  assert.equal(worker.alarms.has('codex-update-check'), false);
  await worker.ask({ type: 'update:set-enabled', enabled: true });
  assert.equal(worker.alarms.has('codex-update-check'), true);
});

test('nothing reaches the release list while the switch is off', async () => {
  const worker = createWorker({ releases: [release('v1.2.0')] });
  await worker.ask({ type: 'update:set-enabled', enabled: false });
  const off = await worker.ask({ type: 'update:check' });
  assert.equal(off.action, 'off');
  assert.equal(worker.notifications.length, 0);
  /* A user who turned checks off said they do not want the extension
   * contacting the release list, so even the manual button must not. */
  assert.equal(worker.fetched.length, 0, 'the release list was fetched while checks are off');
});

test('the alarm fires a check', async () => {
  const worker = createWorker({ releases: [release('v1.2.0')] });
  worker.listeners.alarm.forEach((listener) => listener({ name: 'codex-update-check' }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(worker.notifications.length, 1);
});

test('another alarm is left alone', async () => {
  const worker = createWorker({ releases: [release('v1.2.0')] });
  worker.listeners.alarm.forEach((listener) => listener({ name: 'codex-bookmarks-dedupe' }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(worker.notifications.length, 0);
});

test('the notification button opens the settings page', async () => {
  const worker = createWorker();
  worker.listeners.button.forEach((listener) => listener('codex-update-available', 0));
  assert.equal(worker.getOpened(), 1);

  worker.listeners.clicked.forEach((listener) => listener('codex-update-available'));
  assert.equal(worker.getOpened(), 2);

  /* Another notification's click must not open anything. */
  worker.listeners.button.forEach((listener) => listener('codex-page-unavailable', 0));
  assert.equal(worker.getOpened(), 2);
});

test('a download that matches the digest is saved', async () => {
  const bytes = new Uint8Array(32);
  for (let index = 0; index < 32; index += 1) bytes[index] = index;
  const digest = Array.from(bytes).map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const worker = createWorker({
    fetch: async (url) => {
      if (String(url).includes('api.github.com')) {
        return { ok: true, status: 200, async json() { return [release('v1.2.0')]; } };
      }
      return { ok: true, status: 200, async arrayBuffer() { return bytes.buffer; } };
    },
  });
  const reply = await worker.ask({
    type: 'update:download',
    release: {
      version: 'v1.2.0',
      downloadUrl: 'https://example.com/AI-extension-v1.2.0.zip',
      assetName: 'AI-extension-v1.2.0.zip',
      digest,
    },
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.verified, true);
  assert.equal(reply.downloadId, 42);
  assert.equal(worker.downloads.length, 1);
  assert.equal(worker.downloads[0].filename, 'AI-extension-v1.2.0.zip');
  assert.match(reply.nextStep, /加载已解压/);
});

test('a download that does not match the digest is refused and nothing is saved', async () => {
  const worker = createWorker({
    fetch: async () => ({
      ok: true,
      status: 200,
      async arrayBuffer() { return new Uint8Array(32).buffer; },
    }),
  });
  const reply = await worker.ask({
    type: 'update:download',
    release: {
      version: 'v1.2.0',
      downloadUrl: 'https://example.com/x.zip',
      assetName: 'AI-extension-v1.2.0.zip',
      digest: 'a'.repeat(64),
    },
  });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /不一致/);
  assert.equal(worker.downloads.length, 0, 'a file that failed verification was saved');
});

test('a download without a digest is saved and not claimed to be verified', async () => {
  const worker = createWorker({
    fetch: async () => ({
      ok: true,
      status: 200,
      async arrayBuffer() { return new Uint8Array(8).buffer; },
    }),
  });
  const reply = await worker.ask({
    type: 'update:download',
    release: {
      version: 'v1.2.0',
      downloadUrl: 'https://example.com/x.zip',
      assetName: 'AI-extension-v1.2.0.zip',
      digest: '',
    },
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.verified, false, 'a download was claimed to be verified without a digest');
  assert.equal(worker.downloads.length, 1);
});

test('a download that fails on the network says so', async () => {
  const worker = createWorker({
    fetch: async () => ({ ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } }),
  });
  const reply = await worker.ask({
    type: 'update:download',
    release: { version: 'v1.2.0', downloadUrl: 'https://example.com/x.zip', assetName: 'x.zip', digest: '' },
  });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /404/);
  assert.equal(worker.downloads.length, 0);
});

test('a download without a url is refused', async () => {
  const worker = createWorker();
  const reply = await worker.ask({ type: 'update:download', release: { version: 'v1.2.0' } });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /没有可下载/);
});

test('the status reports the installed version', async () => {
  const worker = createWorker({ version: '1.1.0' });
  const reply = await worker.ask({ type: 'update:status' });
  assert.equal(reply.ok, true);
  assert.equal(reply.localVersion, '1.1.0');
  assert.ok(reply.lines.some((line) => line.includes('当前版本：1.1.0')));
});
