/*
 * Update checking: the decisions, with no browser API in them.
 *
 * The extension ships as an unpacked folder, so the browser never updates it
 * by itself and the `update_url` mechanism does not apply: that needs a signed
 * CRX served from a host this project does not have. What is left that is
 * genuinely automatic is everything up to the download - noticing a newer
 * release, saying so, and fetching the archive - and the one step that cannot
 * be automated is loading the unpacked folder, which only the user can do from
 * the extension page.
 *
 * Nothing here touches chrome.* or the network, so every rule is testable in
 * plain node.
 */

const UPDATE_STATE_KEY = 'updateState';
const UPDATE_ALARM = 'codex-update-check';
const UPDATE_DEFAULT_INTERVAL_MINUTES = 360;

function updateStateDefaults() {
  return {
    enabled: true,
    intervalMinutes: UPDATE_DEFAULT_INTERVAL_MINUTES,
    lastCheckedAt: 0,
    lastSeenVersion: '',
    dismissedVersion: '',
    lastError: '',
    etag: '',
  };
}

/* A stored state is whatever the last version wrote, so every field is
 * checked rather than trusted. */
function sanitizeUpdateState(raw) {
  const state = updateStateDefaults();
  if (!raw || typeof raw !== 'object') return state;
  const text = (value) => (typeof value === 'string' ? value : '');
  state.enabled = raw.enabled !== false;
  const interval = Number(raw.intervalMinutes);
  state.intervalMinutes = Number.isFinite(interval) && interval >= 15 && interval <= 10080
    ? Math.round(interval)
    : UPDATE_DEFAULT_INTERVAL_MINUTES;
  const at = Number(raw.lastCheckedAt);
  state.lastCheckedAt = Number.isFinite(at) && at > 0 ? at : 0;
  state.lastSeenVersion = text(raw.lastSeenVersion).slice(0, 40);
  state.dismissedVersion = text(raw.dismissedVersion).slice(0, 40);
  state.lastError = text(raw.lastError).slice(0, 300);
  state.etag = text(raw.etag).slice(0, 200);
  return state;
}

/*
 * A manifest version is one to four dot-separated integers. Anything else -
 * a tag with a suffix, a typo, an empty string - is not a version this can
 * compare, and comparing it anyway is how an update check starts lying.
 */
function parseVersion(value) {
  const text = String(value === null || value === undefined ? '' : value).trim().replace(/^v/i, '');
  if (!/^\d{1,5}(\.\d{1,5}){0,3}$/.test(text)) return null;
  const parts = text.split('.').map((part) => Number(part));
  while (parts.length < 4) parts.push(0);
  return parts;
}

/* -1, 0 or 1, the way a comparator is expected to answer. Unreadable versions
 * sort below readable ones, so a malformed remote tag is never "newer". */
function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  for (let index = 0; index < 4; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

function isNewerVersion(remote, local) {
  return compareVersions(remote, local) > 0;
}

/*
 * The release this project actually publishes: a GitHub release whose tag is
 * `vX.Y.Z` with one `AI-extension-vX.Y.Z.zip` asset.
 *
 * A release without that asset is skipped rather than offered: a download
 * button that leads to a release page is not an update, and older releases in
 * this repository carry no asset at all.
 */
function pickRelease(releases) {
  const list = Array.isArray(releases) ? releases : [];
  let best = null;
  list.forEach((release) => {
    if (!release || typeof release !== 'object') return;
    if (release.draft === true || release.prerelease === true) return;
    const version = String(release.tag_name || '').trim();
    if (!parseVersion(version)) return;
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const asset = assets.find((item) => {
      if (!item || typeof item !== 'object') return false;
      if (!item.browser_download_url || !item.name) return false;
      return /^AI-extension-v\d+\.\d+\.\d+\.zip$/i.test(String(item.name));
    });
    if (!asset) return;
    if (best && compareVersions(version, best.version) <= 0) return;
    best = {
      version,
      name: String(release.name || version),
      notes: String(release.body || '').slice(0, 4000),
      publishedAt: String(release.published_at || ''),
      pageUrl: String(release.html_url || ''),
      downloadUrl: String(asset.browser_download_url),
      assetName: String(asset.name),
      size: Number(asset.size) || 0,
      /* GitHub reports this as "sha256:<hex>" on newer assets and leaves it
       * empty on older ones; an absent digest is not a failure. */
      digest: String(asset.digest || '').replace(/^sha256:/i, '').toLowerCase(),
    };
  });
  return best;
}

/*
 * What to do about a release that was just found.
 *
 *   notify    it is newer than what is installed and the user has not been
 *             told about this version yet
 *   silent    it is newer, but this exact version was already announced or
 *             dismissed - telling the user again every six hours is how an
 *             update check becomes noise
 *   none      the installed version is current, or older
 */
function decideOnRelease(state, release, localVersion) {
  const current = sanitizeUpdateState(state);
  if (!release || !release.version) return { action: 'none', reason: 'no-release' };
  if (!isNewerVersion(release.version, localVersion)) return { action: 'none', reason: 'current' };
  if (release.version === current.dismissedVersion) return { action: 'silent', reason: 'dismissed' };
  if (release.version === current.lastSeenVersion) return { action: 'silent', reason: 'announced' };
  return { action: 'notify', reason: 'newer' };
}

/* The state after a check that reached the release list. */
function stateAfterCheck(state, release, now) {
  const next = sanitizeUpdateState(state);
  next.lastCheckedAt = Number(now) || 0;
  next.lastError = '';
  if (release && release.version) next.lastSeenVersion = release.version;
  return next;
}

/* The state after a check that failed. The last seen version is kept: a
 * network error is no reason to announce the same release a second time. */
function stateAfterFailure(state, message, now) {
  const next = sanitizeUpdateState(state);
  next.lastCheckedAt = Number(now) || 0;
  next.lastError = String(message || '检查更新失败').slice(0, 300);
  return next;
}

/*
 * Whether the downloaded bytes are the bytes the release promised.
 *
 * A digest the release does not carry cannot be checked, and saying so is the
 * honest answer - claiming a match that was never compared is worse than
 * reporting that there was nothing to compare against.
 */
function verifyDownload(digest, actualHex) {
  const expected = String(digest || '').trim().toLowerCase();
  const actual = String(actualHex || '').trim().toLowerCase();
  if (!expected) return { ok: true, checked: false, reason: 'no-digest' };
  if (!/^[0-9a-f]{64}$/.test(expected) || !/^[0-9a-f]{64}$/.test(actual)) {
    return { ok: false, checked: true, reason: 'unreadable-digest' };
  }
  return expected === actual
    ? { ok: true, checked: true, reason: 'match' }
    : { ok: false, checked: true, reason: 'mismatch' };
}

/* The lines the settings page shows. Plain text, no markup. */
function describeUpdateState(state, release, localVersion, now) {
  const current = sanitizeUpdateState(state);
  const lines = [];
  lines.push('当前版本：' + (parseVersion(localVersion) ? String(localVersion) : '未知'));
  if (!current.enabled) {
    lines.push('自动检查已关闭');
    return lines;
  }
  if (current.lastError) lines.push('上次检查失败：' + current.lastError);
  if (current.lastCheckedAt) lines.push('上次检查：' + describeRelative(current.lastCheckedAt, now));
  if (release && release.version && isNewerVersion(release.version, localVersion)) {
    lines.push('发现新版本：' + release.version);
  } else if (release && release.version) {
    lines.push('已是最新');
  } else {
    lines.push('还没有查到发布信息');
  }
  return lines;
}

function describeRelative(at, now) {
  const reference = Number(now) || Date.now();
  const delta = Math.max(0, reference - Number(at));
  if (delta < 60000) return '刚刚';
  if (delta < 3600000) return Math.round(delta / 60000) + ' 分钟前';
  if (delta < 86400000) return Math.round(delta / 3600000) + ' 小时前';
  return Math.round(delta / 86400000) + ' 天前';
}

/* The first few lines of a release body, for the notification and the page. */
function summarizeNotes(notes, limit) {
  const text = String(notes || '').replace(/\r/g, '').trim();
  if (!text) return '';
  /* A heading introduces the notes rather than being one of them, so it is
   * dropped: with a heading counted, the summary would show one point fewer
   * than asked for. */
  const lines = text
    .split('\n')
    .filter((line) => !/^\s*#+\s/.test(line))
    .map((line) => line.replace(/^[-*]\s*/, '').trim())
    .filter(Boolean);
  const max = Number(limit) > 0 ? Number(limit) : 3;
  return lines.slice(0, max).join('\n');
}
