const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ENGINE_PATH = path.join(__dirname, '..', 'engine.js');
const SETTINGS_PATH = path.join(__dirname, '..', 'settings.js');

/*
 * The right-click item writes translateSettings.blockedSites, the same list
 * the settings page edits. These tests pin that contract, including the
 * wildcard entry a root domain gets so every subdomain is covered.
 */
function loadEngine(initial) {
  const noop = () => {};
  const listener = { addListener: noop, removeListener: noop };
  const store = initial ? { translateSettings: JSON.parse(JSON.stringify(initial)) } : {};
  const storageArea = {
    get: async (key) => {
      if (key == null) return { ...store };
      const keys = Array.isArray(key) ? key : [key];
      const bag = {};
      for (const name of keys) if (name in store) bag[name] = store[name];
      return bag;
    },
    set: async (patch) => {
      Object.assign(store, JSON.parse(JSON.stringify(patch)));
    },
    remove: async () => {},
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    TextDecoder,
    TextEncoder,
    URL,
    fetch,
    crypto: globalThis.crypto,
    chrome: {
      runtime: {
        onConnect: listener,
        onMessage: listener,
        sendMessage: async () => ({}),
        openOptionsPage: noop,
      },
      storage: { local: storageArea, session: storageArea },
      tabs: {
        onRemoved: listener,
        onUpdated: listener,
        sendMessage: async () => ({}),
        query: async () => [],
      },
      contextMenus: {
        onClicked: listener,
        create: noop,
        update: noop,
        remove: noop,
        removeAll: noop,
      },
      commands: { onCommand: listener },
      notifications: { create: noop },
    },
  };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(SETTINGS_PATH, 'utf8') +
      '\n' +
      fs.readFileSync(ENGINE_PATH, 'utf8') +
      '\nself.__blockedTest = { isTranslateBlockedSite, toggleTranslateBlockedSite };',
    sandbox,
    { filename: ENGINE_PATH }
  );
  return { sandbox, store };
}

const BASE = {
  models: [{ id: 'mock', name: 'Mock', baseUrl: 'http://127.0.0.1:1/v1', model: 'mock', dialect: 'chat' }],
  translateModelId: 'mock',
  blockedSites: [],
};

test('blacklisting a site adds the host and unblocking removes it', async () => {
  const { sandbox, store } = loadEngine(BASE);
  const api = sandbox.__blockedTest;

  assert.equal(await api.isTranslateBlockedSite('https://priceai.cc/official-api'), false);
  assert.equal(await api.toggleTranslateBlockedSite('https://priceai.cc/official-api'), true);
  assert.deepEqual(store.translateSettings.blockedSites, ['priceai.cc']);
  assert.equal(await api.isTranslateBlockedSite('https://priceai.cc/other'), true);

  assert.equal(await api.toggleTranslateBlockedSite('https://priceai.cc/other'), false);
  assert.deepEqual(store.translateSettings.blockedSites, []);
  assert.equal(await api.isTranslateBlockedSite('https://priceai.cc/'), false);
});

test('a wildcard entry covers subdomains and is removed by its own host', async () => {
  const { sandbox, store } = loadEngine({ ...BASE, blockedSites: ['*.example.com'] });
  const api = sandbox.__blockedTest;

  assert.equal(await api.isTranslateBlockedSite('https://docs.example.com/page'), true);
  /* A wildcard keeps covering the apex too, matching the content script. */
  assert.equal(await api.isTranslateBlockedSite('https://example.com/'), true);
  assert.equal(await api.toggleTranslateBlockedSite('https://docs.example.com/page'), false);
  assert.deepEqual(store.translateSettings.blockedSites, []);
});

test('other settings survive the blacklist write', async () => {
  const { sandbox, store } = loadEngine({ ...BASE, targetLang: 'ja', glossary: [{ from: 'a', to: 'b' }] });
  const api = sandbox.__blockedTest;

  await api.toggleTranslateBlockedSite('https://news.site/path');
  assert.equal(store.translateSettings.targetLang, 'ja');
  assert.deepEqual(store.translateSettings.glossary, [{ from: 'a', to: 'b' }]);
  assert.equal(store.translateSettings.translateModelId, 'mock');
});

test('a page with no usable host is left alone', async () => {
  const { sandbox, store } = loadEngine(BASE);
  const api = sandbox.__blockedTest;

  assert.equal(await api.toggleTranslateBlockedSite('chrome://extensions'), false);
  assert.equal(await api.isTranslateBlockedSite(''), false);
  assert.deepEqual(store.translateSettings.blockedSites, []);
});
