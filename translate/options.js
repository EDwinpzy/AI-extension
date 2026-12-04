/*
 * Settings page logic. Every control writes straight through to storage; there
 * is no save button.
 */

let state = null;
let editingIndex = -1;

const $ = (id) => document.getElementById(id);

function send(message) {
  return chrome.runtime.sendMessage(message);
}

function save(patch) {
  state = Object.assign(state, patch);
  return writeTranslateSettings(patch);
}

/* ------------------------------------------------------------------- nav */

function showPane(name) {
  document.querySelectorAll('.nav .item').forEach((item) => {
    item.classList.toggle('on', item.dataset.pane === name);
  });
  document.querySelectorAll('.view').forEach((view) => {
    view.hidden = view.id !== 'view-' + name;
  });
}

document.querySelectorAll('.nav .item').forEach((item) => {
  item.addEventListener('click', () => showPane(item.dataset.pane));
});

/* ------------------------------------------------------------------ segs */

function wireSeg(id, key) {
  const group = $(id);
  group.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    group.querySelectorAll('button').forEach((item) => item.classList.toggle('on', item === button));
    const raw = button.dataset.value;
    save({ [key]: /^\d+$/.test(raw) ? Number(raw) : raw });
  });
}

function paintSeg(id, value) {
  const group = $(id);
  group.querySelectorAll('button').forEach((item) => {
    item.classList.toggle('on', item.dataset.value === String(value));
  });
}

function wireSwitch(id, key) {
  const button = $(id);
  button.addEventListener('click', () => {
    const next = !button.classList.contains('on');
    button.classList.toggle('on', next);
    button.setAttribute('aria-checked', String(next));
    save({ [key]: next });
  });
}

function paintSwitch(id, value) {
  const button = $(id);
  button.classList.toggle('on', value !== false);
  button.setAttribute('aria-checked', String(value !== false));
}

/* ---------------------------------------------------------------- models */

function selectModel(id) {
  if (String(id) === String(state.translateModelId)) return;
  save({ translateModelId: id });
  renderModels();
}

/*
 * What the failure alert says. The engine reports the model's own reason
 * without the JSON around it; the one thing it cannot know is that the card
 * that just failed is the one translation runs on - which is worth saying out
 * loud, because the fallback list covers exactly this case.
 */
function testFailureText(reply, model) {
  const reason = String((reply && reply.error) || '无法连接').slice(0, 400);
  const inUse = String(state.translateModelId) === String(model.id);
  if (!inUse || state.models.length < 2) return reason;
  return reason + '\n\n这一档正是翻译在用的那一个；翻译时连不上会自动按列表顺序换下一个。';
}

/*
 * Removing a model only removes the entry: whatever is running locally keeps
 * running, and the card can be added back at any time. The last one stays,
 * because a list with no model in it has nothing left to translate with.
 */
function removeModel(index) {
  const gone = state.models[index];
  if (!gone || state.models.length <= 1) return;
  const models = state.models.filter((model, position) => position !== index);
  const patch = { models };
  if (String(state.translateModelId) === String(gone.id)) patch.translateModelId = models[0].id;
  if (String(state.subtitleModelId) === String(gone.id)) patch.subtitleModelId = '';
  save(patch);
  renderModels();
  renderSubtitle();
}

/*
 * The order of the list is the order the engine walks when a model cannot be
 * reached, so it is the user's to arrange. The card leaves its slot before it
 * lands, which is why a move downwards ends up one place above the slot it was
 * dropped on.
 */
function modelDropIndex(from, over, after) {
  const to = over + (after ? 1 : 0);
  return from < to ? to - 1 : to;
}

function moveModel(from, to) {
  if (from === to || from < 0 || to < 0 || to >= state.models.length) return;
  const models = state.models.slice();
  const moved = models.splice(from, 1)[0];
  models.splice(to, 0, moved);
  /* Only the order changes: whichever model is in use stays in use. */
  save({ models });
  renderModels();
  /* The list was rebuilt, so the handle has to be found again. */
  const grip = document.querySelector('#modelList .card:nth-child(' + (to + 1) + ') .grip');
  if (grip) grip.focus();
}

/* Which card a drag started from, and whether it started on a handle. */
let dragFrom = -1;
let dragArmed = false;

function clearDropMarks() {
  document.querySelectorAll('#modelList .card').forEach((card) => {
    card.classList.remove('dragging', 'drop-before', 'drop-after');
  });
}

function modelSummary(model) {
  const parts = [];
  try {
    parts.push(new URL(model.baseUrl).host);
  } catch (error) {
    parts.push(model.baseUrl || '未填地址');
  }
  parts.push(model.kind === 'local' ? '本地' : '云端');
  /* Cloud models always say which interface they are sent to - it is a pick,
   * not a guess, so it belongs on the card. Local services are chat only. */
  if (model.kind !== 'local') parts.push(DIALECT_LABELS[model.dialect] || DIALECT_LABELS.chat);
  return parts.join(' · ');
}

function renderModels() {
  const list = $('modelList');
  list.textContent = '';
  state.models.forEach((model, index) => {
    const active = String(model.id) === String(state.translateModelId);
    const card = document.createElement('div');
    card.className = 'card' + (active ? ' on' : '');
    card.setAttribute('role', 'radio');
    card.setAttribute('aria-checked', String(active));
    card.addEventListener('click', () => selectModel(model.id));

    /*
     * A handle rather than a draggable card: the whole card is a click target
     * for switching models, and the buttons inside it are click targets too.
     * Hidden while there is only one model, because there is nothing to
     * reorder against.
     */
    if (state.models.length > 1) {
      const grip = document.createElement('button');
      grip.type = 'button';
      grip.className = 'grip';
      grip.title = '拖动调整顺序';
      grip.setAttribute('aria-label', '拖动调整顺序：' + (model.name || model.model || '未命名'));
      const dots = document.createElement('span');
      dots.className = 'ico';
      dots.setAttribute('data-icon', 'grip');
      grip.appendChild(dots);
      /* Dragging is allowed only when it started here; the keyboard path below
       * does the same thing without a pointer. */
      grip.addEventListener('mousedown', () => {
        dragArmed = true;
      });
      /* A click on the handle is not a drag; forget the arming on release. */
      grip.addEventListener('mouseup', () => {
        dragArmed = false;
      });
      grip.addEventListener('click', (event) => event.stopPropagation());
      grip.addEventListener('keydown', (event) => {
        const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
        if (!step) return;
        event.preventDefault();
        event.stopPropagation();
        moveModel(index, index + step);
      });
      card.draggable = true;
      card.addEventListener('dragstart', (event) => {
        if (!dragArmed) {
          event.preventDefault();
          return;
        }
        dragFrom = index;
        card.classList.add('dragging');
        event.dataTransfer.effectAllowed = 'move';
        /* Firefox refuses to start a drag with an empty payload. */
        event.dataTransfer.setData('text/plain', String(index));
      });
      card.addEventListener('dragover', (event) => {
        if (dragFrom < 0) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        const box = card.getBoundingClientRect();
        const after = event.clientY > box.top + box.height / 2;
        card.classList.toggle('drop-after', after);
        card.classList.toggle('drop-before', !after);
      });
      card.addEventListener('dragleave', (event) => {
        /* Moving between the card's own children is not leaving it. */
        if (card.contains(event.relatedTarget)) return;
        card.classList.remove('drop-before', 'drop-after');
      });
      card.addEventListener('drop', (event) => {
        event.preventDefault();
        const from = dragFrom;
        dragFrom = -1;
        dragArmed = false;
        if (from < 0) return;
        const box = card.getBoundingClientRect();
        const after = event.clientY > box.top + box.height / 2;
        clearDropMarks();
        moveModel(from, modelDropIndex(from, index, after));
      });
      card.addEventListener('dragend', () => {
        dragFrom = -1;
        dragArmed = false;
        clearDropMarks();
      });
      card.appendChild(grip);
    } else {
      card.draggable = false;
    }

    // The badge doubles as the control: the model in use says so, every other
    // one offers to take over. A grey "备用" tag left people unable to tell
    // which model was actually translating.
    const tag = document.createElement(active ? 'span' : 'button');
    tag.className = 'tag' + (active ? ' on' : ' action');
    tag.textContent = active ? '在用' : '设为在用';
    if (!active) {
      tag.type = 'button';
      tag.addEventListener('click', (event) => {
        event.stopPropagation();
        selectModel(model.id);
      });
    }

    const grow = document.createElement('div');
    grow.className = 'grow';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = model.name || model.model || '未命名';
    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = modelSummary(model);
    grow.appendChild(name);
    grow.appendChild(sub);

    const edit = document.createElement('button');
    edit.className = 'btn sm ghost';
    edit.textContent = '编辑';
    edit.addEventListener('click', (event) => {
      event.stopPropagation();
      openModelModal(index);
    });

    const test = document.createElement('button');
    test.className = 'btn sm ghost';
    test.textContent = '测试';
    test.addEventListener('click', async (event) => {
      event.stopPropagation();
      test.textContent = '测试中';
      const reply = await send({ type: 'translate:test-model', model }).catch(() => null);
      if (reply && reply.ok) {
        test.textContent = '连接正常';
        window.setTimeout(() => { test.textContent = '测试'; }, 1600);
      } else {
        test.textContent = '失败';
        window.setTimeout(() => { test.textContent = '测试'; }, 2600);
        window.alert(testFailureText(reply, model));
      }
    });

    card.appendChild(tag);
    card.appendChild(grow);
    card.appendChild(test);
    card.appendChild(edit);
    if (state.models.length > 1) {
      /*
       * Two taps, because 测试 and 编辑 sit in the same row and a stray click
       * should not throw away a model that was typed in by hand. The second
       * tap lands within a couple of seconds or the button goes back.
       */
      const remove = document.createElement('button');
      remove.className = 'btn sm ghost danger';
      remove.textContent = '删除';
      remove.addEventListener('click', (event) => {
        event.stopPropagation();
        if (remove.dataset.armed === '1') {
          removeModel(index);
          return;
        }
        remove.dataset.armed = '1';
        remove.className = 'btn sm danger';
        remove.textContent = '确认删除';
        window.setTimeout(() => {
          remove.dataset.armed = '0';
          remove.className = 'btn sm ghost danger';
          remove.textContent = '删除';
        }, 2600);
      });
      card.appendChild(remove);
    }
    list.appendChild(card);
  });
}

/*
 * Local models only need a service and a model name: the endpoint follows from
 * the service, and there is no key to type.
 */
const LOCAL_SERVICES = [
  { id: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
  { id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1' },
  { id: 'llamacpp', label: 'llama.cpp', baseUrl: 'http://127.0.0.1:8080/v1' },
  { id: 'custom', label: '自定义地址…', baseUrl: '' },
];

/* Endpoints taken from the local Codex Router's provider table. */
const CLOUD_SERVICES = [
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com' },
  { id: 'commandcode', label: 'Command Code', baseUrl: 'https://api.commandcode.ai/provider/v1' },
  { id: 'opencode', label: 'OpenCode Zen', baseUrl: 'https://opencode.ai/zen/v1' },
  { id: 'opencode-go', label: 'OpenCode Go', baseUrl: 'https://opencode.ai/zen/go/v1' },
  { id: 'custom', label: '自定义服务…', baseUrl: '' },
];

/* Only for the model card subtitle; the engine owns the actual routing. */
const DIALECT_LABELS = {
  chat: 'Chat Completions',
  messages: 'Messages',
  responses: 'Responses',
};

/* Keeps a key while flipping between services inside one dialog session. */
const cloudKeyDraft = {};
let cloudKeyTimer = null;
let localUrlTimer = null;

function currentKind() {
  return $('modelKind').querySelector('button.on').dataset.value;
}

function selectedService() {
  const id = $('fieldService').value;
  return LOCAL_SERVICES.find((service) => service.id === id) || LOCAL_SERVICES[0];
}

function localBaseUrl() {
  const service = selectedService();
  return service.id === 'custom' ? $('fieldLocalBaseUrl').value.trim() : service.baseUrl;
}

function paintKind(kind) {
  const local = kind === 'local';
  paintSeg('modelKind', local ? 'local' : 'cloud');
  $('localFields').hidden = !local;
  $('cloudFields').hidden = local;
  clearTestResult();
}

/* A leftover result from the other tab would read as if this one passed. */
function clearTestResult() {
  const result = $('testResult');
  result.hidden = true;
  result.textContent = '';
  result.classList.remove('bad');
  $('testModel').textContent = '测试连接';
}

function selectedCloudService() {
  const id = $('fieldCloudService').value;
  return CLOUD_SERVICES.find((service) => service.id === id) || CLOUD_SERVICES[0];
}

function cloudBaseUrl() {
  const service = selectedCloudService();
  return service.id === 'custom' ? $('fieldBaseUrl').value.trim() : service.baseUrl;
}

function paintCloudOptions() {
  const select = $('fieldCloudService');
  select.textContent = '';
  CLOUD_SERVICES.forEach((service) => {
    const option = document.createElement('option');
    option.value = service.id;
    option.textContent = service.label;
    select.appendChild(option);
  });
}

function paintCloudService() {
  const custom = selectedCloudService().id === 'custom';
  $('cloudPresetFields').hidden = custom;
  $('cloudCustomFields').hidden = !custom;
}

/* A picker with one option keeps a saved value alive until the list refreshes. */
function seedSelect(select, value) {
  select.textContent = '';
  if (!value) return;
  const option = document.createElement('option');
  option.value = value;
  option.textContent = value;
  select.appendChild(option);
  select.value = value;
}

async function refreshCloudModels(preselect) {
  const select = $('fieldCloudModel');
  const hint = $('cloudModelHint');
  const apiKey = $('fieldCloudKey').value.trim();
  const baseUrl = cloudBaseUrl();
  select.textContent = '';
  if (!baseUrl) {
    hint.textContent = '先选一个服务。';
    return;
  }
  if (!apiKey) {
    hint.textContent = '填好 API Key 后会自动读取模型列表。';
    return;
  }
  hint.textContent = '正在读取模型列表…';
  const reply = await send({ type: 'translate:list-models', baseUrl, apiKey }).catch(() => null);
  if (!reply || !reply.ok) {
    hint.textContent = (reply && reply.error) || '读取失败';
    return;
  }
  reply.models.forEach((id) => {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = id;
    select.appendChild(option);
  });
  if (preselect && reply.models.includes(preselect)) select.value = preselect;
  hint.textContent = '找到 ' + reply.models.length + ' 个模型。';
}

function paintServiceOptions() {
  const select = $('fieldService');
  select.textContent = '';
  LOCAL_SERVICES.forEach((service) => {
    const option = document.createElement('option');
    option.value = service.id;
    option.textContent = service.label;
    select.appendChild(option);
  });
}

function paintLocalBaseUrlRow() {
  $('localBaseUrlRow').hidden = selectedService().id !== 'custom';
}

async function refreshLocalModels(preselect) {
  const select = $('fieldLocalModel');
  const hint = $('localModelHint');
  const baseUrl = localBaseUrl();
  select.textContent = '';
  if (!baseUrl) {
    hint.textContent = '填上服务地址后会自动读取模型列表。';
    return;
  }
  hint.textContent = '正在读取模型列表…';
  const reply = await send({ type: 'translate:list-models', baseUrl }).catch(() => null);
  if (!reply || !reply.ok) {
    hint.textContent = (reply && reply.error) || '读取失败';
    return;
  }
  reply.models.forEach((id) => {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = id;
    select.appendChild(option);
  });
  if (preselect && reply.models.includes(preselect)) select.value = preselect;
  hint.textContent = '找到 ' + reply.models.length + ' 个模型。';
}

function openModelModal(index) {
  editingIndex = typeof index === 'number' ? index : -1;
  const model = editingIndex >= 0
    ? state.models[editingIndex]
    : { id: '', name: '', kind: 'cloud', baseUrl: '', apiKey: '', model: '' };
  $('modalTitle').textContent = editingIndex >= 0 ? '编辑模型' : '添加模型';
  paintKind(model.kind === 'local' ? 'local' : 'cloud');

  $('fieldName').value = model.name || '';
  $('fieldBaseUrl').value = model.baseUrl || '';
  $('fieldApiKey').value = model.apiKey || '';
  $('fieldModel').value = model.model || '';

  paintServiceOptions();
  const matched = LOCAL_SERVICES.find(
    (service) => service.baseUrl && service.baseUrl === String(model.baseUrl || '')
  );
  $('fieldService').value = matched ? matched.id : (model.baseUrl ? 'custom' : 'ollama');
  $('fieldLocalBaseUrl').value = matched ? '' : (model.baseUrl || '');
  paintLocalBaseUrlRow();
  seedSelect($('fieldLocalModel'), model.kind === 'local' ? model.model : '');

  paintCloudOptions();
  const cloudMatched = CLOUD_SERVICES.find(
    (service) => service.baseUrl && service.baseUrl === String(model.baseUrl || '')
  );
  $('fieldCloudService').value = cloudMatched ? cloudMatched.id : (model.baseUrl ? 'custom' : 'deepseek');
  paintCloudService();
  const cloudServiceId = $('fieldCloudService').value;
  $('fieldCloudKey').value =
    (model.kind === 'cloud' ? model.apiKey : '') || cloudKeyDraft[cloudServiceId] || '';
  seedSelect($('fieldCloudModel'), model.kind === 'cloud' ? model.model : '');
  $('cloudModelHint').textContent = '填好 API Key 后会自动读取这个服务可用的模型。';
  /* No "auto": the pick is what gets sent. Chat is the default because every
   * provider outside OpenCode's catalog speaks it. */
  $('fieldDialect').value = DIALECT_LABELS[model.dialect] ? model.dialect : 'chat';

  $('testResult').hidden = true;
  $('modelModal').hidden = false;

  if (model.kind === 'local') refreshLocalModels(model.model);
  else if (cloudMatched && $('fieldCloudKey').value) refreshCloudModels(model.model);
}

function closeModelModal() {
  $('modelModal').hidden = true;
  editingIndex = -1;
}

function readModalModel() {
  const kind = currentKind();
  const existing = editingIndex >= 0 ? state.models[editingIndex] : null;

  if (kind === 'local') {
    const service = selectedService();
    const model = $('fieldLocalModel').value || '';
    return {
      id: (existing && existing.id) || 'model-' + Date.now().toString(36),
      name: service.label + (model ? ' · ' + model : ''),
      kind,
      baseUrl: localBaseUrl(),
      apiKey: '',
      model,
    };
  }

  const service = selectedCloudService();
  if (service.id !== 'custom') {
    const model = $('fieldCloudModel').value || '';
    return {
      id: (existing && existing.id) || 'model-' + Date.now().toString(36),
      name: service.label + (model ? ' · ' + model : ''),
      kind,
      baseUrl: service.baseUrl,
      apiKey: $('fieldCloudKey').value.trim(),
      model,
      dialect: $('fieldDialect').value || 'chat',
    };
  }

  const baseUrl = $('fieldBaseUrl').value.trim();
  const model = $('fieldModel').value.trim();
  const name = $('fieldName').value.trim() || model || baseUrl;
  return {
    id: (existing && existing.id) || 'model-' + Date.now().toString(36),
    name,
    kind,
    baseUrl,
    apiKey: $('fieldApiKey').value.trim(),
    model,
    dialect: $('fieldDialect').value || 'chat',
  };
}

$('addModelBtn').addEventListener('click', () => openModelModal(-1));

/* 模拟整页测速：同样一屏英文段落逐个跑已添加的模型，按真实翻译耗时排。 */
$('speedTestAll').addEventListener('click', async () => {
  const button = $('speedTestAll');
  const result = $('speedResult');
  const models = Array.isArray(state && state.models) ? state.models : [];
  if (models.length < 2) {
    result.hidden = false;
    result.className = 'result';
    result.textContent = '至少添加两个模型才能对比测速。';
    return;
  }
  const label = button.textContent;
  button.disabled = true;
  button.textContent = '测速中…';
  result.hidden = false;
  result.className = 'result';
  result.textContent = '正在用一屏英文段落模拟真实整页翻译，共 ' + models.length + ' 个模型…';
  const reply = await send({ type: 'translate:speed-test' }).catch(() => null);
  const rows = reply && Array.isArray(reply.rows) ? reply.rows : [];
  if (!reply || !reply.ok || !rows.length) {
    result.className = 'result bad';
    result.textContent = '测速失败：' + (reply && reply.error ? String(reply.error) : '未知错误');
  } else {
    const fastest = rows.find((row) => row.ok);
    const lines = rows.map((row, index) => {
      if (!row.ok) return (index + 1) + '. ' + row.name + ' —— 失败（' + String(row.error || '无法连接').slice(0, 60) + '）';
      const per = row.blocks ? '（' + row.blocks + ' 段 / 约 ' + Math.round((row.elapsedMs * 1000) / row.blocks) + ' ms 一段）' : '';
      return (index + 1) + '. ' + row.name + ' —— ' + row.elapsedMs + ' ms' + per + (fastest && row === fastest ? '（最快）' : '');
    });
    result.textContent =
      '模拟整页测速完成：一屏 ' + (reply.sampleBlocks || '若干') + ' 段英文，同样目标语言逐个测\n' +
      lines.join('\n') +
      (fastest ? '\n最快：' + fastest.name + '（' + fastest.elapsedMs + ' ms）' : '');
  }
  button.disabled = false;
  button.textContent = label;
});
$('cancelModel').addEventListener('click', closeModelModal);
$('modelModal').addEventListener('click', (event) => {
  if (event.target === $('modelModal')) closeModelModal();
});

$('modelKind').addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  paintKind(button.dataset.value);
  if (button.dataset.value === 'local' && !$('fieldLocalModel').options.length) {
    refreshLocalModels();
  }
});

$('fieldService').addEventListener('change', () => {
  paintLocalBaseUrlRow();
  refreshLocalModels();
});

$('fieldLocalBaseUrl').addEventListener('input', () => {
  if (localUrlTimer) clearTimeout(localUrlTimer);
  localUrlTimer = setTimeout(() => refreshLocalModels(), 700);
});

$('fieldCloudKey').addEventListener('input', () => {
  const serviceId = $('fieldCloudService').value;
  cloudKeyDraft[serviceId] = $('fieldCloudKey').value.trim();
  if (cloudKeyTimer) clearTimeout(cloudKeyTimer);
  cloudKeyTimer = setTimeout(() => refreshCloudModels(), 700);
});

$('fieldCloudService').addEventListener('change', () => {
  paintCloudService();
  clearTestResult();
  const serviceId = $('fieldCloudService').value;
  $('fieldCloudKey').value = cloudKeyDraft[serviceId] || '';
  seedSelect($('fieldCloudModel'), '');
  $('cloudModelHint').textContent = '填好 API Key 后会自动读取这个服务可用的模型。';
  if ($('fieldCloudKey').value) refreshCloudModels();
});

$('testModel').addEventListener('click', async () => {
  const button = $('testModel');
  const result = $('testResult');
  button.textContent = '测试中…';
  result.hidden = false;
  result.classList.remove('bad');
  result.textContent = '正在请求模型…';
  const reply = await send({ type: 'translate:test-model', model: readModalModel() }).catch(() => null);
  button.textContent = '测试连接';
  if (reply && reply.ok) {
    result.textContent = '连接正常（' + reply.elapsedMs + ' 毫秒）\n' + (reply.sample || '');
  } else {
    result.classList.add('bad');
    result.textContent = (reply && reply.error) || '无法连接';
  }
});

$('saveModel').addEventListener('click', () => {
  const model = readModalModel();
  if (!model.baseUrl) {
    window.alert('还没有确定服务地址');
    return;
  }
  if (!model.model) {
    window.alert(currentKind() === 'local' ? '请先选一个模型' : '模型 ID 要填');
    return;
  }
  const models = state.models.slice();
  if (editingIndex >= 0) models[editingIndex] = model;
  else models.push(model);
  const patch = { models };
  if (!state.translateModelId) patch.translateModelId = model.id;
  save(patch);
  closeModelModal();
  renderModels();
  // The subtitle panel keeps its own <select>; refresh it so a just-saved
  // model appears there without reopening the settings page.
  renderSubtitle();
});

/* --------------------------------------------------------------- display */

function renderDisplay() {
  const select = $('targetLang');
  select.textContent = '';
  TARGET_LANGUAGES.forEach((lang) => {
    const option = document.createElement('option');
    option.value = lang.id;
    option.textContent = lang.label;
    select.appendChild(option);
  });
  select.value = state.targetLang;
  paintSeg('displayMode', state.displayMode);
  paintSwitch('autoSelection', state.autoTranslateSelection);
  paintSwitch('disableThinking', state.disableThinking);
  paintSwitch('autoTranslateAll', state.autoTranslateAll);
}

$('targetLang').addEventListener('change', (event) => save({ targetLang: event.target.value }));
  wireSeg('displayMode', 'displayMode');
  wireSwitch('autoSelection', 'autoTranslateSelection');
wireSwitch('disableThinking', 'disableThinking');
wireSwitch('autoTranslateAll', 'autoTranslateAll');

/* -------------------------------------------------------------- glossary */

function renderGlossary() {
  const body = $('glossaryBody');
  body.textContent = '';

  // Shipped terms first, read-only: they travel with the extension, and the
  // user's own entry with the same source text takes over from them.
  TRANSLATE_BUILTIN_GLOSSARY.forEach((entry) => {
    const row = document.createElement('tr');
    row.className = 'builtin';
    /* A name written on both sides is not a translation: it means "leave this
     * alone", which reads better than the same word twice. */
    const keep = String(entry.from).trim().toLowerCase() === String(entry.to).trim().toLowerCase();
    [entry.from, keep ? '保持原文' : entry.to].forEach((value) => {
      const cell = document.createElement('td');
      const text = document.createElement('span');
      text.className = 'term';
      text.textContent = value;
      cell.appendChild(text);
      row.appendChild(cell);
    });
    const source = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = 'srctag';
    badge.textContent = '内置';
    source.appendChild(badge);
    row.appendChild(source);
    body.appendChild(row);
  });

  state.glossary.forEach((entry, index) => {
    const row = document.createElement('tr');

    const fromCell = document.createElement('td');
    const from = document.createElement('input');
    from.type = 'text';
    from.value = entry.from || '';
    from.addEventListener('change', () => {
      state.glossary[index].from = from.value.trim();
      save({ glossary: state.glossary });
    });
    fromCell.appendChild(from);

    const toCell = document.createElement('td');
    const to = document.createElement('input');
    to.type = 'text';
    to.value = entry.to || '';
    to.addEventListener('change', () => {
      state.glossary[index].to = to.value.trim();
      save({ glossary: state.glossary });
    });
    toCell.appendChild(to);

    const actionCell = document.createElement('td');
    const remove = document.createElement('button');
    remove.className = 'x';
    remove.textContent = '×';
    remove.title = '删除';
    remove.addEventListener('click', () => {
      state.glossary.splice(index, 1);
      save({ glossary: state.glossary });
      renderGlossary();
    });
    actionCell.appendChild(remove);

    row.appendChild(fromCell);
    row.appendChild(toCell);
    row.appendChild(actionCell);
    body.appendChild(row);
  });
}

$('addTerm').addEventListener('click', () => {
  state.glossary.push({ from: '', to: '' });
  save({ glossary: state.glossary });
  renderGlossary();
});

$('exportGlossary').addEventListener('click', () => {
  const csv = state.glossary
    .filter((entry) => entry.from || entry.to)
    .map((entry) => '"' + String(entry.from).replace(/"/g, '""') + '","' + String(entry.to).replace(/"/g, '""') + '"')
    .join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'glossary.csv';
  link.click();
  URL.revokeObjectURL(url);
});

$('importGlossary').addEventListener('click', () => {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.csv,text/csv';
  input.addEventListener('change', async () => {
    const file = input.files && input.files[0];
    if (!file) return;
    const text = await file.text();
    const parsed = text
      .split(/\r?\n/)
      .map((line) => line.split(',').map((cell) => cell.replace(/^"|"$/g, '').trim()))
      .filter((cells) => cells.length >= 2 && cells[0])
      .map((cells) => ({ from: cells[0], to: cells[1] }));
    if (!parsed.length) {
      window.alert('没有解析到词条');
      return;
    }
    state.glossary = state.glossary.concat(parsed);
    save({ glossary: state.glossary });
    renderGlossary();
  });
  input.click();
});

/* -------------------------------------------------------------- subtitle */

/* The subtitle model list: "same as translation" plus every saved model. */
function renderSubtitle() {
  const select = $('subtitleModel');
  select.textContent = '';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = '同翻译模型';
  select.appendChild(none);
  state.models.forEach((model) => {
    const option = document.createElement('option');
    option.value = model.id;
    option.textContent = model.name || model.model || '未命名';
    select.appendChild(option);
  });
  select.value = state.subtitleModelId || '';
  paintSwitch('subtitleEnabled', state.subtitleEnabled !== false);
  paintSeg('subtitleFontSize', Number(state.subtitleFontSize) || 20);
  paintSeg('subtitlePosition', state.subtitlePosition || 'bottom');
  paintSeg('subtitleMaxLines', Number(state.subtitleMaxLines) || 2);
}

wireSwitch('subtitleEnabled', 'subtitleEnabled');
wireSeg('subtitleFontSize', 'subtitleFontSize');
wireSeg('subtitlePosition', 'subtitlePosition');
wireSeg('subtitleMaxLines', 'subtitleMaxLines');

$('subtitleModel').addEventListener('change', (event) => {
  save({ subtitleModelId: event.target.value });
});

/* ----------------------------------------------------------------- sites */

function renderSiteList(containerId, countId, key) {
  const container = $(containerId);
  container.textContent = '';
  const list = state[key] || [];

  list.forEach((value, index) => {
    const chip = document.createElement('span');
    chip.className = 'entry';
    chip.textContent = value;
    const remove = document.createElement('button');
    remove.textContent = '×';
    remove.title = '删除';
    remove.addEventListener('click', () => {
      list.splice(index, 1);
      save({ [key]: list });
      renderSiteList(containerId, countId, key);
    });
    chip.appendChild(remove);
    container.appendChild(chip);
  });

  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'example.com';
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    const value = input.value.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!value) return;
    if (!list.includes(value)) list.push(value);
    save({ [key]: list });
    renderSiteList(containerId, countId, key);
  });
  container.appendChild(input);
  $(countId).textContent = list.length + ' 个';
}

$('clearCache').addEventListener('click', async () => {
  const button = $('clearCache');
  const reply = await send({ type: 'translate:clear-cache' }).catch(() => null);
  button.textContent = reply ? '已清空 ' + reply.removed + ' 条' : '清空失败';
  window.setTimeout(() => { button.textContent = '清空缓存'; }, 1800);
});

/* -------------------------------------------------------------- darkling */

/*
 * The dark-mode engine keeps its own state in storage.local ("enabled" /
 * "blacklist"), and caches it in the service worker. Writes therefore go
 * through the engine's message API, never straight to storage.
 */

async function readDarklingState() {
  const [stored, enabled] = await Promise.all([
    chrome.storage.local.get(['enabled', 'blacklist']).catch(() => ({})),
    send({ action: 'isEnabled' }).catch(() => null),
  ]);
  return {
    enabled: typeof enabled === 'boolean' ? enabled : Boolean(stored && stored.enabled),
    blacklist: Array.isArray(stored && stored.blacklist) ? stored.blacklist : [],
  };
}

function paintDarklingSwitch(on) {
  const button = $('darklingEnabled');
  button.classList.toggle('on', Boolean(on));
  button.setAttribute('aria-checked', String(Boolean(on)));
}

// The engine stores a root domain plus its wildcard entry; show one row per site.
function darklingDomains(list) {
  const domains = [];
  list.forEach((entry) => {
    const domain = String(entry || '').replace(/^\*\./, '');
    if (domain && !domains.includes(domain)) domains.push(domain);
  });
  return domains;
}

// The engine answers these calls before it has written to storage, so give the
// write a moment before reading the list back.
const darklingSettled = () => new Promise((resolve) => window.setTimeout(resolve, 250));

function darklingChip(domain) {
  const chip = document.createElement('span');
  chip.className = 'entry';
  chip.textContent = domain;
  const remove = document.createElement('button');
  remove.textContent = '×';
  remove.title = '删除';
  remove.addEventListener('click', async () => {
    remove.disabled = true;
    await send({ action: 'removeFromBlacklist', url: domain }).catch(() => null);
    await darklingSettled();
    renderDarkling();
  });
  chip.appendChild(remove);
  return chip;
}

async function renderDarkling() {
  const { enabled, blacklist } = await readDarklingState();
  paintDarklingSwitch(enabled);

  const container = $('darklingBlacklist');
  const domains = darklingDomains(blacklist);
  container.textContent = '';
  domains.forEach((domain) => container.appendChild(darklingChip(domain)));

  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'example.com';
  input.addEventListener('keydown', async (event) => {
    if (event.key !== 'Enter') return;
    const value = input.value.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!value) return;
    input.value = '';
    await send({ action: 'addToBlacklist', url: 'https://' + value }).catch(() => null);
    await darklingSettled();
    renderDarkling();
  });
  container.appendChild(input);
  $('darklingBlacklistCount').textContent = domains.length + ' 个';
}

$('darklingEnabled').addEventListener('click', async () => {
  const next = !$('darklingEnabled').classList.contains('on');
  paintDarklingSwitch(next);
  await send({ action: next ? 'enable' : 'disable' }).catch(() => null);
  // The engine flips its own state before answering, so read it back.
  const enabled = await send({ action: 'isEnabled' }).catch(() => null);
  paintDarklingSwitch(typeof enabled === 'boolean' ? enabled : next);
});

// The panel and the context menu can change the switch while this page stays open.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') renderDarkling().catch(() => {});
});

/* ------------------------------------------------------------ cloud sync */

/*
 * The sync state lives in the service worker, so every read and write here is
 * a message. Nothing on this page writes to storage.sync directly.
 */

function paintSyncSwitch(id, on) {
  const button = $(id);
  button.classList.toggle('on', Boolean(on));
  button.setAttribute('aria-checked', String(Boolean(on)));
}

function syncReplyText(reply) {
  if (!reply) return '同步服务没有响应';
  if (reply.ok === false) return reply.error || '同步失败';
  if (reply.action === 'off') return '云端同步已关闭';
  if (reply.action === 'push') return '已上传到云端';
  if (reply.action === 'apply') return '已从云端取回并应用';
  if (reply.action === 'ignore') return '云端与本机一致，无需处理';
  if (reply.action === 'skip') return '本机配置没有变化';
  if (reply.action === 'empty') return '云端配置里没有可应用的内容';
  return '同步完成';
}

function showSyncResult(text, bad) {
  const result = $('syncResult');
  result.hidden = false;
  result.textContent = text;
  result.classList.toggle('bad', Boolean(bad));
}

function renderSyncStatus(lines) {
  const list = $('syncStatus');
  list.textContent = '';
  (lines || []).forEach((line) => {
    const item = document.createElement('li');
    item.textContent = line;
    list.appendChild(item);
  });
}

async function renderSync() {
  const reply = await send({ type: 'config-sync:status' }).catch(() => null);
  if (!reply || !reply.state) {
    paintSyncSwitch('syncEnabled', false);
    renderSyncStatus([]);
    return;
  }
  paintSyncSwitch('syncEnabled', reply.state.enabled);
  paintSyncSwitch('syncKeys', reply.state.includeKeys !== false);
  renderSyncStatus(reply.lines);
}

$('syncEnabled').addEventListener('click', async () => {
  const next = !$('syncEnabled').classList.contains('on');
  paintSyncSwitch('syncEnabled', next);
  const reply = await send({ type: next ? 'config-sync:enable' : 'config-sync:disable' }).catch(() => null);
  showSyncResult(syncReplyText(reply), !reply || reply.ok === false);
  await renderSync();
});

$('syncKeys').addEventListener('click', async () => {
  const next = !$('syncKeys').classList.contains('on');
  paintSyncSwitch('syncKeys', next);
  /* The switch only matters while sync is on; otherwise it is just remembered
   * for the moment it is turned on. */
  const reply = await send({ type: 'config-sync:enable', options: { includeKeys: next } }).catch(() => null);
  if (reply && reply.action === 'off') {
    await send({ type: 'config-sync:disable' }).catch(() => null);
    showSyncResult(next ? '已记住：开启同步时一起上传 API Key' : '已记住：开启同步时不上传 API Key');
  } else {
    showSyncResult(syncReplyText(reply), !reply || reply.ok === false);
  }
  await renderSync();
});

$('syncNow').addEventListener('click', async () => {
  const button = $('syncNow');
  button.disabled = true;
  const reply = await send({ type: 'config-sync:now' }).catch(() => null);
  button.disabled = false;
  showSyncResult(syncReplyText(reply), !reply || reply.ok === false);
  await renderSync();
});

/*
 * A configuration that arrived from another device changes what this page
 * shows, so the views are painted again from storage. The worker announces
 * that by writing configSyncSignal. Watching the configuration keys instead
 * would also fire for the values this page has just saved, and repainting
 * mid-edit would throw away what the user is typing.
 */
async function repaintFromStorage() {
  state = await readTranslateSettings();
  renderModels();
  renderDisplay();
  renderGlossary();
  renderSubtitle();
  renderSiteList('blockedSites', 'blockedSiteCount', 'blockedSites');
  await renderDarkling();
  await renderSync();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.configSyncSignal) return;
  repaintFromStorage().catch(() => {});
});

/* ------------------------------------------------------------- updates */

/*
 * The release check runs in the service worker, so everything here is a
 * message. The page never contacts GitHub itself.
 */

let updateRelease = null;

function showUpdateResult(text, bad) {
  const result = $('updateResult');
  result.hidden = false;
  result.textContent = text;
  result.classList.toggle('bad', Boolean(bad));
}

function renderUpdateStatus(lines) {
  const list = $('updateStatus');
  list.textContent = '';
  (lines || []).forEach((line) => {
    const item = document.createElement('li');
    item.textContent = line;
    list.appendChild(item);
  });
}

function renderUpdateNotes(notes) {
  const box = $('updateNotes');
  const text = String(notes || '').trim();
  box.hidden = !text;
  box.textContent = text;
}

function paintUpdateActions(release, localVersion) {
  const available = Boolean(release && release.downloadUrl && isNewerVersion(release.version, localVersion));
  $('updateDownload').hidden = !available;
  $('updateDismiss').hidden = !available;
}

async function renderUpdate() {
  const reply = await send({ type: 'update:status' }).catch(() => null);
  if (!reply || !reply.state) {
    $('updateCurrent').textContent = '—';
    renderUpdateStatus([]);
    return;
  }
  $('updateCurrent').textContent = reply.localVersion || '—';
  paintSwitch('updateEnabled', reply.state.enabled);
  renderUpdateStatus(reply.lines);
}

function updateReplyText(reply) {
  if (!reply) return '更新服务没有响应';
  if (reply.ok === false) return reply.error || '检查失败';
  if (reply.action === 'off') return '自动检查已关闭';
  if (reply.action === 'notify') return '发现新版本 ' + reply.release.version;
  if (reply.action === 'silent') return '这个版本已经提醒过了';
  if (reply.action === 'none') return reply.reason === 'current' ? '已经是最新版本' : '没有查到可用的发布';
  return '检查完成';
}

$('updateEnabled').addEventListener('click', async () => {
  const next = !$('updateEnabled').classList.contains('on');
  paintSwitch('updateEnabled', next);
  const reply = await send({ type: 'update:set-enabled', enabled: next }).catch(() => null);
  if (!reply || reply.ok === false) {
    showUpdateResult((reply && reply.error) || '无法切换自动检查', true);
  } else {
    showUpdateResult(next ? '已开启自动检查' : '已关闭自动检查，扩展不会再联网查询版本');
  }
  await renderUpdate();
});

$('updateCheck').addEventListener('click', async () => {
  const button = $('updateCheck');
  button.disabled = true;
  button.textContent = '检查中…';
  const reply = await send({ type: 'update:check' }).catch(() => null);
  button.disabled = false;
  button.textContent = '立即检查';
  showUpdateResult(updateReplyText(reply), !reply || reply.ok === false);
  if (reply && reply.release) {
    updateRelease = reply.release;
    paintUpdateActions(reply.release, reply.localVersion);
    renderUpdateNotes(reply.release.notes);
  }
  await renderUpdate();
});

$('updateDownload').addEventListener('click', async () => {
  if (!updateRelease) return;
  const button = $('updateDownload');
  button.disabled = true;
  button.textContent = '下载中…';
  const reply = await send({ type: 'update:download', release: updateRelease }).catch(() => null);
  button.disabled = false;
  button.textContent = '下载新版本';
  if (!reply || reply.ok === false) {
    showUpdateResult((reply && reply.error) || '下载失败', true);
    return;
  }
  /* What was verified is stated rather than implied: a release without a
   * digest is downloaded, but nothing was compared against anything. */
  showUpdateResult(
    (reply.verified ? '已下载并通过校验：' : '已下载（发布未提供校验值，未做比对）：') +
      reply.assetName +
      '\n\n' +
      reply.nextStep
  );
});

$('updateDismiss').addEventListener('click', async () => {
  if (!updateRelease) return;
  await send({ type: 'update:dismiss', version: updateRelease.version }).catch(() => null);
  updateRelease = null;
  paintUpdateActions(null, '');
  renderUpdateNotes('');
  showUpdateResult('已忽略这个版本，有更新的版本时会再提醒');
  await renderUpdate();
});

/* ------------------------------------------------------------------ init */

async function init() {
  state = await readTranslateSettings();
  renderModels();
  renderDisplay();
  renderGlossary();
  renderSubtitle();
  renderSiteList('blockedSites', 'blockedSiteCount', 'blockedSites');
  renderDarkling();
  renderSync();
  renderUpdate();
}

init().catch((error) => {
  document.body.textContent = '设置页加载失败：' + (error && error.message ? error.message : error);
});
