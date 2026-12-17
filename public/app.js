import { renderMarkdown, configureRendererPaths } from '/md-renderer.js';
import { ConflictGuard } from '/conflict-guard.js';

const $ = (id) => document.getElementById(id);

// v3.1：成员头像来自配置（members[].avatar，经 /api/state 的 members 下发）；用户头像固定
const AVATAR_URLS = { '用户': '/avatars/user.jpg' };
const avatarUrl = (name) => AVATAR_URLS[name] || state?.members?.[name]?.avatar || null;

const modeToggle = $('modeToggle');
modeToggle.addEventListener('click', () => {
  modeToggle.setAttribute('aria-expanded', String(modeToggle.getAttribute('aria-expanded') !== 'true'));
});

const sidebarToggle = $('sidebarToggle');
sidebarToggle.addEventListener('click', () => {
  const expanded = sidebarToggle.getAttribute('aria-expanded') === 'true';
  sidebarToggle.setAttribute('aria-expanded', String(!expanded));
});

let state = null;
let draggingId = null;
let toastTimer = null;
let unreadWhileScrolled = 0;
const guard = new ConflictGuard();
/** @type {Map<string, { node: HTMLElement, bodyEl: HTMLElement, text: string, turnId: string }>} */
const draftNodes = new Map();

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

// 重新交办按钮的共享状态：按「会议|任务」加锁，按派发轮次判过期。
// 连问两次「卡在哪」会生成两个按钮，必须一起联动，否则第二个还能再发一次请求。
const redispatchRegistry = [];
const redispatchLocks = new Map();

function syncRedispatchButtons() {
  for (let i = redispatchRegistry.length - 1; i >= 0; i--) {
    if (!redispatchRegistry[i].btn.isConnected) redispatchRegistry.splice(i, 1);
  }
  for (const item of redispatchRegistry) {
    const lock = redispatchLocks.get(item.key);
    // 没有锁，或按钮属于更晚的派发轮次：都是「这一轮还没发过」，可以点。
    if (!lock || item.round > lock.round) {
      item.btn.disabled = false;
      item.btn.textContent = '重新交办';
    } else if (lock.state === 'sending') {
      item.btn.disabled = true;
      item.btn.textContent = '交办中';
    } else if (item.round < lock.round) {
      item.btn.disabled = true;
      item.btn.textContent = '已过期';
    } else {
      item.btn.disabled = true;
      item.btn.textContent = '已排队';
    }
  }
}

function showToast(text) {
  const t = $('toast');
  if (!t) return;
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

async function api(path, body) {
  const res = await fetch(path, {
    method: body !== undefined ? 'POST' : 'GET',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { dispatchState: data.dispatchState, turnId: data.turnId });
  return data;
}

function formatModelLabel(model, modelReported) {
  if (modelReported) return modelReported;
  if (!model || model === 'default') return '跟随 CLI 默认';
  return model;
}

function createAvatarEl(name, badge, color) {
  const wrap = el('span', 'avatar');
  wrap.style.background = color || '#94a3b8';
  const url = avatarUrl(name);
  if (url) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = name;
    img.onerror = () => {
      img.remove();
      wrap.textContent = badge || '?';
    };
    wrap.appendChild(img);
  } else {
    wrap.textContent = badge || '?';
  }
  return wrap;
}

function isNearBottom(chat, threshold = 80) {
  return chat.scrollHeight - chat.scrollTop - chat.clientHeight <= threshold;
}

function updateJumpLatestBtn() {
  const btn = $('jumpLatestBtn');
  const chat = $('chat');
  if (!btn || !chat) return;
  if (isNearBottom(chat)) {
    unreadWhileScrolled = 0;
    btn.classList.remove('show');
    return;
  }
  btn.textContent = unreadWhileScrolled > 0 ? `↓ 回到最新（${unreadWhileScrolled} 条）` : '↓ 回到最新';
  btn.classList.add('show');
}

function scrollIfPinned(wasPinned, isNewMessage = true) {
  const chat = $('chat');
  if (!chat) return;
  if (wasPinned) {
    chat.scrollTop = chat.scrollHeight;
    unreadWhileScrolled = 0;
  } else if (isNewMessage) {
    unreadWhileScrolled += 1;
  }
  updateJumpLatestBtn();
}

let claimData = { requests: [], latest: [], running: [] };
let claimRead = 0;
const claimControls = new WeakMap();

function claimButton(label, action, { className = 'btn', busyLabel = '处理中…' } = {}) {
  const button = el('button', className, label);
  button.type = 'button';
  button.onclick = async () => {
    const original = button.textContent;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    if (busyLabel) button.textContent = busyLabel;
    try { await action(button); } catch (error) { showToast(error.message); }
    finally {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      if (button.textContent === busyLabel) button.textContent = original;
    }
  };
  return button;
}

function claimStatusTone(status, pending) {
  if (pending || /核验中/.test(status)) return 'running';
  if (['已证实', '成立', '通过', '一致'].includes(status)) return 'ok';
  if (/不成立|反驳|有误|失败|未完成|未收到/.test(status)) return 'fail';
  return 'warn';
}

function verifierSelect() {
  const select = el('select', 'select claim-select');
  select.setAttribute('aria-label', '核验执行人');
  for (const id of state.meeting.activeMembers) {
    if (state.members[id]?.available) select.add(new Option(id, id));
  }
  return select;
}

function renderClaimRows(container, rows) {
  const expanded = new Set(Array.from(container.querySelectorAll('details[open]'), card => card.dataset.taskId));
  container.replaceChildren();
  container.classList.toggle('claim-list', true);
  container.hidden = !rows.length;
  for (const row of rows) {
    const latest = claimData.latest.find(claim => claim.claimId === row.claimId);
    const pending = claimData.running.includes(row.taskId);
    const status = row.result?.status || (pending ? '核验中' : '未收到回报');
    const tone = claimStatusTone(status, pending);
    const details = el('details', 'claim-card');
    details.dataset.tone = tone;
    details.dataset.taskId = row.taskId;
    details.open = expanded.has(row.taskId);

    const summary = el('summary', 'claim-summary');
    summary.append(
      el('span', 'claim-who', (row.member || '核验') + ' · v' + row.version),
      el('span', 'claim-badge', status),
    );
    details.append(summary);

    const body = el('div', 'claim-body');
    body.append(el('blockquote', 'claim-quote', row.text || '旧记录未保存原话'));
    if (row.result) {
      body.append(el('p', 'claim-conclusion', row.result.conclusion || '已收到回报'));
      if (row.result.evidence) body.append(el('p', 'claim-evidence', '证据记录 · ' + row.result.evidence));
      if (row.result.matched) body.append(el('div', 'claim-meta is-ok', '工具调用记录已匹配'));
      else if (row.result.matchRequested) body.append(el('div', 'claim-meta is-warn', '回执未对上执行记录'));
    } else if (pending) {
      body.append(el('p', 'claim-evidence', '正在独立核验中，完成后会自动刷新结果…'));
    }
    if (latest && row.text && !state.meeting.ended) {
      const newer = latest.version > row.version;
      if (newer) {
        const checked = claimData.requests.some(item => item.claimId === row.claimId && item.version === latest.version);
        body.append(el('p', 'claim-newer', '当前 v' + latest.version + (checked ? '（已有核验记录）' : '（待验）') + '：' + latest.text));
      }
      const lastRequest = claimData.requests.filter(item => item.claimId === row.claimId).at(-1);
      if (lastRequest?.taskId === row.taskId) {
        const meetingId = state.meeting.id;
        const actions = el('div', 'claim-actions');
        actions.append(claimButton('修订判断', async () => {
          const text = window.prompt('修改判断，旧版核验记录会保留', latest.text);
          if (!text?.trim() || text.trim() === latest.text) return;
          await api('/api/claim-verifications', { meetingId, action: 'revise', claimId: row.claimId, version: latest.version, text });
          await refreshClaims();
          showToast('已保存修订版本');
        }, { className: 'btn btn-sm', busyLabel: '保存中…' }));
        if (newer || (!pending && (!row.result || row.result.status === '核验未完成'))) {
          const picker = verifierSelect();
          actions.append(picker, claimButton('核验当前版本', async () => {
            await api('/api/claim-verifications', { meetingId, messageId: latest.messageId, claimId: latest.claimId,
              version: latest.version, member: picker.value });
            await refreshClaims();
            showToast('已派发给 ' + picker.value + ' 核验');
          }, { className: 'btn btn-sm primary', busyLabel: '派发中…' }));
        }
        body.append(actions);
      }
    }
    details.append(body);
    container.append(details);
  }
}

async function refreshClaims() {
  const id = state?.meeting?.id;
  if (!id || !state?.claimVerificationAvailable) return;
  const serial = ++claimRead;
  const data = await api('/api/claim-verifications?meetingId=' + encodeURIComponent(id));
  if (serial !== claimRead || state.meeting.id !== id) return;
  claimData = data;
  for (const node of document.querySelectorAll('[data-claim-message]')) {
    renderClaimRows(node, data.requests.filter(row => row.messageId === node.dataset.claimMessage));
  }
  const archive = $('claimArchive');
  if (archive) {
    archive.hidden = !data.requests.length;
    renderClaimRows(archive.lastElementChild, data.requests);
  }
}

function attachClaimControls(bubble, msg) {
  if (!state?.claimVerificationAvailable || !msg.id || !msg.text?.trim() || msg.isPass || msg.system || !state?.meeting) return;
  const meetingId = state.meeting.id;
  if (!state.meeting.ended && msg.speaker !== '用户') {
    const tools = el('div', 'message-tools');
    const trigger = claimButton('核验这段原话', async () => {
      const previous = claimControls.get(bubble);
      if (previous?.isConnected) {
        previous.remove();
        trigger.classList.remove('is-open');
        trigger.setAttribute('aria-expanded', 'false');
        return;
      }
      const form = el('div', 'claim-form');
      claimControls.set(bubble, form);
      trigger.classList.add('is-open');
      trigger.setAttribute('aria-expanded', 'true');
      const source = el('textarea', 'claim-source');
      source.value = msg.text;
      source.readOnly = true;
      source.rows = 4;
      source.setAttribute('aria-label', '选择待核验原话');
      const picker = verifierSelect();
      const closeBtn = el('button', 'btn btn-sm', '取消');
      closeBtn.type = 'button';
      closeBtn.onclick = () => {
        form.remove();
        trigger.classList.remove('is-open');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.focus();
      };
      const bar = el('div', 'claim-form-bar');
      bar.append(
        el('span', 'claim-form-label', '核验人'),
        picker,
        claimButton('派发核验', async () => {
          const selected = source.selectionStart !== source.selectionEnd;
          const offset = selected ? source.selectionStart : 0;
          const text = selected ? source.value.slice(offset, source.selectionEnd) : source.value;
          await api('/api/claim-verifications', { meetingId, messageId: msg.id, member: picker.value, offset, text });
          form.remove();
          trigger.classList.remove('is-open');
        trigger.setAttribute('aria-expanded', 'false');
          await refreshClaims();
          showToast('已派发给 ' + picker.value + ' 核验');
        }, { className: 'btn btn-sm primary', busyLabel: '派发中…' }),
        closeBtn,
      );
      form.append(el('p', 'claim-form-hint', '划选要核验的句子，或直接核验整段原话：'), source, bar);
      tools.append(form);
    }, { className: 'tool-chip', busyLabel: '' });
    trigger.setAttribute('aria-expanded', 'false');
    tools.append(trigger);
    bubble.append(tools);
  }
  const list = el('div', 'claim-list');
  list.dataset.claimMessage = msg.id;
  renderClaimRows(list, claimData.requests.filter(row => row.messageId === msg.id));
  bubble.append(list);
}

const decisionSources = new Map();
function collectDecisionSource(msg) {
  if (!msg.id || !msg.text?.trim() || msg.system || msg.isPass) return false;
  decisionSources.set(msg.id, msg);
  return Boolean(msg.decisionRequest || msg.decisionResult);
}

let decisionViewKey = null;
function renderDecisionSpotlight() {
  const panel = $('decisionSpotlight');
  const round = state?.meeting?.blindProposal;
  const chosen = round?.candidates?.find(candidate => candidate.id === round.decision?.selectedId);
  renderPendingDecision();
  const entries = [...decisionSources.values()].filter(m => m.decisionResult?.selected).map(m => ({
    title: m.decisionResult.selected, link: '#chat-msg-' + encodeURIComponent(m.decisionResult.messageId),
    label: '看原话', at: m.ts,
  }));
  if (chosen) {
    const title = chosen.text.split(/\r?\n/).find(line => line.trim())?.trim() || chosen.id;
    entries.push({ title, link: '#blindDecisionPanel', label: '已选 ' + chosen.id + ' · 查看评审', at: round.decision.confirmedAt });
  }
  entries.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  const key = JSON.stringify([state.meeting?.id, entries]);
  if (decisionViewKey === key) return;
  decisionViewKey = key;
  const wasOpen = panel.querySelector('details')?.open;
  const scroll = panel.scrollTop;
  const focused = panel.contains(document.activeElement) ? document.activeElement : null;
  panel.hidden = !entries.length;
  panel.replaceChildren();
  if (!entries.length) return;
  const linkFor = entry => {
    const link = el('a', '', entry.label);
    link.href = entry.link;
    link.textContent = entry.link === '#blindDecisionPanel' ? entry.label : '看原话';
    if (entry.link === '#blindDecisionPanel') link.addEventListener('click', () => { $('blindDecisionPanel').open = true; });
    return link;
  };
  const [latest, ...earlier] = entries;
  const headline = title => title.replace(/^#{1,6}\s+/, '').replace(/\*\*(.+?)\*\*/g, '$1');
  panel.append(el('span', 'decision-label', '已决定'), el('strong', 'decision-title', headline(latest.title)), linkFor(latest));
  if (earlier.length) {
    const history = el('details', 'decision-history');
    history.open = Boolean(wasOpen);
    history.append(el('summary', '', '此前决定（' + earlier.length + '）'));
    for (const entry of earlier) {
      const row = el('div', 'decision-history-row');
      row.append(el('span', 'decision-excerpt', headline(entry.title)), linkFor(entry));
      history.append(row);
    }
    panel.append(history);
  }
  if (focused) {
    const replacement = focused.matches('summary') ? panel.querySelector('summary')
      : [...panel.querySelectorAll('a')].find(a => a.hash === focused.hash);
    replacement?.focus({ preventScroll: true });
  }
  panel.scrollTop = scroll;
}

// 2026-12-06 agentA：从 bindUI() 内部提到顶层。拍板卡 renderPendingDecision 在顶层调用它，
// 原先嵌在 bindUI 里导致点任何选项都报「discussionSettings is not defined」。
function discussionSettings() {
  const val = $('stepsSelect').value;
  return val === 'until'
    ? { mode: 'until' }
    : { steps: val === 'custom' ? Number($('customStepsInput').value || 8) : Number(val) };
}

let pendingViewKey = null;
function renderPendingDecision() {
  const panel = $('pendingDecision');
  const messages = [...decisionSources.values()];
  const resolved = new Set(messages.map(msg => msg.decisionResult?.messageId).filter(Boolean));
  const pending = messages.filter(msg => msg.decisionRequest && !resolved.has(msg.id));
  const msg = pending[0];
  const meetingId = state.meeting?.id;
  const key = JSON.stringify([meetingId, pending.map(m => m.id), Boolean(state.meeting?.ended), state.meeting?.recovery?.chainOk]);
  if (pendingViewKey === key) return;
  pendingViewKey = key;
  panel.replaceChildren();
  panel.hidden = !msg || state.meeting.ended || state.meeting.recovery?.chainOk === false;
  if (panel.hidden) return;
  const request = msg.decisionRequest;
  const source = el('a', '', msg.speaker + '的原话');
  source.href = '#chat-msg-' + encodeURIComponent(msg.id);
  const label = pending.length > 1 ? '待你拍板（' + pending.length + '）' : '待你拍板';
  panel.append(el('strong', '', label), el('div', '', request.question), source);
  const controls = el('div', 'decision-options');
  const customRow = el('div', 'decision-custom-row');
  const customInput = el('input', '');
  customInput.type = 'text';
  customInput.maxLength = 500;
  customInput.placeholder = '或输入自定义意见，回车提交…';
  const customBtn = el('button', 'btn primary', '提交自定义');
  customBtn.type = 'button';
  const dismissBtn = el('button', 'btn decision-dismiss-btn', '关闭此卡');
  dismissBtn.type = 'button';

  const setAllDisabled = (disabled) => {
    for (const child of controls.children) child.disabled = disabled;
    customInput.disabled = disabled;
    customBtn.disabled = disabled;
    dismissBtn.disabled = disabled;
  };
  const submitDecision = async (payload) => {
    setAllDisabled(true);
    try {
      const result = await api('/api/decisions/resolve', { meetingId, messageId: msg.id, ...discussionSettings(), ...payload });
      if (state.meeting?.id === meetingId) {
        collectDecisionSource(result);
        renderDecisionSpotlight();
      }
      const statusMsg = {
        dismissed: '已关闭该拍板卡',
        started: '已提交，正在安排下一位接话…',
        queued: '已收到，当前成员发言结束后自动续聊',
        no_speaker: '已保存决定（当前无空闲参会成员，未自动续聊）',
      }[result?.followupStatus];
      if (statusMsg) showToast(statusMsg);
    } catch (error) {
      showToast('提交失败：' + error.message);
      setAllDisabled(false);
    }
  };

  const choices = [...request.options, '继续讨论'];
  choices.forEach((text, i) => {
    const button = el('button', 'btn', text);
    button.type = 'button';
    button.addEventListener('click', () => submitDecision({ choice: i < request.options.length ? i : null }));
    controls.append(button);
  });
  const submitCustom = () => {
    const text = customInput.value.trim();
    if (!text) {
      showToast('请先输入自定义意见');
      customInput.focus();
      return;
    }
    submitDecision({ choice: null, customText: text });
  };
  customBtn.addEventListener('click', submitCustom);
  customInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      submitCustom();
    }
  });
  dismissBtn.addEventListener('click', () => submitDecision({ dismiss: true }));
  customRow.append(customInput, customBtn, dismissBtn);
  panel.append(controls, customRow);
}

function clearStartupRecoveryIfPersisted() {
  if (!startupRecoveryCandidates.length) return;
  startupRecoveryCandidates = [];
  if (state?.meeting) state.meeting.persisted = true;
  renderRecoveryBanner(state?.meeting?.recovery || null, startupRecoveryCandidates);
}

function renderSummarySpeakerSelect() {
  const select = $('summarySpeakerSelect');
  if (!select || !state?.meeting) return;
  const current = state.meeting.summarySpeaker || '';
  const order = state.meeting.memberOrder || Object.keys(state.members || {});
  select.replaceChildren();
  const noneOpt = el('option', '', '关闭（收敛后不自动总结）');
  noneOpt.value = '';
  select.appendChild(noneOpt);
  for (const id of order) {
    if (!state.members?.[id]?.available) continue;
    const opt = el('option', '', `${id}（收敛后自动发阶段总结）`);
    opt.value = id;
    select.appendChild(opt);
  }
  select.value = current;
}

function buildMessageNode(msg) {
  const isUser = msg.speaker === '用户';
  const mem = state?.members?.[msg.speaker];
  const row = el('div', `msg ${isUser ? 'user' : 'ai'}`);
  if (msg.id) row.id = 'chat-msg-' + msg.id;
  row.appendChild(createAvatarEl(msg.speaker, mem?.badge || (isUser ? '我' : '?'), mem?.color || '#2563eb'));

  const bubble = el('div', 'bubble');
  const head = el('div', 'msg-head');
  head.appendChild(el('span', 'msg-speaker', msg.speaker));

  if (!isUser) {
    const label = formatModelLabel(msg.model, msg.modelReported);
    head.appendChild(el('span', 'pill', label));
  }
  if (msg.mode === 'parallel') head.appendChild(el('span', 'pill', '并发'));
  if (msg.interrupt) head.appendChild(el('span', 'pill interrupt', '插话断点'));
  if (msg.sourceType) head.appendChild(el('span', 'pill source', msg.sourceType));
  if (msg.time) head.appendChild(el('span', 'msg-time', msg.time));
  bubble.appendChild(head);

  const body = el('div', 'msg-body');
  body.innerHTML = renderMarkdown(msg.text || '', { meetingId: state?.meeting?.id });
  bubble.appendChild(body);
  attachClaimControls(bubble, msg);
  row.appendChild(bubble);
  return row;
}

function isPassMessage(msg) {
  if (!msg) return false;
  if (msg.isPass) return true;
  const text = (msg.text || '').trim();
  return text === '（暂不补充，把麦交给下一位）' || text === '（暂不补充）';
}

function appendMessage(msg) {
  document.querySelector('.review-opening')?.remove();
  clearStartupRecoveryIfPersisted();
  if (collectDecisionSource(msg)) renderDecisionSpotlight();
  const chat = $('chat');
  if (!chat) return;
  const pinned = isNearBottom(chat);
  const draft = draftNodes.get(msg.speaker);
  const replacesDraft = Boolean(draft && draft.turnId === msg.turnId);
  if (draft) {
    draft.node.remove();
    draftNodes.delete(msg.speaker);
  }
  if (isPassMessage(msg)) return;
  chat.appendChild(buildMessageNode(msg));
  scrollIfPinned(pinned, !replacesDraft);
}

function appendNotice(text, isConflict = false, actions = null) {
  const chat = $('chat');
  if (!chat) return;
  const pinned = isNearBottom(chat);
  const row = el('div', isConflict ? 'conflict-row' : 'notice-row', text);
  const buttons = [];
  for (const action of actions || []) {
    const btn = el('button', 'btn btn-sm', action.label);
    btn.addEventListener('click', () => action.onClick?.(btn));
    buttons.push([action, btn]);
    row.appendChild(btn);
  }
  // 先入页面再登记：登记时的同步会剔除未挂载的按钮，顺序反了按钮就永远拿不到锁。
  chat.appendChild(row);
  for (const [action, btn] of buttons) action.register?.(btn);
  scrollIfPinned(pinned);
}

function upsertDraft(member, turnId, chunkText, granularity) {
  const chat = $('chat');
  if (!chat) return;
  const pinned = isNearBottom(chat);
  let entry = draftNodes.get(member);
  const isNewDraft = !entry || Boolean(turnId && entry.turnId !== turnId);
  if (isNewDraft) {
    if (entry) entry.node.remove();
    const mem = state?.members?.[member];
    const row = el('div', 'msg ai draft');
    row.appendChild(createAvatarEl(member, mem?.badge || '?', mem?.color || '#64748b'));
    const bubble = el('div', 'bubble');
    const head = el('div', 'msg-head');
    head.appendChild(el('span', 'msg-speaker', member));
    head.appendChild(el('span', 'pill', '流式草稿…'));
    bubble.appendChild(head);
    const bodyEl = el('div', 'msg-body');
    bubble.appendChild(bodyEl);
    row.appendChild(bubble);
    chat.appendChild(row);
    entry = { node: row, bodyEl, text: '', turnId: turnId || '' };
    draftNodes.set(member, entry);
  }
  entry.text = granularity === 'whole_message' ? chunkText : entry.text + chunkText;
  entry.bodyEl.innerHTML = renderMarkdown(entry.text, { meetingId: state?.meeting?.id });
  scrollIfPinned(pinned, isNewDraft);
}

function renderSidebarActivity() {
  const list = $('activityList');
  const badge = $('activityBadge');
  if (!list || !badge) return;
  const snap = guard.getSidebarSnapshot();
  badge.textContent = String(snap.length);
  list.innerHTML = '';
  if (!snap.length) {
    list.textContent = '暂无文件活动';
    return;
  }
  for (const item of snap.slice(-20).reverse()) {
    const row = el('div', 'act-row');
    const tag = el('span', `act-tag ${item.status === 'unconfirmed' ? 'unconfirmed' : ''}`, `[${item.badge}]`);
    row.appendChild(tag);
    // v3.1：子代理内部工具带 parentCallId，缩进标注挂在哪次子代理调用下
    const sub = item.parentCallId ? `  ↳ 子代理(${String(item.parentCallId).slice(-6)}) ` : '';
    row.appendChild(document.createTextNode(`${sub}${item.member} · ${item.kind}${item.path ? ` · ${item.path}` : ''}${item.count > 1 ? ` ×${item.count}` : ''}`));
    list.appendChild(row);
  }
}

// 2026-12-06 agentD：上下文占用条。
// 口径：只认「本场 + 本人 + 最近一次发言 + 模型与当前下拉框一致」的读数。
// 任何一项对不上（换模型、开新会、还没跑过）一律显示「暂无数据」——宁可不显示，
// 也不能把上一场或上一个模型的百分比画成这一场的。
function latestContextMessage(memberId) {
  const messages = state?.meeting?.messages || [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.speaker !== memberId) continue;
    return m.context ? m : null;
  }
  return null;
}

function contextBar(memberId, currentModel) {
  const wrap = el('div', 'ctx-bar');
  const msg = latestContextMessage(memberId);
  const ctx = msg?.context;
  // 2026-12-06 agentA：比「所选」不比「实报」。Claude 的 msg.model 是 CLI 实报的完整型号
  // （如 claude-opus-5-5），下拉框存的是别名/default，直接比永远不等 → 永远「暂无数据」。
  const sameModel = msg ? ((msg.modelSelected ?? msg.model) || '') === (currentModel || '') : false;
  const usable = Boolean(ctx)
    && Number.isFinite(ctx.used) && Number.isFinite(ctx.window) && ctx.window > 0
    && sameModel && Boolean(msg.sessionId) && msg.sessionId === state.meeting.sessions?.[memberId];
  if (!usable) {
    wrap.appendChild(el('div', 'ctx-label', '上下文：暂无数据'));
    return wrap;
  }
  const pct = Math.min(100, Math.max(0, (ctx.used / ctx.window) * 100));
  wrap.appendChild(el('div', 'ctx-label',
    `上下文 ${(ctx.used / 1000).toFixed(1)}k / ${(ctx.window / 1000).toFixed(0)}k · ${pct.toFixed(0)}%`));
  const track = el('div', 'ctx-track');
  const fill = el('div', 'ctx-fill' + (pct >= 80 ? ' warn' : ''));
  fill.style.width = pct + '%';
  track.appendChild(fill);
  wrap.appendChild(track);
  return wrap;
}

function renderMembers() {
  const box = $('memberList');
  if (!box || !state) return;
  box.innerHTML = '';
  const allIds = Object.keys(state.members || {});
  const order = Array.isArray(state.meeting?.memberOrder)
    ? state.meeting.memberOrder.filter((id) => state.members[id])
    : allIds;
  for (const id of allIds) if (!order.includes(id)) order.push(id);

  for (const id of order) {
    const m = state.members[id];
    const enabled = (state.meeting?.activeMembers || allIds).includes(id);
    const setting = state.meeting?.memberSettings?.[id] || { model: m.defaultModel, effort: m.defaultEffort };
    const card = el('div', `member-card ${enabled ? '' : 'disabled'}`);
    card.dataset.memberId = id;
    card.draggable = true;
    card.addEventListener('dragstart', () => { draggingId = id; });
    card.addEventListener('dragover', (e) => e.preventDefault());
    card.addEventListener('drop', async (e) => {
      e.preventDefault();
      if (!draggingId || draggingId === id) return;
      const next = order.filter((x) => x !== draggingId);
      next.splice(next.indexOf(id), 0, draggingId);
      draggingId = null;
      await api('/api/meeting/config', { memberOrder: next }).catch((err) => showToast(err.message));
    });

    const top = el('div', 'member-top');
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = enabled;
    chk.addEventListener('change', async () => {
      const cur = new Set(state.meeting?.activeMembers || allIds);
      if (chk.checked) cur.add(id); else cur.delete(id);
      chk.disabled = true;
      try {
        await api('/api/meeting/config', { activeMembers: [...cur] });
      } catch (error) {
        chk.checked = (state.meeting?.activeMembers || allIds).includes(id);
        showToast(error.message);
      } finally {
        chk.disabled = false;
      }
    });
    top.appendChild(chk);
    top.appendChild(createAvatarEl(id, m.badge, m.color));
    top.appendChild(el('span', 'member-name', id));
    if (m.isThirdPartyRelay || (m.sandboxMode && m.sandboxMode !== 'danger-full-access')) {
      const sbText = m.sandboxMode === 'workspace-write'
        ? (m.isThirdPartyRelay ? '中转·工作区' : '工作区沙箱')
        : (m.isThirdPartyRelay ? '中转·只读' : '只读沙箱');
      const badge = el('span', 'sandbox-badge', sbText);
      badge.title = m.permissionSummary || sbText;
      top.appendChild(badge);
    }
    top.appendChild(el('span', 'member-meta', formatModelLabel(setting.model, null)));
    const rmBtn = el('button', 'member-remove-btn', '×');
    rmBtn.type = 'button';
    rmBtn.title = `移除席位 ${id}`;
    rmBtn.disabled = Boolean((state.activeSpeakers || []).includes(id) || (state.activeTaskMembers || []).includes(id));
    rmBtn.addEventListener('click', async () => {
      if (!confirm(`确认从圆桌移除席位「${id}」？历史发言记录会保留。`)) return;
      rmBtn.disabled = true;
      try {
        await apiDelete(`/api/catalog/members/${encodeURIComponent(id)}`);
        showToast(`已移除席位：${id}`);
      } catch (err) {
        rmBtn.disabled = false;
        showToast(err.message);
      }
    });
    top.appendChild(rmBtn);
    card.appendChild(top);
    card.appendChild(contextBar(id, setting.model || m.defaultModel));

    if (m.canSwitchModel || m.canSwitchEffort) {
      const ctrl = el('div', 'member-controls');
      let currentModel = setting.model || m.defaultModel;
      let effortSlot = null;
      // 思考强度随模型收窄：某些模型不支持某档（如 Luna 无 ultra），切模型时同步重算
      const effortsFor = (model) => (m.effortPresets || [m.defaultEffort])
        .filter((e) => !((m.effortExclusions && m.effortExclusions[model]) || []).includes(e));
      const buildEffortSelect = (model, value) => {
        const list = effortsFor(model);
        const chosen = list.includes(value) ? value : (list.includes(m.defaultEffort) ? m.defaultEffort : list[0]);
        const sel = document.createElement('select');
        for (const p of list) {
          const opt = document.createElement('option');
          opt.value = p;
          opt.textContent = p === 'persistent' ? '思考:持续(persistent)' : `思考:${p}`;
          if (p === chosen) opt.selected = true;
          sel.appendChild(opt);
        }
        sel.addEventListener('change', async () => {
          await api('/api/meeting/config', {
            memberSettings: { [id]: { ...setting, model: currentModel, effort: sel.value } },
          }).catch(err => { renderMembers(); showToast(err.message); });
        });
        return sel;
      };
      if (m.canSwitchModel) {
        const sel = document.createElement('select');
        sel.className = 'member-model-select';
        for (const p of (m.modelPresets || [m.defaultModel])) {
          const opt = document.createElement('option');
          opt.value = p;
          opt.textContent = p === 'default' ? '跟随 CLI 默认' : p;
          if (p === currentModel) opt.selected = true;
          sel.appendChild(opt);
        }
        sel.addEventListener('change', async () => {
          currentModel = sel.value;
          // 换模型立刻作废旧读数：卡上的条改成「暂无数据」，不等下一次发言
          const ctxSlot = card.querySelector('.ctx-bar');
          if (ctxSlot) ctxSlot.replaceWith(contextBar(id, currentModel));
          const list = effortsFor(currentModel);
          const nextEffort = list.includes(setting.effort)
            ? setting.effort
            : (list.includes(m.defaultEffort) ? m.defaultEffort : list[0]);
          if (effortSlot) {
            const rebuilt = buildEffortSelect(currentModel, nextEffort);
            effortSlot.replaceWith(rebuilt);
            effortSlot = rebuilt;
          }
          await api('/api/meeting/config', {
            memberSettings: { [id]: { ...setting, model: currentModel, effort: nextEffort } },
          }).catch(err => { renderMembers(); showToast(err.message); });
        });
        ctrl.appendChild(sel);
      }
      if (m.canSwitchEffort) {
        effortSlot = buildEffortSelect(currentModel, setting.effort);
        ctrl.appendChild(effortSlot);
      }
      card.appendChild(ctrl);
    }
    // 2026-12-06 agentD：1.5x 快速档只对官方 Codex 席位开放（第三方中转隐藏）。
    if (m.runner === 'codex' && !m.isThirdPartyRelay) {
      const fastRow = el('label', 'member-fast');
      const fastBox = document.createElement('input');
      fastBox.type = 'checkbox';
      fastBox.checked = setting.fast === true;
      fastBox.addEventListener('change', async () => {
        fastBox.disabled = true;
        try {
          await api('/api/meeting/config', { memberSettings: { [id]: { ...setting, fast: fastBox.checked } } });
          showToast(fastBox.checked ? '已开启快速档（6.3 为 2x / 旧版 1.5x）：仅新开会话生效，续聊沿用原档位' : '已关闭快速档');
        } catch (err) {
          fastBox.checked = !fastBox.checked;
          showToast(err.message);
        } finally {
          fastBox.disabled = false;
        }
      });
      fastRow.appendChild(fastBox);
      fastRow.appendChild(el('span', null, '快速档（6.3 为 2x / 旧版 1.5x，仅新会话生效，更快，额度消耗更高）'));
      card.appendChild(fastRow);
    }
    box.appendChild(card);
  }
}

let startupRecoveryCandidates = [];
function renderRecoveryBanner(recoveryInfo, recoverableList = []) {
  const banner = $('recoveryBanner');
  if (!banner) return;
  banner.innerHTML = '';

  // 1. 当前已恢复但存在断链或未结算回合
  if (recoveryInfo && (recoveryInfo.chainOk === false || (recoveryInfo.pendingTurns || []).length > 0)) {
    banner.className = 'recovery-banner warn';
    const text = recoveryInfo.chainOk === false
      ? `⚠️ 日志链在第 ${recoveryInfo.brokenAt?.seq ?? '?'} 条异常（${recoveryInfo.brokenAt?.reason || '断链'}），已重放到断点前，请人工确认。`
      : `检测到 ${recoveryInfo.pendingTurns.length} 个未结算回合（${recoveryInfo.pendingTurns.map((t) => t.member).join('、')}），可点击继续本轮。`;
    banner.appendChild(el('span', '', text));

    const actions = el('div', 'btn-row');
    for (const pt of recoveryInfo.pendingTurns || []) {
      const btn = el('button', 'btn primary', `继续本轮（${pt.member}）`);
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await api('/api/turn/retry', { turnId: pt.turnId });
          showToast(`已继续 ${pt.member} 的未结算回合`);
          banner.classList.add('hidden');
        } catch (err) {
          showToast(err.message);
          btn.disabled = false;
        }
      });
      actions.appendChild(btn);
    }
    banner.appendChild(actions);
    return;
  }

  // 2. 启动时检测到磁盘上有可恢复的未散场会议
  if (recoverableList.length > 0) {
    const latest = recoverableList[0];
    const meetingId = latest.meetingId ?? latest.id;
    banner.className = 'recovery-banner';
    banner.appendChild(el('span', '', `发现上次未散场会议：${latest.topic || meetingId}（可一键恢复历史、会话与草稿）`));
    const btn = el('button', 'btn primary', '恢复该会议');
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const nextState = await api('/api/meeting/recover', { meetingId });
        applyFullState(nextState);
        showToast('会议已恢复');
      } catch (err) {
        showToast(err.message);
        btn.disabled = false;
      }
    });
    banner.appendChild(btn);
    return;
  }

  banner.className = 'recovery-banner hidden';
}

let pendingActionDialog;
let actionNoticeMeeting;
const promptedActions = new Set();

function openTaskAction(meetingId, initialTask) {
  pendingActionDialog?.close();
  const taskId = initialTask.id;
  const writing = initialTask.status === 'writeback_pending';
  const dialog = el('dialog', 'task-action-dialog');
  const title = el('h2', null, initialTask.title);
  title.id = 'taskActionTitle';
  dialog.setAttribute('aria-labelledby', title.id);
  const instruction = el('p', null, writing ? '暂存改动已经验收。确认后写回原文件。' : initialTask.userAction.instruction);
  const status = el('p', null, initialTask.userAction?.result?.message || '');
  status.setAttribute('role', 'status');
  const details = el('textarea');
  details.setAttribute('aria-label', '遇到的问题');
  details.placeholder = '遇到的问题（可选）';
  details.maxLength = 1500;
  const buttons = el('div', 'task-action-buttons');
  const confirm = el('button', 'btn', writing ? '确认写回' : '已完成，开始核对');
  const problem = el('button', 'btn', '遇到问题');
  const later = el('button', 'btn', '稍后处理');
  if (!writing) buttons.append(problem);
  buttons.prepend(confirm);
  buttons.append(later);
  dialog.append(title, instruction, status);
  if (!writing) dialog.append(details);
  dialog.append(buttons);

  const send = async action => {
    const task = state?.meeting?.id === meetingId && state.meeting.tasks.find(item => item.id === taskId);
    if (!task || task.status !== initialTask.status) {
      status.textContent = '待办已变化，可在聊天框询问「任务卡在哪」。';
      confirm.disabled = problem.disabled = true;
      return;
    }
    confirm.disabled = problem.disabled = true;
    try {
      const args = { meetingId, taskId, revision: task.revision };
      if (writing) {
        await api('/api/meeting/tasks/writeback', args);
        dialog.close();
        showToast('已写回');
        return;
      }
      const { task: next, continuation } = await api('/api/meeting/tasks/user-action', { ...args, action, details: details.value });
      if (next.status === 'awaiting_user') {
        status.textContent = next.userAction.result.message;
        return;
      }
      dialog.close();
      const message = next.userAction.result.message;
      showToast(continuation?.queued ? message + ' 已安排继续。'
        : message + ' 后续任务还没开始。' + (continuation?.error ? ' ' + continuation.error : ''));
    } catch (error) {
      status.textContent = error.message;
    } finally {
      confirm.disabled = problem.disabled = false;
    }
  };
  confirm.addEventListener('click', () => send('confirm'));
  problem.addEventListener('click', () => send('problem'));
  later.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (pendingActionDialog === dialog) {
      pendingActionDialog = null;
      renderTaskActions();
    }
  });
  if ('Notification' in window && Notification.permission === 'default') {
    const enable = el('button', 'btn', '开启系统提醒');
    enable.addEventListener('click', async () => {
      try {
        const permission = await Notification.requestPermission();
        if (permission === 'granted') enable.remove();
      } catch {
        status.textContent = '浏览器暂时无法开启系统提醒。';
      }
    });
    buttons.append(enable);
  }
  pendingActionDialog = dialog;
  document.body.append(dialog);
  dialog.show();
}

function renderTaskActions() {
  if (!state?.meeting?.tasks) return;
  const { id: meetingId, tasks } = state.meeting;
  if (actionNoticeMeeting !== meetingId) {
    pendingActionDialog?.close();
    promptedActions.clear();
    actionNoticeMeeting = meetingId;
  }
  for (const task of tasks) {
    const noticeKey = JSON.stringify([task.id, task.dispatchId, task.status]);
    if (!['awaiting_user', 'writeback_pending'].includes(task.status) || promptedActions.has(noticeKey)) continue;
    if (pendingActionDialog?.open) return;
    promptedActions.add(noticeKey);
    openTaskAction(meetingId, task);
    return;
  }
}

function showEnded(ended) {
  const overlay = $('endedOverlay');
  if (!overlay) return;
  if (!ended) { overlay.classList.add('hidden'); return; }
  overlay.classList.remove('hidden');
  $('endedTitle').textContent = ended.reason === 'user-ended' ? '会议已结束' : '会议已中断';
  const when = ended.at ? new Date(ended.at).toLocaleString() : '';
  $('endedMeta').textContent = `${ended.topic || '未命名会议'} · ${ended.messageCount ?? 0} 条发言 · ${when}`;
  $('endedMinutes').textContent = ended.minutesText || '（纪要内容为空）';
  $('endedMinutes').classList.add('hidden');
}

function hideEnded() {
  const overlay = $('endedOverlay');
  if (overlay) overlay.classList.add('hidden');
}

const reviewStanceLabels = { support: '支持', oppose: '反对', mixed: '有保留', unknown: '立场未识别' };
function reviewStance(tradeoff) {
  const stance = tradeoff?.stance;
  return Object.hasOwn(reviewStanceLabels, stance) ? stance : 'unknown';
}

function summarizeProposalReview(feedback) {
  const total = feedback.length;
  if (!total) return { group: '暂无评审', label: '暂无评审意见' };
  const counts = { support: 0, oppose: 0, mixed: 0, unknown: 0 };
  for (const { tradeoff } of feedback) counts[reviewStance(tradeoff)] += 1;
  const group = counts.support === total ? '支持意见一致'
    : counts.oppose === total ? '反对意见一致'
    : counts.unknown ? '评审待核对' : '分歧与保留意见';
  const label = Object.entries(counts).filter(([, count]) => count > 0)
    .map(([stance, count]) => count + '/' + total + ' ' + reviewStanceLabels[stance]).join(' · ');
  return { group, label };
}

function renderBlindDecision() {
  const panel = $('blindDecisionPanel');
  const body = $('blindDecisionBody');
  const round = state?.meeting?.blindProposal;
  renderDecisionSpotlight();
  if (!panel || !body) return;
  panel.hidden = !round?.reviewed;
  if (!round?.reviewed) return;
  const sameRound = panel.dataset.roundId === round.id;
  if (!sameRound && round.id) {
    panel.dataset.roundId = round.id;
    panel.open = true;
  }
  const controls = sameRound ? body.querySelector('fieldset') : null;
  const selected = [...(controls?.querySelectorAll('input:checked') ?? [])].map(box => box.value);
  const earlierChoice = controls?.querySelector('select')?.value;
  const earlierConstraint = controls?.querySelector('textarea')?.value;
  const reported = round.decision;
  const gates = state.meeting.tasks.flatMap(task => (task.hardChecks ?? []).map(check => {
    const result = task.hardCheckResults?.find(item => item.path === check.path);
    const status = { pass: '通过', fail: '失败', pending: '待核验' }[result?.status] || '待核验';
    return el('li', null, task.title + ' · ' + check.path + ' · ' + status);
  }));
  const gateList = el('ul');
  gateList.append(...gates);
  body.replaceChildren(el('p', 'muted', $('blindScope').textContent),
    el('h3', null, '硬底线校验结果'),
    gates.length ? gateList : el('p', null, '本场尚未配置任务卡硬门禁。'));
  const objections = round.reviews?.flatMap(({ member, rows }) =>
    rows.flatMap(row => row.hardVeto.map(item => el('li', null, row.id + ' · ' + member + ' · ' + item.issue + ' · ' + item.evidence)))) ?? [];
  if (objections.length) {
    const items = el('ul');
    items.append(...objections);
    body.append(el('p', null, '评审提出的待核验问题'), items);
  }
  body.append(el('h3', null, '保留的分歧分支'), el('p', null, '请保留 2 至 3 个取舍不同的分支。原始提案留在会议记录中。'));
  const choices = el('fieldset');
  const groups = new Map(['分歧与保留意见', '评审待核对', '支持意见一致', '反对意见一致', '暂无评审']
    .map(title => [title, el('section')]));
  const choice = el('select');
  choice.setAttribute('aria-label', '选定分支');
  const placeholder = el('option', null, '选定一个分支');
  placeholder.value = '';
  choice.append(placeholder);
  for (const candidate of round.candidates) {
    const feedback = (round.reviews ?? []).flatMap(({ member, rows }) =>
      rows.filter(review => review.id === candidate.id).map(review => ({ ...review, member })));
    const { group, label: reviewLabel } = summarizeProposalReview(feedback);
    const vetoRaised = feedback.some(review => review.hardVeto.length > 0);
    const row = el('details');
    const badge = vetoRaised ? ' · 有待核验问题' : '';
    row.append(el('summary', null, candidate.id + ' · ' + reviewLabel + badge), el('p', 'branch-text', candidate.text));
    for (const { member, tradeoff } of feedback) {
      const stance = reviewStanceLabels[reviewStance(tradeoff)];
      const text = [member + ' · ' + stance];
      if (tradeoff?.benefit) text.push('收益：' + tradeoff.benefit);
      if (tradeoff?.cost) text.push('代价：' + tradeoff.cost);
      row.append(el('p', 'branch-text', text.join('\n')));
    }
    const label = el('label', null, '保留 ' + candidate.id + ' ');
    const checkbox = el('input');
    checkbox.type = 'checkbox';
    checkbox.value = candidate.id;
    checkbox.checked = (reported?.branchIds ?? selected).includes(candidate.id);
    checkbox.disabled = Boolean(reported);
    label.append(checkbox);
    const option = el('option', null, candidate.id);
    option.value = candidate.id;
    choice.append(option);
    const branch = el('article', 'review-branch');
    row.open = group === '分歧与保留意见';
    branch.append(label, row);
    groups.get(group).classList.add('review-comparison');
    groups.get(group).append(branch);
  }
  for (const [title, section] of groups) {
    if (!section.childElementCount) continue;
    section.prepend(el('h4', null, title));
    choices.append(section);
  }
  body.append(choices, el('h3', null, '用户决策'));
  if (reported) {
    body.append(el('p', null, reported.selectedId ? '已选定 ' + reported.selectedId : '用户新增约束：' + reported.constraint));
    return;
  }
  const constraint = el('textarea', 'branch-constraint');
  constraint.setAttribute('aria-label', '新约束');
  constraint.placeholder = '补充事实或约束后开启新盲轮';
  constraint.maxLength = 800;
  constraint.value = earlierConstraint ?? '';
  choice.value = earlierChoice ?? '';
  const choose = el('button', 'btn', '确认选定');
  const reopen = el('button', 'btn', '带新约束再开一轮');
  const status = el('p');
  status.setAttribute('role', 'status');
  async function decide(revised) {
    choose.disabled = reopen.disabled = true;
    try {
      await api('/api/turn/blind-decision', { meetingId: state.meeting.id, roundId: round.id,
        branchIds: [...choices.querySelectorAll('input:checked')].map(box => box.value),
        selectedId: revised ? null : choice.value, constraint: revised ? constraint.value : '' });
    } catch (error) {
      status.textContent = error.message;
    } finally {
      choose.disabled = reopen.disabled = false;
    }
  }
  choose.addEventListener('click', () => decide(false));
  reopen.addEventListener('click', () => decide(true));
  choices.append(choice, choose, constraint, reopen, status);
}

const reviewOpening = [
  '请对照预期和实际结果，找出一个具体偏差。',
  '核对需求、材料、工具输出和方案假设。原因还不确定时，提出一个能区分可能原因的小验证。',
  '若需要换方案，比较一个适用的成熟做法；给出最小修正、验收条件，以及供另一位成员复核的证据。'
].join('\n');

function addReviewOpening(chat) {
  const button = el('button', 'btn review-opening', '用返工复盘开场');
  button.type = 'button';
  button.addEventListener('click', () => {
    const input = $('msgInput');
    if (!input.value.includes(reviewOpening)) {
      input.value = input.value ? input.value + '\n\n' + reviewOpening : reviewOpening;
    }
    input.classList.add('review-draft');
    input.focus();
    input.setSelectionRange(0, 0);
    input.scrollTop = 0;
  });
  chat.appendChild(button);
}

function renderMeetingTitle() {
  const topic = state.meeting?.topic || '';
  $('headerTopic').textContent = topic || '未命名会议';
  if (document.activeElement !== $('topicInput')) $('topicInput').value = topic;
  document.title = 'AI 圆桌自由讨论沙龙' + (topic ? ' · ' + topic : '');
}

function applyFullState(nextState) {
  if (state?.meeting?.id !== nextState.meeting?.id) claimData = { requests: [], latest: [], running: [] };
  state = nextState;
  decisionSources.clear();
  for (const msg of state.meeting?.messages || []) collectDecisionSource(msg);
  renderDecisionSpotlight();
  refreshClaims().catch(error => showToast(error.message));
  if (nextState?.paths) configureRendererPaths(nextState.paths);
  updateStatus(nextState);
  renderTaskActions();
  renderBlindDecision();
  renderMeetingTitle();
  const id = state.meeting?.id || '';
  const tag = $('meetingIdTag');
  tag.querySelector('.id-prefix').textContent = id.slice(0, 8);
  tag.querySelector('.id-rest').textContent = id.slice(8);
  tag.title = id;
  renderMembers();
  renderSummarySpeakerSelect();
  renderCatalog();

  const chat = $('chat');
  chat.innerHTML = '';
  draftNodes.clear();
  if (!state.meeting?.messages?.length && !state.meeting?.ended && !state.busy && !state.meeting?.recovery?.drafts?.length) addReviewOpening(chat);
  unreadWhileScrolled = 0;
  // 系统提醒（如疑似卡住）按时间插进群聊；它们不在 messages 里，不会进成员提示词
  const notices = [...(state.meeting?.notices || [])].sort((a, b) => a.ts.localeCompare(b.ts));
  let ni = 0;
  for (const msg of state.meeting?.messages || []) {
    while (ni < notices.length && msg.ts && notices[ni].ts < msg.ts) chat.appendChild(el('div', 'notice-row', notices[ni++].text));
    if (isPassMessage(msg)) continue;
    chat.appendChild(buildMessageNode(msg));
  }
  while (ni < notices.length) chat.appendChild(el('div', 'notice-row', notices[ni++].text));
  // 恢复的未完成草稿
  const recInfo = state.meeting?.recovery || state.recovery || null;
  for (const d of recInfo?.drafts || []) {
    if (d.text) upsertDraft(d.member, d.turnId, d.text, 'whole_message');
  }
  chat.scrollTop = chat.scrollHeight;
  updateJumpLatestBtn();
  if (state.meeting?.persisted) startupRecoveryCandidates = [];
  renderRecoveryBanner(recInfo, startupRecoveryCandidates);
  showEnded(state.meeting?.ended || null);
}

function updateStatus(st) {
  const dot = $('statusDot');
  const text = $('statusText');
  const busy = Boolean(st?.busy || st?.running);
  if (dot) dot.classList.toggle('busy', busy);
  if (text) text.textContent = st?.text || (busy ? `${st.currentSpeaker || '成员'} 思考中…` : '就绪');
  const memberTitle = $('memberSectionTitle');
  if (memberTitle) memberTitle.textContent = st?.chatBusy
    ? '参会成员（发言中可改 · 从下一棒生效）'
    : '参会成员（拖拽调顺位 · 可切模型）';
  if ($('stopBtn')) $('stopBtn').disabled = !busy;
  $('blindProposeBtn').disabled = busy;
  $('blindReviewBtn').disabled = busy || !state?.meeting?.blindReviewAvailable;
}

function handleTurnEvent(ev) {
  if (!ev || !ev.type) return;
  if (['tool_end', 'subagent_start', 'subagent_end', 'final', 'error', 'interrupt'].includes(ev.type)) scheduleProgressRefresh();
  if (ev.type === 'delta' && ev.payload?.text) {
    upsertDraft(ev.member, ev.turnId, ev.payload.text, ev.payload.granularity || 'chunk');
  } else if (ev.type === 'tool_start') {
    const warn = guard.onToolStart({
      member: ev.member,
      callId: ev.payload?.callId || `${ev.member}-${Date.now()}`,
      kind: ev.payload?.kind || 'exec',
      path: ev.payload?.path ?? null,
      parentCallId: ev.payload?.parentCallId ?? null,
    });
    renderSidebarActivity();
    if (warn) appendNotice(warn.text, true);
  } else if (ev.type === 'tool_end') {
    guard.onToolEnd({ callId: ev.payload?.callId, ok: ev.payload?.ok !== false });
    renderSidebarActivity();
  } else if (ev.type === 'final' || ev.type === 'error' || ev.type === 'interrupt') {
    guard.markUnconfirmedForMember(ev.member);
    renderSidebarActivity();
  }
}

let progressRequest = 0;
let progressTimer;
let progressRefreshTimer;
function scheduleProgressRefresh() {
  if (progressRefreshTimer) return;
  progressRefreshTimer = setTimeout(() => {
    progressRefreshTimer = null;
    refreshProgress();
  }, 300);
}
function trackProgress(busy) {
  if (progressTimer) clearInterval(progressTimer);
  refreshProgress();
  progressTimer = busy ? setInterval(refreshProgress, 15_000) : null;
}

async function refreshProgress() {
  const panel = $('progressList');
  if (!panel) return;
  const request = ++progressRequest;
  try {
    const { progress = [], summaries = [], meetingId } = await api('/api/graph');
    if (request !== progressRequest || (state?.meeting && meetingId !== state.meeting.id)) return;
    renderSummaries(summaries);
    const rows = progress.map(item => {
      const row = el('div', 'progress-row');
      const seconds = item.sinceLastEventMs === null ? null : Math.floor(item.sinceLastEventMs / 1000);
      const stateText = item.state === 'unconfirmed' ? '回合结果未确认' : item.phase;
      row.append(el('strong', null, item.member + ' · ' + stateText));
      if (item.state === 'running' && seconds !== null) {
        row.append(el('div', 'muted', ((item.quiet ? '暂无新事件 · ' : '') + '最近事件 ' + seconds + ' 秒前')));
      }
      if (item.writtenPaths.length) row.append(el('div', null, '写入工具报告成功：' + item.writtenPaths.join('、')));
      if (item.role === 'reviewer') {
        row.append(el('div', 'muted', item.reviewReason ? '验收理由：' + item.reviewReason : '验收理由：未登记'));
      } else if (item.role === 'executor') {
        row.append(el('div', 'muted', item.evidence ? '任务卡证据：' + item.evidence : '任务卡证据：未登记'));
      }
      return row;
    });
    panel.replaceChildren(...(rows.length ? rows : [el('div', 'muted', '暂无回合进度')]));
  } catch {
    if (request === progressRequest) panel.textContent = '暂时无法读取回合进度';
  }
}

// 阶段/定时摘要卡（agentA 2026-11-30，隔离版）：最新在上，最多显示 12 张
function renderSummaries(cards) {
  const panel = $('summaryList');
  if (!panel) return;
  const rows = cards.slice(-12).reverse().map(card => {
    const row = el('div', 'progress-row');
    const time = new Date(card.at).toLocaleTimeString('zh-CN', { hour12: false });
    row.append(el('strong', null, `${time} · ${card.member ?? '未知成员'} · ${card.trigger}`));
    row.append(el('div', null, '当前步骤：' + card.step + (card.stuck ? '（疑似卡住）' : '')));
    row.append(el('div', null, '已改文件：' + (card.writtenPaths.length ? card.writtenPaths.join('、') : '无')));
    const { ok, failed, unknown } = card.commands;
    row.append(el('div', 'muted', ok + failed + unknown ? `命令：成功 ${ok} · 失败 ${failed} · 未确认 ${unknown}` : '命令：未运行'));
    return row;
  });
  panel.replaceChildren(...(rows.length ? rows : [el('div', 'muted', '本场暂无摘要：成员写文件、跑命令或回合结束时会生成')]));
  const title = $('summaryTitle');
  if (title) title.textContent = `阶段摘要（${cards.length}）`;
  // 第一次出现卡片时自动展开；之后尊重用户手动折叠
  const box = $('summaryBox');
  if (box && cards.length && !box.dataset.autoOpened) { box.open = true; box.dataset.autoOpened = '1'; }
}

function connectSSE() {
  const es = new EventSource('/api/events');
  es.addEventListener('claim-update', () => refreshClaims().catch(error => showToast(error.message)));
  es.addEventListener('init', (e) => { const snapshot = JSON.parse(e.data); applyFullState(snapshot); showEnded(snapshot.meeting?.ended || null); });
  es.addEventListener('status', (e) => { const status = JSON.parse(e.data); updateStatus(status); trackProgress(Boolean(status.busy || status.running)); });
  es.addEventListener('meeting_ended', (e) => showEnded(JSON.parse(e.data)));
  es.addEventListener('message', (e) => {
    const message = JSON.parse(e.data);
    const member = state?.members?.[message.speaker];
    if (state?.meeting && member && message.turnId) {
      state.meeting.messages.push(message);
      if (message.sessionId) state.meeting.sessions[message.speaker] = message.sessionId;
      const card = Array.from($('memberList')?.children || [])
        .find(node => node.dataset.memberId === message.speaker);
      const currentModel = card?.querySelector('.member-model-select')?.value
        || state.meeting.memberSettings?.[message.speaker]?.model || member.defaultModel;
      card?.querySelector('.ctx-bar')?.replaceWith(contextBar(message.speaker, currentModel));
    }
    appendMessage(message);
    refreshQuota();
  });
  es.addEventListener('blind-reveal', (e) => {
    const { messages, blindProposal, blindReviewAvailable } = JSON.parse(e.data);
    state.meeting.blindReviewAvailable = blindReviewAvailable;
    state.meeting.blindProposal = blindProposal;
    for (const message of messages) appendMessage(message);
    renderBlindDecision();
    refreshQuota();
  });
  es.addEventListener('blind-decision', (e) => {
    state.meeting.blindProposal = JSON.parse(e.data).blindProposal;
    renderBlindDecision();
  });
  es.addEventListener('turn-event', (e) => handleTurnEvent(JSON.parse(e.data)));
  es.addEventListener('notice', (e) => appendNotice(JSON.parse(e.data).text));
  es.addEventListener('error', (e) => {
    if (!e.data) return;
    const d = JSON.parse(e.data);
    appendNotice(`❌ ${d.speaker || '系统'}：${d.message || '执行出错'}`, true);
  });
  es.addEventListener('config', (e) => {
    const next = JSON.parse(e.data);
    if (!next.settingNoticesAvailable && state?.meeting?.id === next.meeting?.id) {
      for (const [member, setting] of Object.entries(next.meeting.memberSettings || {})) {
        const before = state.meeting.memberSettings?.[member];
        if (!before) continue;
        const changes = [];
        if (before.model !== setting.model) changes.push('模型 ' + before.model + ' → ' + setting.model);
        if (before.effort !== setting.effort) changes.push('思考强度 ' + before.effort + ' → ' + setting.effort);
        if (changes.length) appendNotice(member + ' · ' + changes.join('，') + '。从该成员下一次调用生效。');
      }
    }
    state = next;
    if (state.meeting?.persisted) clearStartupRecoveryIfPersisted();
    renderMeetingTitle();
    renderTaskActions();
    renderBlindDecision();
    renderMembers();
    renderSummarySpeakerSelect();
    renderCatalog();
    scheduleProgressRefresh();
  });
  es.addEventListener('reset', (e) => {
    applyFullState(JSON.parse(e.data));
    refreshProgress();
    refreshMaterials();
    refreshQuota();
  });
  es.addEventListener('materials_update', (e) => {
    const d = JSON.parse(e.data || '{}');
    if (Array.isArray(d.materials)) renderMaterials(d.materials);
  });
  es.addEventListener('saved', (e) => showToast(`纪要已保存：${JSON.parse(e.data).savedPath || ''}`));
  // v3.1（agentA 2026-11-30）：恢复「本轮接力已结束」信号。后端 runAuto 收尾时 broadcast('ended')，
  // v3 前端曾漏掉监听。界面提示始终显示；桌面通知仅在已授权时发，未授权不影响界面提示。
  es.addEventListener('ended', (e) => {
    const d = JSON.parse(e.data || '{}');
    const why = { steps: '步数已走完', allPass: '全员 PASS，讨论已收敛', stopped: '已按你的指示暂停', error: '因出错中止', noSpeaker: '没有可发言成员' }[d.reason] || '已结束';
    const text = `本轮接力已结束：${why}（实走 ${d.used ?? '?'} 步）`;
    appendNotice(text);
    showToast(text);
    notifyDiscussionEnded(text);
  });
}

// 讨论结束提示：系统通知（需授权）+ 短提示音（需先有一次点击解锁）+ 标签页标题闪烁直到回到页面
let endSoundCtx = null;
function unlockEndSound() {
  try {
    if (!endSoundCtx) endSoundCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (endSoundCtx.state === 'suspended') endSoundCtx.resume();
  } catch {}
}
// v3.1 修（agentA 2026-11-30，用户「收敛结束没声音」）：原来只在第一次 click 解锁一次，
// 之后浏览器把 AudioContext 挂起（后台标签、长时间无交互）就永久静默；用回车发消息也从不触发 click。
// 现在每次指针/键盘交互（含点「开始接力」「并发齐答」、回车发送）都重试解锁，捕获阶段监听不被拦截。
for (const t of ['pointerdown', 'keydown', 'click']) document.addEventListener(t, unlockEndSound, { capture: true, passive: true });

function playEndBeep(ctx) {
  [0, 0.22].forEach((t) => {
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.frequency.value = 880; g.gain.value = 0.2;
    o.connect(g); g.connect(ctx.destination);
    o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.15);
  });
}

let endTitleTimer = null;
function notifyDiscussionEnded(text) {
  try {
    if ('Notification' in window && Notification.permission === 'granted') new Notification('AI 圆桌', { body: text, icon: '/icon.png' });
  } catch {}
  try {
    const ctx = endSoundCtx;
    if (!ctx) throw new Error('sound never unlocked');
    if (ctx.state === 'running') playEndBeep(ctx);
    else {
      // 挂起时先尝试恢复再播；浏览器不允许就在界面上说明，别静默吞掉
      ctx.resume().then(() => { if (ctx.state === 'running') playEndBeep(ctx); else throw new Error('still suspended'); })
        .catch(() => appendNotice('（提示音被浏览器拦下：在页面上点一下即可解锁，下次结束会响）'));
    }
  } catch {
    appendNotice('（提示音未解锁：本页还没有过点击或按键，在页面上点一下即可）');
  }
  if (document.hasFocus() || endTitleTimer) return;
  const original = document.title;
  let on = false;
  endTitleTimer = setInterval(() => { document.title = (on = !on) ? '【讨论已结束】' : original; }, 900);
  const restore = () => { clearInterval(endTitleTimer); endTitleTimer = null; document.title = original; window.removeEventListener('focus', restore); };
  window.addEventListener('focus', restore);
}

function spokenAssignment(text, members) {
  const command = text.replace(/^(?:请|麻烦|让)\s*/, '');
  const executor = members.find(name => command.startsWith(name));
  if (!executor) return null;
  const work = command.slice(executor.length).replace(/^[，,：:\s]+/, '');
  if (!/^(?:帮我|帮忙)?(?:做|执行|处理|复现|完成|检查|核对|修复|排查|看看|查一下)/.test(work)) return null;
  const reviewer = members.find(name => {
    const at = work.lastIndexOf(name);
    if (name === executor || at < 1) return false;
    if (!/^\s*(?:负责|帮我|帮忙)?(?:审核|验收|复核|校验|把关)[。！!\s]*$/.test(work.slice(at + name.length))) return false;
    return !/(?:不|别|不要|不需要)(?:请|让|由)?\s*$/.test(work.slice(0, at));
  });
  if (!reviewer) return null;
  return { executor, reviewer };
}

function bindUI() {
  $('chat').addEventListener('scroll', updateJumpLatestBtn);
  $('jumpLatestBtn').addEventListener('click', () => {
    $('chat').scrollTop = $('chat').scrollHeight;
    updateJumpLatestBtn();
  });

  $('stepsSelect').addEventListener('change', () => {
    $('customStepsInput').classList.toggle('hidden', $('stepsSelect').value !== 'custom');
  });

  const lobbyBtn = $('lobbyBtn');
  lobbyBtn.addEventListener('click', async () => {
    lobbyBtn.disabled = true;
    try {
      const active = await fetch('http://127.0.0.1:3846/return', { method:'POST' }).catch(() => null);
      if (!active?.ok) await api('/api/lobby/open', {});
    } catch (err) {
      showToast('请双击桌面「AI圆桌会议」回到厅堂。' + err.message);
    } finally {
      lobbyBtn.disabled = false;
    }
  });

  $('saveBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/meeting/save', {});
      showToast(`已导出：${res.savedPath || '成功'}`);
    } catch (err) {
      showToast(err.message);
    }
  });

  $('endBtn').addEventListener('click', async () => {
    if (!confirm('结束会议并保留服务？结束后刷新仍能看到结束页和纪要。')) return;
    try {
      const res = await api('/api/meeting/end', {});
      showEnded(res.ended);
    } catch (err) {
      showToast(err.message);
    }
  });

  $('endedViewBtn').addEventListener('click', () => {
    const box = $('endedMinutes');
    box.classList.toggle('hidden');
    if (!box.classList.contains('hidden')) box.scrollIntoView({ block: 'nearest' });
  });

  $('endedNewBtn').addEventListener('click', async () => {
    const topic = prompt('新会议议题（留空则自动编号）：', '') ?? null;
    if (topic === null) return;
    try {
      const next = await api('/api/meeting/new', { topic: topic.trim() });
      applyFullState(next);
      hideEnded();
      showToast('已新建会议');
    } catch (err) {
      showToast(err.message);
    }
  });

  $('endedShutdownBtn').addEventListener('click', async () => {
    if (!confirm('退出服务后刷新页面会连接失败，确定退出？')) return;
    await api('/api/shutdown', {}).catch(() => {});
    showToast('服务正在退出…');
  });

  $('summarySpeakerSelect')?.addEventListener('change', async (e) => {
    const value = e.target.value || null;
    try {
      await api('/api/meeting/config', { summarySpeaker: value });
      showToast(value ? `每轮收敛总结人已设为 ${value}` : '已关闭每轮收敛自动总结');
    } catch (err) {
      showToast(err.message);
      renderSummarySpeakerSelect();
    }
  });

  $('shutdownBtn').addEventListener('click', async () => {
    if (!confirm('保留本场会议并退出服务？下次进入主桌后，可点「恢复该会议」继续。')) return;
    try {
      await api('/api/shutdown?keepRecoverable=1', {});
      showToast('服务正在退出…');
    } catch (err) {
      showToast(err.message);
    }
  });

  $('parallelBtn').addEventListener('click', () => api('/api/turn/parallel', {}).catch((e) => showToast(e.message)));
  $('blindProposeBtn').addEventListener('click', async () => {
    const input = $('msgInput');
    const question = input.value;
    try {
      await api('/api/turn/blind', { stage: 'proposal', question });
      if (input.value === question) input.value = '';
    } catch (error) {
      showToast(error.message);
    }
  });
  $('blindReviewBtn').addEventListener('click', () =>
    api('/api/turn/blind', { stage: 'review' }).catch(error => showToast(error.message)));

  $('autoBtn').addEventListener('click', () => {
    api('/api/turn/auto', discussionSettings()).catch((e) => showToast(e.message));
  });

  $('stopBtn').addEventListener('click', () => api('/api/turn/stop', {}).catch((e) => showToast(e.message)));

  let submittingTask = false;
  let pendingTask = null;
  const delegate = async (executor, reviewer) => {
    if (submittingTask) return;
    const input = $('msgInput'), title = input.value.trim(), meetingId = state.meeting.id;
    submittingTask = true;
    try {
      if (!pendingTask || pendingTask.meetingId !== meetingId || pendingTask.title !== title) {
        const { task } = await api('/api/meeting/tasks', { meetingId, action:'create', title,
          criteria:'按任务原文完成，提交可定位的结果和依据，由验收人独立审核。', autoReview:true,
          assignment:{executor, reviewer} });
        pendingTask = {meetingId,title,id:task.id};
      }
      await api('/api/meeting/tasks/dispatch', {meetingId, taskId:pendingTask.id});
      if (input.value.trim() === title) input.value='';
      pendingTask=null;
      showToast('已交办，提交后自动送审');
    } catch (error) { showToast(error.message); }
    finally { submittingTask=false; }
  };
  // 退回后同卡重派：服务端按新 dispatchId 判 undispatched，成功即入队，等执行人接手。
  // 同一 (会议, 任务) 的锁按派发轮次共享：新轮次一动，旧回执上的按钮全部作废，避免连点或双开。
  const redispatchTask = async (meetingId, taskId, round, btn) => {
    if (!meetingId || !taskId) return;
    const key = meetingId + '|' + taskId;
    const lock = redispatchLocks.get(key);
    // 只挡同一轮：同轮已在途/已排队就拒绝；任务再次退回、轮次变新时放行。
    if (lock && !(round > lock.round)) return;
    redispatchLocks.set(key, { round, state: 'sending' });
    syncRedispatchButtons();
    try {
      await api('/api/meeting/tasks/dispatch', { meetingId, taskId });
      // 锁的轮次保持为发起这一轮：点的那只显示「已排队」，更早的按钮显示「已过期」。
      redispatchLocks.set(key, { round, state: 'queued' });
      syncRedispatchButtons();
      showToast('已重新交办，等执行人接手');
    } catch (error) {
      redispatchLocks.delete(key);
      syncRedispatchButtons();
      showToast(error.message);
    }
  };
  const sendMessage = async () => {
    const input = $('msgInput');
    const text = (input.value || '').trim();
    if (!text) return;
    const assignment = spokenAssignment(text, state.meeting.activeMembers);
    if (assignment) return delegate(assignment.executor, assignment.reviewer);
    if (/^(?:查一下)?(?:任务)?卡在哪[里儿]?[？?。\s]*$/.test(text)) {
      input.value = '';
      if (!state.meeting.tasks?.length) return showToast('本场暂无已派任务');
      const task = state.meeting.tasks.find(item => ['awaiting_user', 'writeback_pending'].includes(item.status)) || state.meeting.tasks.at(-1);
      if (['awaiting_user', 'writeback_pending'].includes(task.status)) return openTaskAction(state.meeting.id, task);
      const labels = { assigned: '等待交付', review: '等待审核', returned: '已退回', accepted: '已验收', writeback_conflict: '写回冲突', writeback_unconfirmed: '写回待核对' };
      const result = task.review?.reason || task.evidence?.changes || (typeof task.evidence === 'string' ? task.evidence : '');
      const round = Number(task.dispatchId ?? task.revision ?? 0) || 0;
      const key = state.meeting.id + '|' + task.id;
      const actions = task.status === 'returned'
        ? [{
          label: '重新交办',
          register: (btn) => { redispatchRegistry.push({ key, round, btn }); syncRedispatchButtons(); },
          onClick: (btn) => redispatchTask(state.meeting.id, task.id, round, btn),
        }]
        : null;
      appendNotice(task.title + ' · ' + (labels[task.status] || task.status) + (result ? ' · ' + result : ''), false, actions);
      return;
    }
    input.value = '';
    try {
      await api('/api/user/message', { text });
    } catch (err) {
      input.value = text;
      showToast(err.message);
    }
  };

  $('sendBtn').addEventListener('click', sendMessage);
  $('msgInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });

  const fileInput = $('materialFileInput');
  let pendingTaskIdOverride = null;
  const openPicker = (taskId = null) => {
    pendingTaskIdOverride = taskId ? String(taskId).trim() : null;
    if (fileInput) fileInput.click();
  };
  if ($('uploadMaterialBtn')) $('uploadMaterialBtn').addEventListener('click', () => openPicker(null));
  if ($('composerUploadBtn')) $('composerUploadBtn').addEventListener('click', () => openPicker(null));
  if (fileInput) {
    fileInput.addEventListener('change', async () => {
      const f = fileInput.files && fileInput.files[0];
      const override = pendingTaskIdOverride;
      pendingTaskIdOverride = null;
      fileInput.value = '';
      if (f) await uploadMaterialFile(f, override);
    });
  }
  window.roundtableMaterials = {
    setActiveTaskId(taskId) {
      const elInput = $('materialTaskIdInput');
      if (elInput) elInput.value = taskId ? String(taskId).trim() : '';
    },
    pickAndUpload(taskId) {
      openPicker(taskId || null);
    },
    upload(file, taskId) {
      return uploadMaterialFile(file, taskId || null);
    },
    refresh: refreshMaterials,
  };
  if ($('refreshQuotaBtn')) {
    $('refreshQuotaBtn').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      refreshQuota();
    });
  }
  $('msgInput').addEventListener('paste', async (e) => {
    const items = e.clipboardData?.items || [];
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) {
          e.preventDefault();
          await uploadMaterialFile(f, null);
          break;
        }
      }
    }
  });
}

function insertMaterialRef(item) {
  const input = $('msgInput');
  if (!input) return;
  const line = item.isImage
    ? `${item.markdownSnippet}\n（本机材料路径：\`${item.localPath}\`）`
    : `${item.markdownSnippet}（本机路径：\`${item.localPath}\`）`;
  input.value = input.value ? `${input.value.trimEnd()}\n${line}` : line;
  input.focus();
}

function renderMaterials(list) {
  const box = $('materialsList');
  const badge = $('materialsBadge');
  if (badge) badge.textContent = String(list.length);
  if (!box) return;
  box.innerHTML = '';
  if (!list.length) {
    box.className = 'muted';
    box.textContent = '暂无材料，用输入框左侧 📎 上传，或直接在输入框粘贴图片';
    return;
  }
  box.className = 'activity-list';
  for (const item of list) {
    const row = el('div', 'activity-item');
    row.style.display = 'flex';
    row.style.alignItems = 'center';
    row.style.justifyContent = 'space-between';
    row.style.gap = '6px';

    const link = document.createElement('a');
    link.href = item.previewUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = `${item.isImage ? '🖼' : '📄'} ${item.storedName}${item.taskId ? ` [${item.taskId}]` : ''}`;
    link.title = item.localPath || item.storedName;
    link.style.overflow = 'hidden';
    link.style.textOverflow = 'ellipsis';
    link.style.whiteSpace = 'nowrap';
    link.style.flex = '1';

    const insertBtn = el('button', 'btn', '引用');
    insertBtn.type = 'button';
    insertBtn.style.padding = '2px 6px';
    insertBtn.style.fontSize = '12px';
    insertBtn.addEventListener('click', () => insertMaterialRef(item));

    row.append(link, insertBtn);
    box.appendChild(row);
  }
}

async function refreshMaterials() {
  try {
    const res = await api('/api/materials');
    renderMaterials(Array.isArray(res.materials) ? res.materials : []);
  } catch {
    // 兼容旧版未重启后端，静默不打断主流程
  }
}

async function uploadMaterialFile(file, overrideTaskId = null) {
  try {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取本地文件失败'));
      reader.readAsDataURL(file);
    });
    const inputTaskId = ($('materialTaskIdInput')?.value || '').trim();
    const taskId = (overrideTaskId !== null && overrideTaskId !== undefined && String(overrideTaskId).trim())
      ? String(overrideTaskId).trim()
      : (inputTaskId || null);
    const res = await api('/api/materials', {
      filename: file.name || `paste-${Date.now()}.png`,
      contentBase64: dataUrl,
      uploader: '用户',
      taskId,
    });
    if (Array.isArray(res.materials)) renderMaterials(res.materials);
    if (res.material) insertMaterialRef(res.material);
    showToast(`材料已落盘：${res.material?.storedName || file.name}${taskId ? `（卡 ${taskId}）` : ''}`);
  } catch (err) {
    showToast(`上传失败：${err.message}`);
  }
}

function formatQuotaTime(value) {
  if (!value) return '';
  const raw = String(value).trim();
  if (!raw) return '';
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const todayStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return raw === todayStr ? '今日' : raw.slice(5);
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return `${hhmm} 更新`;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
}

function renderQuota(data) {
  const box = $('quotaList');
  if (!box) return;
  box.innerHTML = '';
  box.className = 'activity-list';

  const accHeader = el('div', 'muted', '【账户剩余（本地只读）】');
  accHeader.style.fontWeight = '600';
  accHeader.style.marginBottom = '4px';
  box.appendChild(accHeader);

  for (const a of data.accounts || []) {
    const timeLabel = formatQuotaTime(a.updatedAt);
    const row = el('div', 'activity-item', `${a.member}：${a.summary}${timeLabel ? `（${timeLabel}）` : ''}`);
    if (a.updatedAt) {
      const d = new Date(a.updatedAt);
      const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(a.updatedAt);
      row.title = dateOnly || Number.isNaN(d.getTime()) ? String(a.updatedAt) : d.toLocaleString('zh-CN', { hour12: false });
    }
    row.style.fontSize = '12px';
    box.appendChild(row);
  }

  const useHeader = el('div', 'muted', '【本场已记录用量】');
  useHeader.style.fontWeight = '600';
  useHeader.style.margin = '8px 0 4px';
  box.appendChild(useHeader);

  for (const u of data.meetingUsage || []) {
    let detail = '未提供';
    if (u.recordedTurns > 0) {
      const parts = [];
      if (u.inputTokens !== null) parts.push(`入 ${u.inputTokens}`);
      if (u.outputTokens !== null) parts.push(`出 ${u.outputTokens}`);
      if (u.cacheReadTokens !== null) parts.push(`缓存读 ${u.cacheReadTokens}`);
      if (u.costUsd !== null) parts.push(`$${u.costUsd.toFixed(4)}（估）`);
      detail = parts.join(' / ');
      if (u.missingTurns > 0) detail += `（另 ${u.missingTurns} 轮未提供）`;
    } else if (u.turns === 0) {
      detail = '本场未发言';
    } else {
      detail = `未提供（${u.missingTurns}/${u.turns} 轮）`;
    }
    const row = el('div', 'activity-item', `${u.member}（${u.turns}轮）：${detail}`);
    row.style.fontSize = '12px';
    box.appendChild(row);
  }
}

async function refreshQuota() {
  try {
    const data = await api('/api/quota');
    renderQuota(data);
  } catch {
    // 兼容旧版未重启后端
  }
}

async function apiDelete(path) {
  const res = await fetch(path, { method: 'DELETE' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function renderCatalog() {
  const list = $('providerList');
  const badge = $('catalogBadge');
  if (!list || !state) return;
  const cat = state.catalog || { codexProviders: [], piProviders: [] };
  const allProviders = [...(cat.codexProviders || []), ...(cat.piProviders || [])];
  if (badge) badge.textContent = `${allProviders.length} 渠 · ${Object.keys(state.members || {}).length} 席`;
  list.innerHTML = '';
  if (!allProviders.length) {
    list.appendChild(el('div', 'muted', '暂无已登记的外部 API 渠道'));
    return;
  }
  for (const p of allProviders) {
    const card = el('div', 'catalog-card');
    const top = el('div', 'catalog-card-top');
    const kindLabel = p.kind === 'codexProviders' ? 'Codex' : 'DSH';
    top.appendChild(el('strong', null, `${p.displayName} (${p.id})`));
    top.appendChild(el('span', 'sandbox-badge', kindLabel));
    const rm = el('button', 'member-remove-btn', '×');
    rm.type = 'button';
    rm.style.marginLeft = 'auto';
    rm.title = `删除渠道 ${p.id}`;
    rm.addEventListener('click', async () => {
      if (!confirm(`确认删除 API 渠道「${p.id}」？`)) return;
      try {
        await apiDelete(`/api/catalog/providers/${encodeURIComponent(p.kind)}/${encodeURIComponent(p.id)}`);
        showToast(`已删除渠道：${p.id}`);
      } catch (err) {
        showToast(err.message);
      }
    });
    top.appendChild(rm);
    card.appendChild(top);
    card.appendChild(el('div', 'muted', p.baseURL));
    const envRow = el('div', p.hasEnvKey ? 'catalog-env-ok' : 'catalog-env-miss',
      p.apiKeyEnv ? `环境变量 ${p.apiKeyEnv}：${p.hasEnvKey ? '已就绪' : '未检测到'}` : '未指定环境变量');
    card.appendChild(envRow);
    if (p.models?.length) {
      card.appendChild(el('div', 'muted', `模型：${p.models.map((m) => m.id).join(', ')}`));
    }
    list.appendChild(card);
  }
}

function bindCatalogUI() {
  const provForm = $('addProviderForm');
  if (provForm) {
    provForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/catalog/providers', {
          kind: $('provKind').value,
          id: $('provId').value.trim(),
          displayName: $('provName').value.trim(),
          baseURL: $('provUrl').value.trim(),
          apiKeyEnv: $('provEnv').value.trim(),
          models: $('provModels').value.trim(),
          isThirdPartyRelay: true,
        });
        provForm.reset();
        showToast('API 渠道已实时登记（环境变量指针已保存）');
      } catch (err) {
        showToast(err.message);
      }
    });
  }
  const seatForm = $('addSeatForm');
  if (seatForm) {
    seatForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const runner = $('seatRunner').value;
      const prov = $('seatProvider').value.trim();
      const payload = {
        id: $('seatId').value.trim(),
        runner,
        defaultModel: $('seatModel').value.trim() || undefined,
        workspace: $('seatWorkspace').value.trim() || undefined,
        sandboxMode: $('seatSandbox').value,
      };
      if (prov) {
        if (runner === 'codex') payload.modelProvider = prov;
        else if (runner === 'dsh') payload.piProvider = prov;
        payload.isThirdPartyRelay = prov !== 'openai';
      }
      try {
        await api('/api/catalog/members', payload);
        seatForm.reset();
        showToast(`席位「${payload.id}」已实时加入圆桌`);
      } catch (err) {
        showToast(err.message);
      }
    });
  }
}

async function init() {
  bindUI();
  bindCatalogUI();
  const title = $('topicInput');
  title.addEventListener('change', async () => {
    try {
      const saved = await api('/api/meeting/config', {topic: title.value.trim()});
      title.value = saved.meeting.topic;
      showToast('会议标题已保存');
    } catch (error) { title.value = state.meeting.topic; showToast(error.message); }
  });
  title.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) title.blur(); });
  const cur = await api('/api/state');
  applyFullState(cur);
  if (location.hash === '#edit-topic') {
    sidebarToggle.setAttribute('aria-expanded', 'true');
    title.focus();
    title.select();
    history.replaceState(null, '', location.pathname + location.search);
  }
  trackProgress(Boolean(cur.busy));
  connectSSE();
  refreshMaterials();
  refreshQuota();
  // 启动探测磁盘可恢复会议（兼容后端返回单对象或数组）
  const rec = await api('/api/meeting/recovery').catch(() => ({ recoverable: null }));
  const recList = Array.isArray(rec.recoverable)
    ? rec.recoverable
    : (rec.recoverable ? [rec.recoverable] : []);
  if (recList.length > 0 && !state?.meeting?.persisted) {
    startupRecoveryCandidates = recList;
    renderRecoveryBanner(state.meeting?.recovery || null, startupRecoveryCandidates);
  }
}

init().catch((err) => showToast(`初始化失败: ${err.message}`));
