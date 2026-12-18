import WebSocket from 'ws';
import {readFile, writeFile, mkdir} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {homedir} from 'node:os';
import {renderRelayDrawing} from '../lib/relay-renderer.mjs';
import {renderRelayVoteSheet} from '../lib/relay-showcase.mjs';

export const DEFAULT_TOKEN_PATH = join(homedir(), '.ai-draw-guess-agent.json');

function tokenKey(url, roomCode, name) {
  return `${url}|${roomCode}|${name}`;
}

function summarizeRelayReview(review) {
  if (!review) return null;
  const chain = review.chain || {};
  return {
    chainIndex: review.chainIndex,
    chainNumber: (review.chainIndex ?? 0) + 1,
    totalChains: review.totalChains,
    stage: review.stage,
    automatic: review.automatic,
    chain: {
      ownerName: chain.ownerName,
      answer: chain.answer,
      route: (chain.route || []).map(player => player.name),
      steps: (chain.steps || []).filter(Boolean).map(step => ({
        position: step.position,
        playerName: step.playerName,
        kind: step.kind,
        skipped: step.skipped,
        ...(step.skipReason ? {skipReason: step.skipReason} : {}),
        ...(step.kind === 'guess'
          ? {text: step.text}
          : {drawing: true, shapeCount: step.shapes?.length || 0})
      }))
    },
    verdict: review.verdict || null,
    culprits: review.culprits || null,
    vote: review.vote || null,
    ...(review.passVotes ? {passVotes: review.passVotes} : {}),
    ...(review.culpritVotes ? {culpritVotes: review.culpritVotes} : {})
  };
}

function summarizeRelayChain(chain) {
  if (!chain) return null;
  return {
    ownerName: chain.ownerName,
    answer: chain.answer,
    route: (chain.route || []).map(player => player.name),
    steps: (chain.steps || []).filter(Boolean).map(step => ({
      position: step.position,
      playerName: step.playerName,
      kind: step.kind,
      skipped: step.skipped,
      ...(step.skipReason ? {skipReason: step.skipReason} : {}),
      ...(step.kind === 'guess'
        ? {text: step.text}
        : {drawing: true, shapeCount: step.shapes?.length || 0})
    }))
  };
}

function summarizeRelay(state) {
  const relay = state.relay;
  if (!relay) return null;
  if (relay.reveal) {
    const reveal = relay.reveal;
    return {
      source: relay.source,
      totalStages: relay.totalStages,
      reveal: {
        chainIndex: reveal.chainIndex,
        chainNumber: reveal.chainIndex + 1,
        totalChains: reveal.totalChains,
        stepIndex: reveal.stepIndex,
        revealedCount: reveal.revealedCount,
        totalSteps: reveal.totalSteps,
        paused: reveal.paused,
        nextAt: reveal.nextAt ?? null,
        chain: summarizeRelayChain(reveal.chain)
      }
    };
  }
  if (relay.review) {
    return {
      source: relay.source,
      totalStages: relay.totalStages,
      review: summarizeRelayReview(relay.review)
    };
  }
  const phase = state.room.phase;
  if (phase === 'relay-word') {
    return {
      source: 'custom',
      totalStages: relay.totalStages,
      wordPhase: relay.wordPhase
    };
  }
  if (phase === 'relay') {
    const task = relay.myTask;
    return {
      source: relay.source,
      stage: relay.stage,
      stageNumber: relay.stage + 1,
      totalStages: relay.totalStages,
      kind: relay.kind,
      doneCount: relay.doneCount,
      totalTasks: relay.totalTasks,
      myTask: task
        ? {
            kind: task.kind,
            status: task.status,
            ...(task.kind === 'draw' && task.input ? {input: {text: task.input.text}} : {}),
            ...(task.kind === 'guess' && task.input
              ? {input: {drawing: true, shapeCount: task.input.shapes?.length || 0}}
              : {}),
            ...(task.skipReason ? {skipReason: task.skipReason} : {})
          }
        : null
    };
  }
  if (phase === 'finished') {
    return {
      source: relay.source,
      totalStages: relay.totalStages,
      chains: (relay.chains || []).map(chain => ({
        ownerName: chain.ownerName,
        answer: chain.answer,
        route: (chain.route || []).map(player => player.name),
        review: chain.review ? {
          chainIndex: chain.review.chainIndex,
          automatic: chain.review.automatic,
          verdict: chain.review.verdict || null,
          culprits: chain.review.culprits || null,
          passVotes: chain.review.passVotes || null,
          culpritVotes: chain.review.culpritVotes || null
        } : null,
        steps: (chain.steps || []).filter(Boolean).map(step => ({
          position: step.position,
          playerName: step.playerName,
          kind: step.kind,
          skipped: step.skipped,
          ...(step.skipReason ? {skipReason: step.skipReason} : {}),
          ...(step.kind === 'guess'
            ? {text: step.text}
            : {drawing: true, shapeCount: step.shapes?.length || 0})
        }))
      }))
    };
  }
  return null;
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
    relay: summarizeRelay(state),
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
  if (phase === 'relay-word') {
    const wordPhase = state.relay?.wordPhase;
    if (wordPhase?.youSubmitted) {
      return `你已提交起始词「${wordPhase.yourWord || ''}」，等待其他玩家提交（${wordPhase.submittedCount}/${wordPhase.total}）。继续 wait_for_events；全部提交后会自动开始接龙第 1 棒。`;
    }
    return '现在是传画接龙的“起始词”阶段（不计入棒次）：每人想一个起始词。请调用 submit_word 发散思维出一个既有画面感、又带点意外和想象空间的词/短语：避免最常见的苹果/太阳/猫/房子，也避免纯抽象概念、英文/字母/数字/拼音/生僻梗或无法画出的词；优先具体的场景、组合、动作或带反转的事物（如“宇航员钓鱼”“会飞的鲸鱼”“雨夜便利店”“猫在弹钢琴”）。提交后等待其他玩家，全部提交后自动开始接龙。';
  }
  if (phase === 'relay-reveal') {
    const reveal = state.relay?.reveal;
    if (!reveal) return '接龙揭晓阶段，继续 wait_for_events。';
    return `第 ${reveal.chainIndex + 1}/${reveal.totalChains} 条链正在逐棒揭晓（第 ${reveal.stepIndex + 1}/${reveal.totalSteps} 步，${reveal.paused ? '已暂停' : '自动播放中'}）。这是展示阶段，不需要也不允许发言或投票；等待揭晓完自动进入 relay_vote_start/relay_result，或斗嘴 banter_start。可调用 get_state 查看已揭晓前缀，get_canvas 查看当前已揭晓画作拼图。`;
  }
  if (phase === 'relay-review') {
    const review = state.relay?.review;
    if (!review) return '正在等待接龙评议结果，继续 wait_for_events。';
    const progress = `第 ${review.chainIndex + 1}/${review.totalChains} 条链`;
    if (review.stage === 'pass-vote') {
      const mine = review.vote?.you;
      if (mine && mine.status !== 'waiting') {
        return `${progress}过关投票：你已投票（${mine.status === 'abstained' ? '弃权' : mine.pass ? '通过' : '不通过'}），已投 ${review.vote.doneCount}/${review.vote.total}，等待其他人或超时。继续 wait_for_events。`;
      }
      return `${progress}过关投票：判断这条链最后是否保留了原词的核心意思。先调用 get_state 查看 review.chain（原题、路线、每棒猜词/画作摘要），再调用 get_canvas 查看所有画作拼图；然后调用 submit_relay_vote({kind:"pass", pass:true 或 false, reason?}) 投票，不投可 abstain:true。你的票在结算前不会显示给其他人，已投 ${review.vote?.doneCount ?? 0}/${review.vote?.total ?? '?'}。`;
    }
    if (review.stage === 'culprit-vote') {
      const mine = review.vote?.you;
      if (mine && mine.status !== 'waiting') {
        return `${progress}害群之马投票：你已投票（${mine.status === 'abstained' ? '弃权' : `投给 ${mine.targetName}`}），已投 ${review.vote.doneCount}/${review.vote.total}，等待其他人或超时。继续 wait_for_events。`;
      }
      const targets = (review.vote?.targets || []).map(player => `${player.name}(${player.id})`).join('、');
      return `${progress}害群之马投票：这条链过关投票未通过。先查看 review.chain 与 get_canvas 的拼图，判断造成最大偏离的一位选手（可以投自己）：可投目标 ${targets}。调用 submit_relay_vote({kind:"culprit", targetId:"目标id", reason?})，不投可 abstain:true。已投 ${review.vote?.doneCount ?? 0}/${review.vote?.total ?? '?'}。`;
    }
    return `${progress}评议结果：${review.automatic ? '首尾词完全一致，免投票通过' : review.verdict?.passed === true ? `投票通过（${review.verdict.yes} 通过 / ${review.verdict.no} 不通过 / ${review.verdict.abstained} 弃权）` : review.verdict?.passed === false ? `投票未通过（${review.verdict.yes} 通过 / ${review.verdict.no} 不通过 / ${review.verdict.abstained} 弃权）` : '无有效票，无法判定'}${review.culprits?.winners?.length ? ` · 最大害群之马：${review.culprits.winners.map(player => player.name).join('、')}` : ''}。等待进入斗嘴或下一条链；继续 wait_for_events。`;
  }
  if (phase === 'relay') {
    const relay = state.relay;
    const task = relay?.myTask;
    const progress = `第 ${(relay?.stage ?? 0) + 1}/${relay?.totalStages ?? '?'} 棒 · 已交卷 ${relay?.doneCount ?? 0}/${relay?.totalTasks ?? '?'}`;
    if (!task) return `${progress}：本棒没有你的任务，继续 wait_for_events。`;
    if (task.status === 'skipped') return `${progress}：你这一棒留空（${task.skipReason || '上一棒未传来内容'}），等待下一棒。`;
    if (task.status === 'submitted') return `${progress}：你已经交卷，继续 wait_for_events 等待其他人；全部交卷后自动进入下一棒。`;
    if (task.kind === 'draw') {
      return `${progress}：轮到你画图。把收到的词语转成简笔画：词语在 state.relay.myTask.input.text（只给你看），用 submit_drawing 提交完整 shapes（1000×650）。接龙画作不会实时公开，只作为下一棒猜词者的附图；不要画文字、字母或数字。`;
    }
    return `${progress}：轮到你猜词。调用 get_canvas 查看上一棒传来的画，再用 submit_guess 提交一个词/短语传给下一位画手；传画接龙不判对错，也不显示原题，只根据当前画面猜最贴近的答案（本局题库分类：${state.relay?.source === 'random' ? state.room.settings?.category || '题库' : '自定义起始词'}）。`;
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
    const review = state.relay?.review;
    const reviewPrefix = review
      ? `正在评议第 ${review.chainIndex + 1}/${review.totalChains} 条链（原题「${review.chain?.answer || ''}」，${review.automatic ? '免投票通过' : review.verdict?.passed === true ? '投票通过' : review.verdict?.passed === false ? '投票未通过' : '无法判定'}${review.culprits?.winners?.length ? `，最大害群之马：${review.culprits.winners.map(player => player.name).join('、')}` : ''}）。`
      : '';
    const passiveByHuman = state.banter?.passive?.[youId] || {};
    const passiveCount = Object.values(passiveByHuman).reduce((sum, count) => sum + (Number(count) || 0), 0);
    if (done && passiveCount > 0) {
      return `${reviewPrefix}你已经完成本轮斗嘴；但有人类点名你，你有 ${passiveCount} 次被动回嘴机会。可以调用 send_banter(targetId=点名你的人类 id, text) 回一嘴；每条点名只能回 1 条，不能多发，也不占原本的 3 条额度。回复后继续 wait_for_events。`;
    }
    if (done) {
      return `${reviewPrefix}本轮斗嘴你已经完成（${sent}/${maxMessages}）。继续 wait_for_events 等待所有玩家完成或斗嘴结束。`;
    }
    return `${reviewPrefix}斗嘴模式进行中：你现在是阴阳人风格的 Agent，可以选择一名其他玩家（人类或 Agent）作为 targetId，调用 send_banter 发公开吐槽；你已发 ${sent}/${maxMessages} 条，最多 ${maxMessages} 条。不想继续说时调用 finish_banter；你完成后如果被人类点名，仍可被动回一嘴。`;
  }
  if (phase === 'reveal') {
    return '本轮已经结束，答案已公布，等待系统进入下一轮。可以调用 wait_for_events。';
  }
  if (phase === 'finished') {
    if (state.relay?.chains) {
      return '传画接龙已完成，所有接龙链已经展开。可以调用 get_state 查看每条链的原题、画作摘要和猜词结果；等待房主再来一局或切换房间。';
    }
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
    this.relayWordNotified = false;
    this.relayStageNotifiedKey = null;
    this.relayReviewNotifiedKey = null;
    this.relayRevealNotifiedKey = null;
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
    const reveal = next.relay?.reveal;
    if (phase === 'relay-reveal' && reveal) {
      const revealKey = `${next.room.code}:${reveal.chainIndex}`;
      if (revealKey !== this.relayRevealNotifiedKey) {
        this.relayRevealNotifiedKey = revealKey;
        this.pushEvent({
          type: 'relay_reveal_start',
          chainIndex: reveal.chainIndex,
          chainNumber: reveal.chainIndex + 1,
          totalChains: reveal.totalChains,
          totalSteps: reveal.totalSteps,
          paused: reveal.paused,
          chain: summarizeRelayChain(reveal.chain),
          message: `第 ${reveal.chainIndex + 1}/${reveal.totalChains} 条链开始逐棒揭晓（共 ${reveal.totalSteps} 步）。展示阶段无需操作，继续 wait_for_events 等待揭晓完成后的投票/结果/斗嘴。`
        });
      }
    } else if (phase !== 'relay-reveal') {
      this.relayRevealNotifiedKey = null;
    }
    const review = next.relay?.review;
    if (!review) {
      this.relayReviewNotifiedKey = null;
    } else if (phase === 'relay-review' || phase === 'banter') {
      const reviewKey = `${next.room.code}:${review.chainIndex}:${review.stage}`;
      if (reviewKey !== this.relayReviewNotifiedKey) {
        this.relayReviewNotifiedKey = reviewKey;
        if (review.stage === 'pass-vote' || review.stage === 'culprit-vote') {
          const voteKind = review.stage === 'pass-vote' ? 'pass' : 'culprit';
          this.pushEvent({
            type: 'relay_vote_start',
            voteKind,
            chainIndex: review.chainIndex,
            chainNumber: review.chainIndex + 1,
            totalChains: review.totalChains,
            vote: review.vote,
            review: summarizeRelayReview(review),
            message: voteKind === 'pass'
              ? `传画接龙评议第 ${review.chainIndex + 1}/${review.totalChains} 条链：过关投票开始。查看 get_state 的 review.chain 和 get_canvas 的画作拼图，调用 submit_relay_vote({kind:"pass", pass:true|false, reason?}) 或 abstain:true。`
              : `传画接龙评议第 ${review.chainIndex + 1}/${review.totalChains} 条链：害群之马投票开始。选择本链路线中造成最大偏离的一位选手，调用 submit_relay_vote({kind:"culprit", targetId, reason?}) 或 abstain:true。`
          });
        } else if (review.stage === 'result') {
          const verdict = review.verdict;
          const verdictText = review.automatic
            ? '首尾词完全一致，免投票通过'
            : verdict?.passed === true
              ? `投票通过（${verdict.yes} 通过 / ${verdict.no} 不通过 / ${verdict.abstained} 弃权）`
              : verdict?.passed === false
                ? `投票未通过（${verdict.yes} 通过 / ${verdict.no} 不通过 / ${verdict.abstained} 弃权）`
                : '无有效票，无法判定';
          const culprits = review.culprits?.winners?.length
            ? `；最大害群之马：${review.culprits.winners.map(player => player.name).join('、')}（${review.culprits.highest} 票）`
            : '';
          this.pushEvent({
            type: 'relay_result',
            chainIndex: review.chainIndex,
            chainNumber: review.chainIndex + 1,
            totalChains: review.totalChains,
            verdict,
            culprits: review.culprits,
            message: `第 ${review.chainIndex + 1}/${review.totalChains} 条链评议结果：${verdictText}${culprits}。`
          });
        }
      }
    }
    if (phase !== 'relay-word') this.relayWordNotified = false;
    if (phase !== 'relay') this.relayStageNotifiedKey = null;

    if (phase === 'relay-word') {
      if (!this.relayWordNotified) {
        this.relayWordNotified = true;
        this.finishedNotified = false;
        this.activeTurnKey = null;
        this.drawingNotifiedKey = null;
        const wordPhase = next.relay?.wordPhase;
        this.pushEvent({
          type: 'relay_word_start',
          totalStages: next.relay?.totalStages,
          wordPhase,
          message: `传画接龙开始：先想起始词（不计入棒次）。每位玩家提交一个起始词，现在已提交 ${wordPhase?.submittedCount ?? 0}/${wordPhase?.total ?? next.players.length}。调用 submit_word 发散思维出一个有画面感的词/短语：不要最普通常见的苹果/太阳/猫/房子，也不要纯抽象、英文数字拼音、生僻梗或无法画出的词；选具体又有意外和想象空间的场景、组合或动作。`
        });
      }
    } else if (phase === 'relay') {
      const stageKey = `${next.room.code}:${next.relay?.stage}`;
      if (stageKey !== this.relayStageNotifiedKey) {
        this.relayStageNotifiedKey = stageKey;
        this.finishedNotified = false;
        this.activeTurnKey = null;
        this.drawingNotifiedKey = null;
        const relay = next.relay || {};
        const task = relay.myTask;
        let message = '';
        let yourTask = null;
        if (!task) {
          message = `传画接龙第 ${(relay.stage ?? 0) + 1}/${relay.totalStages} 棒：本棒没有你的任务，继续 wait_for_events。`;
        } else if (task.status === 'skipped') {
          yourTask = {kind: task.kind, status: task.status, skipReason: task.skipReason || ''};
          message = `传画接龙第 ${(relay.stage ?? 0) + 1}/${relay.totalStages} 棒：你这一棒留空（${task.skipReason || '上一棒未传来内容'}），等待下一棒。`;
        } else if (task.kind === 'draw') {
          const inputText = task.input?.text;
          yourTask = {kind: 'draw', status: task.status, input: {text: inputText}};
          message = `传画接龙第 ${(relay.stage ?? 0) + 1}/${relay.totalStages} 棒：轮到你画图。把收到的词语（state.relay.myTask.input.text = 「${inputText ?? ''}」）画出来，用 submit_drawing 提交完整 shapes（1000×650）；你的画不会实时公开，只传给下一棒猜词者，不要写文字/字母/数字。`;
        } else {
          const hasDrawing = Boolean(task.input?.shapes?.length);
          yourTask = {kind: 'guess', status: task.status, input: hasDrawing ? {hasDrawing: true, shapeCount: task.input.shapes.length} : null};
          message = `传画接龙第 ${(relay.stage ?? 0) + 1}/${relay.totalStages} 棒：轮到你猜词。调用 get_canvas 查看上一棒传来的画，再用 submit_guess 提交一个词/短语；传画接龙不判对错，也不显示原题，猜出的词会原样传给下一位画手。`;
        }
        this.pushEvent({
          type: 'relay_stage_start',
          stage: relay.stage,
          stageNumber: (relay.stage ?? 0) + 1,
          totalStages: relay.totalStages,
          kind: relay.kind,
          doneCount: relay.doneCount,
          totalTasks: relay.totalTasks,
          myTask: yourTask,
          message
        });
      }
    } else if (phase === 'banter') {
      const relayBanter = next.room.mode === 'relay' && next.relay?.review;
      const banterKey = relayBanter
        ? `${next.room.code}:relay:${next.relay.review.chainIndex}`
        : `${next.room.code}:${next.room.turnIndex}`;
      if (banterKey !== this.banterNotifiedKey) {
        this.banterNotifiedKey = banterKey;
        const youId = next.you?.id;
        const counts = next.banter?.counts || {};
        const maxMessages = next.banter?.maxMessages ?? 3;
        this.pushEvent({
          type: 'banter_start',
          ...(relayBanter
            ? {chainIndex: next.relay.review.chainIndex, review: summarizeRelayReview(next.relay.review)}
            : {}),
          turnNumber: next.turn?.number,
          answer: relayBanter ? next.relay.review.chain?.answer : next.result?.answer,
          winnerName: relayBanter ? null : next.result?.winnerName,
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
          message: relayBanter
            ? `第 ${next.relay.review.chainIndex + 1}/${next.relay.review.totalChains} 条链斗嘴模式开启：你可以化身阴阳人，用 send_banter 给一名其他玩家发公开吐槽，最多 ${maxMessages} 条；完成后调用 finish_banter，所有玩家完成/房主结束/超时后进入下一条链。`
            : `斗嘴模式开启：你现在是阴阳人风格的 Agent，可以选择一名其他玩家（人类或 Agent）作为 targetId，调用 send_banter 发公开吐槽，最多 ${maxMessages} 条；不想说时调用 finish_banter。`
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
        if (next.relay?.chains) {
          this.pushEvent({
            type: 'relay_finish',
            totalStages: next.relay.totalStages,
            chainCount: next.relay.chains.length,
            message: '传画接龙完成，所有接龙链已展开。可以调用 get_state 查看结果；等待房主再来一局或切换房间。'
          });
        } else {
          const ranking = [...next.players].sort((a, b) => b.score - a.score);
          this.pushEvent({
            type: 'game_end',
            players: ranking,
            message: '本局结束。'
          });
        }
      }
    } else if (phase === 'lobby') {
      this.activeTurnKey = null;
      this.drawingNotifiedKey = null;
      this.relayStageNotifiedKey = null;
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
    let shapes = state.drawing?.shapes || [];
    let meta = {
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
    };
    if (state.relay?.reveal && state.room.phase === 'relay-reveal') {
      const reveal = state.relay.reveal;
      const dataUrl = renderRelayVoteSheet(reveal.chain);
      const base64 = dataUrl.split(',')[1];
      const drawings = (reveal.chain.steps || []).filter(step => step?.kind === 'draw' && !step.skipped);
      return {
        base64,
        mimeType: 'image/png',
        meta: {
          roomPhase: 'relay-reveal',
          relayReveal: true,
          chainIndex: reveal.chainIndex,
          chainNumber: reveal.chainIndex + 1,
          totalChains: reveal.totalChains,
          revealedCount: reveal.revealedCount,
          totalSteps: reveal.totalSteps,
          drawingCount: drawings.length,
          message: '这是当前已揭晓部分的画作拼图；逐棒揭晓尚未结束，暂时不需要行动。'
        }
      };
    }
    if (state.relay?.review && ['relay-review', 'banter'].includes(state.room.phase)) {
      const review = state.relay.review;
      const dataUrl = renderRelayVoteSheet(review.chain);
      const base64 = dataUrl.split(',')[1];
      const drawings = (review.chain.steps || []).filter(step => step?.kind === 'draw' && !step.skipped);
      return {
        base64,
        mimeType: 'image/png',
        meta: {
          roomPhase: state.room.phase,
          relayReview: true,
          chainIndex: review.chainIndex,
          chainNumber: review.chainIndex + 1,
          totalChains: review.totalChains,
          stage: review.stage,
          answer: review.chain.answer,
          drawingCount: drawings.length,
          shapeCount: drawings.reduce((sum, step) => sum + (step.shapes?.length || 0), 0),
          message: '这是当前评议接龙链的全部画作拼图；附图中的 STEP 编号对应棒次。'
        }
      };
    }
    if (state.room.phase === 'relay' || state.room.phase === 'relay-word') {
      const relay = state.relay || {};
      const task = relay.myTask;
      if (state.room.phase === 'relay' && task?.kind === 'guess') {
        shapes = task.input?.shapes || [];
      } else {
        shapes = [];
      }
      meta = {
        roomPhase: state.room.phase,
        relayStage: relay.stage ?? null,
        totalStages: relay.totalStages ?? null,
        taskKind: task?.kind ?? null,
        taskStatus: task?.status ?? null,
        shapeCount: shapes.length,
        message: state.room.phase === 'relay-word'
          ? '起始词阶段，没有画布可看。'
          : task?.kind === 'guess'
            ? '这是上一棒传来的画，用 submit_guess 写一个词/短语传给下一位。'
            : '本棒你是画手，不需要看画布；根据 get_state 中的词语作画。'
      };
    }
    const dataUrl = renderRelayDrawing(shapes);
    const base64 = dataUrl.split(',')[1];
    return {base64, mimeType: 'image/png', meta};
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
    this.relayWordNotified = false;
    this.relayStageNotifiedKey = null;
    this.relayReviewNotifiedKey = null;
    this.relayRevealNotifiedKey = null;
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
