import { renderMarkdown, configureRendererPaths } from '/md-renderer.js';
import { ConflictGuard } from '/conflict-guard.js';

const $ = (id) => document.getElementById(id);

// v3.1：成员头像来自配置（members[].avatar，经 /api/state 的 members 下发）；用户头像固定
const AVATAR_URLS = { '用户': '/avatars/user.jpg' };
const avatarUrl = (name) => AVATAR_URLS[name] || state?.members?.[name]?.avatar || null;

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

function buildMessageNode(msg) {
  const isUser = msg.speaker === '用户';
  const mem = state?.members?.[msg.speaker];
  const row = el('div', `msg ${isUser ? 'user' : 'ai'}`);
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
  row.appendChild(bubble);
  return row;
}

function appendMessage(msg) {
  const chat = $('chat');
  if (!chat) return;
  const pinned = isNearBottom(chat);
  const draft = draftNodes.get(msg.speaker);
  const replacesDraft = Boolean(draft && draft.turnId === msg.turnId);
  if (draft) {
    draft.node.remove();
    draftNodes.delete(msg.speaker);
  }
  chat.appendChild(buildMessageNode(msg));
  scrollIfPinned(pinned, !replacesDraft);
}

function appendNotice(text, isConflict = false) {
  const chat = $('chat');
  if (!chat) return;
  const pinned = isNearBottom(chat);
  chat.appendChild(el('div', isConflict ? 'conflict-row' : 'notice-row', text));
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
      await api('/api/meeting/config', { activeMembers: [...cur] }).catch((err) => showToast(err.message));
    });
    top.appendChild(chk);
    top.appendChild(createAvatarEl(id, m.badge, m.color));
    top.appendChild(el('span', 'member-name', id));
    top.appendChild(el('span', 'member-meta', formatModelLabel(setting.model, null)));
    card.appendChild(top);

    if (m.canSwitchModel || m.canSwitchEffort) {
      const ctrl = el('div', 'member-controls');
      if (m.canSwitchModel) {
        const sel = document.createElement('select');
        for (const p of m.modelPresets || [m.defaultModel]) {
          const opt = document.createElement('option');
          opt.value = p;
          opt.textContent = p === 'default' ? '跟随 CLI 默认' : p;
          if (p === setting.model) opt.selected = true;
          sel.appendChild(opt);
        }
        sel.addEventListener('change', async () => {
          await api('/api/meeting/config', {
            memberSettings: { [id]: { ...setting, model: sel.value } },
          }).catch((err) => showToast(err.message));
        });
        ctrl.appendChild(sel);
      }
      if (m.canSwitchEffort) {
        const sel = document.createElement('select');
        for (const p of m.effortPresets || [m.defaultEffort]) {
          const opt = document.createElement('option');
          opt.value = p;
          opt.textContent = `思考:${p}`;
          if (p === setting.effort) opt.selected = true;
          sel.appendChild(opt);
        }
        sel.addEventListener('change', async () => {
          await api('/api/meeting/config', {
            memberSettings: { [id]: { ...setting, effort: sel.value } },
          }).catch((err) => showToast(err.message));
        });
        ctrl.appendChild(sel);
      }
      card.appendChild(ctrl);
    }
    box.appendChild(card);
  }
}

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

let taskSnapshot;

function renderTaskCards() {
  if (!state?.meeting?.tasks) return;
  const { id: meetingId, activeMembers, tasks } = state.meeting;
  const key = JSON.stringify([meetingId, activeMembers, tasks]);
  if (key === taskSnapshot) return;
  taskSnapshot = key;
  const cards = $('taskCards');
  cards.replaceChildren();
  const add = (parent, tag, text) => {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    parent.append(el);
    return el;
  };
  const field = (parent, name, tag, value = '') => {
    const label = add(parent, 'label', name);
    const el = add(label, tag);
    if (tag === 'select') {
      for (const member of activeMembers) add(el, 'option', member).value = member;
    }
    el.value = value;
    return el;
  };
  const button = (parent, label, makeBody) => {
    const el = add(parent, 'button', label);
    el.type = 'button';
    el.addEventListener('click', async () => {
      el.disabled = true;
      try {
        await api('/api/meeting/tasks', { meetingId, ...makeBody() });
        state = await api('/api/state');
        renderTaskCards();
      } catch (error) {
        showToast(error.message);
      } finally {
        el.disabled = false;
      }
    });
  };
  const assignmentFields = (parent, assignment = {}) => {
    const executor = field(parent, '执行人', 'select', assignment.executor ?? activeMembers[0]);
    const reviewer = field(parent, '验收人', 'select', assignment.reviewer ?? activeMembers[1]);
    return () => ({ executor: executor.value, reviewer: reviewer.value });
  };
  if (activeMembers.length >= 2) {
    const create = add(cards, 'fieldset');
    add(create, 'legend', '新增任务');
    const title = field(create, '标题', 'input');
    const criteria = field(create, '验收标准', 'input');
    const paths = field(create, '可写文件（相对执行人工作区，每行一项，留空只读）', 'textarea');
    const contextFiles = field(create, '上下文文件（相对执行人工作区，每行一项，首次派发时冻结成快照，最多 20 项）', 'textarea');
    const stageWrites = field(create, '先改暂存副本，验收后手动写回', 'input');
    stageWrites.type = 'checkbox';
    const autoReview = field(create, '提交后自动派发给验收人', 'input');
    autoReview.type = 'checkbox';
    const assignment = assignmentFields(create);
    const lines = el => el.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
    button(create, '添加', () => ({ action: 'create', title: title.value, criteria: criteria.value, autoReview: autoReview.checked, stageWrites: stageWrites.checked && lines(paths).length > 0, writablePaths: lines(paths), contextFiles: lines(contextFiles), assignment: assignment() }));
  }
  const statuses = { assigned: '待提交', review: '待验收', returned: '已退回', accepted: '已验收', writeback_pending: '待写回', writeback_conflict: '写回冲突', writeback_unconfirmed: '写回待核对' };
  for (const task of tasks) {
    const card = add(cards, 'fieldset');
    add(card, 'legend', task.title + ' · ' + statuses[task.status]);
    add(card, 'p', '验收标准：' + task.criteria);
    add(card, 'p', '可写文件：' + (task.writablePaths?.join('、') || '无（只读）'));
    add(card, 'p', '执行人：' + task.assignment.executor + ' · 验收人：' + task.assignment.reviewer);
    if (task.contextFiles?.length) {
      add(card, 'p', '上下文（通过圆桌只读引用）：' + task.contextFiles.join('、') +
        (task.context ? ` · 已冻结 ${task.context.bundleHash.slice(0, 12)}…` : ' · 首次派发时冻结'));
      if (task.contextHistory?.length) add(card, 'p', '历次快照：' + task.contextHistory.map(c => c.bundleHash.slice(0, 12)).join('、'));
      if (task.context && ['assigned', 'returned'].includes(task.status)) {
        button(card, '更新上下文（下次派发读新版）', () => ({ action: 'refresh_context', id: task.id, revision: task.revision }));
      }
    }
    if (task.evidence) add(card, 'p', '交付证据：' + task.evidence);
    if (task.review?.reason) add(card, 'p', (task.status === 'returned' ? '退回理由：' : '验收理由：') + task.review.reason);
    if (task.staging) {
      add(card, 'p', '暂存改动：' + (task.staging.changes.map(change => change.kind + ' ' + change.rel).join('、') || '无'));
    }
    const writebackReasons = {
      original_changed: '原文件在验收期间已改变',
      staging_changed_after_review: '暂存文件在验收后已改变',
    };
    if (task.writeback?.reason) {
      add(card, 'p', writebackReasons[task.writeback.reason] || task.writeback.reason);
    }
    if (task.status === 'writeback_pending') {
      const apply = add(card, 'button', '写回已验收改动');
      apply.type = 'button';
      apply.addEventListener('click', async () => {
        apply.disabled = true;
        try {
          await api('/api/meeting/tasks/writeback', { meetingId, taskId: task.id, revision: task.revision });
          showToast('已写回');
        } catch (error) {
          showToast(error.message);
        } finally {
          apply.disabled = false;
        }
      });
    }
    if (['accepted', 'writeback_pending', 'writeback_conflict', 'writeback_unconfirmed'].includes(task.status)) continue;
    const upload = add(card, 'button', '上传本卡材料');
    upload.type = 'button';
    upload.addEventListener('click', () => window.roundtableMaterials.pickAndUpload(task.id));
    const dispatch = add(card, 'button', task.status === 'review' ? '启动验收人' : '启动执行人');
    dispatch.type = 'button';
    let retry = false;
    dispatch.addEventListener('click', async () => {
      dispatch.disabled = true;
      try {
        await api('/api/meeting/tasks/dispatch', { meetingId, taskId: task.id, retry });
        retry = false;
        dispatch.textContent = task.status === 'review' ? '启动验收人' : '启动执行人';
      } catch (error) {
        retry = error.dispatchState === 'start_failed';
        if (retry) dispatch.textContent = '重试启动';
        showToast(error.message);
      } finally {
        dispatch.disabled = false;
      }
    });
    const assignment = assignmentFields(card, task.assignment);
    const makeBody = (action, extra) => ({
      action, id: task.id, revision: task.revision,
      dispatchId: task.dispatchId ?? task.submissionRevision ?? task.revision, ...extra,
    });
    button(card, '更新分工', () => makeBody('assign', { assignment: assignment() }));
    if (task.status === 'review') {
      const reason = field(card, '退回理由', 'input');
      button(card, '记录验收通过', () => makeBody('accept', { actor: task.assignment.reviewer }));
      button(card, '记录退回', () => makeBody('return', { actor: task.assignment.reviewer, reason: reason.value }));
    } else {
      const evidence = field(card, '交付证据', 'input');
      button(card, '记录交付', () => makeBody('submit', { actor: task.assignment.executor, evidence: evidence.value }));
    }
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

function applyFullState(nextState) {
  state = nextState;
  if (nextState?.paths) configureRendererPaths(nextState.paths);
  updateStatus(nextState);
  renderTaskCards();
  $('headerTopic').textContent = state.meeting?.topic || '未命名会议';
  $('meetingIdTag').textContent = state.meeting?.id || '';
  if ($('topicInput') && document.activeElement !== $('topicInput')) {
    $('topicInput').value = state.meeting?.topic || '';
  }
  renderMembers();

  const chat = $('chat');
  chat.innerHTML = '';
  draftNodes.clear();
  unreadWhileScrolled = 0;
  // 系统提醒（如疑似卡住）按时间插进群聊；它们不在 messages 里，不会进成员提示词
  const notices = [...(state.meeting?.notices || [])].sort((a, b) => a.ts.localeCompare(b.ts));
  let ni = 0;
  for (const msg of state.meeting?.messages || []) {
    while (ni < notices.length && msg.ts && notices[ni].ts < msg.ts) chat.appendChild(el('div', 'notice-row', notices[ni++].text));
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
  renderRecoveryBanner(recInfo, []);
  showEnded(state.meeting?.ended || null);
}

function updateStatus(st) {
  const dot = $('statusDot');
  const text = $('statusText');
  const busy = Boolean(st?.busy || st?.running);
  if (dot) dot.classList.toggle('busy', busy);
  if (text) text.textContent = st?.text || (busy ? `${st.currentSpeaker || '成员'} 思考中…` : '就绪');
  if ($('stopBtn')) $('stopBtn').disabled = !busy;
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
  es.addEventListener('init', (e) => { const snapshot = JSON.parse(e.data); updateStatus(snapshot); trackProgress(Boolean(snapshot.busy)); showEnded(snapshot.meeting?.ended || null); });
  es.addEventListener('status', (e) => { const status = JSON.parse(e.data); updateStatus(status); trackProgress(Boolean(status.busy || status.running)); });
  es.addEventListener('meeting_ended', (e) => showEnded(JSON.parse(e.data)));
  es.addEventListener('message', (e) => {
    appendMessage(JSON.parse(e.data));
    refreshQuota();
  });
  es.addEventListener('turn-event', (e) => handleTurnEvent(JSON.parse(e.data)));
  es.addEventListener('notice', (e) => appendNotice(JSON.parse(e.data).text));
  es.addEventListener('error', (e) => {
    if (!e.data) return;
    const d = JSON.parse(e.data);
    appendNotice(`❌ ${d.speaker || '系统'}：${d.message || '执行出错'}`, true);
  });
  es.addEventListener('config', (e) => {
    state = JSON.parse(e.data);
    renderTaskCards();
    renderMembers();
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

function bindUI() {
  $('chat').addEventListener('scroll', updateJumpLatestBtn);
  $('jumpLatestBtn').addEventListener('click', () => {
    $('chat').scrollTop = $('chat').scrollHeight;
    updateJumpLatestBtn();
  });

  $('stepsSelect').addEventListener('change', () => {
    $('customStepsInput').classList.toggle('hidden', $('stepsSelect').value !== 'custom');
  });

  // 新建会议：空议题原样传空串给后端，由后端生成 2026weekN-第M次
  $('newBtn').addEventListener('click', async () => {
    const rawTopic = ($('topicInput').value || '').trim();
    try {
      const next = await api('/api/meeting/new', { topic: rawTopic });
      applyFullState(next);
      showToast('已新建会议');
    } catch (err) {
      showToast(err.message);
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

  $('shutdownBtn').addEventListener('click', async () => {
    if (!confirm('确定关闭本地圆桌服务吗？关闭后刷新会连接失败。')) return;
    await api('/api/shutdown', {}).catch(() => {});
    showToast('服务正在退出…');
  });

  $('parallelBtn').addEventListener('click', () => api('/api/turn/parallel', {}).catch((e) => showToast(e.message)));

  $('autoBtn').addEventListener('click', () => {
    const val = $('stepsSelect').value;
    const body = val === 'until'
      ? { mode: 'until' }
      : { steps: val === 'custom' ? Number($('customStepsInput').value || 8) : Number(val) };
    api('/api/turn/auto', body).catch((e) => showToast(e.message));
  });

  $('stopBtn').addEventListener('click', () => api('/api/turn/stop', {}).catch((e) => showToast(e.message)));

  const sendMessage = async () => {
    const input = $('msgInput');
    const text = (input.value || '').trim();
    if (!text) return;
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
    box.textContent = '暂无材料，可上传图片/文档或直接在输入框粘贴图片';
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
    const row = el('div', 'activity-item', `${a.member}：${a.summary}${a.updatedAt ? `（${a.updatedAt}）` : ''}`);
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

async function init() {
  bindUI();
  const cur = await api('/api/state');
  applyFullState(cur);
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
    renderRecoveryBanner(state.meeting?.recovery || null, recList);
  }
}

init().catch((err) => showToast(`初始化失败: ${err.message}`));
