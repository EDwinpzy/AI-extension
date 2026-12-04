/*
 * Cloud configuration sync: the decisions, with no browser API in them.
 *
 * The extension keeps its configuration in chrome.storage.local. This module
 * turns that bag into a payload for chrome.storage.sync (the copy the browser
 * account carries to the other installs), decides what to do when either side
 * changes, and turns a payload back into a patch for storage.local.
 *
 * Nothing here touches chrome.*, so every rule can be tested in plain node.
 *
 * Rules this file keeps:
 *
 *   - Only the keys on SYNCED_LOCAL_KEYS travel. Caches, session ids, page
 *     state and run logs stay on the machine that made them.
 *   - A payload is written only when its content actually changed, so a
 *     storage write that does not change the configuration costs no quota.
 *   - A payload is split into parts that fit the per-item limit of
 *     storage.sync, and the parts are named so a reader never has to guess.
 *   - Conflicts are settled by time: the newer write wins. A device that
 *     loses keeps the winner's copy, and the loser's copy is kept as the
 *     local backup before it is replaced.
 */

const CONFIG_SYNC_SCHEMA = 1;
const CONFIG_SYNC_META_KEY = 'configSync';
const CONFIG_SYNC_PART_PREFIX = 'configSync:';
const CONFIG_SYNC_STATE_KEY = 'configSyncState';
const CONFIG_SYNC_BACKUP_KEY = 'configSyncBackup';
/* Bumped whenever a payload replaced the local copy. A service worker cannot
 * deliver a runtime message to itself, so the signal that an open settings
 * page watches lives in storage instead. */
const CONFIG_SYNC_SIGNAL_KEY = 'configSyncSignal';

/* storage.sync refuses an item over 8192 bytes, key included. 6000 bytes of
 * value leaves room for the key and for the quoting the API adds. */
const CONFIG_SYNC_PART_BYTES = 6000;

/* The configuration that travels. Anything not named here stays local. */
const SYNCED_LOCAL_KEYS = ['translateSettings', 'bookmarkSettings', 'enabled', 'blacklist'];

/* The API keys inside a model entry. They travel only when asked for. */
const SECRET_FIELDS = ['apiKey'];

function configSyncDefaults() {
  return {
    enabled: false,
    includeKeys: true,
    device: '',
    lastPushedHash: '',
    lastAppliedHash: '',
    lastPushedAt: 0,
    lastAppliedAt: 0,
    lastLocalChangeAt: 0,
    lastKnownRev: 0,
    lastError: '',
    schema: CONFIG_SYNC_SCHEMA,
  };
}

/* A stored state is whatever the last version of the extension wrote, so every
 * field is checked rather than trusted. */
function sanitizeSyncState(raw) {
  const state = configSyncDefaults();
  if (!raw || typeof raw !== 'object') return state;
  const text = (value) => (typeof value === 'string' ? value : '');
  const time = (value) => (Number.isFinite(value) && value > 0 ? value : 0);
  state.enabled = raw.enabled === true;
  state.includeKeys = raw.includeKeys !== false;
  state.device = text(raw.device).slice(0, 32);
  state.lastPushedHash = text(raw.lastPushedHash);
  state.lastAppliedHash = text(raw.lastAppliedHash);
  state.lastPushedAt = time(raw.lastPushedAt);
  state.lastAppliedAt = time(raw.lastAppliedAt);
  state.lastLocalChangeAt = time(raw.lastLocalChangeAt);
  state.lastKnownRev = Number.isFinite(raw.lastKnownRev) && raw.lastKnownRev > 0 ? raw.lastKnownRev : 0;
  state.lastError = text(raw.lastError).slice(0, 300);
  return state;
}

/* A short id for this install. It only has to tell two installs apart. */
function createDeviceId(random) {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  let out = '';
  for (let index = 0; index < 8; index += 1) {
    out += alphabet[Math.floor(random() * alphabet.length) % alphabet.length];
  }
  return out;
}

/* FNV-1a over the canonical text. Enough to tell "same content" from
 * "different content"; it is not a security boundary. */
function hashText(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/* Key order must not change the hash, so the keys are sorted before hashing. */
function canonicalText(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalText).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalText(value[key])).join(',') + '}';
}

/* The sections of a bag, without the API keys when they are not wanted. */
function sectionsFromBag(bag, includeKeys) {
  const sections = {};
  SYNCED_LOCAL_KEYS.forEach((key) => {
    if (!bag || bag[key] === undefined || bag[key] === null) return;
    sections[key] = stripSecrets(bag[key], includeKeys);
  });
  return sections;
}

function stripSecrets(value, includeKeys) {
  if (includeKeys !== false) return JSON.parse(JSON.stringify(value));
  const copy = JSON.parse(JSON.stringify(value));
  if (!copy || typeof copy !== 'object') return copy;
  if (Array.isArray(copy.models)) {
    copy.models = copy.models.map((model) => {
      if (!model || typeof model !== 'object') return model;
      const next = Object.assign({}, model);
      SECRET_FIELDS.forEach((field) => {
        if (field in next) next[field] = '';
      });
      return next;
    });
  }
  SECRET_FIELDS.forEach((field) => {
    if (field in copy) copy[field] = '';
  });
  return copy;
}

/*
 * The payload for the cloud.
 *
 * `rev` only ever goes up: it is the highest revision this install has seen
 * plus one, so two installs writing at the same moment still leave one of
 * them clearly newer.
 */
function buildPayload(bag, options) {
  const settings = options || {};
  const sections = sectionsFromBag(bag, settings.includeKeys !== false);
  const rev = Number(settings.rev) > 0 ? Number(settings.rev) + 1 : 1;
  return {
    v: CONFIG_SYNC_SCHEMA,
    rev,
    updatedAt: Number(settings.now) || 0,
    device: String(settings.device || ''),
    keys: settings.includeKeys !== false,
    sections,
    hash: hashText(canonicalText(sections)),
  };
}

/* JSON bytes of one character, escapes included, so a part can be sized
 * without measuring the whole string again for every character. */
function jsonCharBytes(character) {
  const code = character.codePointAt(0);
  if (character === '"' || character === '\\') return 2;
  if (code < 0x20) return 6;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code < 0x10000) return 3;
  return 4;
}

function chunkText(text, limit) {
  const max = Number(limit) > 0 ? Number(limit) : CONFIG_SYNC_PART_BYTES;
  const parts = [];
  let current = '';
  /* The two quotes the API puts around a string value. */
  let bytes = 2;
  for (const character of text) {
    const cost = jsonCharBytes(character);
    if (current && bytes + cost > max) {
      parts.push(current);
      current = '';
      bytes = 2;
    }
    current += character;
    bytes += cost;
  }
  if (current) parts.push(current);
  return parts.length ? parts : [''];
}

function partKey(index) {
  return CONFIG_SYNC_PART_PREFIX + index;
}

/*
 * What to write to storage.sync for this payload.
 *
 * `set` always carries the meta and every part; `remove` carries the parts a
 * previous, longer payload left behind, so shrinking a configuration does not
 * leave a stale tail that the next read would stitch back on.
 */
function planUpload(payload, previousParts) {
  const text = JSON.stringify(payload);
  const parts = chunkText(text, CONFIG_SYNC_PART_BYTES);
  const set = {};
  parts.forEach((part, index) => {
    set[partKey(index)] = part;
  });
  const meta = {
    v: payload.v,
    rev: payload.rev,
    updatedAt: payload.updatedAt,
    device: payload.device,
    keys: payload.keys,
    hash: payload.hash,
    parts: parts.length,
    bytes: text.length,
  };
  set[CONFIG_SYNC_META_KEY] = meta;
  const remove = [];
  const old = Number(previousParts) || 0;
  for (let index = parts.length; index < old; index += 1) remove.push(partKey(index));
  return { set, remove, meta, parts: parts.length };
}

/* The payload behind a sync bag, or null when there is nothing usable there. */
function decodePayload(bag) {
  if (!bag || typeof bag !== 'object') return null;
  const meta = bag[CONFIG_SYNC_META_KEY];
  if (!meta || typeof meta !== 'object') return null;
  const count = Number(meta.parts);
  if (!Number.isInteger(count) || count < 1 || count > 64) return null;
  let text = '';
  for (let index = 0; index < count; index += 1) {
    const part = bag[partKey(index)];
    if (typeof part !== 'string') return null;
    text += part;
  }
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    return null;
  }
  if (!payload || typeof payload !== 'object' || !payload.sections || typeof payload.sections !== 'object') {
    return null;
  }
  if (Number(payload.v) !== CONFIG_SYNC_SCHEMA) return null;
  if (payload.hash !== hashText(canonicalText(payload.sections))) return null;
  return payload;
}

/*
 * The patch for storage.local that makes the local copy match a payload.
 *
 * Keys the payload does not carry are left alone: a device that never used
 * dark mode has no `enabled` to write, and inventing one would switch the
 * engine on for a user who never turned it on.
 *
 * When the payload travelled without API keys, the keys already on this
 * machine are put back, so a device that holds the key does not lose it and a
 * device that never had it simply stays without one.
 */
function patchFromPayload(payload, localBag, options) {
  const settings = options || {};
  const patch = {};
  const notes = [];
  const sections = (payload && payload.sections) || {};
  SYNCED_LOCAL_KEYS.forEach((key) => {
    if (!(key in sections)) return;
    let value = JSON.parse(JSON.stringify(sections[key]));
    if (payload.keys === false || settings.keepLocalKeys === true) {
      const merged = restoreSecrets(value, localBag ? localBag[key] : null);
      if (merged.restored > 0) notes.push(key + ' 保留了本机的 ' + merged.restored + ' 个 API Key');
      value = merged.value;
    }
    patch[key] = value;
  });
  return { patch, notes };
}

function modelIdentity(model) {
  if (!model || typeof model !== 'object') return '';
  if (model.id) return 'id:' + String(model.id);
  return 'ep:' + String(model.baseUrl || '') + '\u0000' + String(model.model || '');
}

function restoreSecrets(remote, local) {
  if (!remote || typeof remote !== 'object') return { value: remote, restored: 0 };
  let restored = 0;
  const value = Object.assign({}, remote);
  if (Array.isArray(value.models)) {
    const localModels = local && Array.isArray(local.models) ? local.models : [];
    const byIdentity = {};
    localModels.forEach((model) => {
      const identity = modelIdentity(model);
      if (identity) byIdentity[identity] = model;
    });
    value.models = value.models.map((model) => {
      if (!model || typeof model !== 'object') return model;
      const source = byIdentity[modelIdentity(model)];
      const next = Object.assign({}, model);
      SECRET_FIELDS.forEach((field) => {
        if (next[field]) return;
        const kept = source && source[field] ? String(source[field]) : '';
        if (kept) {
          next[field] = kept;
          restored += 1;
        }
      });
      return next;
    });
  }
  return { value, restored };
}

/*
 * What to do with a payload that arrived from the cloud.
 *
 * "An edit the cloud has not seen" is only knowable against a baseline: the
 * content this install last uploaded or applied. An install that has neither
 * - it just turned sync on - has no baseline, so it cannot tell an edited
 * configuration from the one it shipped with, and it takes the cloud copy.
 * Uploading instead would overwrite another device's settings with a factory
 * default, which is the one outcome a sync must never produce.
 *
 * The answers, in the order they are checked:
 *
 *   push     the local configuration differs from the baseline, so there is
 *            an edit the cloud has not seen
 *   ignore   it is this install's own write coming back, or the content is
 *            already what the local copy holds
 *   push     the local copy was written after it, so the cloud is behind
 *   apply    the cloud is newer, and it replaces the local copy
 */
function decideOnRemote(state, remote, options) {
  if (!remote) return { action: 'push', reason: 'cloud-empty' };
  const current = sanitizeSyncState(state);
  const settings = options || {};
  if (settings.localHash) {
    const baseline = current.lastPushedHash || current.lastAppliedHash;
    if (baseline && settings.localHash !== baseline) return { action: 'push', reason: 'local-unsent' };
  }
  if (remote.hash && remote.hash === current.lastPushedHash) return { action: 'ignore', reason: 'own-write' };
  if (remote.hash && remote.hash === current.lastAppliedHash) return { action: 'ignore', reason: 'already-applied' };
  if (current.lastLocalChangeAt && Number(remote.updatedAt) < current.lastLocalChangeAt) {
    return { action: 'push', reason: 'local-newer' };
  }
  return { action: 'apply', reason: 'remote-newer' };
}

/* What to do with a local write. */
function decideOnLocal(state, bag, options) {
  const current = sanitizeSyncState(state);
  const sections = sectionsFromBag(bag, options && options.includeKeys !== false);
  const hash = hashText(canonicalText(sections));
  if (hash === current.lastPushedHash) return { action: 'skip', reason: 'unchanged', hash };
  return { action: 'push', reason: 'changed', hash, sections };
}

/* The state after a payload was written to the cloud. */
function stateAfterPush(state, payload, now) {
  const next = sanitizeSyncState(state);
  next.lastPushedHash = String(payload.hash || '');
  next.lastPushedAt = Number(now) || 0;
  next.lastKnownRev = Math.max(next.lastKnownRev, Number(payload.rev) || 0);
  next.lastError = '';
  return next;
}

/* The state after a payload replaced the local copy. */
function stateAfterApply(state, payload, now) {
  const next = sanitizeSyncState(state);
  next.lastAppliedHash = String(payload.hash || '');
  next.lastAppliedAt = Number(now) || 0;
  next.lastKnownRev = Math.max(next.lastKnownRev, Number(payload.rev) || 0);
  /* The local copy now holds what the cloud holds, so a local write of the
   * same content is not a change worth uploading. */
  next.lastPushedHash = next.lastPushedHash || '';
  next.lastLocalChangeAt = 0;
  next.lastError = '';
  return next;
}

/* The lines the settings page shows. Plain text, no markup. */
function describeState(state, remote, now) {
  const current = sanitizeSyncState(state);
  const lines = [];
  if (!current.enabled) {
    lines.push('云端同步未开启');
    return lines;
  }
  if (current.lastError) lines.push('上次出错：' + current.lastError);
  if (current.lastPushedAt) lines.push('上次上传：' + describeTime(current.lastPushedAt, now));
  if (current.lastAppliedAt) lines.push('上次从云端取回：' + describeTime(current.lastAppliedAt, now));
  if (remote && remote.meta) {
    lines.push('云端版本：第 ' + remote.meta.rev + ' 版，' + remote.meta.parts + ' 段，' + remote.meta.bytes + ' 字符');
  } else {
    lines.push('云端还没有配置');
  }
  return lines;
}

function describeTime(at, now) {
  const reference = Number(now) || Date.now();
  const delta = Math.max(0, reference - Number(at));
  if (delta < 60000) return '刚刚';
  if (delta < 3600000) return Math.round(delta / 60000) + ' 分钟前';
  if (delta < 86400000) return Math.round(delta / 3600000) + ' 小时前';
  return Math.round(delta / 86400000) + ' 天前';
}
