const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ENGINE_PATH = path.join(__dirname, '..', 'engine.js');
const SETTINGS_PATH = path.join(__dirname, '..', 'settings.js');

/*
 * The "thinking off" switch and the page slicing are the two things that
 * decide how long a reader waits for a translated page. Both are measured
 * against a live gateway, so these tests pin the behaviour that came out of
 * that: the page asks for the switch with the one field name a provider is
 * measured to honour, and everything else keeps the vocabulary it had.
 */
function loadEngine() {
  const noop = () => {};
  const listener = { addListener: noop, removeListener: noop };
  const storageArea = {
    get: async () => ({}),
    set: async () => {},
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
      '\nself.__thinkTest = { dialectRequest, NO_THINK_PARAMS, NO_THINK_PRIMARY_PARAMS, NO_THINK_FALLBACK_PARAMS };',
    sandbox,
    { filename: ENGINE_PATH }
  );
  return sandbox;
}

test('the page asks for the switch with the fields a provider honours', () => {
  const engine = loadEngine();
  const request = engine.__thinkTest.dialectRequest(
    'chat',
    'http://127.0.0.1:3425/v1',
    'trae-cn/glm-5.3-flashx',
    [{ role: 'user', content: '[1] Hello' }],
    '',
    true,
    1024,
    engine.__thinkTest.NO_THINK_PRIMARY_PARAMS
  );

  assert.equal(request.body.reasoning.effort, 'none');
  assert.equal(request.body.reasoning_effort, 'none');
  assert.equal(
    request.body.chat_template_kwargs,
    undefined,
    'the names a provider is measured to ignore are only sent on the retry'
  );
  assert.equal(request.body.enable_thinking, undefined);
  assert.equal(request.body.thinking, undefined);
});

test('the retry body keeps the fields that work and adds the rest', () => {
  const engine = loadEngine();
  const request = engine.__thinkTest.dialectRequest(
    'chat',
    'http://127.0.0.1:3425/v1',
    'mock',
    [{ role: 'user', content: '[1] Hello' }],
    '',
    true,
    1024,
    engine.__thinkTest.NO_THINK_FALLBACK_PARAMS
  );

  assert.equal(request.body.reasoning.effort, 'none');
  assert.equal(request.body.reasoning_effort, 'none');
  assert.equal(request.body.chat_template_kwargs.reasoning_effort, 'no_think');
  assert.equal(request.body.enable_thinking, false);
  assert.equal(request.body.thinking.type, 'disabled');
});

test('the default vocabulary still carries every name other callers rely on', () => {
  const engine = loadEngine();
  const request = engine.__thinkTest.dialectRequest(
    'chat',
    'http://127.0.0.1:3425/v1',
    'mock',
    [{ role: 'user', content: '[1] Hello' }],
    '',
    true,
    1024
  );

  assert.equal(request.body.reasoning.effort, 'none');
  assert.equal(request.body.reasoning_effort, 'none');
  assert.equal(request.body.chat_template_kwargs.reasoning_effort, 'no_think');
  assert.equal(request.body.enable_thinking, false);
  assert.equal(request.body.thinking.type, 'disabled');
});

test('the switch is left out entirely when it is turned off', () => {
  const engine = loadEngine();
  const request = engine.__thinkTest.dialectRequest(
    'chat',
    'http://127.0.0.1:3425/v1',
    'mock',
    [{ role: 'user', content: '[1] Hello' }],
    '',
    false,
    1024
  );

  assert.equal(request.body.reasoning, undefined);
  assert.equal(request.body.reasoning_effort, undefined);
  assert.equal(request.body.enable_thinking, undefined);
});

test('the page translation tells the worker it is a page', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
  assert.ok(
    /type: 'translate:batch-stream',[\s\S]*?purpose: 'page'/.test(source),
    'the streaming page call has to say it is a page'
  );
  assert.ok(
    /type: 'translate:batch',[\s\S]*?purpose: 'page'/.test(source),
    'the page call has to say it is a page'
  );
});

test('the batch sizes stay as they were', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
  const first = /const BATCH_FIRST_UNITS = (\d+);/.exec(source);
  const rest = /const BATCH_UNITS = (\d+);/.exec(source);
  assert.ok(first, 'the first batch size is not declared');
  assert.ok(rest, 'the batch size is not declared');

  /*
   * Smaller batches were measured in a real browser on 2026-12-03 and lost:
   * the first screen landed no sooner and the page landed far later. These
   * numbers are the ones that were measured to be the best of what was
   * tried, so a change here has to be measured again before it is made.
   */
  assert.equal(Number(rest[1]), 40, 'the page travels in full-size batches');
  assert.equal(Number(first[1]), 8, 'the first screen is a short batch');
});


