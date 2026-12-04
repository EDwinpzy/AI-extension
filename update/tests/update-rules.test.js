const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'update-rules.js'), 'utf8');

const context = vm.createContext({ console, JSON, Math, Number, String, Object, Array, Date });
vm.runInContext(SOURCE + '\n;globalThis.__update = {' +
  'UPDATE_ALARM, UPDATE_DEFAULT_INTERVAL_MINUTES, UPDATE_STATE_KEY, compareVersions,' +
  'decideOnRelease, describeUpdateState, isNewerVersion, parseVersion, pickRelease,' +
  'sanitizeUpdateState, stateAfterCheck, stateAfterFailure, summarizeNotes,' +
  'updateStateDefaults, verifyDownload,' +
  '};', context, { filename: 'update-rules.js' });

const update = context.__update;

function same(actual, expected) {
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
}

function release(tag, extra) {
  return Object.assign(
    {
      tag_name: tag,
      name: tag + ' - something',
      body: '## 更新内容\n\n- 第一条\n- 第二条\n- 第三条\n- 第四条',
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

test('a version is one to four dot-separated integers', () => {
  same(update.parseVersion('1.2.3'), [1, 2, 3, 0]);
  same(update.parseVersion('v1.2.3'), [1, 2, 3, 0]);
  same(update.parseVersion('1.2.3.4'), [1, 2, 3, 4]);
  same(update.parseVersion('7'), [7, 0, 0, 0]);
  assert.equal(update.parseVersion('1.2.3-beta'), null);
  assert.equal(update.parseVersion(''), null);
  assert.equal(update.parseVersion(null), null);
  assert.equal(update.parseVersion('1.2.3.4.5'), null);
});

test('versions compare numerically, not as text', () => {
  assert.equal(update.compareVersions('1.0.10', '1.0.9'), 1);
  assert.equal(update.compareVersions('1.0.9', '1.0.10'), -1);
  assert.equal(update.compareVersions('1.1.0', '1.1'), 0);
  assert.equal(update.compareVersions('2.0.0', '1.99.99'), 1);
  assert.equal(update.isNewerVersion('1.0.18', '1.0.17'), true);
  assert.equal(update.isNewerVersion('1.0.17', '1.0.17'), false);
  assert.equal(update.isNewerVersion('1.0.16', '1.0.17'), false);
});

test('an unreadable remote version is never newer', () => {
  assert.equal(update.isNewerVersion('nightly', '1.0.17'), false);
  assert.equal(update.isNewerVersion('', '1.0.17'), false);
});

test('the newest release with a packaged asset wins', () => {
  const picked = update.pickRelease([release('v1.0.15'), release('v1.0.17'), release('v1.0.16')]);
  assert.equal(picked.version, 'v1.0.17');
  assert.equal(picked.assetName, 'AI-extension-v1.0.17.zip');
  assert.equal(picked.digest, 'c6289f262a29dd0210cb1b5c70167e8e81ba031eb8032d05bd094c238ae3c17b');
  assert.equal(picked.size, 708619);
});

test('a release without the packaged asset is skipped', () => {
  const list = [release('v1.0.13', { assets: [] }), release('v1.0.12')];
  assert.equal(update.pickRelease(list).version, 'v1.0.12');
  assert.equal(update.pickRelease([release('v1.0.13', { assets: [] })]), null);
});

test('a draft or prerelease is never offered', () => {
  assert.equal(update.pickRelease([release('v2.0.0', { draft: true }), release('v1.0.17')]).version, 'v1.0.17');
  assert.equal(update.pickRelease([release('v2.0.0', { prerelease: true })]), null);
});

test('an asset with the wrong name is not the packaged extension', () => {
  const wrong = release('v2.0.0', {
    assets: [{
      name: 'something-else.zip',
      browser_download_url: 'https://example.com/x.zip',
      size: 1,
    }],
  });
  assert.equal(update.pickRelease([wrong, release('v1.0.17')]).version, 'v1.0.17');
});

test('a tag that is not a version is ignored', () => {
  assert.equal(update.pickRelease([release('nightly'), release('v1.0.17')]).version, 'v1.0.17');
  assert.equal(update.pickRelease([release('nightly')]), null);
});

test('an empty or broken list has no release', () => {
  assert.equal(update.pickRelease(null), null);
  assert.equal(update.pickRelease([]), null);
  assert.equal(update.pickRelease([null, 'x', 42]), null);
});

test('a newer release is announced once', () => {
  const state = update.updateStateDefaults();
  same(update.decideOnRelease(state, { version: 'v1.0.18' }, '1.0.17'), { action: 'notify', reason: 'newer' });
});

test('the version already announced is not announced again', () => {
  const state = update.sanitizeUpdateState({ lastSeenVersion: 'v1.0.18' });
  same(update.decideOnRelease(state, { version: 'v1.0.18' }, '1.0.17'), { action: 'silent', reason: 'announced' });
});

test('a dismissed version stays dismissed', () => {
  const state = update.sanitizeUpdateState({ dismissedVersion: 'v1.0.18' });
  same(update.decideOnRelease(state, { version: 'v1.0.18' }, '1.0.17'), { action: 'silent', reason: 'dismissed' });
});

test('a newer version than the dismissed one is announced', () => {
  const state = update.sanitizeUpdateState({ dismissedVersion: 'v1.0.18' });
  same(update.decideOnRelease(state, { version: 'v1.0.19' }, '1.0.17'), { action: 'notify', reason: 'newer' });
});

test('the installed version being current or newer needs no action', () => {
  const state = update.updateStateDefaults();
  same(update.decideOnRelease(state, { version: 'v1.0.17' }, '1.0.17'), { action: 'none', reason: 'current' });
  same(update.decideOnRelease(state, { version: 'v1.0.16' }, '1.0.17'), { action: 'none', reason: 'current' });
  same(update.decideOnRelease(state, null, '1.0.17'), { action: 'none', reason: 'no-release' });
});

test('a check that worked records the version it saw', () => {
  const state = update.stateAfterCheck(update.updateStateDefaults(), { version: 'v1.0.18' }, 5000);
  assert.equal(state.lastCheckedAt, 5000);
  assert.equal(state.lastSeenVersion, 'v1.0.18');
  assert.equal(state.lastError, '');
});

test('a failed check keeps the version already announced', () => {
  const before = update.sanitizeUpdateState({ lastSeenVersion: 'v1.0.18' });
  const state = update.stateAfterFailure(before, '网络错误', 9000);
  assert.equal(state.lastSeenVersion, 'v1.0.18');
  assert.equal(state.lastError, '网络错误');
  assert.equal(state.lastCheckedAt, 9000);
});

test('a stored state is checked field by field', () => {
  const state = update.sanitizeUpdateState({
    enabled: 'yes',
    intervalMinutes: 1,
    lastCheckedAt: -3,
    lastSeenVersion: 42,
    lastError: 'x'.repeat(1000),
  });
  assert.equal(state.enabled, true);
  assert.equal(state.intervalMinutes, update.UPDATE_DEFAULT_INTERVAL_MINUTES);
  assert.equal(state.lastCheckedAt, 0);
  assert.equal(state.lastSeenVersion, '');
  assert.equal(state.lastError.length, 300);
});

test('an interval inside the allowed range is kept', () => {
  assert.equal(update.sanitizeUpdateState({ intervalMinutes: 60 }).intervalMinutes, 60);
  assert.equal(update.sanitizeUpdateState({ intervalMinutes: 15 }).intervalMinutes, 15);
  assert.equal(update.sanitizeUpdateState({ intervalMinutes: 14 }).intervalMinutes, update.UPDATE_DEFAULT_INTERVAL_MINUTES);
  assert.equal(update.sanitizeUpdateState({ intervalMinutes: 99999 }).intervalMinutes, update.UPDATE_DEFAULT_INTERVAL_MINUTES);
});

test('a download is checked against the digest the release carries', () => {
  const digest = 'c6289f262a29dd0210cb1b5c70167e8e81ba031eb8032d05bd094c238ae3c17b';
  same(update.verifyDownload(digest, digest), { ok: true, checked: true, reason: 'match' });
  same(update.verifyDownload(digest, 'a'.repeat(64)), { ok: false, checked: true, reason: 'mismatch' });
});

test('a release without a digest is not claimed to have been verified', () => {
  same(update.verifyDownload('', 'a'.repeat(64)), { ok: true, checked: false, reason: 'no-digest' });
  same(update.verifyDownload(null, ''), { ok: true, checked: false, reason: 'no-digest' });
});

test('an unreadable digest fails rather than passing', () => {
  same(update.verifyDownload('nothex', 'a'.repeat(64)), { ok: false, checked: true, reason: 'unreadable-digest' });
  same(update.verifyDownload('a'.repeat(64), 'short'), { ok: false, checked: true, reason: 'unreadable-digest' });
});

test('the status lines say what a reader needs', () => {
  const off = update.describeUpdateState(update.sanitizeUpdateState({ enabled: false }), null, '1.1.0', 1000);
  same(off, ['当前版本：1.1.0', '自动检查已关闭']);

  const state = update.sanitizeUpdateState({ lastCheckedAt: 1000 });
  const lines = update.describeUpdateState(state, { version: 'v1.2.0' }, '1.1.0', 1000 + 7200000);
  assert.ok(lines.some((line) => line.includes('当前版本：1.1.0')));
  assert.ok(lines.some((line) => line.includes('2 小时前')));
  assert.ok(lines.some((line) => line.includes('发现新版本：v1.2.0')));

  const current = update.describeUpdateState(state, { version: 'v1.1.0' }, '1.1.0', 2000);
  assert.ok(current.some((line) => line.includes('已是最新')));
});

test('release notes are reduced to the first few points', () => {
  const text = update.summarizeNotes('## 更新内容\n\n- 第一条\n- 第二条\n- 第三条\n- 第四条', 3);
  assert.equal(text, '第一条\n第二条\n第三条');
  assert.equal(update.summarizeNotes('', 3), '');
  assert.equal(update.summarizeNotes(null, 3), '');
});
