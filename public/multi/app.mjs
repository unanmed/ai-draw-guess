import {W, H, paint} from '/drawing.mjs';

const $ = id => document.getElementById(id);
const els = {
  joinView: $('joinView'),
  roomView: $('roomView'),
  joinForm: $('joinForm'),
  nameInput: $('nameInput'),
  roomInput: $('roomInput'),
  joinButton: $('joinButton'),
  createButton: $('createButton'),
  joinError: $('joinError'),
  roomCode: $('roomCode'),
  copyLinkButton: $('copyLinkButton'),
  connectionStatus: $('connectionStatus'),
  leaveButton: $('leaveButton'),
  toast: $('toast'),
  banner: $('banner'),
  readyControls: $('readyControls'),
  readyButton: $('readyButton'),
  hostControls: $('hostControls'),
  skipButton: $('skipButton'),
  canvasWrap: $('canvasWrap'),
  board: $('board'),
  canvasOverlay: $('canvasOverlay'),
  drawTools: $('drawTools'),
  colorInput: $('colorInput'),
  widthInput: $('widthInput'),
  widthLabel: $('widthLabel'),
  undoButton: $('undoButton'),
  clearButton: $('clearButton'),
  relayDrawSubmitButton: $('relayDrawSubmitButton'),
  drawToolHint: $('drawToolHint'),
  finishedPanel: $('finishedPanel'),
  finishedTitle: $('finishedTitle'),
  finalRanking: $('finalRanking'),
  relayReviewPanel: $('relayReviewPanel'),
  relayReviewContent: $('relayReviewContent'),
  lobbyPanel: $('lobbyPanel'),
  lobbyTitle: $('lobbyTitle'),
  lobbyHint: $('lobbyHint'),
  settingsView: $('settingsView'),
  modeField: $('modeField'),
  relaySourceField: $('relaySourceField'),
  categoryField: $('categoryField'),
  levelField: $('levelField'),
  roundsField: $('roundsField'),
  turnSecondsField: $('turnSecondsField'),
  modeSelect: $('modeSelect'),
  relaySourceSelect: $('relaySourceSelect'),
  categorySelect: $('categorySelect'),
  levelSelect: $('levelSelect'),
  roundsSelect: $('roundsSelect'),
  turnSecondsSelect: $('turnSecondsSelect'),
  startButton: $('startButton'),
  playersList: $('playersList'),
  messages: $('messages'),
  wordForm: $('wordForm'),
  wordInput: $('wordInput'),
  wordButton: $('wordButton'),
  guessForm: $('guessForm'),
  guessInput: $('guessInput'),
  guessButton: $('guessButton'),
  banterForm: $('banterForm'),
  banterTarget: $('banterTarget'),
  banterInput: $('banterInput'),
  banterButton: $('banterButton'),
  banterSkipRow: $('banterSkipRow'),
  banterSkipButton: $('banterSkipButton'),
  guessHint: $('guessHint')
};

const FALLBACK_CATEGORIES = ['成语', '动物', '食物', '物品', '职业', '动作', '故事'].map(name => ({
  name,
  levels: [
    {id: 'easy', name: '入门'},
    {id: 'normal', name: '进阶'},
    {id: 'challenge', name: '挑战'}
  ]
}));

let appConfig = {
  categories: FALLBACK_CATEGORIES,
  defaults: {category: '动物', level: 'easy', rounds: 1, turnSeconds: 90}
};
let settingsInitialized = false;

let ws = null;
let state = null;
let token = null;
let playerName = '';
let roomCode = '';
let joined = false;
let manualClose = false;
let reconnecting = false;
let reconnectTimer = null;
let reconnectDelay = 1000;
let clockOffset = 0;

let localShapes = [];
let currentShape = null;
let pointer = null;
let activeTurnKey = null;
let activeRelayKey = null;
let lastInputTurnKey = null;
let lastSentAt = 0;
let sendTimer = null;
let toastTimer = null;
let lastJoinAttempt = null;

const SESSION_PREFIX = 'ai-draw-guess-multi:';

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function send(payload) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function showToast(message, ms = 2500) {
  if (!message) return;
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, ms);
}

function readSession(code) {
  if (!code) return null;
  try {
    const raw = sessionStorage.getItem(SESSION_PREFIX + code);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.token === 'string' && typeof parsed.name === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function saveSession(code, data) {
  if (!code) return;
  try {
    sessionStorage.setItem(SESSION_PREFIX + code, JSON.stringify(data));
  } catch {
    // Storage can be unavailable in private mode; reconnect simply won't be automatic.
  }
}

function clearSession(code, name) {
  if (!code) return;
  try {
    const saved = readSession(code);
    if (!name || !saved || saved.name === name) {
      sessionStorage.removeItem(SESSION_PREFIX + code);
    }
  } catch {
    // ignore
  }
}

function setJoinBusy(busy) {
  els.joinButton.disabled = busy;
  els.createButton.disabled = busy;
}

function clearSocketSilently() {
  if (!ws) return;
  const old = ws;
  ws = null;
  old.onopen = null;
  old.onmessage = null;
  old.onclose = null;
  old.onerror = null;
  try {
    old.close();
  } catch {
    // ignore
  }
}

function connectJoin({code, name, token: useToken, isReconnect = false}) {
  clearSocketSilently();
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  manualClose = false;
  joined = false;
  lastJoinAttempt = {code: code || '', name, token: useToken || null, isReconnect};
  if (!isReconnect) {
    state = null;
    clockOffset = 0;
    activeTurnKey = null;
    lastInputTurnKey = null;
    localShapes = [];
    currentShape = null;
    pointer = null;
  }
  els.connectionStatus.textContent = isReconnect ? '重连中…' : '连接中…';
  els.connectionStatus.className = 'status';
  els.joinError.textContent = '';
  setJoinBusy(true);

  const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss://' : 'ws://'}${location.host}/ws`);
  ws = socket;
  socket.onopen = () => {
    if (ws !== socket) return;
    const msg = {type: 'join', roomCode: code || '', name, kind: 'human'};
    if (useToken) msg.token = useToken;
    socket.send(JSON.stringify(msg));
  };
  socket.onmessage = event => {
    if (ws !== socket) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    handleMessage(msg);
  };
  socket.onclose = event => {
    if (ws !== socket) return;
    ws = null;
    joined = false;
    setJoinBusy(false);
    if (manualClose) return;
    if (event.code === 4001) {
      failToJoin('这个玩家已在另一个窗口连接，请关闭重复窗口后重新加入。');
      return;
    }
    if (state || reconnecting) {
      reconnecting = true;
      els.connectionStatus.textContent = '连接断开，重连中…';
      els.connectionStatus.className = 'status bad';
      scheduleReconnect();
    } else {
      failToJoin('无法连接游戏服务器，请检查网络后重试。');
    }
  };
  socket.onerror = () => {};
}

function scheduleReconnect() {
  if (manualClose) return;
  clearTimeout(reconnectTimer);
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, 10000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (manualClose || joined) return;
    reconnecting = true;
    connectJoin({code: roomCode, name: playerName, token, isReconnect: true});
  }, delay);
}

function failToJoin(message) {
  clearSocketSilently();
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  manualClose = false;
  reconnecting = false;
  joined = false;
  state = null;
  token = null;
  activeTurnKey = null;
  lastInputTurnKey = null;
  localShapes = [];
  currentShape = null;
  pointer = null;
  if (roomCode) clearSession(roomCode, playerName);
  els.joinView.hidden = false;
  els.roomView.hidden = true;
  els.joinError.textContent = message;
  els.connectionStatus.textContent = '未连接';
  els.connectionStatus.className = 'status';
  setJoinBusy(false);
}

function handleMessage(msg) {
  switch (msg.type) {
    case 'welcome': {
      token = msg.token;
      roomCode = msg.roomCode;
      joined = true;
      reconnecting = false;
      reconnectDelay = 1000;
      manualClose = false;
      setJoinBusy(false);
      const name = msg.state?.you?.name || playerName;
      playerName = name;
      saveSession(roomCode, {token, name});
      els.joinView.hidden = true;
      els.roomView.hidden = false;
      els.connectionStatus.textContent = '已连接';
      els.connectionStatus.className = 'status ok';
      try {
        history.replaceState(null, '', `${location.pathname}?room=${encodeURIComponent(roomCode)}`);
      } catch {
        // ignore
      }
      applyState(msg.state, {forceSync: true});
      return;
    }
    case 'state':
      applyState(msg);
      return;
    case 'drawing':
      handleRemoteDrawing(msg);
      return;
    case 'guess':
      handleGuessEvent(msg);
      return;
    case 'banter':
      handleBanterEvent(msg);
      return;
    case 'solved_guess':
      handleSolvedGuessEvent(msg);
      return;
    case 'error':
      if (msg.code === 'ROOM_CLOSED') {
        failToJoin(msg.message || '房间已关闭。');
        return;
      }
      if (!joined) {
        if (msg.code === 'INVALID_TOKEN' && lastJoinAttempt?.token) {
          const {code, name, isReconnect} = lastJoinAttempt;
          if (code) clearSession(code, name);
          connectJoin({code, name, token: null, isReconnect});
          return;
        }
        failToJoin(msg.message || '加入房间失败。');
      } else {
        showToast(msg.message || '操作失败。');
      }
      return;
    case 'ping':
      send({type: 'pong', t: msg.t});
      return;
    case 'ack':
    case 'pong':
      return;
    default:
      return;
  }
}

function isRelayMode() {
  return Boolean(state && state.room.mode === 'relay');
}

function applyState(rawState, {forceSync = false} = {}) {
  if (!rawState) return;
  state = rawState;
  clockOffset = state.serverNow - Date.now();
  const phase = state.room.phase;

  if (isRelayMode()) {
    activeTurnKey = null;
    if (phase === 'relay') {
      const task = state.relay?.myTask;
      const relayKey = `${state.room.code}:${state.relay?.stage}:${task?.kind || 'none'}`;
      if (relayKey !== activeRelayKey || forceSync) {
        const keyChanged = relayKey !== activeRelayKey;
        activeRelayKey = relayKey;
        currentShape = null;
        pointer = null;
        localShapes = task?.kind === 'guess' ? structuredClone(task.input?.shapes || []) : [];
        if (keyChanged || lastInputTurnKey !== relayKey) {
          lastInputTurnKey = relayKey;
          els.guessInput.value = '';
        }
      }
    } else {
      activeRelayKey = null;
      localShapes = [];
      currentShape = null;
      pointer = null;
      if (phase !== 'relay-word') els.wordInput.value = '';
    }
  } else {
    activeRelayKey = null;
    const turnKey = (phase === 'drawing' || phase === 'reveal')
      ? `${state.room.turnIndex}:${state.room.round}:${state.turn?.drawerId}`
      : null;
    const isLocalDrawer = phase === 'drawing' && state.turn?.drawerId === state.you.id;

    if (turnKey !== activeTurnKey || !isLocalDrawer || forceSync) {
      localShapes = structuredClone(state.drawing?.shapes || []);
      currentShape = null;
      pointer = null;
    }
    const turnChanged = turnKey !== activeTurnKey;
    activeTurnKey = turnKey;

    if (turnKey !== lastInputTurnKey) {
      lastInputTurnKey = turnKey;
      els.guessInput.value = '';
    }
    if (turnChanged) {
      els.guessInput.value = '';
      els.guessHint.textContent = '';
    }
    if (phase !== 'relay-word') els.wordInput.value = '';
  }

  if (state.room.phase !== 'banter' && !(state.room.phase === 'drawing' && state.you?.solved)) {
    els.banterInput.value = '';
  }
  render();
}

function handleRemoteDrawing(msg) {
  if (!state) return;
  state.drawing = {drawerId: msg.drawerId, revision: msg.revision, shapes: msg.shapes};
  const isLocalDrawer = state.room.phase === 'drawing' && state.turn?.drawerId === state.you.id;
  if (!isLocalDrawer) {
    localShapes = structuredClone(msg.shapes || []);
    currentShape = null;
    renderCanvas();
  }
}

function handleGuessEvent(msg) {
  if (!state) return;
  const {type, ...message} = msg;
  if (!Array.isArray(state.messages)) state.messages = [];
  if (!state.messages.some(item => item.id === message.id)) {
    state.messages.push(message);
    if (state.messages.length > 100) state.messages.shift();
  }
  renderMessages();
}

function handleBanterEvent(msg) {
  if (!state) return;
  const {type, banter, ...message} = msg;
  if (!Array.isArray(state.messages)) state.messages = [];
  if (!state.messages.some(item => item.id === message.id)) {
    state.messages.push(message);
    if (state.messages.length > 100) state.messages.shift();
  }
  if (banter) state.banter = banter;
  renderMessages();
  renderGuessUI();
}

function handleSolvedGuessEvent(msg) {
  if (!state) return;
  const {type, ...message} = msg;
  if (!Array.isArray(state.messages)) state.messages = [];
  if (!state.messages.some(item => item.id === message.id)) {
    state.messages.push(message);
    if (state.messages.length > 100) state.messages.shift();
  }
  renderMessages();
}

function canDraw() {
  if (!state || !joined) return false;
  if (isRelayMode()) {
    return Boolean(
      state.room.phase === 'relay' &&
      state.relay?.myTask?.kind === 'draw' &&
      state.relay.myTask.status === 'waiting'
    );
  }
  return Boolean(
    state.room.phase === 'drawing' &&
    state.turn &&
    state.turn.drawerId === state.you.id
  );
}

function render() {
  if (!state) return;
  els.roomCode.textContent = state.room.code || roomCode;
  renderBanner();
  renderPlayers();
  renderMessages();
  renderSettingsUI();
  renderLobbyAndFinished();
  renderDrawTools();
  renderCanvasOverlay();
  renderGuessUI();
  renderCanvas();
  updateTimer();
}

function renderBanner() {
  const phase = state.room.phase;
  let html = '';
  if (phase === 'lobby') {
    html = `<strong>等待开始</strong><span class="meta">房间里有 ${state.players.length} 名玩家</span>`;
  } else if (phase === 'relay-word') {
    const wordPhase = state.relay?.wordPhase;
    html = `<strong>传画接龙 · 想起始词</strong><span class="meta">每位玩家提交一个起始词（不计入棒次）· 已提交 ${wordPhase?.submittedCount ?? 0}/${wordPhase?.total ?? state.players.length}</span>`;
  } else if (phase === 'relay') {
    const relay = state.relay || {};
    const task = relay.myTask;
    const progress = `已交卷 ${relay.doneCount ?? 0}/${relay.totalTasks ?? state.players.length}`;
    const stageHead = `传画接龙 · 第 ${(relay.stage ?? 0) + 1}/${relay.totalStages} 棒`;
    if (!task) {
      html = `<strong>${stageHead} · 本棒无任务</strong><span class="meta">${progress} · 等待下一棒</span>`;
    } else if (task.kind === 'draw') {
      if (task.status === 'waiting' && task.input?.text) {
        html = `<strong>${stageHead} · 轮到你画</strong><span class="secret">${esc(task.input.text)}</span><span class="meta">${progress} · 点击画布下方“画好了，交卷”</span>`;
      } else if (task.status === 'submitted') {
        html = `<strong>${stageHead} · 你已交卷</strong><span class="meta">${progress} · 等待其他人</span>`;
      } else if (task.status === 'skipped') {
        html = `<strong>${stageHead} · 这一棒留空</strong><span class="meta">${progress} · 等待下一棒</span>`;
      } else {
        html = `<strong>${stageHead} · 全员画图</strong><span class="meta">${progress}</span>`;
      }
    } else if (task.kind === 'guess') {
      const statusText = task.status === 'waiting' ? '轮到你猜词' : task.status === 'submitted' ? '你已交卷' : '这一棒留空';
      html = `<strong>${stageHead} · ${statusText}</strong><span class="meta">${progress} · ${task.status === 'waiting' ? '看画猜一个词/短语，传给下一位画手' : '等待其他人'}</span>`;
    } else {
      html = `<strong>${stageHead}</strong><span class="meta">${progress}</span>`;
    }
  } else if (phase === 'relay-reveal') {
    const reveal = state.relay?.reveal;
    if (reveal) {
      html = `<strong>传画接龙揭晓 · 第 ${reveal.chainIndex + 1}/${reveal.totalChains} 条链</strong><span class="meta">第 ${reveal.stepIndex + 1}/${reveal.totalSteps} 步 · ${reveal.paused ? '已暂停' : '自动播放中'}</span><span id="timerText" class="timer"></span>`;
    } else {
      html = '<strong>传画接龙揭晓</strong>';
    }
  } else if (phase === 'relay-review') {
    const review = state.relay?.review;
    if (review) {
      const stageText = review.stage === 'pass-vote'
        ? '过关投票'
        : review.stage === 'culprit-vote'
          ? '害群之马投票'
          : '评议结果';
      html = `<strong>传画接龙评议 · 第 ${review.chainIndex + 1}/${review.totalChains} 条链</strong><span class="meta">${stageText} · 原题：${esc(review.chain.answer)}</span>`;
    } else {
      html = '<strong>传画接龙评议</strong>';
    }
  } else if (phase === 'preparing') {
    const turn = state.turn;
    const isDrawer = turn.drawerId === state.you.id;
    if (isDrawer) {
      html = `<strong>轮到你作画</strong><span class="meta">准备好后点击“准备好了，开始作画”，计时才会开始</span>`;
    } else {
      html = `<strong>${esc(turn.drawerName)} 准备作画</strong><span class="meta">${esc(turn.category)} · ${turn.length} 字 · 等待画手准备，计时尚未开始…</span>`;
    }
  } else if (phase === 'drawing') {
    const turn = state.turn;
    const isDrawer = turn.drawerId === state.you.id;
    if (isDrawer) {
      html = `<strong>轮到你作画</strong><span class="secret">${esc(turn.word)}</span><span class="meta">${esc(turn.category)} · ${turn.length} 字</span><span id="timerText" class="timer"></span>`;
    } else if (state.you.solved) {
      html = `<strong>你已猜中（第 ${state.you.correctRank ?? '?'} 名）</strong><span class="meta">预计 +${state.you.correctPoints ?? 0} 分 · 答案本轮结束后公开 · 可以提前阴阳怪气</span><span id="timerText" class="timer"></span>`;
    } else {
      const chars = Array.from({length: turn.length}, (_, index) => {
        return turn.hint && turn.hint.index === index ? esc(turn.hint.char) : '＿';
      });
      html = `<strong>${esc(turn.drawerName)} 正在作画</strong><span class="meta">${esc(turn.category)} · ${turn.length} 字</span><span class="pattern">${chars.join(' ')}</span><span id="timerText" class="timer"></span>`;
    }
  } else if (phase === 'banter') {
    const maxMessages = state.banter?.maxMessages ?? 3;
    if (state.relay?.review) {
      const review = state.relay.review;
      const culpritText = review.culprits?.winners?.length
        ? ` · 最大害群之马：${review.culprits.winners.map(player => esc(player.name)).join('、')}`
        : '';
      html = `<strong>斗嘴模式 · 第 ${review.chainIndex + 1}/${review.totalChains} 条链</strong><span class="meta">${esc(reviewVerdictText(review))}${culpritText} · 每位玩家最多 ${maxMessages} 条公开消息</span><span id="timerText" class="timer"></span>`;
    } else {
      const result = state.result;
      const correctCount = result?.correctGuesses?.length || 0;
      const who = correctCount ? ` · ${correctCount} 人猜中` : '';
      html = `<strong>斗嘴模式</strong><span class="meta">答案：${esc(result?.answer)}${who} · 每位玩家最多 ${maxMessages} 条公开消息</span><span id="timerText" class="timer"></span>`;
    }
  } else if (phase === 'reveal') {
    const result = state.result;
    const correctGuesses = result?.correctGuesses || [];
    const drawerPoints = result?.points?.[state.turn?.drawerId];
    let extra = '';
    if (correctGuesses.length) {
      const list = correctGuesses.map(entry => `${esc(entry.name)} 第${entry.rank}名 +${entry.points}分`).join(' · ');
      const timeoutPrefix = result.reason === 'timeout' ? '时间到 · ' : '';
      extra = `${timeoutPrefix}答案：${esc(result.answer)} · ${list}${drawerPoints ? ` · 画手 +${drawerPoints} 分` : ''}`;
    } else if (result?.reason === 'timeout') {
      extra = `答案：${esc(result.answer)} · 时间到，没有人猜中`;
    } else if (result?.reason === 'prepare_timeout') {
      extra = `答案：${esc(result?.answer)} · 等待画手准备超时，本轮已跳过`;
    } else {
      extra = `答案：${esc(result?.answer)} · 本轮已跳过`;
    }
    html = `<strong>本轮结束</strong><span class="meta">${extra}</span><span id="timerText" class="timer"></span>`;
  } else if (phase === 'finished') {
    if (state.relay?.chains) {
      html = `<strong>传画接龙完成</strong><span class="meta">共 ${state.relay.totalStages} 棒 · ${state.relay.chains.length} 条接龙链</span>`;
    } else {
      html = `<strong>本局结束</strong><span class="meta">最终排名已更新</span>`;
    }
  }
  els.banner.innerHTML = html;
}

function renderPlayers() {
  els.playersList.innerHTML = state.players.map(player => {
    const classes = ['player-row'];
    if (player.id === state.you.id) classes.push('me');
    if (!player.connected) classes.push('offline');
    const badges = [];
    if (player.isHost) badges.push('<span class="badge host">房主</span>');
    if (player.kind === 'agent') badges.push('<span class="badge agent">Agent</span>');
    if (!player.connected) badges.push('<span class="badge offline">掉线</span>');
    return `<li class="${classes.join(' ')}"><span class="p-name">${esc(player.name)}</span>${badges.join('')}<span class="p-score">${player.score}</span></li>`;
  }).join('');
}

function renderMessages() {
  const messages = state.messages || [];
  els.messages.innerHTML = messages.map(message => {
    if (message.kind === 'system') return `<div class="msg system">${esc(message.text)}</div>`;
    if (message.kind === 'solved') return `<div class="msg solved">${esc(message.text)}</div>`;
    if (message.kind === 'hint') return `<div class="msg hint">${esc(message.text)}</div>`;
    if (message.kind === 'answer') return `<div class="msg answer">${esc(message.text)}</div>`;
    if (message.kind === 'guess') {
      const suffix = message.correct
        ? `✅${message.rank ? ` 第${message.rank}名` : ''}${message.points != null ? ` +${message.points}分` : ''}`
        : '❌';
      return `<div class="msg guess${message.correct ? ' correct' : ''}"><span class="msg-name">${esc(message.name)}</span>：${esc(message.text)} ${suffix}</div>`;
    }
    if (message.kind === 'banter') {
      const targetLabel = message.targetId === state.you.id ? '我' : message.targetName;
      return `<div class="msg banter"><span class="msg-name">${esc(message.fromName)}</span> → <span class="msg-name">${esc(targetLabel)}</span>：${esc(message.text)}</div>`;
    }
    return `<div class="msg">${esc(message.text || '')}</div>`;
  }).join('');
  els.messages.scrollTop = els.messages.scrollHeight;
}

function populateCategories() {
  const desiredCategory = state?.room?.settings?.category || appConfig.defaults?.category || appConfig.categories[0]?.name;
  const desiredLevel = state?.room?.settings?.level || appConfig.defaults?.level || 'easy';
  els.categorySelect.innerHTML = appConfig.categories.map(category =>
    `<option value="${esc(category.name)}">${esc(category.name)}</option>`
  ).join('');
  els.categorySelect.value = appConfig.categories.some(category => category.name === desiredCategory)
    ? desiredCategory
    : appConfig.categories[0].name;
  populateLevels(els.categorySelect.value, desiredLevel);
  if (appConfig.defaults) {
    els.roundsSelect.value = String(state?.room?.settings?.rounds ?? appConfig.defaults.rounds ?? 1);
    els.turnSecondsSelect.value = String(state?.room?.settings?.turnSeconds ?? appConfig.defaults.turnSeconds ?? 90);
  }
}

function populateLevels(categoryName, preferredLevel) {
  const category = appConfig.categories.find(item => item.name === categoryName) || appConfig.categories[0];
  if (!category) return;
  els.levelSelect.innerHTML = category.levels.map(level =>
    `<option value="${esc(level.id)}">${esc(level.name)}${Number.isFinite(level.count) ? `（${level.count}）` : ''}</option>`
  ).join('');
  const level = category.levels.some(item => item.id === preferredLevel) ? preferredLevel : category.levels[0].id;
  els.levelSelect.value = level;
}

function initSettingsControls() {
  if (settingsInitialized) return;
  settingsInitialized = true;
  populateCategories();
  els.modeSelect.addEventListener('change', sendSettings);
  els.relaySourceSelect.addEventListener('change', sendSettings);
  els.categorySelect.addEventListener('change', () => {
    populateLevels(els.categorySelect.value, 'easy');
    sendSettings();
  });
  els.levelSelect.addEventListener('change', sendSettings);
  els.roundsSelect.addEventListener('change', sendSettings);
  els.turnSecondsSelect.addEventListener('change', sendSettings);
}

function sendSettings() {
  if (!state || !state.you.isHost) return;
  send({
    type: 'update_settings',
    settings: {
      mode: els.modeSelect.value,
      relaySource: els.relaySourceSelect.value,
      category: els.categorySelect.value,
      level: els.levelSelect.value,
      rounds: Number(els.roundsSelect.value),
      turnSeconds: Number(els.turnSecondsSelect.value)
    }
  });
}

function renderSettingsUI() {
  const phase = state.room.phase;
  const canEdit = state.you.isHost && (phase === 'lobby' || phase === 'finished');
  const settings = state.room.settings;
  els.modeSelect.value = settings.mode;
  els.relaySourceSelect.value = settings.relaySource;
  els.categorySelect.value = settings.category;
  populateLevels(settings.category, settings.level);
  els.levelSelect.value = settings.level;
  els.roundsSelect.value = String(settings.rounds);
  els.turnSecondsSelect.value = String(settings.turnSeconds);

  const relay = settings.mode === 'relay';
  const custom = relay && settings.relaySource === 'custom';
  els.relaySourceField.hidden = !relay;
  els.categoryField.hidden = custom;
  els.levelField.hidden = custom;
  els.roundsField.hidden = relay;
  els.turnSecondsField.hidden = relay;

  for (const control of [
    els.modeSelect,
    els.relaySourceSelect,
    els.categorySelect,
    els.levelSelect,
    els.roundsSelect,
    els.turnSecondsSelect
  ]) {
    control.disabled = !canEdit;
  }
}

function reviewVerdictText(review) {
  if (!review) return '';
  if (review.verdict?.automatic) return '首尾词完全一致，免投票通过';
  if (review.verdict?.passed === true) {
    return `投票通过（${review.verdict.yes} 通过 / ${review.verdict.no} 不通过 / ${review.verdict.abstained} 弃权）`;
  }
  if (review.verdict?.passed === false) {
    return `投票未通过（${review.verdict.yes} 通过 / ${review.verdict.no} 不通过 / ${review.verdict.abstained} 弃权）`;
  }
  if (review.verdict) return '无有效票，无法判定';
  return review.stage === 'pass-vote' ? '过关投票中' : '害群之马投票中';
}

function reviewVoteListMarkup(votes, kind) {
  if (!Array.isArray(votes) || !votes.length) return '';
  return `<ul class="relay-verdict-list">${votes.map(vote => {
    const choice = vote.status === 'submitted'
      ? kind === 'pass' ? (vote.pass ? '通过' : '不通过') : `投给 ${esc(vote.targetName || '')}`
      : '弃权';
    return `<li>${esc(vote.playerName)}：${choice}${vote.reason ? ` · ${esc(vote.reason)}` : ''}</li>`;
  }).join('')}</ul>`;
}

function reviewSummaryMarkup(review) {
  if (!review) return '';
  const passed = review.verdict?.passed;
  const cls = review.verdict?.automatic || passed === true ? '' : passed === false || passed === null ? 'failed' : 'pending';
  let html = `<div class="relay-verdict ${cls}">${esc(reviewVerdictText(review))}</div>`;
  if (review.culprits?.winners?.length) {
    html += `<div class="relay-vote-note">最大害群之马：${review.culprits.winners.map(player => esc(player.name)).join('、')}（${review.culprits.highest} 票）</div>`;
  } else if (review.culprits) {
    html += '<div class="relay-vote-note">害群之马投票：没有有效票</div>';
  }
  if (review.passVotes?.length) {
    html += `<details><summary class="muted small">查看过关投票</summary>${reviewVoteListMarkup(review.passVotes, 'pass')}</details>`;
  }
  if (review.culpritVotes?.length) {
    html += `<details><summary class="muted small">查看害群之马投票</summary>${reviewVoteListMarkup(review.culpritVotes, 'culprit')}</details>`;
  }
  return html;
}

function renderRelayRevealContent(reveal) {
  const chain = reveal.chain;
  const stepNumber = reveal.stepIndex + 1;
  const current = chain.steps[chain.steps.length - 1] || null;
  let main = '<div class="muted">等待揭晓…</div>';
  if (current) {
    if (current.skipped) {
      main = `<div class="relay-reveal-skipped">第 ${current.position + 1} 棒 · ${current.kind === 'draw' ? '画图' : '猜词'} · ${esc(current.playerName)}<br>这一棒留空${current.skipReason ? `：${esc(current.skipReason)}` : ''}</div>`;
    } else if (current.kind === 'guess') {
      const prev = chain.steps.find(step => step && step.position === current.position - 1);
      const drawing = prev && prev.kind === 'draw' && !prev.skipped
        ? `<canvas class="relay-reveal-canvas" width="600" height="390" data-reveal-step="${prev.position}"></canvas>`
        : '';
      main = `${drawing}<div class="relay-reveal-answer"><small>第 ${current.position + 1} 棒 · ${esc(current.playerName)} 猜的是</small><strong>${esc(current.text)}</strong></div>`;
    } else {
      const prev = chain.steps.find(step => step && step.position === current.position - 1);
      const inputText = current.position === 0
        ? chain.answer
        : prev && prev.kind === 'guess' && !prev.skipped
          ? prev.text
          : '（上一棒留空）';
      main = `<div class="relay-reveal-caption">第 ${current.position + 1} 棒 · ${esc(current.playerName)} 画的：<strong>${esc(inputText)}</strong></div><canvas class="relay-reveal-canvas" width="600" height="390" data-reveal-step="${current.position}"></canvas>`;
    }
  }
  const progress = chain.route.map((player, index) =>
    `<span class="reveal-dot ${index < reveal.stepIndex ? 'done' : index === reveal.stepIndex ? 'current' : ''}">${index + 1} · ${index % 2 ? '猜' : '画'} · ${esc(player.name)}</span>`
  ).join('');
  const hostControls = state.you.isHost
    ? `<span class="relay-vote-buttons">
         <button type="button" class="small secondary" data-reveal-action="pause">${reveal.paused ? '继续 ▶' : '暂停 Ⅱ'}</button>
         <button type="button" class="small" data-reveal-action="next">下一步 →</button>
         <button type="button" class="small secondary" data-reveal-action="skip">跳过本条展示</button>
       </span>`
    : '<span class="muted small">等待房主控制或自动揭晓…</span>';
  els.relayReviewContent.innerHTML = `
    <div class="relay-review-head">
      <h2>第 ${reveal.chainIndex + 1}/${reveal.totalChains} 条链揭晓 · ${esc(chain.ownerName)} 的接龙</h2>
      <span class="muted small">${chain.route.map(player => esc(player.name)).join(' → ')}</span>
    </div>
    <div class="relay-reveal-progress">${progress}</div>
    <div class="relay-reveal-stage">${main}</div>
    <div class="relay-reveal-controls">
      <span class="muted small">第 ${stepNumber}/${reveal.totalSteps} 步 · ${reveal.paused ? '已暂停' : '自动揭晓中'}</span>
      ${hostControls}
    </div>
    <div class="relay-reveal-countdown muted small" id="revealCountdown"></div>`;
  els.relayReviewContent.querySelectorAll('canvas[data-reveal-step]').forEach(canvas => {
    const step = chain.steps.find(item => item && item.position === Number(canvas.dataset.revealStep));
    if (step?.shapes) paint(canvas, step.shapes);
  });
  updateTimer();
}

function renderRelayReviewPanel() {
  const phase = state.room.phase;
  const reveal = state.relay?.reveal;
  const review = state.relay?.review;
  const revealActive = phase === 'relay-reveal' && Boolean(reveal);
  const active = revealActive || ((phase === 'relay-review' || phase === 'banter') && Boolean(review));
  els.relayReviewPanel.hidden = !active;
  if (!active) {
    els.relayReviewContent.innerHTML = '';
    return;
  }
  if (revealActive) {
    renderRelayRevealContent(reveal);
    return;
  }
  const chain = review.chain;
  const route = chain.route.map(player => esc(player.name)).join(' → ');
  const steps = chain.steps.map((step, stepIndex) => {
    if (!step) return `<li class="relay-step"><div class="relay-step-head">第 ${stepIndex + 1} 棒：未完成</div></li>`;
    const head = `<div class="relay-step-head"><span>第 ${step.position + 1} 棒 · ${step.kind === 'draw' ? '画图' : '猜词'} · ${esc(step.playerName)}</span></div>`;
    if (step.skipped) return `<li class="relay-step relay-step-skipped">${head}<div class="muted">留空${step.skipReason ? `：${esc(step.skipReason)}` : ''}</div></li>`;
    if (step.kind === 'guess') return `<li class="relay-step">${head}<div class="relay-step-text">${esc(step.text)}</div></li>`;
    return `<li class="relay-step">${head}<canvas class="relay-step-canvas" width="280" height="182" data-review-step="${stepIndex}"></canvas></li>`;
  }).join('');

  let controls = '';
  if ((review.stage === 'pass-vote' || review.stage === 'culprit-vote') && review.vote) {
    const vote = review.vote;
    const mine = vote.you;
    if (mine && mine.status === 'waiting') {
      if (review.stage === 'pass-vote') {
        controls = `<div class="relay-vote-buttons">
          <button type="button" data-relay-vote="pass" data-pass="true">通过 ✓</button>
          <button type="button" data-relay-vote="pass" data-pass="false">不通过 ×</button>
          <button type="button" class="secondary" data-relay-vote="abstain">弃权</button>
        </div>`;
      } else {
        const targets = (vote.targets || chain.route).map(player =>
          `<button type="button" data-relay-vote="culprit" data-target-id="${esc(player.id)}">${esc(player.name)}</button>`
        ).join('');
        controls = `<div class="relay-vote-buttons">${targets}<button type="button" class="secondary" data-relay-vote="abstain">弃权</button></div>`;
      }
    } else if (mine) {
      const choice = mine.status === 'abstained'
        ? '弃权'
        : review.stage === 'pass-vote'
          ? (mine.pass ? '通过' : '不通过')
          : `投给 ${esc(mine.targetName || '')}`;
      controls = `<div class="relay-vote-note">你已投票：${choice} · 已投 ${vote.doneCount}/${vote.total}，等待其他人或超时…</div>`;
    } else {
      controls = `<div class="relay-vote-note">已投 ${vote.doneCount}/${vote.total}…</div>`;
    }
    controls += `<div class="relay-vote-note">${review.stage === 'pass-vote'
      ? '判断这条链最后是否保留了原词的核心意思。票在结算前不显示给其他人；全部投票、超时或房主跳过自动计票。'
      : '投出造成最大偏离的一位选手（可以投自己）。票在结算前不显示给其他人；全部投票、超时或房主跳过自动计票。'}</div>`;
  } else {
    controls = `${reviewSummaryMarkup(review)}<div class="relay-vote-note">${phase === 'banter'
      ? '斗嘴进行中，在下方消息区参与；结束后进入下一条链或结算。'
      : '等待进入斗嘴或下一条链（房主可点顶部按钮提前继续）。'}</div>`;
  }

  const stageText = review.stage === 'pass-vote'
    ? '过关投票'
    : review.stage === 'culprit-vote'
      ? '害群之马投票'
      : review.stage === 'result'
        ? '评议结果'
        : '评议中';
  els.relayReviewContent.innerHTML = `
    <div class="relay-review-head">
      <h2>第 ${review.chainIndex + 1}/${review.totalChains} 条链 · ${esc(chain.ownerName)} 的接龙</h2>
      <span class="muted small">${stageText}</span>
    </div>
    <div class="relay-review-origin">原题：${esc(chain.answer)}</div>
    <div class="relay-route">传递顺序：${route}</div>
    <ol class="relay-steps">${steps}</ol>
    <div class="relay-vote-controls">${controls}</div>`;
  els.relayReviewContent.querySelectorAll('canvas[data-review-step]').forEach(canvas => {
    const index = Number(canvas.dataset.reviewStep);
    const step = chain.steps[index];
    if (step?.shapes) paint(canvas, step.shapes);
  });
}

function renderRelayResults() {
  const chains = state.relay?.chains || [];
  els.finalRanking.innerHTML = chains.map((chain, chainIndex) => `
    <details class="relay-chain-card" ${chainIndex === 0 ? 'open' : ''}>
      <summary>
        <strong>${esc(chain.ownerName)} 的接龙</strong>
        <span class="relay-chain-meta">原题：${esc(chain.answer)} · ${chain.steps.filter(Boolean).length} 棒</span>
      </summary>
      <div class="relay-route">传递顺序：${chain.route.map(player => esc(player.name)).join(' → ')}</div>
      ${chain.review ? reviewSummaryMarkup(chain.review) : ''}
      <ol class="relay-steps">
        ${chain.steps.map((step, stepIndex) => {
          if (!step) return `<li class="relay-step"><div class="relay-step-head">第 ${stepIndex + 1} 棒：未完成</div></li>`;
          const head = `<div class="relay-step-head"><span>第 ${step.position + 1} 棒 · ${step.kind === 'draw' ? '画图' : '猜词'} · ${esc(step.playerName)}</span></div>`;
          if (step.skipped) return `<li class="relay-step relay-step-skipped">${head}<div class="muted">留空${step.skipReason ? `：${esc(step.skipReason)}` : ''}</div></li>`;
          if (step.kind === 'guess') return `<li class="relay-step">${head}<div class="relay-step-text">${esc(step.text)}</div></li>`;
          return `<li class="relay-step">${head}<canvas class="relay-step-canvas" width="280" height="182" data-relay-chain="${chainIndex}" data-relay-step="${stepIndex}"></canvas></li>`;
        }).join('')}
      </ol>
    </details>
  `).join('');
  els.finalRanking.querySelectorAll('canvas[data-relay-chain]').forEach(canvas => {
    const chainIndex = Number(canvas.dataset.relayChain);
    const stepIndex = Number(canvas.dataset.relayStep);
    const step = state.relay.chains[chainIndex]?.steps[stepIndex];
    if (step?.shapes) paint(canvas, step.shapes);
  });
}

function renderLobbyAndFinished() {
  const phase = state.room.phase;
  const isHost = state.you.isHost;
  const connectedCount = state.players.filter(player => player.connected).length;
  const relayFinished = phase === 'finished' && Boolean(state.relay?.chains);
  const relayReviewActive = phase === 'relay-reveal' || phase === 'relay-review' || (phase === 'banter' && Boolean(state.relay?.review));
  const showLobby = phase === 'lobby' || phase === 'finished';
  els.lobbyPanel.hidden = !showLobby;
  els.finishedPanel.hidden = phase !== 'finished';
  els.canvasWrap.hidden = relayFinished || relayReviewActive;
  els.hostControls.hidden = !(isHost && ['drawing', 'preparing', 'banter', 'relay-word', 'relay', 'relay-reveal', 'relay-review'].includes(phase));
  els.readyControls.hidden = !(phase === 'preparing' && state.turn?.drawerId === state.you.id);
  const reviewStage = state.relay?.review?.stage;
  els.skipButton.textContent = phase === 'banter'
    ? '结束斗嘴'
    : phase === 'relay-word'
      ? '随机补全并开始'
      : phase === 'relay'
        ? '跳过未交卷'
        : phase === 'relay-reveal'
          ? '跳过展示'
          : phase === 'relay-review'
            ? reviewStage === 'result' ? '下一条链' : '跳过投票'
            : '跳过本轮';

  if (showLobby) {
    els.lobbyTitle.textContent = phase === 'finished' ? '准备下一局' : '房间大厅';
    if (phase === 'finished') {
      els.lobbyHint.textContent = isHost
        ? '可以调整玩法和设置，然后开始下一局。'
        : '等待房主开始下一局。';
    } else if (isHost) {
      els.lobbyHint.textContent = connectedCount < 2
        ? '至少需要 2 名玩家才能开始，邀请朋友或让本地 MCP Agent 加入。'
        : state.room.settings.mode === 'relay'
          ? state.room.settings.relaySource === 'custom'
            ? `传画接龙：${connectedCount} 人，共 ${connectedCount} 棒。先收集每人一个起始词，想词不计入棒次。`
            : `传画接龙：${connectedCount} 人，共 ${connectedCount} 棒；起始词从题库随机抽取。`
          : '设置由房主调整；准备好后点击开始游戏。';
    } else {
      els.lobbyHint.textContent = '等待房主开始游戏。';
    }
    els.startButton.textContent = phase === 'finished' ? '再来一局' : '开始游戏';
    const canStart = isHost && connectedCount >= 2;
    els.startButton.disabled = !canStart;
    els.startButton.title = !isHost ? '只有房主可以开始游戏' : (connectedCount < 2 ? '至少需要 2 名玩家' : '');
  }

  if (phase === 'finished') {
    if (state.relay?.chains) {
      els.finishedTitle.textContent = '传画接龙结果';
      renderRelayResults();
    } else {
      els.finishedTitle.textContent = '本局最终排名';
      const ranking = [...state.players].sort((a, b) => b.score - a.score);
      els.finalRanking.innerHTML = ranking.map((player, index) =>
        `<div class="rank-row"><span class="rank">#${index + 1}</span><span class="rank-name">${esc(player.name)}${player.kind === 'agent' ? ' <span class="badge agent">Agent</span>' : ''}</span><span class="rank-score">${player.score} 分</span></div>`
      ).join('');
    }
  }
  renderRelayReviewPanel();
}

function renderDrawTools() {
  const drawing = canDraw();
  els.drawTools.hidden = !drawing;
  els.board.classList.toggle('can-draw', drawing);
  const relay = isRelayMode();
  const task = state.relay?.myTask;
  els.relayDrawSubmitButton.hidden = !(relay && state.room.phase === 'relay' && task?.kind === 'draw' && task.status === 'waiting');
  els.drawToolHint.textContent = relay
    ? '画好后点击“画好了，交卷”；画作不会实时公开，只传给下一棒猜词者'
    : '你正在作画，画面会实时同步给其他玩家';
  if (!drawing && pointer) {
    pointer = null;
    currentShape = null;
  }
}

function renderCanvasOverlay() {
  const phase = state.room.phase;
  const relay = isRelayMode();
  if (phase === 'lobby') {
    els.canvasOverlay.hidden = false;
    els.canvasOverlay.textContent = state.you.isHost && state.players.filter(p => p.connected).length < 2
      ? '把房间链接发给朋友，或让本地 Agent 加入后开始'
      : '等待房主开始游戏';
  } else if (phase === 'preparing') {
    els.canvasOverlay.hidden = false;
    els.canvasOverlay.textContent = state.turn?.drawerId === state.you.id
      ? '准备好后点击上方“准备好了，开始作画”'
      : `等待 ${state.turn?.drawerName || '画手'} 准备作画…`;
  } else if (phase === 'relay-word') {
    els.canvasOverlay.hidden = false;
    els.canvasOverlay.textContent = '先想一个起始词，提交后自动开始接龙';
  } else if (phase === 'relay' && relay) {
    const task = state.relay?.myTask;
    if (!task) {
      els.canvasOverlay.hidden = false;
      els.canvasOverlay.textContent = '本棒没有你的任务，等待下一棒…';
    } else if (task.kind === 'draw' && task.status === 'submitted') {
      els.canvasOverlay.hidden = false;
      els.canvasOverlay.textContent = '已交卷，等待其他人…';
    } else if (task.kind === 'draw' && task.status === 'skipped') {
      els.canvasOverlay.hidden = false;
      els.canvasOverlay.textContent = '这一棒留空，等待下一棒…';
    } else if (task.kind === 'guess' && task.status === 'skipped') {
      els.canvasOverlay.hidden = false;
      els.canvasOverlay.textContent = '这一棒留空，等待下一棒…';
    } else {
      els.canvasOverlay.hidden = true;
    }
  } else {
    els.canvasOverlay.hidden = true;
  }
}

function renderBanterControls(solved) {
  const phase = state.room.phase;
  els.wordForm.hidden = true;
  els.guessForm.hidden = true;
  els.banterForm.hidden = false;
  const youId = state.you.id;
  const previousTarget = els.banterTarget.value;
  const targets = state.players.filter(player => player.id !== youId);
  els.banterTarget.innerHTML = targets.map(player =>
    `<option value="${esc(player.id)}">${esc(player.name)}${player.kind === 'agent' ? ' (Agent)' : ''}${player.isHost ? ' · 房主' : ''}</option>`
  ).join('');
  if (targets.some(player => player.id === previousTarget)) els.banterTarget.value = previousTarget;
  else if (targets[0]) els.banterTarget.value = targets[0].id;
  const sent = state.banter?.counts?.[youId] ?? 0;
  const maxMessages = state.banter?.maxMessages ?? 3;
  const done = (state.banter?.done || []).includes(youId);
  const canSend = targets.length > 0 && !done && sent < maxMessages;
  els.banterTarget.disabled = !canSend;
  els.banterInput.disabled = !canSend;
  els.banterButton.disabled = !canSend;
  els.banterSkipRow.hidden = !(phase === 'banter' && !done);
  if (phase === 'banter' && !done) els.banterSkipButton.disabled = false;
  els.banterInput.placeholder = done
    ? '你已结束本轮斗嘴'
    : sent >= maxMessages
      ? `你已发满 ${maxMessages} 条`
      : solved
        ? '提前阴阳怪气一下（公开，不要直接说答案）'
        : '阴阳怪气一下（公开）';
  els.guessHint.textContent = solved
    ? `你已猜中（第 ${state.you.correctRank ?? '?'} 名，预计 +${state.you.correctPoints ?? 0} 分），答案本轮结束后公开；可提前嘲讽，已发 ${sent}/${maxMessages} 条。`
    : done
      ? `你已结束本轮斗嘴（已发 ${sent}/${maxMessages} 条），等待其他玩家完成或超时。`
      : `斗嘴模式：所有消息公开，你已发 ${sent}/${maxMessages} 条。不想参与可点“不参与了，跳过”；房主可结束斗嘴。`;
  els.guessInput.placeholder = solved ? '你已猜中，等待本轮结束…' : '斗嘴模式进行中…';
}

function renderGuessUI() {
  const phase = state.room.phase;

  if (isRelayMode() && phase === 'relay-reveal') {
    els.wordForm.hidden = true;
    els.guessForm.hidden = true;
    els.banterForm.hidden = true;
    els.wordInput.disabled = true;
    els.guessInput.disabled = true;
    els.guessButton.disabled = true;
    els.guessHint.textContent = '正在逐棒揭晓当前接龙链，展示阶段无需操作；房主可暂停、下一步或跳过展示。';
    return;
  }

  if (isRelayMode() && phase === 'relay-review') {
    els.wordForm.hidden = true;
    els.guessForm.hidden = true;
    els.banterForm.hidden = true;
    els.wordInput.disabled = true;
    els.guessInput.disabled = true;
    els.guessButton.disabled = true;
    els.guessHint.textContent = state.relay?.review?.stage === 'result'
      ? '评议结果已出，等待进入斗嘴或下一条链…'
      : '查看上方评议面板，投票决定这条链的结果。';
    return;
  }

  if (isRelayMode() && phase === 'banter' && state.relay?.review) {
    renderBanterControls(false);
    return;
  }

  if (isRelayMode()) {
    els.banterForm.hidden = true;
    els.wordForm.hidden = true;
    els.guessForm.hidden = true;
    els.guessButton.textContent = '猜';

    if (phase === 'relay-word') {
      const wordPhase = state.relay?.wordPhase;
      const submitted = Boolean(wordPhase?.youSubmitted);
      els.wordForm.hidden = false;
      els.wordInput.disabled = submitted;
      els.wordButton.disabled = submitted;
      els.wordInput.placeholder = submitted ? '已提交，等待其他人…' : '想一个有画面感的起始词（2–16 字）';
      els.guessHint.textContent = submitted
        ? `你已提交「${wordPhase.yourWord || ''}」，等待其他玩家（${wordPhase.submittedCount}/${wordPhase.total}）。全部提交后自动开始第 1 棒。`
        : '传画接龙：每人想一个起始词（不计入棒次）。发散思维，避免太普通或太抽象；全部提交后自动开始第 1 棒。';
      return;
    }

    if (phase === 'relay') {
      const task = state.relay?.myTask;
      if (task?.kind === 'guess') {
        const waiting = task.status === 'waiting';
        els.guessForm.hidden = false;
        els.guessInput.disabled = !waiting;
        els.guessButton.disabled = !waiting;
        els.guessButton.textContent = '交卷';
        els.guessInput.placeholder = waiting ? '看图猜一个词，传给下一位画手…' : '已交卷，等待其他人…';
        els.guessHint.textContent = waiting
          ? '只看上一棒传来的画猜一个词/短语；不判对错，会原样传给下一位画手。'
          : task.status === 'submitted'
            ? '这一棒已交卷，等待其他人…'
            : '这一棒留空，等待下一棒…';
      } else {
        els.guessInput.disabled = true;
        els.guessButton.disabled = true;
        const word = task.input?.text;
        els.guessHint.textContent = !task
          ? '本棒没有你的任务，等待下一棒…'
          : task.status === 'waiting'
            ? `你的题目是「${word || ''}」。在画布上作画，完成后点击画布下方的“画好了，交卷”；画作不会实时公开，会传给下一棒猜词者。`
            : task.status === 'submitted'
              ? '你已交卷，等待其他人…'
              : `这一棒留空${task.skipReason ? `：${task.skipReason}` : ''}`;
      }
      return;
    }

    els.wordInput.disabled = true;
    els.guessInput.disabled = true;
    els.guessButton.disabled = true;
    els.guessInput.placeholder = phase === 'finished' ? '接龙已结束' : '等待房主开始游戏';
    els.guessHint.textContent = phase === 'finished'
      ? '接龙已结束，可以查看各条链的结果；等待房主再来一局。'
      : '传画接龙：至少 2 名玩家后由房主开始。';
    return;
  }

  els.wordForm.hidden = true;
  els.guessButton.textContent = '猜';
  const isDrawer = phase === 'drawing' && state.turn?.drawerId === state.you.id;
  const solved = phase === 'drawing' && Boolean(state.you.solved);
  const showBanter = phase === 'banter' || solved;
  const canGuess = phase === 'drawing' && !isDrawer && !solved;
  els.guessForm.hidden = showBanter;
  els.banterForm.hidden = !showBanter;
  els.guessInput.disabled = !canGuess;
  els.guessButton.disabled = !canGuess;

  if (showBanter) {
    renderBanterControls(solved);
    return;
  }

  if (phase === 'preparing') {
    els.guessInput.placeholder = '等待画手准备…';
    els.guessHint.textContent = state.turn?.drawerId === state.you.id
      ? '准备好后点击上方按钮，计时和发词才会开始。'
      : `等待 ${state.turn?.drawerName || '画手'} 准备作画，计时尚未开始。`;
  } else if (phase === 'drawing') {
    els.guessInput.placeholder = isDrawer ? '你是画手，不能猜词' : '输入你的猜测…';
    els.guessHint.textContent = isDrawer ? '你是本轮画手，其他玩家正在猜你的画。' : '看画猜词，猜中立即结束本轮并获得分数。';
  } else if (phase === 'reveal') {
    els.guessInput.placeholder = '本轮已结束';
    els.guessHint.textContent = '等待下一轮开始…';
  } else if (phase === 'lobby') {
    els.guessInput.placeholder = '游戏开始后在这里猜词';
    els.guessHint.textContent = '至少 2 名玩家后由房主开始游戏。';
  } else {
    els.guessInput.placeholder = '本局已结束';
    els.guessHint.textContent = '等待房主开始下一局。';
  }
}

function renderCanvas() {
  paint(els.board, [...localShapes, ...(currentShape ? [currentShape] : [])]);
}

function updateTimer() {
  const timer = $('timerText');
  const revealLabel = $('revealCountdown');
  const deadline = state?.room?.deadline;
  const remaining = deadline == null
    ? null
    : Math.max(0, Math.ceil((deadline - (Date.now() + clockOffset)) / 1000));
  if (timer) timer.textContent = remaining == null ? '' : `⏱ ${remaining}s`;
  if (revealLabel) {
    revealLabel.textContent = remaining == null
      ? (state?.room?.phase === 'relay-reveal' ? '已暂停，等待房主点“继续”或“下一步”' : '')
      : `${remaining} 秒后自动揭晓下一步（房主可暂停或点下一步）`;
  }
}

function canvasPoint(event) {
  const rect = els.board.getBoundingClientRect();
  let x = ((event.clientX - rect.left) / rect.width) * W;
  let y = ((event.clientY - rect.top) / rect.height) * H;
  x = Math.max(0, Math.min(W, x));
  y = Math.max(0, Math.min(H, y));
  return [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
}

function scheduleDrawingSend() {
  if (isRelayMode()) return;
  const now = performance.now();
  const wait = Math.max(0, 70 - (now - lastSentAt));
  if (wait <= 0) {
    sendDrawingNow();
  } else if (!sendTimer) {
    sendTimer = setTimeout(() => {
      sendTimer = null;
      sendDrawingNow();
    }, wait);
  }
}

function sendDrawingNow() {
  if (sendTimer) {
    clearTimeout(sendTimer);
    sendTimer = null;
  }
  if (isRelayMode()) return;
  if (!canDraw()) return;
  const shapes = localShapes.slice();
  if (currentShape && currentShape.points.length >= 2) shapes.push(currentShape);
  if (shapes.length > 450) shapes.length = 450;
  lastSentAt = performance.now();
  send({type: 'submit_drawing', shapes});
}

function finishStroke(event) {
  if (!pointer) return;
  if (event && pointer.pointerId !== event.pointerId) return;
  const shape = currentShape;
  pointer = null;
  currentShape = null;
  if (shape) {
    if (shape.points.length < 2) {
      const [x, y] = shape.points[0];
      shape.points.push([Math.min(W, x + 1), y]);
    }
    if (localShapes.length < 450) localShapes.push(shape);
  }
  renderCanvas();
  sendDrawingNow();
}

function bindPointerEvents() {
  els.board.addEventListener('pointerdown', event => {
    if (!canDraw()) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (localShapes.length >= 450) {
      showToast('画布最多 450 个图形，请先撤销或清空一些。');
      return;
    }
    event.preventDefault();
    const [x, y] = canvasPoint(event);
    pointer = {pointerId: event.pointerId};
    currentShape = {
      type: 'line',
      points: [[x, y]],
      color: els.colorInput.value,
      width: Math.max(1, Math.min(45, Number(els.widthInput.value) || 6))
    };
    try {
      els.board.setPointerCapture(event.pointerId);
    } catch {
      // ignore
    }
    renderCanvas();
  });

  els.board.addEventListener('pointermove', event => {
    if (!pointer || pointer.pointerId !== event.pointerId || !currentShape) return;
    event.preventDefault();
    const [x, y] = canvasPoint(event);
    const points = currentShape.points;
    const [lastX, lastY] = points[points.length - 1];
    if (Math.hypot(x - lastX, y - lastY) < 1.2) return;
    if (points.length >= 1800) return;
    points.push([x, y]);
    renderCanvas();
    scheduleDrawingSend();
  });

  els.board.addEventListener('pointerup', finishStroke);
  els.board.addEventListener('pointercancel', finishStroke);
}

function resetRoomUi() {
  els.banner.innerHTML = '';
  els.playersList.innerHTML = '';
  els.messages.innerHTML = '';
  els.finalRanking.innerHTML = '';
  els.drawTools.hidden = true;
  els.relayDrawSubmitButton.hidden = true;
  els.relayReviewPanel.hidden = true;
  els.relayReviewContent.innerHTML = '';
  els.lobbyPanel.hidden = true;
  els.finishedPanel.hidden = true;
  els.readyControls.hidden = true;
  els.hostControls.hidden = true;
  els.canvasWrap.hidden = false;
  els.canvasOverlay.hidden = true;
  els.board.classList.remove('can-draw');
  els.wordForm.hidden = true;
  els.wordInput.value = '';
  els.wordInput.disabled = true;
  els.wordButton.disabled = true;
  els.guessInput.value = '';
  els.guessInput.disabled = true;
  els.guessButton.disabled = true;
  els.banterForm.hidden = true;
  els.banterSkipRow.hidden = true;
  els.banterSkipButton.disabled = false;
  els.banterInput.value = '';
  els.banterInput.disabled = true;
  els.banterButton.disabled = true;
  els.toast.hidden = true;
}

async function loadConfig() {
  try {
    const response = await fetch('/api/config', {cache: 'no-store'});
    if (!response.ok) return;
    const config = await response.json();
    if (Array.isArray(config.categories) && config.categories.length) {
      appConfig = config;
      initSettingsControls();
      populateCategories();
      if (state) renderSettingsUI();
    }
  } catch {
    // Keep fallback categories.
  }
}

function bindEvents() {
  els.joinForm.addEventListener('submit', event => {
    event.preventDefault();
    const name = els.nameInput.value.trim();
    if (!name) {
      els.joinError.textContent = '请先填写昵称。';
      return;
    }
    const code = els.roomInput.value.trim().toUpperCase();
    playerName = name;
    let useToken = null;
    if (code) {
      const saved = readSession(code);
      if (saved && saved.name === name) useToken = saved.token;
    }
    connectJoin({code, name, token: useToken});
  });

  els.createButton.addEventListener('click', () => {
    const name = els.nameInput.value.trim();
    if (!name) {
      els.joinError.textContent = '请先填写昵称。';
      return;
    }
    playerName = name;
    els.roomInput.value = '';
    connectJoin({code: '', name, token: null});
  });

  els.leaveButton.addEventListener('click', () => {
    if (!confirm('确定离开房间？')) return;
    manualClose = true;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    reconnecting = false;
    joined = false;
    clearSocketSilently();
    if (roomCode) clearSession(roomCode, playerName);
    token = null;
    state = null;
    roomCode = '';
    playerName = '';
    activeTurnKey = null;
    activeRelayKey = null;
    lastInputTurnKey = null;
    localShapes = [];
    currentShape = null;
    pointer = null;
    try {
      history.replaceState(null, '', location.pathname);
    } catch {
      // ignore
    }
    resetRoomUi();
    els.roomView.hidden = true;
    els.joinView.hidden = false;
    els.connectionStatus.textContent = '未连接';
    els.connectionStatus.className = 'status';
    els.roomInput.value = '';
    els.joinError.textContent = '';
    setJoinBusy(false);
  });

  els.copyLinkButton.addEventListener('click', async () => {
    if (!roomCode) return;
    const url = `${location.origin}${location.pathname}?room=${encodeURIComponent(roomCode)}`;
    try {
      await navigator.clipboard.writeText(url);
      showToast('已复制邀请链接');
    } catch {
      showToast(url, 4000);
    }
  });

  els.startButton.addEventListener('click', () => {
    if (els.startButton.disabled) return;
    send({type: 'start_game'});
  });

  els.readyButton.addEventListener('click', () => {
    if (!state || state.room.phase !== 'preparing' || state.turn?.drawerId !== state.you.id) return;
    send({type: 'mark_ready'});
  });

  els.skipButton.addEventListener('click', () => {
    const phase = state?.room.phase;
    const reviewStage = state?.relay?.review?.stage;
    const message = phase === 'banter'
      ? '结束斗嘴，继续下一条链/下一题？'
      : phase === 'relay-word'
        ? '有玩家还没提交起始词，用题库随机词补全并开始接龙？'
        : phase === 'relay'
          ? '跳过未交卷的任务，直接进入下一棒？'
          : phase === 'relay-reveal'
            ? '跳过本条链剩余揭晓，直接进入评议投票？'
            : phase === 'relay-review'
              ? reviewStage === 'result'
                ? '进入下一条链/结束接龙评议？'
                : '跳过投票，未投票记为弃权并计票？'
              : '跳过本轮并公布答案？';
    if (!confirm(message)) return;
    send({type: 'host_skip'});
  });

  els.relayReviewPanel.addEventListener('click', event => {
    const revealButton = event.target.closest('[data-reveal-action]');
    if (revealButton) {
      if (!state?.you?.isHost || state.room.phase !== 'relay-reveal') return;
      const action = revealButton.dataset.revealAction;
      if (action === 'next') {
        send({type: 'host_reveal_next'});
      } else if (action === 'pause') {
        send({type: 'host_reveal_pause'});
      } else if (action === 'skip') {
        if (confirm('跳过本条链剩余揭晓，直接进入评议投票？')) send({type: 'host_skip'});
      }
      return;
    }
    const button = event.target.closest('[data-relay-vote]');
    if (!button || !state?.relay?.review?.vote) return;
    const mode = button.dataset.relayVote;
    if (mode === 'abstain') {
      button.disabled = true;
      send({type: 'submit_relay_vote', abstain: true});
    } else if (mode === 'pass') {
      button.disabled = true;
      send({type: 'submit_relay_vote', kind: 'pass', pass: button.dataset.pass === 'true'});
    } else if (mode === 'culprit') {
      button.disabled = true;
      send({type: 'submit_relay_vote', kind: 'culprit', targetId: button.dataset.targetId});
    }
  });

  els.wordForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!state || !isRelayMode() || state.room.phase !== 'relay-word') return;
    if (state.relay?.wordPhase?.youSubmitted) return;
    const word = els.wordInput.value.trim();
    if (!word) return;
    if (send({type: 'submit_word', word})) els.wordInput.value = '';
  });

  els.relayDrawSubmitButton.addEventListener('click', () => {
    if (!state || !isRelayMode() || state.room.phase !== 'relay') return;
    const task = state.relay?.myTask;
    if (!task || task.kind !== 'draw' || task.status !== 'waiting') return;
    const shapes = localShapes.slice();
    if (currentShape && currentShape.points.length >= 2) shapes.push(currentShape);
    if (!shapes.length) {
      showToast('先在画布上画几笔再交卷。');
      return;
    }
    send({type: 'submit_drawing', shapes});
  });

  els.banterForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!state) return;
    const canBanter = state.room.phase === 'banter' ||
      (state.room.phase === 'drawing' && Boolean(state.you?.solved));
    if (!canBanter) return;
    const targetId = els.banterTarget.value;
    const text = els.banterInput.value.trim();
    if (!targetId || !text) return;
    if (send({type: 'send_banter', targetId, text})) els.banterInput.value = '';
  });
  els.banterSkipButton.addEventListener('click', () => {
    if (!state || state.room.phase !== 'banter') return;
    els.banterSkipButton.disabled = true;
    send({type: 'finish_banter'});
  });

  els.banterInput.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      els.banterForm.requestSubmit();
    }
  });

  els.guessForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!state || !joined) return;
    const relayGuess = isRelayMode() &&
      state.room.phase === 'relay' &&
      state.relay?.myTask?.kind === 'guess' &&
      state.relay.myTask.status === 'waiting';
    const classicGuess = !isRelayMode() &&
      state.room.phase === 'drawing' &&
      state.turn?.drawerId !== state.you.id;
    if (!relayGuess && !classicGuess) return;
    const text = els.guessInput.value.trim();
    if (!text) return;
    if (send({type: 'submit_guess', text})) els.guessInput.value = '';
  });

  els.undoButton.addEventListener('click', () => {
    if (!canDraw()) return;
    if (currentShape) {
      pointer = null;
      currentShape = null;
    }
    if (!localShapes.length) return;
    localShapes.pop();
    renderCanvas();
    sendDrawingNow();
  });

  els.clearButton.addEventListener('click', () => {
    if (!canDraw()) return;
    localShapes = [];
    currentShape = null;
    pointer = null;
    renderCanvas();
    sendDrawingNow();
  });

  els.widthInput.addEventListener('input', () => {
    els.widthLabel.textContent = els.widthInput.value;
  });

  bindPointerEvents();
}

function boot() {
  bindEvents();
  initSettingsControls();
  els.guessInput.disabled = true;
  els.guessButton.disabled = true;
  loadConfig();

  const params = new URLSearchParams(location.search);
  const urlRoom = (params.get('room') || '').trim().toUpperCase();
  if (urlRoom) {
    els.roomInput.value = urlRoom;
    const saved = readSession(urlRoom);
    if (saved && saved.token && saved.name) {
      els.nameInput.value = saved.name;
      playerName = saved.name;
      roomCode = urlRoom;
      connectJoin({code: urlRoom, name: saved.name, token: saved.token, isReconnect: true});
    }
  }
  setInterval(updateTimer, 250);
}

boot();
