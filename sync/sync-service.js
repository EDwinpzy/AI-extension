/*
 * Cloud configuration sync: the worker side.
 *
 * Runs in the service worker next to the modules it keeps in step. The rules
 * live in config-sync.js; this file only talks to chrome.storage and to the
 * modules whose own state has to follow a configuration that arrived from
 * another device.
 *
 *   local write   storage.onChanged in the local area -> upload, once the
 *                 content differs from what the cloud already holds
 *   cloud write   storage.onChanged in the sync area -> download, then hand
 *                 the new values to the modules that cache them
 *   startup       one reconcile, so a change made while the worker was asleep
 *                 is not missed
 *
 * A change the sync itself writes to storage.local is ignored on the way back
 * in, otherwise every download would turn into an upload.
 */

const CONFIG_SYNC_ALARM = 'codex-config-sync';
const CONFIG_SYNC_DEBOUNCE_MS = 1200;
const CONFIG_SYNC_STARTUP_MS = 2500;

let syncTimer = 0;
let syncApplying = false;

/* ------------------------------------------------------------------ state */

async function readSyncState() {
  try {
    const bag = await chrome.storage.local.get(CONFIG_SYNC_STATE_KEY);
    return sanitizeSyncState(bag ? bag[CONFIG_SYNC_STATE_KEY] : null);
  } catch (error) {
    return sanitizeSyncState(null);
  }
}

async function writeSyncState(state) {
  const next = sanitizeSyncState(state);
  await chrome.storage.local.set({ [CONFIG_SYNC_STATE_KEY]: next });
  return next;
}

async function readLocalBag() {
  try {
    return await chrome.storage.local.get(SYNCED_LOCAL_KEYS);
  } catch (error) {
    return {};
  }
}

async function readRemote() {
  let bag = null;
  try {
    bag = await chrome.storage.sync.get(null);
  } catch (error) {
    return { payload: null, meta: null, error: String((error && error.message) || error) };
  }
  const meta = bag && bag[CONFIG_SYNC_META_KEY] ? bag[CONFIG_SYNC_META_KEY] : null;
  return { payload: decodePayload(bag), meta, error: '' };
}

/*
 * One operation at a time: two uploads racing would each read the other's
 * revision and one of the two would be lost.
 *
 * Waiting callers are kept in a list and started one after another. Chaining
 * each call onto the previous promise would work too, but the chain would
 * never get shorter: every finished job stays reachable from the next one, so
 * a worker that reconciles for days would grow the chain without bound.
 *
 * A job that is already inside the lock calls runExclusive again - enabling
 * sync reconciles straight away - and has to be let through, otherwise the
 * queue would wait for the very job that is asking.
 */
let syncRunning = false;
let syncDepth = 0;
const syncQueue = [];

function runExclusive(job) {
  if (syncDepth > 0) return Promise.resolve().then(job);
  return new Promise((resolve, reject) => {
    syncQueue.push({ job, resolve, reject });
    if (!syncRunning) drainQueue();
  });
}

async function drainQueue() {
  syncRunning = true;
  while (syncQueue.length) {
    const next = syncQueue.shift();
    syncDepth += 1;
    try {
      next.resolve(await next.job());
    } catch (error) {
      next.reject(error);
    } finally {
      syncDepth -= 1;
    }
  }
  syncRunning = false;
}

/* ----------------------------------------------------------------- upload */

async function pushNow(reason) {
  const state = await readSyncState();
  if (!state.enabled) return { ok: true, action: 'off' };
  const bag = await readLocalBag();
  const decision = decideOnLocal(state, bag, { includeKeys: state.includeKeys });
  if (decision.action === 'skip') return { ok: true, action: 'skip', reason: decision.reason };

  const remote = await readRemote();
  if (remote.error) return fail(state, remote.error);
  const now = Date.now();
  const payload = buildPayload(bag, {
    rev: Math.max(state.lastKnownRev, Number(remote.meta && remote.meta.rev) || 0),
    now,
    device: state.device,
    includeKeys: state.includeKeys,
  });
  const plan = planUpload(payload, Number(remote.meta && remote.meta.parts) || 0);
  try {
    await chrome.storage.sync.set(plan.set);
    if (plan.remove.length) await chrome.storage.sync.remove(plan.remove);
  } catch (error) {
    return fail(state, String((error && error.message) || error));
  }
  const next = stateAfterPush(state, payload, now);
  next.lastLocalChangeAt = 0;
  await writeSyncState(next);
  return { ok: true, action: 'push', reason, rev: payload.rev, parts: plan.parts };
}

async function fail(state, message) {
  const next = sanitizeSyncState(state);
  next.lastError = String(message || '同步失败').slice(0, 300);
  await writeSyncState(next);
  return { ok: false, action: 'error', error: next.lastError };
}

/* --------------------------------------------------------------- download */

/*
 * A payload arrived from another device. The local copy is kept as a backup
 * before it is replaced, so a configuration that turns out to be unwanted can
 * still be read back.
 */
async function applyRemote(payload) {
  const state = await readSyncState();
  const bag = await readLocalBag();
  const result = patchFromPayload(payload, bag, { keepLocalKeys: !payload.keys });
  if (!Object.keys(result.patch).length) return { ok: true, action: 'empty' };

  const now = Date.now();
  try {
    await chrome.storage.local.set({ [CONFIG_SYNC_BACKUP_KEY]: { at: now, sections: sectionsFromBag(bag, true) } });
  } catch (error) {
    /* The backup is a courtesy, not a precondition. */
  }

  syncApplying = true;
  try {
    await chrome.storage.local.set(result.patch);
  } finally {
    syncApplying = false;
  }

  const next = stateAfterApply(state, payload, now);
  await writeSyncState(next);
  await notifyModules(result.patch);
  /* An open settings page still shows what it read when it opened, so it is
   * told to paint the new values rather than left to notice them itself. A
   * worker cannot deliver a runtime message to itself, so the signal is a
   * storage write the page already listens to. */
  await chrome.storage.local.set({
    [CONFIG_SYNC_SIGNAL_KEY]: { at: now, rev: Number(payload.rev) || 0 },
  });
  return { ok: true, action: 'apply', rev: payload.rev, notes: result.notes };
}

/*
 * Hand the new values to the modules that hold their own copy.
 *
 *   darkling    caches enabled / blacklist in the worker and writes that copy
 *               back on its next action, so it has to be told to reload
 *   bookmarks   reads its settings every time, but the dedupe alarm is only
 *               scheduled on a write, so an empty patch re-schedules it
 *   translate   reads storage on every call and the page-side copies already
 *               listen to storage, so there is nothing to do
 */
async function notifyModules(patch) {
  const jobs = [];
  if ('enabled' in patch || 'blacklist' in patch) {
    jobs.push(
      Promise.resolve()
        .then(() => {
          if (typeof self.__darklingReload === 'function') return self.__darklingReload();
          return chrome.runtime.sendMessage({ action: 'reload' }).catch(() => null);
        })
        .catch(() => null)
    );
  }
  if ('bookmarkSettings' in patch) jobs.push(rescheduleBookmarkAlarm().catch(() => null));
  await Promise.all(jobs);
  if (typeof refreshContextMenus === 'function') refreshContextMenus().catch(() => {});
}

/* An empty patch makes the worker re-read its settings and re-schedule. */
async function rescheduleBookmarkAlarm() {
  if (typeof chrome.runtime.connect !== 'function') return false;
  return new Promise((resolve) => {
    let port = null;
    const done = (value) => {
      try {
        if (port) port.disconnect();
      } catch (error) {
        /* already closed */
      }
      resolve(value);
    };
    try {
      port = chrome.runtime.connect({ name: 'codex-bookmarks' });
    } catch (error) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => done(false), 4000);
    port.onMessage.addListener((message) => {
      clearTimeout(timer);
      done(Boolean(message && message.ok));
    });
    port.onDisconnect.addListener(() => {
      clearTimeout(timer);
      done(false);
    });
    port.postMessage({ id: 'config-sync-' + Date.now(), type: 'settings', patch: {} });
  });
}

/* ------------------------------------------------------------- reconcile */

async function reconcile(reason) {
  return runExclusive(async () => {
    const state = await readSyncState();
    if (!state.enabled) return { ok: true, action: 'off' };
    const remote = await readRemote();
    if (remote.error) return fail(state, remote.error);
    if (!remote.payload) return pushNow(reason);

    /*
     * The local copy is asked first. A cloud payload that carries this
     * install's own hash is only "nothing to do" while the local configuration
     * still matches it - an edit made since the upload has to go up even though
     * the cloud item is this install's own write.
     */
    const bag = await readLocalBag();
    const local = decideOnLocal(state, bag, { includeKeys: state.includeKeys });
    const decision = decideOnRemote(state, remote.payload, { localHash: local.hash });
    if (decision.action === 'ignore') return { ok: true, action: 'ignore', reason: decision.reason };
    if (decision.action === 'push') return pushNow(reason);
    return applyRemote(remote.payload);
  });
}

/* A local write: remember when it happened, then upload after a short pause,
 * so a burst of edits costs one upload. */
function schedulePush() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    reconcile('local-change').catch(() => {});
  }, CONFIG_SYNC_DEBOUNCE_MS);
}

async function markLocalChange() {
  const state = await readSyncState();
  if (!state.enabled) return;
  state.lastLocalChangeAt = Date.now();
  await writeSyncState(state);
}

/* ------------------------------------------------------------------ setup */

async function enableSync(options) {
  return runExclusive(async () => {
    const state = await readSyncState();
    const settings = options || {};
    if (settings.includeKeys !== undefined) state.includeKeys = settings.includeKeys !== false;
    state.enabled = true;
    if (!state.device) state.device = createDeviceId(() => Math.random());
    state.lastError = '';
    await writeSyncState(state);
    await chrome.alarms.create(CONFIG_SYNC_ALARM, { periodInMinutes: 30 });
    return reconcile('enabled');
  });
}

async function disableSync() {
  return runExclusive(async () => {
    const state = await readSyncState();
    state.enabled = false;
    state.lastError = '';
    await writeSyncState(state);
    await chrome.alarms.clear(CONFIG_SYNC_ALARM);
    return { ok: true, action: 'off' };
  });
}

async function syncStatus() {
  const state = await readSyncState();
  const remote = state.enabled ? await readRemote() : { payload: null, meta: null, error: '' };
  return { ok: true, state, meta: remote.meta, lines: describeState(state, remote, Date.now()) };
}

function setupConfigSync() {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local') {
      if (syncApplying) return;
      const touched = SYNCED_LOCAL_KEYS.some((key) => key in changes);
      const ownState = CONFIG_SYNC_STATE_KEY in changes || CONFIG_SYNC_BACKUP_KEY in changes;
      if (!touched || ownState) return;
      markLocalChange().then(schedulePush).catch(() => {});
      return;
    }
    if (area === 'sync') {
      const touched = Object.keys(changes).some(
        (key) => key === CONFIG_SYNC_META_KEY || key.startsWith(CONFIG_SYNC_PART_PREFIX)
      );
      if (touched) reconcile('cloud-change').catch(() => {});
    }
  });

  if (chrome.alarms && chrome.alarms.onAlarm) {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm && alarm.name === CONFIG_SYNC_ALARM) reconcile('alarm').catch(() => {});
    });
  }

  /* The worker wakes up with no memory of what it missed, so reconcile once
   * shortly after it starts - after the modules have registered their
   * listeners, and without blocking the worker's own startup. */
  setTimeout(() => {
    reconcile('startup').catch(() => {});
  }, CONFIG_SYNC_STARTUP_MS);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;
  if (message.type === 'config-sync:status') {
    syncStatus().then(sendResponse).catch((error) => sendResponse({ ok: false, error: String(error && error.message) }));
    return true;
  }
  if (message.type === 'config-sync:enable') {
    enableSync(message.options).then(sendResponse).catch((error) => sendResponse({ ok: false, error: String(error && error.message) }));
    return true;
  }
  if (message.type === 'config-sync:disable') {
    disableSync().then(sendResponse).catch((error) => sendResponse({ ok: false, error: String(error && error.message) }));
    return true;
  }
  if (message.type === 'config-sync:now') {
    reconcile('manual').then(sendResponse).catch((error) => sendResponse({ ok: false, error: String(error && error.message) }));
    return true;
  }
  return false;
});

setupConfigSync();
