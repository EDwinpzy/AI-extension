const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ENGINE_PATH = path.join(__dirname, '..', 'engine.js');

function loadEngine() {
  const source = fs.readFileSync(ENGINE_PATH, 'utf8');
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
    NO_THINK_PARAMS: {},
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
    source + '\nself.__streamTest = { createNumberedLineStream, callModelStream };',
    sandbox,
    { filename: ENGINE_PATH }
  );
  return sandbox;
}

function sseResponse(chunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

test('numbered line stream emits each line before the next one starts', () => {
  const engine = loadEngine();
  const emitted = [];
  const stream = engine.__streamTest.createNumberedLineStream(3, (index, text) => {
    emitted.push({ index, text });
  });

  stream.push('[1] 第一');
  stream.push('行');
  assert.deepEqual(emitted, [], 'an unfinished line must not be painted yet');
  stream.push('\n[2] 第二');
  assert.deepEqual(emitted, [{ index: 0, text: '第一行' }]);
  stream.push('行\n[3] 第三行\n');
  assert.deepEqual(emitted, [
    { index: 0, text: '第一行' },
    { index: 1, text: '第二行' },
    { index: 2, text: '第三行' },
  ]);
  stream.end();
  assert.deepEqual(emitted, [
    { index: 0, text: '第一行' },
    { index: 1, text: '第二行' },
    { index: 2, text: '第三行' },
  ]);
});

test('streaming chat response returns numbered lines as they arrive', async () => {
  const engine = loadEngine();
  const emitted = [];
  engine.fetch = async () =>
    sseResponse([
      'data: {"choices":[{"delta":{"content":"[1] 你好\\n"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"[2] 世界\\n"}}]}\n\n',
      'data: [DONE]\n\n',
    ]);

  const raw = await engine.__streamTest.callModelStream(
    [
      { role: 'system', content: 'Translate.' },
      { role: 'user', content: '[1] Hello\n[2] World' },
    ],
    {
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: '',
      model: 'mock',
      dialect: 'chat',
      disableThinking: true,
      timeoutMs: 5000,
      maxTokens: 256,
      count: 2,
    },
    (index, text) => emitted.push({ index, text })
  );

  assert.equal(raw, '[1] 你好\n[2] 世界\n');
  assert.deepEqual(emitted, [
    { index: 0, text: '你好' },
    { index: 1, text: '世界' },
  ]);
});

test('streaming path leaves a non-SSE JSON response intact', async () => {
  const engine = loadEngine();
  const emitted = [];
  engine.fetch = async () =>
    new Response(
      JSON.stringify({ choices: [{ message: { content: '[1] 你好' } }] }),
      { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } }
    );

  const raw = await engine.__streamTest.callModelStream(
    [{ role: 'user', content: '[1] Hello' }],
    {
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: '',
      model: 'mock',
      dialect: 'chat',
      disableThinking: true,
      timeoutMs: 5000,
      maxTokens: 256,
      count: 1,
    },
    (index, text) => emitted.push({ index, text })
  );

  assert.equal(raw, '[1] 你好');
  assert.deepEqual(emitted, [], 'a JSON fallback is applied by the final parse');
});
