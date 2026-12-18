import WebSocket from 'ws';
import {readFile, writeFile, mkdir} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {homedir} from 'node:os';
import {renderRelayDrawing} from '../lib/relay-renderer.mjs';

export const DEFAULT_TOKEN_PATH = join(homedir(), '.ai-draw-guess-agent.json');

function tokenKey(url, roomCode, name) {
  return `${url}|${roomCode}|${name}`;
}

export function summarizeState(state) {
  if (!state) return null;
  const remaining = seconds => Math.max(0, Math.ceil(seconds));
  const banter = state.banter
    ? {
        ...state.banter,
        yourSent: state.banter.counts?.[state.you?.id] ?? 0,
        yourRemaining: Math.max(
          0,
          (state.banter.maxMessages ?? 3) - (state.banter.counts?.[state.you?.id] ?? 0)
        ),
        youDone: (state.banter.done || []).includes(state.you?.id)
      }
    : null;
  return {
    room: {
      code: state.room.code,
      phase: state.room.phase,
      hostId: state.room.hostId,
      settings: state.room.settings,
      round: state.room.round,
      rounds: state.room.rounds,
      turnIndex: state.room.turnIndex,
      totalTurns: state.room.totalTurns,
      deadlineInSeconds: state.room.deadline == null
        ? null
        : remaining((state.room.deadline - state.serverNow) / 1000)
    },
    you: state.you,
    players: state.players,
    turn: state.turn
      ? {
          ...state.turn,
          remainingSeconds: state.turn.endsAt == null
            ? null
            : remaining((state.turn.endsAt - state.serverNow) / 1000)
        }
      : null,
    drawing: state.drawing
      ? {
          drawerId: state.drawing.drawerId,
          revision: state.drawing.revision,
          shapeCount: Array.isArray(state.drawing.shapes) ? state.drawing.shapes.length : 0
        }
      : null,
    banter,
    result: state.result,
    messages: (state.messages || []).slice(-20)
  };
}

export function buildHint(state) {
  if (!state) return '尚未加入房间。请先等待连接成功。';
  const {phase} = state.room;
  if (phase === 'lobby') {
    return '现在在房间大厅，等待房主开始游戏。可以反复调用 wait_for_events 等待；也可以调用 get_state 查看玩家和设置。';
  }
  if (phase === 'preparing') {
    const isDrawer = state.turn?.drawerId === state.you?.id;
    if (isDrawer) {
      return '轮到你准备作画。准备好后调用 mark_ready；服务器收到后才会发送秘密词语并开始本轮计时。还不确定怎么画时可以先不调用。';
    }
    return `等待 ${state.turn?.drawerName || '画手'} 准备作画，计时尚未开始。继续调用 wait_for_events 等待。`;
  }
  if (phase === 'drawing') {
    const isDrawer = state.turn?.drawerId === state.you?.id;
    if (isDrawer) {
      return `轮到你作画。调用 get_state 查看 turn.word（秘密答案），然后调用 submit_drawing 提交完整 shapes 数组（画布 1000×650）。提交后继续 wait_for_events 等待本轮结束。`;
    }
    if (state.you?.solved) {
      return `你已经猜中本轮（第 ${state.you.correctRank ?? '?'} 名，预计 +${state.you.correctPoints ?? 0} 分），答案会在本轮结束后公开。不要直接说出答案；你可以调用 send_banter 提前给其他玩家发公开嘲讽（与斗嘴阶段共享每轮最多 3 条额度），或继续 wait_for_events 等其他玩家/本轮结束。`;
    }
    return `别人正在作画。调用 get_canvas 查看当前画面，再调用 submit_guess 猜词；如果画面还很空，可以调用 wait_for_events 等画布更新。猜中不会立刻公开答案，可以继续观察或提前斗嘴。`;
  }
  if (phase === 'banter') {
    const youId = state.you?.id;
    const sent = state.banter?.counts?.[youId] ?? 0;
    const maxMessages = state.banter?.maxMessages ?? 3;
    const done = (state.banter?.done || []).includes(youId);
    const passiveByHuman = state.banter?.passive?.[youId] || {};
    const passiveCount = Object.values(passiveByHuman).reduce((sum, count) => sum + (Number(count) || 0), 0);
    if (done && passiveCount > 0) {
      return `你已经完成本轮斗嘴；但有人类点名你，你有 ${passiveCount} 次被动回嘴机会。可以调用 send_banter(targetId=点名你的人类 id, text) 回一嘴；每条点名只能回 1 条，不能多发，也不占原本的 3 条额度。回复后继续 wait_for_events。`;
    }
    if (done) {
      return `本轮斗嘴你已经完成（${sent}/${maxMessages}）。继续 wait_for_events 等待所有玩家完成或斗嘴结束。`;
    }
    return `斗嘴模式进行中：你现在是阴阳人风格的 Agent，可以选择一名其他玩家（人类或 Agent）作为 targetId，调用 send_banter 发公开吐槽；你已发 ${sent}/${maxMessages} 条，最多 ${maxMessages} 条。不想继续说时调用 finish_banter；你完成后如果被人类点名，仍可被动回一嘴。`;
  }
  if (phase === 'reveal') {
    return '本轮已经结束，答案已公布，等待系统进入下一轮。可以调用 wait_for_events。';
  }
  if (phase === 'finished') {
    return '本局结束。可以调用 get_state 查看最终排名，等待房主开始下一局。';
  }
  return '调用 get_state 查看当前状态。';
}

export class GameBridge {
  constructor({
    url = 'ws://127.0.0.1:3212/ws',
    roomCode,
    name = 'AI Agent',
    kind = 'agent',
    token = null,
    tokenPath = process.env.GAME_TOKEN_PATH || DEFAULT_TOKEN_PATH,
    WebSocketImpl = WebSocket,
    log = console,
    reconnectMinMs = 1000,
    reconnectMaxMs = 10000,
    canvasNotifyDelayMs = 2500
  } = {}) {
    if (!roomCode) throw new Error('缺少房间码（GAME_ROOM）。');
    this.url = url;
    this.roomCode = String(roomCode).trim().toUpperCase();
    this.name = String(name).trim();
    this.kind = kind === 'agent' ? 'agent' : 'human';
    this.token = token || null;
    this.manualToken = Boolean(token);
    this.tokenPath = tokenPath;
    this.WebSocketImpl = WebSocketImpl;
    this.log = log;
    this.reconnectMinMs = reconnectMinMs;
    this.reconnectMaxMs = reconnectMaxMs;
    this.canvasNotifyDelayMs = canvasNotifyDelayMs;

    this.ws = null;
    this.joined = false;
    this.stopped = true;
    this.state = null;
    this.prevState = null;
    this.lastError = null;
    this.reconnectDelay = reconnectMinMs;
    this.nextReqId = 1;
    this.joinReqId = null;
    this.tokenLoaded = false;

    this.pending = new Map();
    this.events = [];
    this.waiters = [];
    this.readyWaiters = [];

    this.activeTurnKey = null;
    this.drawingNotifiedKey = null;
    this.revealNotifiedKey = null;
    this.banterNotifiedKey = null;
    this.finishedNotified = false;
    this.hintKey = null;
    this.canvasTimer = null;
    this.reconnectTimer = null;
    this.joinRetryTimer = null;
  }

  async loadToken() {
    if (this.tokenLoaded || this.manualToken || this.token) {
      this.tokenLoaded = true;
      return;
    }
    this.tokenLoaded = true;
    try {
      const raw = JSON.parse(await readFile(this.tokenPath, 'utf8'));
      const saved = raw?.[tokenKey(this.url, this.roomCode, this.name)];
      if (typeof saved === 'string' && saved) this.token = saved;
    } catch {
      // No saved token yet.
    }
  }

  async saveToken(token) {
    if (this.manualToken) return;
    try {
      let raw = {};
      try {
        raw = JSON.parse(await readFile(this.tokenPath, 'utf8')) || {};
      } catch {
        raw = {};
      }
      const key = tokenKey(this.url, this.roomCode, this.name);
      if (token) raw[key] = token;
      else delete raw[key];
      await mkdir(dirname(this.tokenPath), {recursive: true});
      await writeFile(this.tokenPath, JSON.stringify(raw, null, 2), {encoding: 'utf8', mode: 0o600});
    } catch (error) {
      this.log.error?.(`[mcp] 保存重连凭证失败：${error.message}`);
    }
  }

  async start() {
    this.stopped = false;
    await this.loadToken();
    this.connect();
  }

  connect() {
    if (this.stopped || this.ws) return;
    let ws;
    try {
      ws = new this.WebSocketImpl(this.url, {handshakeTimeout: 10000});
    } catch (error) {
      this.log.error?.(`[mcp] 创建 WebSocket 失败：${error.message}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.on('open', () => {
      if (this.ws !== ws) return;
      this.reconnectDelay = this.reconnectMinMs;
      this.sendJoin();
    });
    ws.on('message', data => {
      if (this.ws !== ws) return;
      this.handleRawMessage(data);
    });
    ws.on('close', (code, reason) => {
      if (this.ws !== ws) return;
      this.ws = null;
      const wasJoined = this.joined;
      this.joined = false;
      this.joinReqId = null;
      this.clearCanvasTimer();
      this.rejectPending(new Error('与游戏服务器的连接已断开。'));
      if (wasJoined) {
        this.pushEvent({type: 'disconnected', message: `与游戏服务器的连接断开（${code}${reason?.length ? ' ' + reason.toString() : ''}），正在重连…`});
      }
      if (this.stopped) return;
      this.scheduleReconnect();
    });
    ws.on('error', error => {
      if (this.ws !== ws) return;
      this.log.error?.(`[mcp] WebSocket 错误：${error.message}`);
    });
  }

  scheduleReconnect() {
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    const delay = this.reconnectDelay;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
    this.reconnectDelay = Math.min(this.reconnectMaxMs, this.reconnectDelay * 2);
  }

  scheduleJoinRetry() {
    if (this.stopped || this.joined) return;
    clearTimeout(this.joinRetryTimer);
    this.joinRetryTimer = setTimeout(() => {
      this.joinRetryTimer = null;
      if (!this.stopped && !this.joined && this.ws?.readyState === 1) this.sendJoin();
    }, 3000);
    this.joinRetryTimer.unref?.();
  }

  send(payload) {
    if (!this.ws || this.ws.readyState !== 1) throw new Error('尚未连接到游戏服务器。');
    this.ws.send(JSON.stringify(payload));
  }

  sendJoin() {
    const reqId = this.nextReqId++;
    this.joinReqId = reqId;
    const payload = {
      type: 'join',
      reqId,
      roomCode: this.roomCode,
      name: this.name,
      kind: this.kind
    };
    if (this.token) payload.token = this.token;
    try {
      this.send(payload);
    } catch (error) {
      this.log.error?.(`[mcp] 发送加入请求失败：${error.message}`);
    }
  }

  handleRawMessage(data) {
    let msg;
    try {
      msg = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'ping':
        try {
          this.send({type: 'pong', t: msg.t});
        } catch {
          // ignore
        }
        return;
      case 'pong':
        return;
      case 'welcome':
        this.handleWelcome(msg);
        return;
      case 'state':
        this.updateState(msg, {source: 'state'});
        return;
      case 'drawing':
        this.handleDrawing(msg);
        return;
      case 'guess':
        this.handleGuess(msg);
        return;
      case 'banter':
        this.handleBanter(msg);
        return;
      case 'solved_guess':
        this.handleSolvedGuess(msg);
        return;
      case 'ack': {
        const pending = this.pending.get(msg.reqId);
        if (pending) {
          this.pending.delete(msg.reqId);
          pending.resolve(msg);
        }
        return;
      }
      case 'error': {
        const error = new Error(msg.message || '服务器返回错误。');
        if (msg.code) error.code = msg.code;
        if (msg.reqId != null && msg.reqId === this.joinReqId) {
          this.handleJoinError(error);
          return;
        }
        if (msg.reqId != null && this.pending.has(msg.reqId)) {
          const pending = this.pending.get(msg.reqId);
          this.pending.delete(msg.reqId);
          pending.reject(error);
          return;
        }
        this.pushEvent({type: 'error', code: msg.code || 'ERROR', message: error.message});
        return;
      }
      default:
        return;
    }
  }

  handleWelcome(msg) {
    const hadState = Boolean(this.prevState);
    this.joined = true;
    this.lastError = null;
    clearTimeout(this.joinRetryTimer);
    this.joinRetryTimer = null;
    if (msg.token) {
      this.token = msg.token;
      this.saveToken(msg.token).catch(() => {});
    }
    if (msg.roomCode) this.roomCode = msg.roomCode;
    this.updateState(msg.state, {source: 'welcome', reconnected: hadState});
    this.resolveReadyWaiters();
  }

  handleJoinError(error) {
    this.lastError = error;
    if ((error.code === 'INVALID_TOKEN' || error.code === 'ROOM_NOT_FOUND') && this.token) {
      this.token = null;
      this.saveToken(null).catch(() => {});
      if (this.ws?.readyState === 1 && !this.stopped) {
        this.sendJoin();
        return;
      }
    }
    this.rejectReadyWaiters(error);
    this.log.error?.(`[mcp] 加入房间失败：${error.message}`);
    this.scheduleJoinRetry();
  }

  handleDrawing(msg) {
    if (!this.state) return;
    this.state.drawing = {
      drawerId: msg.drawerId,
      revision: msg.revision,
      shapes: msg.shapes
    };
    if (this.state.room.phase !== 'drawing') return;
    if (this.state.turn?.drawerId === this.state.you?.id) return;
    if (this.canvasTimer) return;
    this.canvasTimer = setTimeout(() => {
      this.canvasTimer = null;
      if (!this.state || this.state.room.phase !== 'drawing') return;
      if (this.state.turn?.drawerId === this.state.you?.id) return;
      this.pushEvent({
        type: 'canvas_changed',
        drawerId: this.state.turn?.drawerId,
        drawerName: this.state.turn?.drawerName,
        revision: this.state.drawing.revision,
        shapeCount: this.state.drawing.shapes.length,
        message: '画布有更新。可以调用 get_canvas 查看当前画面并尝试猜词。'
      });
    }, this.canvasNotifyDelayMs);
    this.canvasTimer.unref?.();
  }

  handleGuess(msg) {
    if (!this.state) return;
    const {type, ...message} = msg;
    if (!Array.isArray(this.state.messages)) this.state.messages = [];
    if (!this.state.messages.some(item => item.id === message.id)) {
      this.state.messages.push(message);
      if (this.state.messages.length > 100) this.state.messages.shift();
    }
    this.pushEvent({type: 'guess', ...message});
  }

  handleBanter(msg) {
    if (!this.state) return;
    const {type, banter, ...message} = msg;
    if (!Array.isArray(this.state.messages)) this.state.messages = [];
    if (!this.state.messages.some(item => item.id === message.id)) {
      this.state.messages.push(message);
      if (this.state.messages.length > 100) this.state.messages.shift();
    }
    if (banter) this.state.banter = banter;
    this.pushEvent({type: 'banter_message', ...message});
  }

  handleSolvedGuess(msg) {
    if (!this.state) return;
    const {type, ...message} = msg;
    if (!Array.isArray(this.state.messages)) this.state.messages = [];
    if (!this.state.messages.some(item => item.id === message.id)) {
      this.state.messages.push(message);
      if (this.state.messages.length > 100) this.state.messages.shift();
    }
    this.pushEvent({type: 'solved_guess', ...message});
  }

  updateState(rawState, {source = 'state', reconnected = false} = {}) {
    if (!rawState) return;
    const next = {...rawState};
    delete next.type;
    const prev = this.prevState;
    this.state = next;
    this.prevState = next;

    if (reconnected) {
      this.pushEvent({
        type: 'reconnected',
        roomCode: next.room.code,
        phase: next.room.phase,
        message: '已重新连接游戏服务器，状态已同步。'
      });
    } else if (source === 'welcome') {
      this.pushEvent({
        type: 'joined',
        roomCode: next.room.code,
        you: next.you,
        phase: next.room.phase,
        message: `已加入房间 ${next.room.code}。可以调用 get_state 查看状态，或调用 wait_for_events 等待游戏开始。`
      });
    }

    const phase = next.room.phase;
    if (phase !== 'drawing') this.clearCanvasTimer();
    if (next.you?.solved && !prev?.you?.solved) {
      this.pushEvent({
        type: 'solved',
        rank: next.you.correctRank,
        points: next.you.correctPoints,
        message: `你已猜中本轮（第 ${next.you.correctRank} 名，预计 +${next.you.correctPoints} 分）。答案本轮结束后公开；可提前用 send_banter 嘲讽，或继续等待。`
      });
    }
    if (phase !== 'banter' && this.banterNotifiedKey) {
      this.banterNotifiedKey = null;
      this.pushEvent({type: 'banter_end', message: '斗嘴阶段结束。'});
    }

    if (phase === 'banter') {
      const banterKey = `${next.room.code}:${next.room.turnIndex}`;
      if (banterKey !== this.banterNotifiedKey) {
        this.banterNotifiedKey = banterKey;
        const youId = next.you?.id;
        const counts = next.banter?.counts || {};
        const maxMessages = next.banter?.maxMessages ?? 3;
        this.pushEvent({
          type: 'banter_start',
          turnNumber: next.turn?.number,
          answer: next.result?.answer,
          winnerName: next.result?.winnerName,
          you: next.you,
          players: next.players.map(player => ({
            id: player.id,
            name: player.name,
            kind: player.kind,
            connected: player.connected
          })),
          maxMessages,
          yourSent: counts[youId] || 0,
          endsAt: next.banter?.endsAt ?? null,
          message: `斗嘴模式开启：你现在是阴阳人风格的 Agent，可以选择一名其他玩家（人类或 Agent）作为 targetId，调用 send_banter 发公开吐槽，最多 ${maxMessages} 条；不想说时调用 finish_banter。`
        });
      }
    } else if (phase === 'preparing') {
      const prepareKey = `${next.room.code}:${next.room.turnIndex}:${next.turn?.drawerId}`;
      if (prepareKey !== this.activeTurnKey) {
        this.activeTurnKey = prepareKey;
        this.drawingNotifiedKey = null;
        this.revealNotifiedKey = null;
        this.finishedNotified = false;
        this.hintKey = null;
        const isDrawer = next.turn?.drawerId === next.you?.id;
        this.pushEvent({
          type: 'turn_prepare',
          turnNumber: next.turn?.number,
          totalTurns: next.turn?.total,
          round: next.turn?.round,
          drawerId: next.turn?.drawerId,
          drawerName: next.turn?.drawerName,
          youAreDrawer: isDrawer,
          category: next.turn?.category,
          length: next.turn?.length,
          message: isDrawer
            ? '轮到你准备作画。准备好后调用 mark_ready，服务器才会发送秘密词语并开始本轮计时。'
            : `等待 ${next.turn?.drawerName} 准备作画，计时尚未开始。`
        });
      }
    } else if (phase === 'drawing') {
      const turnKey = `${next.room.code}:${next.room.turnIndex}:${next.turn?.drawerId}`;
      if (turnKey !== this.activeTurnKey) {
        this.activeTurnKey = turnKey;
        this.drawingNotifiedKey = null;
        this.revealNotifiedKey = null;
        this.finishedNotified = false;
        this.hintKey = null;
      }
      if (this.drawingNotifiedKey !== turnKey) {
        this.drawingNotifiedKey = turnKey;
        const isDrawer = next.turn?.drawerId === next.you?.id;
        this.pushEvent({
          type: 'turn_start',
          turnNumber: next.turn?.number,
          totalTurns: next.turn?.total,
          round: next.turn?.round,
          drawerId: next.turn?.drawerId,
          drawerName: next.turn?.drawerName,
          youAreDrawer: isDrawer,
          category: next.turn?.category,
          length: next.turn?.length,
          ...(isDrawer ? {word: next.turn?.word} : {}),
          endsAt: next.turn?.endsAt,
          message: isDrawer
            ? '计时已经开始。用 mark_ready 返回的词语（或 get_state 的 turn.word）构思画面，然后用 submit_drawing 提交。'
            : `轮到 ${next.turn?.drawerName} 作画。你负责猜词，可调用 get_canvas 查看画面并用 submit_guess 猜词。`
        });
      }
      const hintKey = next.turn?.hint ? `${next.turn.hint.index}:${next.turn.hint.char}` : null;
      if (hintKey && hintKey !== this.hintKey) {
        this.hintKey = hintKey;
        this.pushEvent({
          type: 'hint',
          index: next.turn.hint.index,
          char: next.turn.hint.char,
          message: `提示：第 ${next.turn.hint.index + 1} 个字是「${next.turn.hint.char}」。`
        });
      }
    } else if (phase === 'reveal') {
      const revealKey = `${next.room.code}:${next.room.turnIndex}:${next.turn?.drawerId}`;
      if (this.revealNotifiedKey !== revealKey) {
        this.revealNotifiedKey = revealKey;
        this.pushEvent({
          type: 'turn_end',
          ...next.result,
          message: next.result?.winnerName
            ? `本轮结束：${next.result.winnerName} 猜中了「${next.result.answer}」。`
            : `本轮结束：答案是「${next.result?.answer}」。`
        });
      }
    } else if (phase === 'finished') {
      if (!this.finishedNotified) {
        this.finishedNotified = true;
        this.activeTurnKey = null;
        this.drawingNotifiedKey = null;
        const ranking = [...next.players].sort((a, b) => b.score - a.score);
        this.pushEvent({
          type: 'game_end',
          players: ranking,
          message: '本局结束。'
        });
      }
    } else if (phase === 'lobby') {
      this.activeTurnKey = null;
      this.drawingNotifiedKey = null;
      this.finishedNotified = false;
    }

    // Ensure a wait_for_events caller wakes up for phase transitions even if no specific event was queued above.
    if (prev && prev.room?.phase !== phase && !this.events.length) {
      this.pushEvent({
        type: 'phase_change',
        phase,
        message: `房间进入 ${phase} 阶段。`
      });
    }
  }

  pushEvent(event) {
    this.events.push(event);
    if (this.events.length > 100) this.events.splice(0, this.events.length - 100);
    this.notifyWaiters();
  }

  notifyWaiters() {
    if (!this.waiters.length) return;
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter.resolve();
  }

  drainEvents() {
    const events = this.events;
    this.events = [];
    return events;
  }

  resolveReadyWaiters() {
    const waiters = this.readyWaiters;
    this.readyWaiters = [];
    for (const waiter of waiters) waiter.resolve();
  }

  rejectReadyWaiters(error) {
    const waiters = this.readyWaiters;
    this.readyWaiters = [];
    for (const waiter of waiters) waiter.reject(error);
  }

  rejectPending(error) {
    for (const [reqId, pending] of this.pending) {
      this.pending.delete(reqId);
      pending.reject(error);
    }
  }

  waitJoined(timeoutMs = 10000) {
    if (this.joined && this.state) return Promise.resolve();
    if (this.lastError) return Promise.reject(this.lastError);
    return new Promise((resolve, reject) => {
      let settled = false;
      const waiter = {
        resolve: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        },
        reject: error => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.readyWaiters = this.readyWaiters.filter(item => item !== waiter);
        reject(new Error(`连接游戏服务器超时（${this.url}，房间 ${this.roomCode}）。请检查服务器地址和房间码。`));
      }, timeoutMs);
      timer.unref?.();
      this.readyWaiters.push(waiter);
    });
  }

  request(message, timeoutMs = 10000) {
    if (!this.joined || !this.state) return Promise.reject(new Error('尚未连接到游戏服务器。'));
    const reqId = this.nextReqId++;
    const payload = {...message, reqId};
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(reqId)) return;
        this.pending.delete(reqId);
        reject(new Error('等待服务器响应超时。'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(reqId, {
        resolve: value => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: error => {
          clearTimeout(timer);
          reject(error);
        }
      });
      try {
        this.send(payload);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(error);
      }
    });
  }

  async waitForEvents(timeoutMs = 20000, maxWaitMs = 25000) {
    await this.waitJoined(5000);
    if (this.events.length) {
      return {events: this.drainEvents(), state: summarizeState(this.state), hint: buildHint(this.state)};
    }
    const ms = Math.max(0, Math.min(maxWaitMs, Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : 20000));
    if (ms === 0) {
      return {events: [], state: summarizeState(this.state), hint: buildHint(this.state)};
    }
    return new Promise(resolve => {
      let settled = false;
      const waiter = {
        resolve: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({events: this.drainEvents(), state: summarizeState(this.state), hint: buildHint(this.state)});
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.waiters = this.waiters.filter(item => item !== waiter);
        resolve({events: [], state: summarizeState(this.state), hint: buildHint(this.state)});
      }, ms);
      timer.unref?.();
      this.waiters.push(waiter);
    });
  }

  getCanvas() {
    const state = this.state;
    if (!state) throw new Error('尚未收到游戏状态。');
    const shapes = state.drawing?.shapes || [];
    const dataUrl = renderRelayDrawing(shapes);
    const base64 = dataUrl.split(',')[1];
    return {
      base64,
      mimeType: 'image/png',
      meta: {
        roomPhase: state.room.phase,
        drawerId: state.turn?.drawerId ?? null,
        drawerName: state.turn?.drawerName ?? null,
        category: state.turn?.category ?? null,
        length: state.turn?.length ?? null,
        hint: state.turn?.hint ?? null,
        shapeCount: shapes.length,
        revision: state.drawing?.revision ?? 0,
        youAreDrawer: state.turn?.drawerId === state.you?.id,
        remainingSeconds: state.turn ? Math.max(0, Math.ceil((state.turn.endsAt - state.serverNow) / 1000)) : null
      }
    };
  }

  clearCanvasTimer() {
    if (this.canvasTimer) {
      clearTimeout(this.canvasTimer);
      this.canvasTimer = null;
    }
  }

  async switchRoom(roomCode) {
    const code = String(roomCode ?? '').trim().toUpperCase();
    if (!code) throw new Error('房间码不能为空。');

    clearTimeout(this.reconnectTimer);
    clearTimeout(this.joinRetryTimer);
    this.reconnectTimer = null;
    this.joinRetryTimer = null;
    this.clearCanvasTimer();

    const oldWs = this.ws;
    this.ws = null;
    if (oldWs) {
      try {
        oldWs.close(1000, 'switch room');
      } catch {
        // ignore
      }
    }

    this.joined = false;
    this.stopped = false;
    this.lastError = null;
    this.state = null;
    this.prevState = null;
    this.events = [];
    this.activeTurnKey = null;
    this.drawingNotifiedKey = null;
    this.revealNotifiedKey = null;
    this.banterNotifiedKey = null;
    this.finishedNotified = false;
    this.hintKey = null;
    this.joinReqId = null;
    this.token = null;
    this.manualToken = false;
    this.tokenLoaded = false;
    this.roomCode = code;

    this.rejectPending(new Error('正在切换房间。'));
    this.rejectReadyWaiters(new Error('正在切换房间。'));
    this.notifyWaiters();

    await this.loadToken();
    this.connect();
    try {
      await this.waitJoined(8000);
    } catch (error) {
      this.stopped = true;
      clearTimeout(this.reconnectTimer);
      clearTimeout(this.joinRetryTimer);
      this.reconnectTimer = null;
      this.joinRetryTimer = null;
      const failedWs = this.ws;
      this.ws = null;
      this.joined = false;
      if (failedWs) {
        try {
          failedWs.removeAllListeners();
          failedWs.close();
        } catch {
          // ignore
        }
      }
      throw error;
    }
    return summarizeState(this.state);
  }

  async close() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.joinRetryTimer);
    this.clearCanvasTimer();
    this.joined = false;
    this.rejectPending(new Error('MCP 桥接已关闭。'));
    this.rejectReadyWaiters(new Error('MCP 桥接已关闭。'));
    this.notifyWaiters();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close(1000, 'bye');
      } catch {
        // ignore
      }
    }
  }
}
