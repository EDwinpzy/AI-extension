const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const DIR = path.join(__dirname, '..');
const RULES = fs.readFileSync(path.join(DIR, 'config-sync.js'), 'utf8');
const SERVICE = fs.readFileSync(path.join(DIR, 'sync-service.js'), 'utf8');

/*
 * A service worker with the two storage areas and the message bus the sync
 * uses. Everything the sync writes is observable, so a test can ask what
 * actually landed in the cloud rather than what was meant to.
 */
function createWorker(options) {
  const settings = options || {};
  const local = Object.assign({}, settings.local);
  const cloud = Object.assign({}, settings.cloud);
  const listeners = { local: [], sync: [], message: [], alarm: [] };
  const alarms = new Map();
  const sent = [];
  const reloaded = [];
  const ports = [];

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
    storage: {
      local: {
        async get(keys) {
          return pick(local, keys);
        },
        async set(patch) {
          Object.assign(local, clone(patch));
          const changes = {};
          Object.keys(patch).forEach((key) => {
            changes[key] = { oldValue: undefined, newValue: clone(local[key]) };
          });
          listeners.local.forEach((listener) => listener(changes, 'local'));
        },
      },
      sync: {
        async get(keys) {
          if (settings.cloudFails) throw new Error('云端不可用');
          return pick(cloud, keys);
        },
        async set(patch) {
          if (settings.cloudFails) throw new Error('云端不可用');
          Object.assign(cloud, clone(patch));
          const changes = {};
          Object.keys(patch).forEach((key) => {
            changes[key] = { oldValue: undefined, newValue: clone(cloud[key]) };
          });
          listeners.sync.forEach((listener) => listener(changes, 'sync'));
        },
        async remove(keys) {
          [].concat(keys).forEach((key) => delete cloud[key]);
        },
      },
      onChanged: {
        addListener(listener) {
          listeners.local.push(listener);
          listeners.sync.push(listener);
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
      onAlarm: {
        addListener(listener) {
          listeners.alarm.push(listener);
        },
      },
    },
    runtime: {
      onMessage: {
        addListener(listener) {
          listeners.message.push(listener);
        },
      },
      async sendMessage(message) {
        sent.push(clone(message));
        /* A settings page that is open answers nothing; the worker must not
         * treat the missing receiver as a failure. */
        return undefined;
      },
      connect(info) {
        const port = {
          name: info && info.name,
          posted: [],
          closed: false,
          onMessage: { addListener(listener) { port.messageListener = listener; } },
          onDisconnect: { addListener(listener) { port.disconnectListener = listener; } },
          postMessage(message) {
            port.posted.push(clone(message));
            if (settings.bookmarkPort === false) {
              port.close();
              return;
            }
            if (port.messageListener) port.messageListener({ id: message.id, ok: true, data: {} });
          },
          /* A real port reports the disconnect once; calling the listener on
           * every disconnect() would make the caller recurse. */
          close() {
            if (port.closed) return;
            port.closed = true;
            if (port.disconnectListener) port.disconnectListener();
          },
          disconnect() {
            port.close();
          },
        };
        ports.push(port);
        return port;
      },
    },
  };

  const context = vm.createContext({
    chrome,
    console,
    clearTimeout,
    setTimeout: (fn, ms) => {
      /* The startup reconcile is not part of what these tests drive. */
      if (ms >= 2000) return 0;
      return setTimeout(fn, ms);
    },
    Math,
    Date,
    JSON,
    Promise,
  });
  context.self = context;
  context.__darklingReload = async () => {
    reloaded.push(true);
    return true;
  };
  context.refreshContextMenus = async () => {};

  vm.runInContext(RULES, context, { filename: 'config-sync.js' });
  vm.runInContext(SERVICE, context, { filename: 'sync-service.js' });

  const ask = (message) =>
    new Promise((resolve) => {
      listeners.message.forEach((listener) => listener(message, {}, resolve));
    });

  return { local, cloud, alarms, sent, reloaded, ports, ask, listeners };
}

/* A write that goes through storage.local, the way the settings page does it:
 * the listener the sync registers has to see it. */
function chrome_local_set(worker, patch) {
  return new Promise((resolve) => {
    const changes = {};
    Object.keys(patch).forEach((key) => {
      changes[key] = { oldValue: undefined, newValue: JSON.parse(JSON.stringify(patch[key])) };
    });
    Object.assign(worker.local, JSON.parse(JSON.stringify(patch)));
    worker.listeners.local.forEach((listener) => listener(changes, 'local'));
    resolve();
  });
}

function bag(extra) {
  return Object.assign(
    {
      translateSettings: {
        translateModelId: 'cloud-a',
        models: [{ id: 'cloud-a', name: 'A', kind: 'cloud', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret', model: 'a' }],
        targetLang: 'zh-CN',
        modelStamp: 'local-translategemma-2026-09',
        layoutStamp: 'inline-2026-09',
        glossary: [],
        blockedSites: [],
      },
      bookmarkSettings: { autoEnabled: true, autoDedupeInterval: 6 },
      enabled: false,
      blacklist: [],
      /* Never synced. */
      translateCacheV1: { hello: '你好' },
      lastOrganize: { time: 1 },
      cid: 'device-only',
    },
    extra || {}
  );
}

test('turning sync on uploads the configuration and nothing else', async () => {
  const worker = createWorker({ local: bag() });
  const reply = await worker.ask({ type: 'config-sync:enable' });
  assert.equal(reply.ok, true);
  assert.equal(reply.action, 'push');

  const cloud = worker.cloud;
  assert.ok(cloud.configSync, 'the meta item is written');
  assert.equal(typeof cloud['configSync:0'], 'string');
  const payload = JSON.parse(cloud['configSync:0']);
  assert.deepEqual(Object.keys(payload.sections).sort(), ['blacklist', 'bookmarkSettings', 'enabled', 'translateSettings']);
  assert.equal('translateCacheV1' in payload.sections, false);
  assert.equal('lastOrganize' in payload.sections, false);
  assert.equal('cid' in payload.sections, false);
  /* The runtime keys stay where they are. */
  assert.equal(worker.local.translateCacheV1.hello, '你好');
  assert.equal(worker.local.cid, 'device-only');
});

test('the upload does not trigger an upload of its own', async () => {
  const worker = createWorker({ local: bag() });
  await worker.ask({ type: 'config-sync:enable' });
  const before = JSON.stringify(worker.cloud);
  await worker.ask({ type: 'config-sync:now' });
  assert.equal(JSON.stringify(worker.cloud), before);
});

test('an unchanged configuration is not uploaded twice', async () => {
  const worker = createWorker({ local: bag() });
  const first = await worker.ask({ type: 'config-sync:enable' });
  const second = await worker.ask({ type: 'config-sync:now' });
  assert.equal(first.action, 'push');
  assert.equal(second.action, 'ignore');
});

test('API keys stay out of the cloud when the switch is off', async () => {
  const worker = createWorker({ local: bag() });
  await worker.ask({ type: 'config-sync:enable', options: { includeKeys: false } });
  const payload = JSON.parse(worker.cloud['configSync:0']);
  assert.equal(payload.keys, false);
  assert.equal(payload.sections.translateSettings.models[0].apiKey, '');
  assert.equal(worker.cloud['configSync:0'].includes('sk-secret'), false);
});

test('a payload from another device replaces the local copy', async () => {
  const worker = createWorker({ local: bag() });
  await worker.ask({ type: 'config-sync:enable' });

  /* Another install writes a newer payload into the same cloud. */
  const other = createWorker({ local: bag({ enabled: true, blacklist: ['*.example.com'] }) });
  await other.ask({ type: 'config-sync:enable' });
  Object.assign(worker.cloud, other.cloud);
  worker.listeners.sync.forEach((listener) => listener({ configSync: { newValue: worker.cloud.configSync } }, 'sync'));

  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(worker.local.enabled, true);
  assert.deepEqual(worker.local.blacklist, ['*.example.com']);
  assert.ok(worker.reloaded.length > 0, 'the dark-mode engine is told to reload');
  assert.ok(worker.ports.length > 0, 'the bookmark alarm is re-scheduled');
  assert.ok(worker.local.configSyncSignal, 'an open settings page is told to repaint');
});

test('the replaced copy is kept as a local backup', async () => {
  const worker = createWorker({ local: bag() });
  await worker.ask({ type: 'config-sync:enable' });
  const other = createWorker({ local: bag({ enabled: true }) });
  await other.ask({ type: 'config-sync:enable' });
  Object.assign(worker.cloud, other.cloud);
  worker.listeners.sync.forEach((listener) => listener({ configSync: { newValue: worker.cloud.configSync } }, 'sync'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(worker.local.configSyncBackup, 'the previous copy is kept');
  assert.equal(worker.local.configSyncBackup.sections.enabled, false);
});

test('a keyless payload keeps the API key this machine already has', async () => {
  const worker = createWorker({ local: bag() });
  const other = createWorker({ local: bag() });
  await other.ask({ type: 'config-sync:enable', options: { includeKeys: false } });
  Object.assign(worker.cloud, other.cloud);

  const reply = await worker.ask({ type: 'config-sync:enable' });
  assert.equal(reply.action, 'apply');
  assert.equal(worker.local.translateSettings.models[0].apiKey, 'sk-secret');
});

test('a local edit after the cloud copy wins and is uploaded', async () => {
  const worker = createWorker({ local: bag() });
  await worker.ask({ type: 'config-sync:enable' });
  const before = JSON.parse(worker.cloud['configSync:0']);

  /* The user changes something through the settings page, which is a write to
   * storage.local like any other, and then the worker reconciles. */
  const edited = JSON.parse(JSON.stringify(worker.local.translateSettings));
  edited.targetLang = 'ja-JP';
  await worker.ask({ type: 'config-sync:now' });
  await chrome_local_set(worker, { translateSettings: edited });
  await worker.ask({ type: 'config-sync:now' });
  const after = JSON.parse(worker.cloud['configSync:0']);
  assert.equal(after.sections.translateSettings.targetLang, 'ja-JP');
  assert.ok(after.rev > before.rev, 'the revision moved on');
});

test('a cloud failure is reported and nothing local is touched', async () => {
  const worker = createWorker({ local: bag(), cloudFails: true });
  const reply = await worker.ask({ type: 'config-sync:enable' });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /云端不可用/);
  assert.equal(worker.local.translateSettings.targetLang, 'zh-CN');

  const status = await worker.ask({ type: 'config-sync:status' });
  assert.ok(status.lines.some((line) => line.includes('云端不可用')));
});

test('turning sync off leaves the cloud copy alone and stops the alarm', async () => {
  const worker = createWorker({ local: bag() });
  await worker.ask({ type: 'config-sync:enable' });
  const before = JSON.stringify(worker.cloud);
  assert.equal(worker.alarms.has('codex-config-sync'), true);

  const reply = await worker.ask({ type: 'config-sync:disable' });
  assert.equal(reply.action, 'off');
  assert.equal(JSON.stringify(worker.cloud), before);
  assert.equal(worker.alarms.has('codex-config-sync'), false);
});

test('a bookmark worker that does not answer does not block the sync', async () => {
  const worker = createWorker({ local: bag(), bookmarkPort: false });
  await worker.ask({ type: 'config-sync:enable' });
  const other = createWorker({ local: bag({ enabled: true }) });
  await other.ask({ type: 'config-sync:enable' });
  Object.assign(worker.cloud, other.cloud);
  worker.listeners.sync.forEach((listener) => listener({ configSync: { newValue: worker.cloud.configSync } }, 'sync'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(worker.local.enabled, true);
});

test('the status tells a reader where things stand', async () => {
  const worker = createWorker({ local: bag() });
  const off = await worker.ask({ type: 'config-sync:status' });
  assert.equal(off.state.enabled, false);
  assert.equal(JSON.stringify(off.lines), JSON.stringify(['云端同步未开启']));

  await worker.ask({ type: 'config-sync:enable' });
  const on = await worker.ask({ type: 'config-sync:status' });
  assert.equal(on.state.enabled, true);
  assert.equal(on.state.device.length, 8);
  assert.ok(on.lines.some((line) => line.includes('云端版本')));
});
