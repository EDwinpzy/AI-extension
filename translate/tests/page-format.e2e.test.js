const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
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

  close() {
    if (this.ws) this.ws.close();
  }
}

function startFixtureServer() {
  const translations = new Map([
    ['Alpha beta', '阿尔法 贝塔'],
    ['First line', '第一行'],
    ['Second line', '第二行'],
    ['Hello world today', '你好 世界 今天'],
    ['Line one Line two', '第一行 第二行'],
    ['Token Plan Personal Lite', 'Token 套餐 个人版 精简'],
    ['From ¥39/mo', '¥39/月起'],
    ['Lite metered by 5-hour and 7-day credit windows; discount per official rules.',
      '精简档按 5 小时和 7 天积分窗口计量；折扣以官方实时规则为准。'],
    /*
     * The whole-card sentence only appears when the card is treated as one
     * unit - the misplacement this fixture guards against. Its translation is
     * deliberately long, so writing it into the nowrap title widens the card.
     */
    ['Token Plan Personal Lite From ¥39/mo Lite metered by 5-hour and 7-day credit windows; discount per official rules.',
      'Token 套餐 个人版 精简 每月 39 元起，按 5 小时和 7 天积分窗口计量，折扣与活动价格以官方实时规则为准，版本或预览结束后可能调整或下线。'],
  ]);
  const server = http.createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/v1/chat/completions') {
      let body = '';
      for await (const chunk of request) body += chunk;
      const payload = JSON.parse(body || '{}');
      const user = (payload.messages || []).filter((message) => message.role === 'user').pop();
      const source = String((user && user.content) || '');
      const lines = [];
      const numbered = /^\s*\[(\d+)\]\s*(.*)$/gm;
      let match;
      while ((match = numbered.exec(source))) {
        const index = Number(match[1]);
        const text = match[2].trim();
        lines[index - 1] = '[' + index + '] ' + (translations.get(text) || ('译文' + index));
      }
      const content = lines.filter(Boolean).join('\n');
      if (payload.stream === true) {
        const chunks = lines.filter(Boolean);
        const delay = chunks.length > 12 ? 0 : 70;
        response.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const send = (at) => {
          if (at >= chunks.length) {
            response.write('data: [DONE]\n\n');
            response.end();
            return;
          }
          response.write(
            'data: ' +
              JSON.stringify({ choices: [{ delta: { content: chunks[at] + '\n' } }] }) +
              '\n\n'
          );
          if (delay) setTimeout(() => send(at + 1), delay);
          else send(at + 1);
        };
        send(0);
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({
        choices: [{ message: { content } }],
      }));
      return;
    }

    if (request.url === '/format') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Format fixture</title>
<script>
  window.__translateMarks = [];
  const seenMarks = new WeakSet();
  const recordMarks = () => {
    for (const element of document.querySelectorAll('[data-codex-translated]')) {
      if (seenMarks.has(element)) continue;
      seenMarks.add(element);
      window.__translateMarks.push(performance.now());
    }
  };
  new MutationObserver(recordMarks).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-codex-translated'],
  });
</script>
</head>
<body>
  <p id="spaced">  Alpha   beta  </p>
  <p id="lines">First line<br>Second line</p>
  <p id="pre" style="white-space: pre-wrap">  Line one
  Line two  </p>
  <p id="inline">Hello <strong>world</strong> today</p>
</body>
</html>`);
      return;
    }

    if (request.url === '/long') {
      const paragraphs = Array.from({ length: 520 }, (_, index) => {
        const number = index + 1;
        return '<p id="block-' + number + '">Community story ' + number +
          ': a long page keeps adding readable paragraphs below the first screen.</p>';
      }).join('\n');
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Long fixture</title></head>
<body>${paragraphs}</body>
</html>`);
      return;
    }

    if (request.url === '/cards') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Card fixture</title>
<style>
  body { margin: 0; font: 14px/1.4 system-ui, sans-serif; color: #202829; }
  table { border-collapse: collapse; width: 900px; table-layout: fixed; }
  td { padding: 16px; vertical-align: top; }
  .plan { width: 560px; }
  .grid { display: grid; gap: 8px; }
  .card { display: block; min-width: auto; padding: 12px; border-radius: 8px;
          background: #f7f9f9; text-decoration: none; color: #202829; }
  .name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
          font-weight: 700; }
  .price { margin-left: 6px; font-weight: 700; color: #2f7a4b; }
  .desc { display: block; margin-top: 4px; font-size: 12px; color: #5a6061; }
  .right { width: 300px; }
</style>
</head>
<body>
  <table>
    <tr>
      <td class="plan">
        <div class="grid" id="grid">
          <a class="card" id="card" href="#">
            <span class="name" id="name">Token Plan Personal Lite</span>
            <span class="price" id="price">From ¥39/mo</span>
            <span class="desc" id="desc">Lite metered by 5-hour and 7-day credit windows; discount per official rules.</span>
          </a>
        </div>
      </td>
      <td class="right" id="right">
        <strong>3 coverage items</strong>
        <div>GLM-5, Kimi K2.5, MiniMax M2.5</div>
      </td>
    </tr>
  </table>
</body>
</html>`);
      return;
    }

    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('not found');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, baseUrl: 'http://127.0.0.1:' + address.port });
    });
  });
}

async function safeRemoveProfile(profile) {
  const resolved = path.resolve(profile);
  const tempRoot = path.resolve(os.tmpdir()) + path.sep;
  if (!resolved.startsWith(tempRoot) || !path.basename(resolved).startsWith('ai-extension-format-')) {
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

test('page translation keeps original spaces and line breaks', {
  timeout: 120000,
  skip: findEdge() ? false : 'Microsoft Edge is not installed',
}, async () => {
  const fixture = await startFixtureServer();
  const debugPort = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-extension-format-'));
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
  let page = null;
  let longPage = null;
  try {
    await waitForJson('http://127.0.0.1:' + debugPort + '/json/version', 15000);
    const version = await waitForJson('http://127.0.0.1:' + debugPort + '/json/version', 1000);
    browser = await new CdpClient(version.webSocketDebuggerUrl).open();
    const loaded = await browser.send('Extensions.loadUnpacked', { path: REPO_ROOT });
    const extensionId = loaded && loaded.id;
    assert.ok(extensionId, 'Edge did not return an extension id');

    await browser.send('Target.createTarget', {
      url: 'chrome-extension://' + extensionId + '/translate/options.html',
      background: true,
    });

    const deadline = Date.now() + 15000;
    let workerTarget = null;
    while (Date.now() < deadline && !workerTarget) {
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
    const settings = {
      translateModelId: 'mock-format',
      subtitleModelId: '',
      models: [{
        id: 'mock-format',
        name: 'Mock format',
        kind: 'cloud',
        baseUrl: fixture.baseUrl + '/v1',
        apiKey: 'test-key',
        model: 'mock-format',
        dialect: 'chat',
      }],
      targetLang: 'zh-CN',
      displayMode: 'replace',
      autoTranslateSelection: false,
      disableThinking: true,
      autoTranslateAll: true,
      blockedSites: [],
      glossary: [],
      subtitleEnabled: false,
      modelStamp: 'local-translategemma-2026-09',
      layoutStamp: 'inline-2026-09',
    };
    let configured = null;
    const configDeadline = Date.now() + 10000;
    while (Date.now() < configDeadline) {
      configured = await worker.send('Runtime.evaluate', {
        expression: `chrome.storage.local.set({ translateSettings: ${JSON.stringify(settings)} })`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (!configured.exceptionDetails) break;
      await wait(150);
    }
    if (configured.exceptionDetails) {
      throw new Error(
        (configured.exceptionDetails.exception && configured.exceptionDetails.exception.description) ||
        configured.exceptionDetails.text ||
        'failed to configure the extension'
      );
    }

    const fixtureUrl = fixture.baseUrl + '/format';
    await browser.send('Target.createTarget', { url: fixtureUrl });
    let pageTarget = null;
    const pageDeadline = Date.now() + 15000;
    while (Date.now() < pageDeadline && !pageTarget) {
      const targets = await waitForJson('http://127.0.0.1:' + debugPort + '/json/list', 2000);
      pageTarget = targets.find((target) => target.type === 'page' && target.url === fixtureUrl);
      if (!pageTarget) await wait(150);
    }
    assert.ok(pageTarget, 'fixture page did not open');

    page = await new CdpClient(pageTarget.webSocketDebuggerUrl).open();
    await page.send('Runtime.enable');
    const translated = await page.send('Runtime.evaluate', {
      expression: `(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline) {
          const lines = document.getElementById('lines');
          if (
            document.getElementById('spaced').hasAttribute('data-codex-translated') &&
            lines.textContent.includes('第一行') &&
            lines.textContent.includes('第二行') &&
            document.getElementById('pre').textContent.includes('第一行') &&
            document.getElementById('inline').textContent.includes('你好')
          ) break;
          await sleep(100);
        }
        const spaced = document.getElementById('spaced');
        const lines = document.getElementById('lines');
        const pre = document.getElementById('pre');
        const inline = document.getElementById('inline');
        return {
          spacedText: spaced.textContent,
          spacedNodes: Array.from(spaced.childNodes).map((node) => node.nodeValue),
          lineText: lines.textContent,
          lineChildren: Array.from(lines.childNodes).map((node) => ({
            type: node.nodeType,
            name: node.nodeName,
            value: node.nodeValue,
          })),
          preText: pre.textContent,
          inlineText: inline.textContent,
          strongText: inline.querySelector('strong').textContent,
          marks: Array.isArray(window.__translateMarks) ? window.__translateMarks.slice() : [],
        };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (translated.exceptionDetails) {
      throw new Error(translated.exceptionDetails.text || 'fixture evaluation failed');
    }
    const value = translated.result.value;

    assert.equal(value.spacedText, '  阿尔法 贝塔  ', 'leading/trailing spaces changed');
    assert.deepEqual(value.spacedNodes, ['  阿尔法 贝塔  '], 'text node was split or trimmed');
    assert.equal(value.lineText, '第一行第二行', 'line translations were not both written');
    assert.equal(value.lineChildren.length, 3, 'line break was added or removed');
    assert.equal(value.lineChildren[0].value, '第一行');
    assert.equal(value.lineChildren[1].name, 'BR');
    assert.equal(value.lineChildren[2].value, '第二行');
    assert.equal(value.preText, '  第一行\n  第二行  ', 'pre-wrap line breaks changed');
    assert.equal(value.inlineText, '你好 世界 今天 ', 'inline block trailing space was lost');
    assert.equal(value.strongText, '', 'replaced inline text was left behind');
    assert.ok(value.marks.length >= 3, 'streamed translations did not mark every block');
    assert.ok(
      value.marks[value.marks.length - 1] - value.marks[0] >= 100,
      'translations were painted only after the whole batch arrived'
    );

    const restored = await worker.send('Runtime.evaluate', {
      expression: `(async () => {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((item) => item.url === ${JSON.stringify(fixtureUrl)});
        if (!tab) throw new Error('fixture tab not found');
        await chrome.tabs.sendMessage(tab.id, { type: 'translate:restore-page' });
        await new Promise((resolve) => setTimeout(resolve, 250));
        return { ok: true };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (restored.exceptionDetails) {
      throw new Error(restored.exceptionDetails.text || 'restore failed');
    }

    const original = await page.send('Runtime.evaluate', {
      expression: `(() => {
        const spaced = document.getElementById('spaced');
        const lines = document.getElementById('lines');
        const pre = document.getElementById('pre');
        const inline = document.getElementById('inline');
        return {
          spacedText: spaced.textContent,
          lineHtml: lines.innerHTML,
          preText: pre.textContent,
          inlineText: inline.textContent,
          strongText: inline.querySelector('strong').textContent,
          marked: document.querySelectorAll('[data-codex-translated]').length,
        };
      })()`,
      returnByValue: true,
    });
    const restoredValue = original.result.value;
    assert.equal(restoredValue.spacedText, '  Alpha   beta  ', 'restore did not recover exact spaces');
    assert.equal(restoredValue.lineHtml, 'First line<br>Second line', 'restore changed line breaks');
    assert.equal(restoredValue.preText, '  Line one\n  Line two  ', 'restore changed pre-wrap lines');
    assert.equal(restoredValue.inlineText, 'Hello world today', 'restore did not recover inline text');
    assert.equal(restoredValue.strongText, 'world', 'restore did not recover inline markup');
    assert.equal(restoredValue.marked, 0, 'translation marks were left behind');

    const bilingual = await worker.send('Runtime.evaluate', {
      expression: `(async () => {
        const bag = await chrome.storage.local.get('translateSettings');
        bag.translateSettings.displayMode = 'bilingual';
        await chrome.storage.local.set({ translateSettings: bag.translateSettings });
        await new Promise((resolve) => setTimeout(resolve, 200));
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((item) => item.url === ${JSON.stringify(fixtureUrl)});
        if (!tab) throw new Error('fixture tab not found');
        await chrome.tabs.sendMessage(tab.id, { type: 'translate:translate-page' });
        return { ok: true };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (bilingual.exceptionDetails) {
      throw new Error(bilingual.exceptionDetails.text || 'bilingual translation failed');
    }

    const bilingualValue = await page.send('Runtime.evaluate', {
      expression: `(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline) {
          const lines = document.getElementById('lines');
          if (lines.textContent.includes('第一行') && lines.textContent.includes('第二行')) break;
          await sleep(100);
        }
        const spaced = document.getElementById('spaced');
        const lines = document.getElementById('lines');
        const pre = document.getElementById('pre');
        const inline = document.getElementById('inline');
        return {
          spacedText: spaced.textContent,
          lineChildren: Array.from(lines.childNodes).map((node) => ({
            type: node.nodeType,
            name: node.nodeName,
            value: node.nodeValue,
          })),
          preText: pre.textContent,
          inlineText: inline.textContent,
          strongText: inline.querySelector('strong').textContent,
        };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (bilingualValue.exceptionDetails) {
      throw new Error(bilingualValue.exceptionDetails.text || 'bilingual evaluation failed');
    }
    const bilingualState = bilingualValue.result.value;
    assert.ok(
      bilingualState.spacedText.startsWith('  Alpha   beta  '),
      'bilingual mode changed the original spacing'
    );
    assert.ok(bilingualState.spacedText.includes('阿尔法 贝塔'));
    assert.equal(bilingualState.lineChildren.length, 3, 'bilingual mode changed line breaks');
    assert.ok(bilingualState.lineChildren[0].value.startsWith('First line'));
    assert.equal(bilingualState.lineChildren[1].name, 'BR');
    assert.ok(bilingualState.lineChildren[2].value.startsWith('Second line'));
    assert.ok(bilingualState.preText.startsWith('  Line one\n  Line two  '));
    assert.ok(bilingualState.inlineText.startsWith('Hello world today'));
    assert.equal(bilingualState.strongText, 'world', 'bilingual mode changed inline markup');

    await worker.send('Runtime.evaluate', {
      expression: `(async () => {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((item) => item.url === ${JSON.stringify(fixtureUrl)});
        if (!tab) throw new Error('fixture tab not found');
        await chrome.tabs.sendMessage(tab.id, { type: 'translate:restore-page' });
        return { ok: true };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });

    /*
     * A long page is capped at 500 units per pass. The rest has to be picked
     * up by scrolling, not by a childList mutation: this fixture never adds a
     * node after load.
     */
    const longUrl = fixture.baseUrl + '/long';
    await browser.send('Target.createTarget', { url: longUrl });
    let longTarget = null;
    const longDeadline = Date.now() + 15000;
    while (Date.now() < longDeadline && !longTarget) {
      const targets = await waitForJson('http://127.0.0.1:' + debugPort + '/json/list', 2000);
      longTarget = targets.find((target) => target.type === 'page' && target.url === longUrl);
      if (!longTarget) await wait(150);
    }
    assert.ok(longTarget, 'long fixture page did not open');

    longPage = await new CdpClient(longTarget.webSocketDebuggerUrl).open();
    await longPage.send('Runtime.enable');
    const initialLong = await longPage.send('Runtime.evaluate', {
      expression: `(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
          if (document.querySelectorAll('[data-codex-translated]').length >= 480) break;
          await sleep(100);
        }
        return {
          marked: document.querySelectorAll('[data-codex-translated]').length,
          bottomMarked: document.getElementById('block-520').hasAttribute('data-codex-translated'),
          height: document.documentElement.scrollHeight,
        };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (initialLong.exceptionDetails) {
      throw new Error(initialLong.exceptionDetails.text || 'long fixture evaluation failed');
    }
    const beforeScroll = initialLong.result.value;
    assert.ok(beforeScroll.marked >= 480, 'initial pass did not translate the first 500 blocks');
    assert.equal(beforeScroll.bottomMarked, false, 'bottom block was translated before it was reached');

    const scrolled = await longPage.send('Runtime.evaluate', {
      expression: `(() => {
        window.scrollTo(0, document.documentElement.scrollHeight);
        return { y: window.scrollY, height: document.documentElement.scrollHeight };
      })()`,
      returnByValue: true,
    });
    if (scrolled.exceptionDetails) {
      throw new Error(scrolled.exceptionDetails.text || 'long fixture scroll failed');
    }
    assert.ok(scrolled.result.value.y > 0, 'long fixture did not scroll');

    const afterScroll = await longPage.send('Runtime.evaluate', {
      expression: `(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const deadline = Date.now() + 25000;
        while (Date.now() < deadline) {
          if (document.getElementById('block-520').hasAttribute('data-codex-translated')) break;
          await sleep(150);
        }
        return {
          marked: document.getElementById('block-520').hasAttribute('data-codex-translated'),
          text: document.getElementById('block-520').textContent,
          state: document.documentElement.getAttribute('data-codex-translate-state'),
        };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (afterScroll.exceptionDetails) {
      throw new Error(afterScroll.exceptionDetails.text || 'long fixture catch-up failed');
    }
    const afterValue = afterScroll.result.value;
    assert.equal(
      afterValue.marked,
      true,
      'scrolling did not translate the next batch: ' + JSON.stringify(afterValue)
    );

    /*
     * A plan card is a stack of separate boxes, not one sentence. Sending it
     * as one unit wrote the whole translation into the nowrap title, which
     * widened the card past its column and covered the next cell.
     */
    const cardsUrl = fixture.baseUrl + '/cards';
    /* The bilingual pass above changed the shared setting; the card fixture is
     * about replace mode, which is where the nowrap title used to widen. */
    await worker.send('Runtime.evaluate', {
      expression: `(async () => {
        const bag = await chrome.storage.local.get('translateSettings');
        bag.translateSettings.displayMode = 'replace';
        await chrome.storage.local.set({ translateSettings: bag.translateSettings });
        await new Promise((resolve) => setTimeout(resolve, 200));
        return { ok: true };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    await browser.send('Target.createTarget', { url: cardsUrl });
    let cardsTarget = null;
    const cardsDeadline = Date.now() + 15000;
    while (Date.now() < cardsDeadline && !cardsTarget) {
      const targets = await waitForJson('http://127.0.0.1:' + debugPort + '/json/list', 2000);
      cardsTarget = targets.find((target) => target.type === 'page' && target.url === cardsUrl);
      if (!cardsTarget) await wait(150);
    }
    assert.ok(cardsTarget, 'card fixture page did not open');

    const cardsPage = await new CdpClient(cardsTarget.webSocketDebuggerUrl).open();
    await cardsPage.send('Runtime.enable');
    const cardsValue = await cardsPage.send('Runtime.evaluate', {
      expression: `(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const deadline = Date.now() + 20000;
        const name = document.getElementById('name');
        while (Date.now() < deadline) {
          if (
            name.textContent.includes('精简') &&
            document.getElementById('price').textContent.includes('39') &&
            document.getElementById('desc').textContent.includes('积分')
          ) break;
          await sleep(100);
        }
        const card = document.getElementById('card');
        const grid = document.getElementById('grid');
        const right = document.getElementById('right');
        const desc = document.getElementById('desc');
        const price = document.getElementById('price');
        return {
          name: name.textContent,
          price: price.textContent,
          desc: desc.textContent,
          cardWidth: card.getBoundingClientRect().width,
          cardScrollWidth: card.scrollWidth,
          gridWidth: grid.getBoundingClientRect().width,
          rightLeft: right.getBoundingClientRect().left,
          cardRight: card.getBoundingClientRect().right,
          cardText: card.textContent,
        };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (cardsValue.exceptionDetails) {
      throw new Error(cardsValue.exceptionDetails.text || 'card fixture evaluation failed');
    }
    const cardState = cardsValue.result.value;
    assert.ok(cardState.name.includes('精简'), 'card title was not translated');
    assert.ok(cardState.price.includes('39'), 'card price was not translated');
    assert.ok(cardState.desc.includes('积分'), 'card description was not translated');
    assert.ok(
      cardState.cardText.length < 160,
      'card was translated as one sentence instead of separate boxes: ' + cardState.cardText
    );
    assert.ok(
      Math.abs(cardState.cardWidth - cardState.gridWidth) <= 1,
      'translated card no longer matches its column: ' + JSON.stringify(cardState)
    );
    assert.ok(
      cardState.cardScrollWidth <= cardState.gridWidth + 1,
      'translated card overflows its column: ' + JSON.stringify(cardState)
    );
    assert.ok(
      cardState.cardRight <= cardState.rightLeft,
      'translated card covers the next cell: ' + JSON.stringify(cardState)
    );

    await worker.send('Runtime.evaluate', {
      expression: `(async () => {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((item) => item.url === ${JSON.stringify(cardsUrl)});
        if (!tab) throw new Error('card fixture tab not found');
        await chrome.tabs.sendMessage(tab.id, { type: 'translate:restore-page' });
        await new Promise((resolve) => setTimeout(resolve, 250));
        return { ok: true };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    const cardOriginal = await cardsPage.send('Runtime.evaluate', {
      expression: `(() => ({
        name: document.getElementById('name').textContent,
        price: document.getElementById('price').textContent,
        desc: document.getElementById('desc').textContent,
        marked: document.querySelectorAll('[data-codex-translated]').length,
      }))()`,
      returnByValue: true,
    });
    assert.deepEqual(cardOriginal.result.value, {
      name: 'Token Plan Personal Lite',
      price: 'From ¥39/mo',
      desc: 'Lite metered by 5-hour and 7-day credit windows; discount per official rules.',
      marked: 0,
    });
    cardsPage.close();
  } finally {
    if (browser) {
      try { await browser.send('Browser.close'); } catch (error) {}
      browser.close();
    }
    if (worker) worker.close();
    if (page) page.close();
    if (longPage) longPage.close();
    await wait(300);
    if (edge.pid) {
      spawnSync('taskkill', ['/PID', String(edge.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    }
    await new Promise((resolve) => fixture.server.close(resolve));
    await safeRemoveProfile(profile);
  }
});
