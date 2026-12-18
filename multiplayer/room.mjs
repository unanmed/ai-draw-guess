import {randomUUID, randomBytes, randomInt, timingSafeEqual} from 'node:crypto';
import {
  CATEGORIES,
  getWordLevels,
  getWordPool,
  judgeGuess
} from '../lib/words.mjs';
import {validateShapes, DrawingFormatError} from '../lib/shapes.mjs';

export const DEFAULT_SETTINGS = Object.freeze({
  category: '动物',
  level: 'easy',
  rounds: 1,
  turnSeconds: 90
});

const MAX_PLAYERS_HARD_LIMIT = 16;
const MAX_NAME_LENGTH = 20;
const MAX_MESSAGE_HISTORY = 100;
const GUESS_COOLDOWN_MS = 300;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function cleanName(value) {
  const name = String(value ?? '').trim().replace(/\s+/g, ' ');
  const length = Array.from(name).length;
  if (length < 1 || length > MAX_NAME_LENGTH) {
    throw fail('BAD_NAME', `昵称需要 1–${MAX_NAME_LENGTH} 个字符。`);
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw fail('BAD_NAME', '昵称包含不可用字符。');
  }
  return name;
}

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function validateSettings(input, current = DEFAULT_SETTINGS) {
  const next = {...current};
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw fail('BAD_SETTINGS', '房间设置格式无效。');
  }
  if ('category' in input) next.category = input.category;
  if ('level' in input) next.level = input.level;
  else if ('category' in input && input.category !== current.category) next.level = 'easy';
  if ('rounds' in input) next.rounds = input.rounds;
  if ('turnSeconds' in input) next.turnSeconds = input.turnSeconds;

  let levels;
  try {
    levels = getWordLevels(next.category);
  } catch (error) {
    throw fail('BAD_SETTINGS', error.message);
  }
  if (!levels.some(level => level.id === next.level)) {
    throw fail('BAD_SETTINGS', '难度选项无效。');
  }
  if (!Number.isInteger(next.rounds) || next.rounds < 1 || next.rounds > 5) {
    throw fail('BAD_SETTINGS', '每人作画轮数需要在 1–5 之间。');
  }
  if (!Number.isInteger(next.turnSeconds) || next.turnSeconds < 30 || next.turnSeconds > 180) {
    throw fail('BAD_SETTINGS', '每轮时间需要在 30–180 秒之间。');
  }
  return next;
}

export class Room {
  constructor(code, {
    maxPlayers = 8,
    revealDelayMs = 4000,
    prepareTimeoutMs = 120000,
    banterTimeoutMs = 90000,
    banterMaxMessages = 3,
    now = () => Date.now(),
    onChange = null
  } = {}) {
    this.code = code;
    this.maxPlayers = Math.max(2, Math.min(MAX_PLAYERS_HARD_LIMIT, maxPlayers));
    this.revealDelayMs = revealDelayMs;
    this.prepareTimeoutMs = prepareTimeoutMs;
    this.banterTimeoutMs = banterTimeoutMs;
    this.banterMaxMessages = banterMaxMessages;
    this.now = now;
    this.onChange = onChange;

    this.players = new Map();
    this.hostId = null;
    this.phase = 'lobby';
    this.settings = {...DEFAULT_SETTINGS};

    this.order = [];
    this.deck = [];
    this.round = 0;
    this.rounds = 0;
    this.turnIndex = -1;
    this.totalTurns = 0;
    this.drawerId = null;
    this.word = null;

    this.shapes = [];
    this.revision = 0;
    this.turnStartedAt = 0;
    this.turnEndsAt = 0;
    this.revealEndsAt = 0;
    this.prepareEndsAt = 0;
    this.hint = null;
    this.result = null;

    this.messages = [];
    this.nextMessageId = 1;
    this.lastActivity = this.now();

    this.turnTimer = null;
    this.hintTimer = null;
    this.nextTimer = null;
    this.prepareTimer = null;

    this.banterStartedAt = 0;
    this.banterEndsAt = 0;
    this.banterCounts = new Map();
    this.banterDone = new Set();
    this.banterPassive = new Map();
    this.banterTimer = null;
    this.pendingCorrect = [];
  }

  clearTimers() {
    clearTimeout(this.turnTimer);
    clearTimeout(this.hintTimer);
    clearTimeout(this.nextTimer);
    clearTimeout(this.prepareTimer);
    clearTimeout(this.banterTimer);
    this.turnTimer = this.hintTimer = this.nextTimer = this.prepareTimer = this.banterTimer = null;
  }

  touch() {
    this.lastActivity = this.now();
  }

  changed() {
    this.touch();
    if (typeof this.onChange === 'function') {
      try {
        this.onChange(this);
      } catch {
        // A broken observer must never break the room state machine.
      }
    }
  }

  addMessage(kind, fields = {}) {
    const message = {
      id: this.nextMessageId++,
      at: this.now(),
      kind,
      ...fields
    };
    this.messages.push(message);
    if (this.messages.length > MAX_MESSAGE_HISTORY) {
      this.messages.splice(0, this.messages.length - MAX_MESSAGE_HISTORY);
    }
    return message;
  }

  findByToken(token) {
    if (typeof token !== 'string' || !token) return null;
    for (const player of this.players.values()) {
      if (safeEqual(player.token, token)) return player;
    }
    return null;
  }

  getPlayer(playerId) {
    const player = this.players.get(playerId);
    if (!player) throw fail('NO_PLAYER', '玩家不存在。');
    return player;
  }

  requireHost(playerId) {
    if (playerId !== this.hostId) {
      throw fail('NOT_HOST', '只有房主可以执行这个操作。');
    }
  }

  hasConnectedHuman() {
    return [...this.players.values()].some(player => player.connected && player.kind === 'human');
  }

  reassignHost() {
    const current = this.hostId ? this.players.get(this.hostId) : null;
    if (current && current.connected && current.kind === 'human') return;
    const next = [...this.players.values()].find(player => player.connected && player.kind === 'human');
    this.hostId = next?.id || null;
  }

  join({name, token, kind = 'human'} = {}) {
    this.touch();
    const existing = this.findByToken(token);
    if (existing) {
      existing.connected = true;
      this.reassignHost();
      if (this.phase === 'drawing' || this.phase === 'reveal') {
        this.addMessage('system', {text: `${existing.name} 重新连接`});
      }
      return {player: existing, reconnected: true};
    }
    if (token) {
      throw fail('INVALID_TOKEN', '重连凭证已失效，请重新加入房间。');
    }
    if (this.phase !== 'lobby' && this.phase !== 'finished') {
      throw fail('ROOM_IN_GAME', '游戏进行中，暂时不能加入新玩家。');
    }
    if (this.players.size >= this.maxPlayers) {
      throw fail('ROOM_FULL', `房间已满（最多 ${this.maxPlayers} 人）。`);
    }
    const clean = cleanName(name);
    if ([...this.players.values()].some(player => player.name.toLowerCase() === clean.toLowerCase())) {
      throw fail('NAME_TAKEN', '这个昵称已经被占用了，请换一个。');
    }
    const player = {
      id: randomUUID(),
      token: randomBytes(24).toString('hex'),
      name: clean,
      kind: kind === 'agent' ? 'agent' : 'human',
      connected: true,
      score: 0,
      lastGuessAt: 0,
      joinedAt: this.now()
    };
    this.players.set(player.id, player);
    // 房主只能是人类玩家；Agent 不能通过加入空房间获得房主身份。
    if (!this.hostId && player.kind === 'human') this.hostId = player.id;
    if (this.phase === 'lobby' || this.phase === 'finished') {
      this.addMessage('system', {text: `${player.name} 加入了房间`});
    }
    return {player, reconnected: false};
  }

  disconnect(playerId) {
    const player = this.players.get(playerId);
    if (!player) return {removed: false, empty: !this.hasConnectedHuman()};
    player.connected = false;
    this.touch();
    if (this.phase === 'lobby' || this.phase === 'finished') {
      this.players.delete(playerId);
      this.addMessage('system', {text: `${player.name} 离开了房间`});
      if (this.hostId === playerId) this.hostId = null;
      this.reassignHost();
      const noHuman = !this.hasConnectedHuman();
      this.changed();
      return {removed: true, empty: noHuman};
    }
    this.addMessage('system', {text: `${player.name} 暂时掉线`});
    if (this.hostId === playerId) {
      this.hostId = null;
      this.reassignHost();
    }
    const noHuman = !this.hasConnectedHuman();
    this.changed();
    if (!noHuman && this.phase === 'banter') this.maybeFinishBanter();
    return {removed: false, empty: noHuman};
  }

  updateSettings(actorId, input) {
    this.requireHost(actorId);
    if (this.phase !== 'lobby' && this.phase !== 'finished') {
      throw fail('BAD_PHASE', '游戏进行中不能修改设置。');
    }
    this.settings = validateSettings(input, this.settings);
    this.changed();
    return {...this.settings};
  }

  start(actorId) {
    this.requireHost(actorId);
    if (this.phase !== 'lobby' && this.phase !== 'finished') {
      throw fail('BAD_PHASE', '当前不能开始新游戏。');
    }
    for (const [id, player] of [...this.players.entries()]) {
      if (!player.connected) {
        this.players.delete(id);
        if (this.hostId === id) this.hostId = null;
      }
    }
    this.reassignHost();
    this.requireHost(actorId);
    if (this.players.size < 2) {
      throw fail('TOO_FEW_PLAYERS', '至少需要 2 名玩家才能开始（朋友或 Agent 均可）。');
    }
    const totalTurns = this.players.size * this.settings.rounds;
    const pool = getWordPool(this.settings.category, this.settings.level);
    if (pool.length < totalTurns) {
      throw fail('NOT_ENOUGH_WORDS', `这个题库只有 ${pool.length} 个词，不够本局使用，请减少轮数。`);
    }

    this.clearTimers();
    this.prepareEndsAt = 0;
    this.turnStartedAt = 0;
    this.turnEndsAt = 0;
    this.banterStartedAt = 0;
    this.banterEndsAt = 0;
    this.banterCounts = new Map();
    this.banterDone = new Set();
    this.banterPassive = new Map();
    this.pendingCorrect = [];

    for (const player of this.players.values()) {
      player.score = 0;
      player.lastGuessAt = 0;
    }
    this.deck = shuffle(pool.slice()).slice(0, totalTurns);
    this.rounds = this.settings.rounds;
    this.totalTurns = totalTurns;
    this.order = shuffle([...this.players.keys()]);
    this.messages = [];
    this.addMessage('system', {text: `新一局开始：${this.players.size} 名玩家，共 ${totalTurns} 题`});
    this.beginPreparing(0);
    return this.result;
  }

  beginPreparing(index) {
    this.turnIndex = index;
    this.drawerId = this.order[index];
    this.round = Math.floor(index / this.order.length) + 1;
    this.word = this.deck[index];
    this.shapes = [];
    this.revision++;
    this.hint = null;
    this.result = null;
    this.phase = 'preparing';
    const now = this.now();
    this.turnStartedAt = 0;
    this.turnEndsAt = 0;
    this.revealEndsAt = 0;
    this.prepareEndsAt = this.prepareTimeoutMs > 0 ? now + this.prepareTimeoutMs : 0;
    this.banterStartedAt = 0;
    this.banterEndsAt = 0;
    this.banterCounts = new Map();
    this.banterDone = new Set();
    this.banterPassive = new Map();
    this.pendingCorrect = [];

    this.clearTimers();
    const drawer = this.getPlayer(this.drawerId);
    this.addMessage('system', {
      text: `第 ${this.round}/${this.rounds} 轮 · 第 ${index + 1}/${this.totalTurns} 题 · ${drawer.name} 准备作画`
    });

    if (this.prepareTimeoutMs > 0) {
      this.prepareTimer = setTimeout(() => {
        this.prepareTimer = null;
        if (this.phase === 'preparing') this.endTurn('prepare_timeout');
      }, this.prepareTimeoutMs);
      this.prepareTimer.unref?.();
    }

    this.changed();
  }

  markReady(playerId) {
    this.getPlayer(playerId);
    if (this.phase !== 'preparing') throw fail('BAD_PHASE', '当前不在准备阶段。');
    if (playerId !== this.drawerId) throw fail('NOT_DRAWER', '只有本轮画手可以确认准备。');

    clearTimeout(this.prepareTimer);
    this.prepareTimer = null;
    this.prepareEndsAt = 0;
    this.phase = 'drawing';
    const now = this.now();
    this.turnStartedAt = now;
    this.turnEndsAt = now + this.settings.turnSeconds * 1000;

    const drawer = this.getPlayer(this.drawerId);
    this.addMessage('system', {text: `${drawer.name} 开始作画`});

    this.turnTimer = setTimeout(() => {
      this.turnTimer = null;
      if (this.phase === 'drawing') this.endTurn('timeout');
    }, this.settings.turnSeconds * 1000);
    this.turnTimer.unref?.();

    const chars = Array.from(this.word.answer);
    if (chars.length >= 3) {
      const revealIndex = randomInt(chars.length);
      const delay = Math.max(0, Math.floor(this.settings.turnSeconds * 500));
      this.hintTimer = setTimeout(() => {
        this.hintTimer = null;
        if (this.phase !== 'drawing') return;
        const char = chars[revealIndex];
        this.hint = {index: revealIndex, char};
        this.addMessage('hint', {text: `提示：第 ${revealIndex + 1} 个字是「${char}」`});
        this.changed();
      }, delay);
      this.hintTimer.unref?.();
    }

    this.changed();
    return {
      word: this.word.answer,
      category: this.word.category,
      length: chars.length,
      turnSeconds: this.settings.turnSeconds,
      startedAt: this.turnStartedAt,
      endsAt: this.turnEndsAt
    };
  }

  endTurn(reason) {
    if ((this.phase !== 'drawing' && this.phase !== 'preparing') || !this.word) {
      throw fail('BAD_PHASE', '当前不在作画阶段。');
    }
    this.clearTimers();
    this.prepareEndsAt = 0;

    const correctGuesses = this.pendingCorrect.map(entry => ({...entry}));
    const scoreDelta = {};
    for (const entry of correctGuesses) {
      const guesser = this.players.get(entry.playerId);
      const drawer = this.players.get(this.drawerId);
      if (!guesser || !drawer) continue;
      const drawerPoints = Math.round(entry.points * 0.25);
      guesser.score += entry.points;
      drawer.score += drawerPoints;
      scoreDelta[entry.playerId] = (scoreDelta[entry.playerId] || 0) + entry.points;
      scoreDelta[this.drawerId] = (scoreDelta[this.drawerId] || 0) + drawerPoints;
      this.addMessage('guess', {
        playerId: entry.playerId,
        name: entry.name,
        text: entry.text,
        correct: true,
        rank: entry.rank,
        points: entry.points
      });
    }
    const first = correctGuesses[0] || null;
    const message = this.addMessage('answer', {text: `答案是「${this.word.answer}」`});
    this.result = {
      answer: this.word.answer,
      category: this.word.category,
      reason,
      correctGuesses,
      winnerId: first?.playerId || null,
      winnerName: first?.name || null,
      guess: first?.text || null,
      points: scoreDelta,
      revealedAt: this.now()
    };
    this.phase = 'reveal';
    this.revealEndsAt = this.now() + this.revealDelayMs;

    this.nextTimer = setTimeout(() => {
      this.nextTimer = null;
      if (this.phase !== 'reveal') return;
      this.beginBanter();
    }, this.revealDelayMs);
    this.nextTimer.unref?.();

    this.changed();
    return {message, result: this.result};
  }

  beginBanter() {
    this.clearTimers();
    const hasConnectedAgent = [...this.players.values()].some(player => player.kind === 'agent' && player.connected);
    if (!hasConnectedAgent) {
      this.advanceAfterBanter();
      return;
    }
    const now = this.now();
    this.phase = 'banter';
    this.banterStartedAt = now;
    this.banterEndsAt = this.banterTimeoutMs > 0 ? now + this.banterTimeoutMs : 0;
    this.addMessage('system', {text: `斗嘴模式开启：每位玩家最多 ${this.banterMaxMessages} 条公开消息`});
    if (this.waitingBanterPlayers().length === 0) {
      this.endBanter('all_done');
      return;
    }
    if (this.banterTimeoutMs > 0) {
      this.banterTimer = setTimeout(() => {
        this.banterTimer = null;
        if (this.phase === 'banter') this.endBanter('timeout');
      }, this.banterTimeoutMs);
      this.banterTimer.unref?.();
    }
    this.changed();
  }

  advanceAfterBanter() {
    if (this.turnIndex + 1 >= this.totalTurns) {
      this.phase = 'finished';
      this.revealEndsAt = 0;
      this.banterEndsAt = 0;
      this.addMessage('system', {text: '本局结束'});
      this.changed();
    } else {
      this.beginPreparing(this.turnIndex + 1);
    }
  }

  endBanter(reason = 'skipped') {
    if (this.phase !== 'banter') return;
    this.clearTimers();
    this.banterEndsAt = 0;
    const text = reason === 'timeout' ? '斗嘴时间结束' : reason === 'skipped' ? '房主结束了斗嘴' : '斗嘴结束';
    this.addMessage('system', {text});
    this.advanceAfterBanter();
  }

  banterSummary() {
    const counts = {};
    for (const player of this.players.values()) {
      counts[player.id] = this.banterCounts.get(player.id) || 0;
    }
    const passive = {};
    for (const [agentId, byHuman] of this.banterPassive) {
      const entry = {};
      let total = 0;
      for (const [humanId, remaining] of byHuman) {
        if (remaining > 0) {
          entry[humanId] = remaining;
          total += remaining;
        }
      }
      if (total > 0) passive[agentId] = entry;
    }
    return {
      startedAt: this.banterStartedAt,
      endsAt: this.banterEndsAt,
      maxMessages: this.banterMaxMessages,
      counts,
      done: [...this.banterDone],
      passive
    };
  }

  waitingBanterPlayers() {
    return [...this.players.values()].filter(player =>
      player.connected && !this.banterDone.has(player.id)
    );
  }

  waitingBanterAgents() {
    return this.waitingBanterPlayers().filter(player => player.kind === 'agent');
  }

  sendBanter(playerId, targetId, rawText) {
    const player = this.getPlayer(playerId);
    if (this.phase !== 'banter' && this.phase !== 'drawing') {
      throw fail('BAD_PHASE', '当前不在斗嘴阶段。');
    }
    if (this.phase === 'drawing') {
      if (playerId === this.drawerId) throw fail('CANNOT_BANTER', '画手不能提前斗嘴。');
      if (!this.pendingCorrect.some(entry => entry.playerId === playerId)) {
        throw fail('NOT_SOLVED', '只有已经猜中的玩家才可以在本轮结束前提前斗嘴。');
      }
    }
    const target = this.players.get(targetId);
    if (!target) throw fail('BAD_TARGET', '斗嘴对象不存在。');
    if (target.id === playerId) throw fail('BAD_TARGET', '不能对自己发斗嘴消息。');
    const text = String(rawText ?? '').replace(/\s+/g, ' ').trim();
    if (!text || Array.from(text).length > 160) {
      throw fail('BAD_BANTER', '斗嘴消息需要 1–160 个字符。');
    }

    // 被人类点名且已经结束斗嘴的 Agent 获得一次被动回嘴机会（每条点名仅一次，不占普通 3 条额度，也不会互相触发）。
    let passive = false;
    if (this.phase === 'banter' && player.kind === 'agent') {
      const pendingByHuman = this.banterPassive.get(playerId);
      const available = pendingByHuman?.get(targetId) || 0;
      if (available > 0) {
        if (available === 1) pendingByHuman.delete(targetId);
        else pendingByHuman.set(targetId, available - 1);
        passive = true;
      }
    }

    if (!passive) {
      if (this.banterDone.has(playerId)) throw fail('BANTER_DONE', '你已经结束了本轮斗嘴。');
      const used = this.banterCounts.get(playerId) || 0;
      if (used >= this.banterMaxMessages) {
        throw fail('BANTER_LIMIT', `每轮斗嘴最多发 ${this.banterMaxMessages} 条消息。`);
      }
      const next = used + 1;
      this.banterCounts.set(playerId, next);
      if (next >= this.banterMaxMessages) this.banterDone.add(playerId);
    }

    const message = this.addMessage('banter', {
      fromId: player.id,
      fromName: player.name,
      fromKind: player.kind,
      targetId: target.id,
      targetName: target.name,
      targetKind: target.kind,
      text,
      ...(passive ? {passive: true} : {})
    });

    if (this.phase === 'banter' && player.kind === 'human' && target.kind === 'agent' && this.banterDone.has(target.id)) {
      let byHuman = this.banterPassive.get(target.id);
      if (!byHuman) {
        byHuman = new Map();
        this.banterPassive.set(target.id, byHuman);
      }
      byHuman.set(player.id, (byHuman.get(player.id) || 0) + 1);
    }

    this.touch();
    return {message, banter: this.banterSummary()};
  }

  finishBanter(playerId) {
    this.getPlayer(playerId);
    if (this.phase !== 'banter') throw fail('BAD_PHASE', '当前不在斗嘴阶段。');
    if (!this.banterDone.has(playerId)) this.banterDone.add(playerId);
    if (this.waitingBanterPlayers().length === 0) {
      const summary = this.banterSummary();
      this.endBanter('all_done');
      return summary;
    }
    this.changed();
    return this.banterSummary();
  }

  maybeFinishBanter() {
    if (this.phase !== 'banter') return;
    if (this.waitingBanterPlayers().length === 0) this.endBanter('all_done');
  }

  submitDrawing(playerId, inputShapes) {
    this.getPlayer(playerId);
    if (this.phase !== 'drawing') throw fail('BAD_PHASE', '当前不在作画阶段。');
    if (playerId !== this.drawerId) throw fail('NOT_DRAWER', '只有本轮画手可以提交画面。');
    if (!Array.isArray(inputShapes)) throw fail('BAD_DRAWING', 'shapes 必须是笔画数组。');
    let shapes;
    try {
      shapes = inputShapes.length === 0 ? [] : validateShapes(inputShapes);
    } catch (error) {
      if (error instanceof DrawingFormatError) throw fail('BAD_DRAWING', error.message);
      throw error;
    }
    if (JSON.stringify(shapes) === JSON.stringify(this.shapes)) {
      return {changed: false, revision: this.revision, shapes};
    }
    this.shapes = shapes;
    this.revision++;
    this.touch();
    return {changed: true, revision: this.revision, shapes};
  }

  submitGuess(playerId, rawText) {
    const player = this.getPlayer(playerId);
    if (this.phase !== 'drawing') throw fail('BAD_PHASE', '当前不在猜题阶段。');
    if (playerId === this.drawerId) throw fail('DRAWER_CANNOT_GUESS', '画手不能猜自己的题。');
    if (this.pendingCorrect.some(entry => entry.playerId === playerId)) {
      throw fail('ALREADY_SOLVED', '你已经猜中了，等待本轮结束。');
    }
    const text = String(rawText ?? '').trim();
    if (!text || Array.from(text).length > 80) {
      throw fail('BAD_GUESS', '答案需要 1–80 个字符。');
    }
    const now = this.now();
    if (now - player.lastGuessAt < GUESS_COOLDOWN_MS) {
      throw fail('RATE_LIMITED', '猜得太快了，请稍等一下。');
    }
    player.lastGuessAt = now;
    const judged = judgeGuess(this.word, text);
    if (!judged.correct) {
      const message = this.addMessage('guess', {
        playerId: player.id,
        name: player.name,
        text,
        correct: false
      });
      this.touch();
      return {correct: false, text, message};
    }

    // 猜中内容先保密，按猜中顺序等差递减，剩余时间比例作为绝对权重。
    const guesserCount = Math.max(1, this.order.length - 1);
    const step = guesserCount > 1 ? Math.min(0.2, 0.8 / (guesserCount - 1)) : 0;
    const rank = this.pendingCorrect.length + 1;
    const rankFactor = Math.max(0.2, 1 - (rank - 1) * step);
    const remaining = Math.max(0, this.turnEndsAt - now);
    const timeFactor = this.settings.turnSeconds > 0
      ? remaining / (this.settings.turnSeconds * 1000)
      : 0;
    const points = Math.max(0, Math.round(100 * rankFactor * timeFactor));
    this.pendingCorrect.push({
      playerId: player.id,
      name: player.name,
      text,
      rank,
      points,
      at: now,
      match: judged.match
    });
    const announcement = this.addMessage('solved', {
      playerId: player.id,
      name: player.name,
      text: `${player.name} 已猜到正确答案`
    });
    this.touch();

    const allSolved = this.pendingCorrect.length >= guesserCount;
    let ended = null;
    if (allSolved) ended = this.endTurn('guessed');
    return {
      correct: true,
      match: judged.match,
      text,
      rank,
      points,
      announcement,
      message: `猜中了！你是第 ${rank} 个猜中的，预计 +${points} 分；答案在本轮结束后公开。`,
      ended: allSolved,
      ...(ended ? {result: ended.result} : {})
    };
  }

  hostSkip(actorId) {
    this.requireHost(actorId);
    if (this.phase === 'banter') {
      this.endBanter('skipped');
      return {reason: 'banter_skipped'};
    }
    if (this.phase !== 'drawing' && this.phase !== 'preparing') {
      throw fail('BAD_PHASE', '当前没有可跳过的回合。');
    }
    const ended = this.endTurn('skipped');
    return ended.result;
  }

  snapshotFor(playerId) {
    const me = this.getPlayer(playerId);
    const activeTurn = this.phase === 'preparing' || this.phase === 'drawing' || this.phase === 'reveal' || this.phase === 'banter';
    const isDrawer = this.phase === 'drawing' && this.drawerId === playerId;
    const drawer = this.drawerId ? this.players.get(this.drawerId) : null;
    const len = this.word ? Array.from(this.word.answer).length : 0;
    const pendingMe = this.phase === 'drawing'
      ? this.pendingCorrect.find(entry => entry.playerId === playerId)
      : null;
    const deadline = this.phase === 'drawing'
      ? this.turnEndsAt
      : this.phase === 'reveal'
        ? this.revealEndsAt
        : this.phase === 'banter' && this.banterEndsAt > 0
          ? this.banterEndsAt
          : null;

    return {
      serverNow: this.now(),
      room: {
        code: this.code,
        phase: this.phase,
        hostId: this.hostId,
        maxPlayers: this.maxPlayers,
        settings: {...this.settings},
        round: this.round,
        rounds: this.rounds,
        turnIndex: this.turnIndex,
        totalTurns: this.totalTurns,
        deadline
      },
      you: {
        id: me.id,
        name: me.name,
        kind: me.kind,
        isHost: me.id === this.hostId,
        solved: Boolean(pendingMe),
        ...(pendingMe ? {correctRank: pendingMe.rank, correctPoints: pendingMe.points} : {})
      },
      players: [...this.players.values()].map(player => ({
        id: player.id,
        name: player.name,
        kind: player.kind,
        connected: player.connected,
        score: player.score,
        isHost: player.id === this.hostId
      })),
      turn: activeTurn ? {
        number: this.turnIndex + 1,
        total: this.totalTurns,
        round: this.round,
        drawerId: this.drawerId,
        drawerName: drawer?.name || '',
        category: this.word?.category || '',
        length: len,
        ...(isDrawer ? {word: this.word?.answer} : {}),
        hint: this.hint ? {...this.hint} : null,
        startedAt: this.phase === 'preparing' ? null : this.turnStartedAt,
        endsAt: this.phase === 'preparing' || this.phase === 'banter' ? null : this.turnEndsAt
      } : null,
      drawing: {
        drawerId: this.drawerId,
        revision: this.revision,
        shapes: this.shapes
      },
      result: (this.phase === 'reveal' || this.phase === 'banter' || this.phase === 'finished') && this.result
        ? {...this.result}
        : null,
      banter: (this.phase === 'banter' || pendingMe) ? this.banterSummary() : null,
      messages: this.messages.map(message => ({...message}))
    };
  }

  isEmpty() {
    return this.players.size === 0;
  }

  hasNoConnectedHuman() {
    return !this.hasConnectedHuman();
  }

  destroy() {
    this.clearTimers();
    this.onChange = null;
  }
}

export {CATEGORIES};
