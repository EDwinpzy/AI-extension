const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'config-sync.js'), 'utf8');

const context = vm.createContext({ console, JSON, Math, Number, String, Object, Array, Date });
vm.runInContext(SOURCE + '\n;globalThis.__sync = {' +
  'CONFIG_SYNC_PART_BYTES, CONFIG_SYNC_PART_PREFIX, CONFIG_SYNC_META_KEY,' +
  'SYNCED_LOCAL_KEYS, buildPayload, canonicalText, chunkText, configSyncDefaults, createDeviceId,' +
  'decodePayload, decideOnLocal, decideOnRemote, describeState, hashText,' +
  'patchFromPayload, planUpload, sanitizeSyncState, stateAfterApply, stateAfterPush,' +
  '};', context, { filename: 'config-sync.js' });

const sync = context.__sync;

/*
 * Objects built inside the vm carry that realm's prototypes, so node's deep
 * equality refuses to compare them with the plain objects a test writes.
 * Comparing the JSON text asks the same question without the realm in the way.
 */
function same(actual, expected) {
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
}

const MODEL_A = {
  id: 'cloud-a',
  name: 'Cloud A',
  kind: 'cloud',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-secret-a',
  model: 'model-a',
};

const MODEL_B = {
  id: 'local-b',
  name: 'Local B',
  kind: 'local',
  baseUrl: 'http://127.0.0.1:11434/v1',
  apiKey: '',
  model: 'b:4b',
};

function bag(extra) {
  return Object.assign(
    {
      translateSettings: {
        translateModelId: 'cloud-a',
        subtitleModelId: '',
        models: [MODEL_A, MODEL_B],
        targetLang: 'zh-CN',
        glossary: [{ from: 'Prompt', to: '提示词' }],
        blockedSites: ['chatgpt.com'],
      },
      bookmarkSettings: { autoEnabled: true, bookmarkModelId: 'cloud-a', intervalHours: 6 },
      enabled: true,
      blacklist: ['*.example.com'],
      /* Runtime keys that must never travel. */
      translateCache: { 'hello': '你好' },
      lastOrganize: { time: 1 },
    },
    extra || {}
  );
}

test('a payload carries the configuration and nothing else', () => {
  const payload = sync.buildPayload(bag(), { rev: 0, now: 1000, device: 'abcd1234' });
  assert.equal(payload.v, 1);
  assert.equal(payload.rev, 1);
  assert.equal(payload.device, 'abcd1234');
  same(Object.keys(payload.sections).sort(), ['blacklist', 'bookmarkSettings', 'enabled', 'translateSettings']);
  assert.equal('translateCache' in payload.sections, false);
  assert.equal('lastOrganize' in payload.sections, false);
});

test('the revision only ever goes up', () => {
  assert.equal(sync.buildPayload(bag(), { rev: 7, now: 1 }).rev, 8);
  assert.equal(sync.buildPayload(bag(), { rev: 0, now: 1 }).rev, 1);
});

test('API keys stay out of a payload when they are not wanted', () => {
  const payload = sync.buildPayload(bag(), { rev: 0, now: 1, includeKeys: false });
  assert.equal(payload.keys, false);
  assert.equal(payload.sections.translateSettings.models[0].apiKey, '');
  assert.equal(payload.sections.translateSettings.models[0].baseUrl, MODEL_A.baseUrl);
});

test('key order does not change the hash', () => {
  const one = sync.hashText(sync.canonicalText({ a: 1, b: [1, 2] }));
  const two = sync.hashText(sync.canonicalText({ b: [1, 2], a: 1 }));
  assert.equal(one, two);
  const three = sync.hashText(sync.canonicalText({ a: 1, b: [2, 1] }));
  assert.notEqual(one, three);
});

test('a part never exceeds the storage.sync item limit', () => {
  const text = JSON.stringify({ sections: { translateSettings: { glossary: Array.from({ length: 900 }, (unused, index) => ({ from: 'term-' + index, to: '译法-' + index })) } } });
  const parts = sync.chunkText(text, sync.CONFIG_SYNC_PART_BYTES);
  assert.ok(parts.length > 1, 'expected more than one part');
  parts.forEach((part) => {
    /* Quotes plus every character at its JSON size. */
    const bytes = 2 + Array.from(part).reduce((total, character) => {
      const code = character.codePointAt(0);
      if (character === '"' || character === '\\') return total + 2;
      if (code < 0x20) return total + 6;
      if (code < 0x80) return total + 1;
      if (code < 0x800) return total + 2;
      if (code < 0x10000) return total + 3;
      return total + 4;
    }, 0);
    assert.ok(bytes <= sync.CONFIG_SYNC_PART_BYTES, 'part too large: ' + bytes);
  });
  assert.equal(parts.join(''), text);
});

test('an upload names every part and drops the ones it no longer needs', () => {
  const payload = sync.buildPayload(bag(), { rev: 0, now: 1, device: 'dev' });
  const plan = sync.planUpload(payload, 5);
  assert.equal(plan.set[sync.CONFIG_SYNC_META_KEY].parts, plan.parts);
  same(plan.remove, [
    sync.CONFIG_SYNC_PART_PREFIX + '1',
    sync.CONFIG_SYNC_PART_PREFIX + '2',
    sync.CONFIG_SYNC_PART_PREFIX + '3',
    sync.CONFIG_SYNC_PART_PREFIX + '4',
  ]);
  assert.equal(plan.remove.includes(sync.CONFIG_SYNC_PART_PREFIX + '0'), false);
});

test('a payload survives the round trip through storage.sync', () => {
  const payload = sync.buildPayload(bag(), { rev: 3, now: 1234, device: 'dev' });
  const plan = sync.planUpload(payload, 0);
  const decoded = sync.decodePayload(plan.set);
  same(decoded, payload);
});

test('a payload whose parts do not add up is refused', () => {
  const payload = sync.buildPayload(bag(), { rev: 1, now: 1, device: 'dev' });
  const plan = sync.planUpload(payload, 0);
  const broken = Object.assign({}, plan.set);
  delete broken[sync.CONFIG_SYNC_PART_PREFIX + '0'];
  assert.equal(sync.decodePayload(broken), null);
});

test('a payload whose content no longer matches its hash is refused', () => {
  const payload = sync.buildPayload(bag(), { rev: 1, now: 1, device: 'dev' });
  const plan = sync.planUpload(payload, 0);
  const tampered = Object.assign({}, plan.set);
  tampered[sync.CONFIG_SYNC_PART_PREFIX + '0'] = tampered[sync.CONFIG_SYNC_PART_PREFIX + '0'].replace('zh-CN', 'ja-JP');
  assert.equal(sync.decodePayload(tampered), null);
});

test('a payload from another schema version is refused', () => {
  const payload = sync.buildPayload(bag(), { rev: 1, now: 1, device: 'dev' });
  const plan = sync.planUpload(Object.assign({}, payload, { v: 99 }), 0);
  assert.equal(sync.decodePayload(plan.set), null);
});

test('a patch only writes the sections the payload carries', () => {
  const payload = sync.buildPayload({ translateSettings: bag().translateSettings }, { rev: 1, now: 1 });
  const result = sync.patchFromPayload(payload, {});
  same(Object.keys(result.patch), ['translateSettings']);
  assert.equal('enabled' in result.patch, false);
});

test('a keyless payload keeps the API keys this machine already has', () => {
  const payload = sync.buildPayload(bag(), { rev: 1, now: 1, includeKeys: false });
  const result = sync.patchFromPayload(payload, bag());
  assert.equal(result.patch.translateSettings.models[0].apiKey, 'sk-secret-a');
  assert.equal(result.notes.length, 1);
});

test('a keyless payload leaves a machine that has no key without one', () => {
  const payload = sync.buildPayload(bag(), { rev: 1, now: 1, includeKeys: false });
  const local = bag();
  local.translateSettings = Object.assign({}, local.translateSettings, {
    models: [Object.assign({}, MODEL_A, { apiKey: '' }), MODEL_B],
  });
  const result = sync.patchFromPayload(payload, local);
  assert.equal(result.patch.translateSettings.models[0].apiKey, '');
});

test('a payload with keys replaces the local key', () => {
  const payload = sync.buildPayload(bag(), { rev: 1, now: 1, includeKeys: true });
  const local = bag();
  local.translateSettings = Object.assign({}, local.translateSettings, {
    models: [Object.assign({}, MODEL_A, { apiKey: 'sk-old' }), MODEL_B],
  });
  const result = sync.patchFromPayload(payload, local);
  assert.equal(result.patch.translateSettings.models[0].apiKey, 'sk-secret-a');
});

test('an unchanged configuration is not uploaded again', () => {
  const payload = sync.buildPayload(bag(), { rev: 1, now: 1 });
  const state = sync.stateAfterPush(sync.configSyncDefaults(), payload, 1);
  const decision = sync.decideOnLocal(state, bag(), { includeKeys: true });
  assert.equal(decision.action, 'skip');
  assert.equal(decision.reason, 'unchanged');
});

test('a changed configuration is uploaded', () => {
  const payload = sync.buildPayload(bag(), { rev: 1, now: 1 });
  const state = sync.stateAfterPush(sync.configSyncDefaults(), payload, 1);
  const next = bag();
  next.translateSettings = Object.assign({}, next.translateSettings, { targetLang: 'ja-JP' });
  const decision = sync.decideOnLocal(state, next, { includeKeys: true });
  assert.equal(decision.action, 'push');
  assert.notEqual(decision.hash, payload.hash);
});

test('turning the API key switch off is a change of its own', () => {
  const payload = sync.buildPayload(bag(), { rev: 1, now: 1, includeKeys: true });
  const state = sync.stateAfterPush(sync.configSyncDefaults(), payload, 1);
  const decision = sync.decideOnLocal(state, bag(), { includeKeys: false });
  assert.equal(decision.action, 'push');
});

test('the install ignores its own write coming back', () => {
  const payload = sync.buildPayload(bag(), { rev: 1, now: 1000, device: 'dev' });
  const state = sync.stateAfterPush(sync.configSyncDefaults(), payload, 1000);
  same(sync.decideOnRemote(state, payload), { action: 'ignore', reason: 'own-write' });
});

test('a payload already applied is ignored', () => {
  const payload = sync.buildPayload(bag(), { rev: 1, now: 1000, device: 'other' });
  const state = sync.stateAfterApply(sync.configSyncDefaults(), payload, 1000);
  same(sync.decideOnRemote(state, payload), { action: 'ignore', reason: 'already-applied' });
});

test('a newer cloud payload replaces the local copy', () => {
  const state = sync.sanitizeSyncState({ lastLocalChangeAt: 1000 });
  const payload = sync.buildPayload(bag(), { rev: 2, now: 5000, device: 'other' });
  same(sync.decideOnRemote(state, payload), { action: 'apply', reason: 'remote-newer' });
});

test('an edit the cloud has not seen is uploaded', () => {
  const payload = sync.buildPayload(bag(), { rev: 1, now: 1000, device: 'dev' });
  const state = sync.stateAfterPush(sync.configSyncDefaults(), payload, 1000);
  const next = bag();
  next.translateSettings = Object.assign({}, next.translateSettings, { targetLang: 'ja-JP' });
  const local = sync.decideOnLocal(state, next, { includeKeys: true });
  same(sync.decideOnRemote(state, payload, { localHash: local.hash }), { action: 'push', reason: 'local-unsent' });
});

test('an install with no baseline takes the cloud copy', () => {
  const payload = sync.buildPayload(bag(), { rev: 1, now: 1000, device: 'other' });
  const local = sync.decideOnLocal(sync.configSyncDefaults(), bag(), { includeKeys: true });
  same(sync.decideOnRemote(sync.configSyncDefaults(), payload, { localHash: local.hash }), { action: 'apply', reason: 'remote-newer' });
});

test('an unchanged local copy is not treated as an unsent edit', () => {
  const payload = sync.buildPayload(bag(), { rev: 1, now: 1000, device: 'dev' });
  const state = sync.stateAfterPush(sync.configSyncDefaults(), payload, 1000);
  const local = sync.decideOnLocal(state, bag(), { includeKeys: true });
  same(sync.decideOnRemote(state, payload, { localHash: local.hash }), { action: 'ignore', reason: 'own-write' });
});

test('a local write newer than the cloud wins', () => {
  const state = sync.sanitizeSyncState({ lastLocalChangeAt: 9000 });
  const payload = sync.buildPayload(bag(), { rev: 2, now: 5000, device: 'other' });
  same(sync.decideOnRemote(state, payload), { action: 'push', reason: 'local-newer' });
});

test('an empty cloud asks for an upload', () => {
  same(sync.decideOnRemote(sync.configSyncDefaults(), null), { action: 'push', reason: 'cloud-empty' });
});

test('applying a payload clears the pending local change', () => {
  const state = sync.sanitizeSyncState({ lastLocalChangeAt: 9000 });
  const payload = sync.buildPayload(bag(), { rev: 2, now: 5000 });
  const next = sync.stateAfterApply(state, payload, 5000);
  assert.equal(next.lastLocalChangeAt, 0);
  assert.equal(next.lastAppliedHash, payload.hash);
  assert.equal(next.lastKnownRev, payload.rev);
});

test('a stored state is checked field by field', () => {
  const state = sync.sanitizeSyncState({
    enabled: 'yes',
    includeKeys: 0,
    device: 42,
    lastPushedAt: -5,
    lastKnownRev: 'many',
    lastError: 'x'.repeat(1000),
  });
  assert.equal(state.enabled, false);
  assert.equal(state.includeKeys, true);
  assert.equal(state.device, '');
  assert.equal(state.lastPushedAt, 0);
  assert.equal(state.lastKnownRev, 0);
  assert.equal(state.lastError.length, 300);
});

test('a device id is eight characters of an unambiguous alphabet', () => {
  const id = sync.createDeviceId(() => 0.5);
  assert.equal(id.length, 8);
  assert.match(id, /^[a-z2-9]{8}$/);
  assert.notEqual(sync.createDeviceId(() => 0.1), sync.createDeviceId(() => 0.9));
});

test('the status lines say what a reader needs', () => {
  const off = sync.describeState(sync.configSyncDefaults(), null, 1000);
  same(off, ['云端同步未开启']);

  const state = sync.sanitizeSyncState({ enabled: true, lastPushedAt: 1000, lastError: '网络错误' });
  const lines = sync.describeState(state, { meta: { rev: 3, parts: 2, bytes: 9000 } }, 1000 + 120000);
  assert.ok(lines.some((line) => line.includes('网络错误')));
  assert.ok(lines.some((line) => line.includes('2 分钟前')));
  assert.ok(lines.some((line) => line.includes('第 3 版')));
});
