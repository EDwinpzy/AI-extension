/*
 * Update checking: the worker side.
 *
 * Runs in the service worker next to the other controllers. The rules live in
 * update-rules.js; this file talks to the GitHub releases API, to
 * chrome.alarms, to notifications and to the downloads API.
 *
 * What is automatic and what is not:
 *
 *   automatic   checking the release list on a timer, comparing versions,
 *               announcing a newer release once, downloading the archive and
 *               checking it against the digest the release carries
 *   not         loading the new folder. An unpacked extension is replaced from
 *               the extension page, and only the user can do that
 *
 * That last step is why the flow ends with the download and an explanation
 * rather than pretending an install happened.
 */

/*
 * The release list, newest first. The list rather than /releases/latest,
 * because a release published without the packaged ZIP is skipped by the
 * rules, and /releases/latest would then answer "this is the newest" for a
 * release the extension cannot download.
 */
const UPDATE_RELEASES_URL = 'https://api.github.com/repos/EDwinpzy/AI-extension/releases?per_page=10';
const UPDATE_NOTIFICATION_ID = 'codex-update-available';
const UPDATE_STARTUP_DELAY_MS = 20000;

function localVersion() {
  try {
    return String(chrome.runtime.getManifest().version || '');
  } catch (error) {
    return '';
  }
}

async function readUpdateState() {
  try {
    const bag = await chrome.storage.local.get(UPDATE_STATE_KEY);
    return sanitizeUpdateState(bag ? bag[UPDATE_STATE_KEY] : null);
  } catch (error) {
    return sanitizeUpdateState(null);
  }
}

async function writeUpdateState(state) {
  const next = sanitizeUpdateState(state);
  await chrome.storage.local.set({ [UPDATE_STATE_KEY]: next });
  return next;
}

/* ------------------------------------------------------------------ check */

async function fetchReleases() {
  const response = await fetch(UPDATE_RELEASES_URL, {
    /* GitHub refuses an API request without a user agent. */
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'AI-extension-update-check' },
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('发布列表返回 ' + response.status);
  const list = await response.json();
  if (!Array.isArray(list)) throw new Error('发布列表格式不对');
  return list;
}

function announceUpdate(release) {
  try {
    const options = {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('images/icon128.png'),
      title: 'AI-extension 有新版本 ' + release.version,
      message: summarizeNotes(release.notes, 3) || '打开设置页的「版本更新」查看并下载。',
      buttons: [{ title: '打开设置页' }],
    };
    chrome.notifications.create(UPDATE_NOTIFICATION_ID, options, () => {
      /* Chrome reports a refused notification through lastError rather than
       * by throwing, so a notification that never appeared would otherwise
       * leave no trace at all. */
      const failure = chrome.runtime.lastError;
      if (failure) console.warn('[update] 通知未能显示', failure.message || failure);
    });
  } catch (error) {
    /* A notification that cannot be shown must not break the check, but the
     * reason is worth keeping: a silent failure here means the user is never
     * told about a new version and has no way to notice. */
    console.warn('[update] 通知未能创建', error && error.message ? error.message : error);
  }
}

/*
 * One check. Returns what happened so the settings page can say it, and never
 * throws: a failed check is a state, not an exception.
 */
async function checkForUpdate() {
  const state = await readUpdateState();
  if (!state.enabled) return { ok: true, action: 'off' };
  const now = Date.now();
  let releases = null;
  try {
    releases = await fetchReleases();
  } catch (error) {
    const message = String((error && error.message) || error);
    await writeUpdateState(stateAfterFailure(state, message, now));
    return { ok: false, action: 'error', error: message };
  }

  const release = pickRelease(releases);
  const version = localVersion();
  const decision = decideOnRelease(state, release, version);
  await writeUpdateState(stateAfterCheck(state, release, now));
  if (decision.action === 'notify') announceUpdate(release);
  return {
    ok: true,
    action: decision.action,
    reason: decision.reason,
    release,
    localVersion: version,
    lines: describeUpdateState(stateAfterCheck(state, release, now), release, version, now),
  };
}

/* --------------------------------------------------------------- download */

function sha256Hex(buffer) {
  return crypto.subtle.digest('SHA-256', buffer).then((hash) =>
    Array.from(new Uint8Array(hash))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('')
  );
}

/*
 * Download the release archive and check it against the digest the release
 * carries. A file that does not match is removed again rather than left in
 * the downloads folder, where it would look like a finished update.
 */
async function downloadRelease(release) {
  if (!release || !release.downloadUrl) return { ok: false, error: '没有可下载的文件' };
  let buffer = null;
  try {
    const response = await fetch(release.downloadUrl, { cache: 'no-store' });
    if (!response.ok) throw new Error('下载返回 ' + response.status);
    buffer = await response.arrayBuffer();
  } catch (error) {
    return { ok: false, error: '下载失败：' + String((error && error.message) || error) };
  }

  let digest = '';
  try {
    digest = await sha256Hex(buffer);
  } catch (error) {
    return { ok: false, error: '无法计算校验值：' + String((error && error.message) || error) };
  }
  const verdict = verifyDownload(release.digest, digest);
  if (!verdict.ok) {
    return {
      ok: false,
      error: verdict.reason === 'mismatch'
        ? '下载的文件与发布声明的校验值不一致，已放弃本次更新'
        : '发布声明的校验值无法识别，已放弃本次更新',
      digest,
    };
  }

  /*
   * A data URL rather than a blob URL: a service worker has no
   * URL.createObjectURL, so a blob URL cannot be created here at all.
   */
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const CHUNK = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + CHUNK));
  }
  const url = 'data:application/zip;base64,' + btoa(binary);
  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename: release.assetName,
      saveAs: false,
      conflictAction: 'uniquify',
    });
    return {
      ok: true,
      downloadId,
      digest,
      verified: verdict.checked,
      bytes: buffer.byteLength,
      assetName: release.assetName,
      nextStep: '解压下载的文件，在扩展管理页开启开发者模式，点「加载已解压的扩展程序」并选择解压后的文件夹。',
    };
  } catch (error) {
    return { ok: false, error: '无法保存文件：' + String((error && error.message) || error) };
  }
}

/* ------------------------------------------------------------------ setup */

async function scheduleUpdateAlarm() {
  const state = await readUpdateState();
  await chrome.alarms.clear(UPDATE_ALARM);
  if (!state.enabled) return;
  chrome.alarms.create(UPDATE_ALARM, {
    delayInMinutes: state.intervalMinutes,
    periodInMinutes: state.intervalMinutes,
  });
}

async function setUpdateEnabled(enabled) {
  const state = await readUpdateState();
  state.enabled = enabled !== false;
  await writeUpdateState(state);
  await scheduleUpdateAlarm();
  return { ok: true, enabled: state.enabled };
}

async function dismissUpdate(version) {
  const state = await readUpdateState();
  state.dismissedVersion = String(version || '');
  await writeUpdateState(state);
  return { ok: true, dismissed: state.dismissedVersion };
}

async function updateStatus() {
  const state = await readUpdateState();
  const version = localVersion();
  let release = null;
  if (state.lastSeenVersion) release = { version: state.lastSeenVersion };
  return {
    ok: true,
    state,
    localVersion: version,
    lines: describeUpdateState(state, release, version, Date.now()),
  };
}

function setupUpdateChecks() {
  if (chrome.alarms && chrome.alarms.onAlarm) {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm && alarm.name === UPDATE_ALARM) checkForUpdate().catch(() => {});
    });
  }

  if (chrome.notifications && chrome.notifications.onButtonClicked) {
    chrome.notifications.onButtonClicked.addListener((id, buttonIndex) => {
      if (id !== UPDATE_NOTIFICATION_ID) return;
      if (buttonIndex === 0) chrome.runtime.openOptionsPage();
    });
  }

  if (chrome.notifications && chrome.notifications.onClicked) {
    chrome.notifications.onClicked.addListener((id) => {
      if (id === UPDATE_NOTIFICATION_ID) chrome.runtime.openOptionsPage();
    });
  }

  /* The worker wakes with no memory, so the schedule is restored and one
   * check runs a little after startup - late enough not to compete with the
   * modules that are still loading. */
  scheduleUpdateAlarm().catch(() => {});
  setTimeout(() => {
    checkForUpdate().catch(() => {});
  }, UPDATE_STARTUP_DELAY_MS);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;
  if (message.type === 'update:status') {
    updateStatus().then(sendResponse).catch((error) => sendResponse({ ok: false, error: String(error && error.message) }));
    return true;
  }
  if (message.type === 'update:check') {
    /* No force: a user who turned automatic checks off said they do not want
     * this extension reaching the release list, and the manual button must not
     * quietly override that. */
    checkForUpdate().then(sendResponse).catch((error) => sendResponse({ ok: false, error: String(error && error.message) }));
    return true;
  }
  if (message.type === 'update:download') {
    downloadRelease(message.release).then(sendResponse).catch((error) => sendResponse({ ok: false, error: String(error && error.message) }));
    return true;
  }
  if (message.type === 'update:set-enabled') {
    setUpdateEnabled(message.enabled).then(sendResponse).catch((error) => sendResponse({ ok: false, error: String(error && error.message) }));
    return true;
  }
  if (message.type === 'update:dismiss') {
    dismissUpdate(message.version).then(sendResponse).catch((error) => sendResponse({ ok: false, error: String(error && error.message) }));
    return true;
  }
  return false;
});

setupUpdateChecks();
