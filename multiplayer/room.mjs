import {randomUUID, randomBytes, randomInt, timingSafeEqual} from 'node:crypto';
import {
  CATEGORIES,
  getWordLevels,
  getWordPool,
  judgeGuess
} from '../lib/words.mjs';
import {validateShapes, DrawingFormatError} from '../lib/shapes.mjs';

export const DEFAULT_SETTINGS = Object.freeze({
  mode: 'classic',
  relaySource: 'random',
  category: '动物',
  level: 'easy',
  rounds: 1,
  turnSeconds: 90
});

const RELAY_WORD_MAX_LENGTH = 16;
const RELAY_GUESS_MAX_LENGTH = 80;

function relayRoutes(ids) {
  // Mirrors lib/relay.mjs relayRoutes: randomized Latin square so every chain
  // contains every player once and every stage has one task per player.
  const people = shuffle(ids.slice());
  const rows = shuffle(ids.map((_, i) => i));
  const columns = shuffle(ids.map((_, i) => i));
  return rows.map(r => columns.map(c => people[(r + c) % ids.length]));
}

function tallyPassVotes(votes) {
  const values = Object.values(votes || {});
  const cast = values.filter(vote => vote.status === 'submitted');
  const yes = cast.filter(vote => vote.pass).length;
  const no = cast.length - yes;
  return {
    yes,
    no,
    abstained: values.filter(vote => vote.status === 'abstained').length,
    passed: cast.length ? yes > no : null,
    automatic: false
  };
}

function tallyCulpritVotes(votes) {
  const counts = {};
  for (const vote of Object.values(votes || {})) {
    if (vote.status === 'submitted' && vote.targetId) {
      counts[vote.targetId] = (counts[vote.targetId] || 0) + 1;
    }
  }
  const highest = Math.max(0, ...Object.values(counts));
  return {
    counts,
    highest,
    winners: highest ? Object.keys(counts).filter(id => counts[id] === highest) : []
  };
}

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
  const next = {...DEFAULT_SETTINGS, ...current};
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw fail('BAD_SETTINGS', '房间设置格式无效。');
  }
  if ('mode' in input) next.mode = input.mode;
  if ('relaySource' in input) next.relaySource = input.relaySource;
  if ('category' in input) next.category = input.category;
  if ('level' in input) next.level = input.level;
  else if ('category' in input && input.category !== current.category) next.level = 'easy';
  if ('rounds' in input) next.rounds = input.rounds;
  if ('turnSeconds' in input) next.turnSeconds = input.turnSeconds;

  if (!['classic', 'relay'].includes(next.mode)) {
    throw fail('BAD_SETTINGS', '玩法模式无效。');
  }
  if (!['random', 'custom'].includes(next.relaySource)) {
    throw fail('BAD_SETTINGS', '接龙起始词来源无效。');
  }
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
    relayAdvanceDelayMs = 1200,
    relayStageTimeoutMs = 0,
    relayRevealMs = 3500,
    relayReviewDelayMs = 5000,
    relayVoteTimeoutMs = 90000,
    now = () => Date.now(),
    onChange = null
  } = {}) {
    this.code = code;
    this.maxPlayers = Math.max(2, Math.min(MAX_PLAYERS_HARD_LIMIT, maxPlayers));
    this.revealDelayMs = revealDelayMs;
    this.prepareTimeoutMs = prepareTimeoutMs;
    this.banterTimeoutMs = banterTimeoutMs;
    this.banterMaxMessages = banterMaxMessages;
    this.relayAdvanceDelayMs = relayAdvanceDelayMs;
    this.relayStageTimeoutMs = relayStageTimeoutMs;
    this.relayRevealMs = relayRevealMs;
    this.relayReviewDelayMs = relayReviewDelayMs;
    this.relayVoteTimeoutMs = relayVoteTimeoutMs;
    this.now = now;
    this.onChange = onChange;

    this.players = new Map();
    this.hostId = null;
    this.phase = 'lobby';
    this.mode = 'classic';
    this.settings = {...DEFAULT_SETTINGS};
    this.relay = null;
    this.relayAdvanceTimer = null;
    this.relayStageTimer = null;
    this.relayRevealTimer = null;
    this.relayReviewTimer = null;
    this.relayVoteTimer = null;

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
    clearTimeout(this.relayAdvanceTimer);
    clearTimeout(this.relayStageTimer);
    clearTimeout(this.relayRevealTimer);
    clearTimeout(this.relayReviewTimer);
    clearTimeout(this.relayVoteTimer);
    this.turnTimer = this.hintTimer = this.nextTimer = this.prepareTimer = this.banterTimer = this.relayAdvanceTimer = this.relayStageTimer = this.relayRevealTimer = this.relayReviewTimer = this.relayVoteTimer = null;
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
    if (!noHuman && this.phase === 'relay-review' && this.relay?.review &&
        ['pass-vote', 'culprit-vote'].includes(this.relay.review.stage)) {
      const review = this.relay.review;
      const votes = review.stage === 'pass-vote' ? review.passVotes : review.culpritVotes;
      if (votes?.[playerId]?.status === 'waiting') {
        votes[playerId] = {status: 'abstained', reason: '掉线弃权'};
        this.changed();
        this.settleRelayReviewVotes();
      }
    }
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

    const relayMode = this.settings.mode === 'relay';
    const totalTurns = this.players.size * this.settings.rounds;
    if (relayMode) {
      if (this.settings.relaySource === 'random') {
        const pool = getWordPool(this.settings.category, this.settings.level);
        if (pool.length < this.players.size) {
          throw fail('NOT_ENOUGH_WORDS', `这个题库只有 ${pool.length} 个词，不够本局使用。`);
        }
      }
    } else {
      const pool = getWordPool(this.settings.category, this.settings.level);
      if (pool.length < totalTurns) {
        throw fail('NOT_ENOUGH_WORDS', `这个题库只有 ${pool.length} 个词，不够本局使用，请减少轮数。`);
      }
    }

    this.clearTimers();
    this.prepareEndsAt = 0;
    this.turnStartedAt = 0;
    this.turnEndsAt = 0;
    this.revealEndsAt = 0;
    this.banterStartedAt = 0;
    this.banterEndsAt = 0;
    this.banterCounts = new Map();
    this.banterDone = new Set();
    this.banterPassive = new Map();
    this.pendingCorrect = [];
    this.relay = null;
    this.result = null;
    this.round = 0;
    this.drawerId = null;
    this.word = null;
    this.hint = null;
    this.shapes = [];
    this.revision++;
    this.messages = [];
    this.relayReviewTimer = null;
    this.relayVoteTimer = null;

    for (const player of this.players.values()) {
      player.score = 0;
      player.lastGuessAt = 0;
    }

    if (relayMode) {
      this.mode = 'relay';
      this.rounds = 0;
      this.totalTurns = 0;
      this.deck = [];
      const ids = [...this.players.keys()];
      const routes = relayRoutes(ids);
      const totalStages = ids.length;
      this.addMessage('system', {text: `传画接龙开始：${ids.length} 位玩家，共 ${totalStages} 棒`});
      if (this.settings.relaySource === 'custom') {
        this.relay = {
          source: 'custom',
          routes,
          totalStages,
          totalPlayers: ids.length,
          names: Object.fromEntries([...this.players.values()].map(player => [player.id, player.name])),
          submittedWords: new Map(),
          chains: [],
          tasks: new Map(),
          stage: -1,
          reviews: [],
          review: null,
          reveal: null
        };
        this.phase = 'relay-word';
        this.addMessage('system', {text: '先想一个词：每位玩家提交一个起始词（不计入接龙棒次）'});
        this.changed();
        return null;
      }
      const pool = getWordPool(this.settings.category, this.settings.level);
      const answers = shuffle(pool.slice()).slice(0, ids.length).map(entry => entry.answer);
      this.relay = {
        source: 'random',
        routes,
        totalStages,
        totalPlayers: ids.length,
        names: Object.fromEntries([...this.players.values()].map(player => [player.id, player.name])),
        submittedWords: new Map(),
        stage: -1,
        tasks: new Map(),
        reviews: [],
        review: null,
        reveal: null,
        chains: routes.map((route, index) => ({
          id: randomUUID(),
          ownerId: route[0],
          route,
          answer: answers[index],
          steps: []
        }))
      };
      this.beginRelayStage(0);
      return null;
    }

    this.mode = 'classic';
    const pool = getWordPool(this.settings.category, this.settings.level);
    this.deck = shuffle(pool.slice()).slice(0, totalTurns);
    this.rounds = this.settings.rounds;
    this.totalTurns = totalTurns;
    this.order = shuffle([...this.players.keys()]);
    this.addMessage('system', {text: `新一局开始：${this.players.size} 名玩家，共 ${totalTurns} 题`});
    this.beginPreparing(0);
    return null;
  }

  relayWordNormalize(raw) {
    const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!text || Array.from(text).length > RELAY_WORD_MAX_LENGTH) {
      throw fail('BAD_WORD', `起始词需要 1–${RELAY_WORD_MAX_LENGTH} 个字符。`);
    }
    if (/[\u0000-\u001f\u007f]/.test(text)) throw fail('BAD_WORD', '起始词包含不可用字符。');
    return text;
  }

  fillMissingRelayWords() {
    const missing = [...this.players.keys()].filter(id => !this.relay.submittedWords.has(id));
    if (!missing.length) return 0;
    const pool = shuffle(getWordPool(this.settings.category, this.settings.level).slice()).map(entry => entry.answer);
    const used = new Set([...this.relay.submittedWords.values()].map(word => word.toLowerCase()));
    let poolIndex = 0;
    for (const id of missing) {
      let word = '';
      while (poolIndex < pool.length) {
        const candidate = pool[poolIndex++];
        if (!used.has(candidate.toLowerCase())) {
          word = candidate;
          break;
        }
      }
      if (!word) word = `随机词${poolIndex}`;
      used.add(word.toLowerCase());
      this.relay.submittedWords.set(id, word);
    }
    return missing.length;
  }

  buildRelayChainsFromWords() {
    const words = shuffle([...this.relay.submittedWords.values()]);
    this.relay.chains = this.relay.routes.map((route, index) => ({
      id: randomUUID(),
      ownerId: route[0],
      route,
      answer: words[index],
      steps: []
    }));
    this.relay.submittedWords = new Map();
  }

  submitWord(playerId, rawWord) {
    const player = this.getPlayer(playerId);
    if (this.phase !== 'relay-word' || !this.relay) throw fail('BAD_PHASE', '当前不在收集起始词阶段。');
    const word = this.relayWordNormalize(rawWord);
    const updated = this.relay.submittedWords.has(playerId);
    this.relay.submittedWords.set(playerId, word);
    if (!updated) this.addMessage('system', {text: `${player.name} 已提交起始词`});
    if (this.relay.submittedWords.size >= this.relay.totalPlayers) {
      this.buildRelayChainsFromWords();
      this.beginRelayStage(0);
      return {relay: true, word, started: true};
    }
    this.changed();
    return {
      relay: true,
      word,
      updated,
      started: false,
      submittedCount: this.relay.submittedWords.size,
      total: this.relay.totalPlayers
    };
  }

  beginRelayStage(stage) {
    this.clearTimers();
    this.phase = 'relay';
    this.relay.stage = stage;
    this.relay.tasks = new Map();
    const kind = stage % 2 === 0 ? 'draw' : 'guess';
    this.relay.kind = kind;
    for (const chain of this.relay.chains) {
      const playerId = chain.route[stage];
      const previous = stage > 0 ? chain.steps[stage - 1] : null;
      let input = null;
      let skipReason = '';
      if (kind === 'draw') {
        if (stage === 0) input = {text: chain.answer};
        else if (previous && !previous.skipped && previous.kind === 'guess' && previous.text) input = {text: previous.text};
        else skipReason = '上一棒没有传来词语，本棒留空。';
      } else if (previous && !previous.skipped && previous.kind === 'draw' && Array.isArray(previous.shapes)) {
        input = {shapes: previous.shapes};
      } else {
        skipReason = '上一棒没有传来画作，本棒留空。';
      }
      const task = {playerId, chainId: chain.id, kind, status: input ? 'waiting' : 'skipped', input, skipReason};
      this.relay.tasks.set(playerId, task);
      if (!input) {
        chain.steps[stage] = {
          position: stage,
          playerId,
          kind,
          skipped: true,
          skipReason
        };
      }
    }
    this.addMessage('system', {text: `第 ${stage + 1} / ${this.relay.totalStages} 棒 · 全员${kind === 'draw' ? '画图' : '猜词'}`});

    if (this.relayStageTimeoutMs > 0) {
      this.relayStageTimer = setTimeout(() => {
        this.relayStageTimer = null;
        if (this.phase === 'relay' && this.relay.stage === stage) {
          this.skipRelayStage('等待超时，未交卷内容留空。');
        }
      }, this.relayStageTimeoutMs);
      this.relayStageTimer.unref?.();
    }

    this.changed();
    if (this.relayStageReady()) this.scheduleRelayAdvance();
  }

  relayStageReady() {
    if (this.phase !== 'relay' || !this.relay) return false;
    return [...this.relay.tasks.values()].every(task => task.status === 'submitted' || task.status === 'skipped');
  }

  scheduleRelayAdvance() {
    if (this.phase !== 'relay' || !this.relay || this.relayAdvanceTimer) return;
    this.relayAdvanceTimer = setTimeout(() => {
      this.relayAdvanceTimer = null;
      if (this.phase === 'relay') this.advanceRelayStage();
    }, this.relayAdvanceDelayMs);
    this.relayAdvanceTimer.unref?.();
  }

  advanceRelayStage() {
    if (this.phase !== 'relay' || !this.relay) return;
    clearTimeout(this.relayAdvanceTimer);
    clearTimeout(this.relayStageTimer);
    this.relayAdvanceTimer = null;
    this.relayStageTimer = null;
    const nextStage = this.relay.stage + 1;
    if (nextStage >= this.relay.totalStages) {
      this.beginRelayReveal(0);
      return;
    }
    this.beginRelayStage(nextStage);
  }

  finishRelay() {
    if (!this.relay || !['relay', 'relay-reveal', 'relay-review', 'banter'].includes(this.phase)) return;
    this.clearTimers();
    this.phase = 'finished';
    this.relay.review = null;
    this.relay.reveal = null;
    this.addMessage('system', {text: '接龙完成！已展开所有接龙链。'});
    this.changed();
  }

  beginRelayReveal(chainIndex) {
    if (!this.relay || !this.relay.chains[chainIndex]) return;
    this.clearTimers();
    this.phase = 'relay-reveal';
    this.relay.review = null;
    const chain = this.relay.chains[chainIndex];
    this.relay.reveal = {
      chainIndex,
      stepIndex: 0,
      totalSteps: chain.route.length,
      paused: false,
      startedAt: this.now(),
      stepStartedAt: this.now(),
      nextAt: 0
    };
    const owner = this.relay.names?.[chain.ownerId] || this.players.get(chain.ownerId)?.name || '';
    this.addMessage('system', {
      text: `第 ${chainIndex + 1}/${this.relay.chains.length} 条链揭晓：${owner} 的接龙（共 ${this.relay.reveal.totalSteps} 棒）`
    });
    this.scheduleRevealNext();
    this.changed();
  }

  scheduleRevealNext() {
    clearTimeout(this.relayRevealTimer);
    this.relayRevealTimer = null;
    const reveal = this.relay?.reveal;
    if (!reveal) return;
    if (reveal.paused || !(this.relayRevealMs > 0)) {
      reveal.nextAt = 0;
      return;
    }
    reveal.nextAt = this.now() + this.relayRevealMs;
    this.relayRevealTimer = setTimeout(() => {
      this.relayRevealTimer = null;
      if (this.phase === 'relay-reveal' && this.relay?.reveal) this.revealNextInternal();
    }, this.relayRevealMs);
    this.relayRevealTimer.unref?.();
  }

  revealNextInternal() {
    const reveal = this.relay?.reveal;
    if (!reveal || this.phase !== 'relay-reveal') return;
    if (reveal.stepIndex + 1 >= reveal.totalSteps) {
      const chainIndex = reveal.chainIndex;
      this.relay.reveal = null;
      clearTimeout(this.relayRevealTimer);
      this.relayRevealTimer = null;
      this.beginRelayReview(chainIndex);
      return;
    }
    reveal.stepIndex += 1;
    reveal.stepStartedAt = this.now();
    this.scheduleRevealNext();
    this.changed();
  }

  revealNext(actorId) {
    this.requireHost(actorId);
    if (this.phase !== 'relay-reveal' || !this.relay?.reveal) {
      throw fail('BAD_PHASE', '当前不在接龙揭晓阶段。');
    }
    this.revealNextInternal();
    return {reveal: this.relay.reveal ? {...this.relay.reveal} : null};
  }

  toggleRevealPause(actorId) {
    this.requireHost(actorId);
    const reveal = this.relay?.reveal;
    if (this.phase !== 'relay-reveal' || !reveal) {
      throw fail('BAD_PHASE', '当前不在接龙揭晓阶段。');
    }
    reveal.paused = !reveal.paused;
    if (reveal.paused) {
      clearTimeout(this.relayRevealTimer);
      this.relayRevealTimer = null;
      reveal.nextAt = 0;
    } else {
      this.scheduleRevealNext();
    }
    this.changed();
    return {paused: reveal.paused, nextAt: reveal.nextAt || null};
  }

  resetRelayVotes() {
    const votes = {};
    for (const player of this.players.values()) {
      votes[player.id] = player.connected
        ? {status: 'waiting'}
        : {status: 'abstained', reason: '掉线弃权'};
    }
    return votes;
  }

  armRelayVoteTimer() {
    clearTimeout(this.relayVoteTimer);
    this.relayVoteTimer = null;
    if (!(this.relayVoteTimeoutMs > 0)) return;
    this.relayVoteTimer = setTimeout(() => {
      this.relayVoteTimer = null;
      if (this.phase === 'relay-review' && this.relay?.review &&
          ['pass-vote', 'culprit-vote'].includes(this.relay.review.stage)) {
        this.abstainPendingRelayVotes('投票超时，未投票记为弃权');
        this.settleRelayReviewVotes();
      }
    }, this.relayVoteTimeoutMs);
    this.relayVoteTimer.unref?.();
  }

  abstainPendingRelayVotes(reason) {
    const review = this.relay?.review;
    if (!review) return;
    const votes = review.stage === 'pass-vote'
      ? review.passVotes
      : review.stage === 'culprit-vote'
        ? review.culpritVotes
        : null;
    if (!votes) return;
    for (const [id, vote] of Object.entries(votes)) {
      if (vote.status === 'waiting') votes[id] = {status: 'abstained', reason};
    }
  }

  beginRelayReview(chainIndex) {
    if (!this.relay || !this.relay.chains[chainIndex]) return;
    this.clearTimers();
    clearTimeout(this.relayRevealTimer);
    this.relayRevealTimer = null;
    this.relay.reveal = null;
    const chain = this.relay.chains[chainIndex];
    const last = chain.steps[chain.steps.length - 1];
    const automatic = Boolean(last && last.kind === 'guess' && !last.skipped && last.text === chain.answer);
    const review = {
      chainIndex,
      chainId: chain.id,
      automatic,
      stage: automatic ? 'result' : 'pass-vote',
      passVotes: null,
      culpritVotes: null,
      verdict: automatic ? {yes: 0, no: 0, abstained: 0, passed: true, automatic: true} : null,
      culprits: null,
      startedAt: this.now()
    };
    this.relay.reviews[chainIndex] = review;
    this.relay.review = review;
    this.banterStartedAt = 0;
    this.banterEndsAt = 0;
    this.banterCounts = new Map();
    this.banterDone = new Set();
    this.banterPassive = new Map();
    this.phase = 'relay-review';
    const owner = this.relay.names?.[chain.ownerId] || this.players.get(chain.ownerId)?.name || '';
    this.addMessage('system', {
      text: `第 ${chainIndex + 1}/${this.relay.chains.length} 条链评议 · ${owner} 的接龙 · 原题「${chain.answer}」`
    });
    if (automatic) {
      this.addMessage('system', {text: `第 ${chainIndex + 1} 条链首尾词完全一致，免投票通过！`});
      this.finalizeRelayReview();
      return;
    }
    review.passVotes = this.resetRelayVotes();
    this.addMessage('system', {text: `第 ${chainIndex + 1} 条链首尾不一致，进入过关投票：这条链过不过？`});
    this.armRelayVoteTimer();
    this.changed();
  }

  submitRelayVote(playerId, payload = {}) {
    const player = this.getPlayer(playerId);
    if (this.phase !== 'relay-review' || !this.relay?.review) {
      throw fail('BAD_PHASE', '当前不在接龙评议投票阶段。');
    }
    const review = this.relay.review;
    const voteKind = review.stage === 'pass-vote' ? 'pass' : review.stage === 'culprit-vote' ? 'culprit' : null;
    if (!voteKind) throw fail('BAD_PHASE', '当前不在投票阶段。');
    if (payload.kind && payload.kind !== voteKind) {
      throw fail('BAD_VOTE', voteKind === 'pass' ? '现在需要投“这条链过不过”。' : '现在需要投“最大害群之马”。');
    }
    const votes = voteKind === 'pass' ? review.passVotes : review.culpritVotes;
    const existing = votes?.[playerId];
    if (!existing) throw fail('NO_VOTER', '你没有参与这次投票。');
    if (existing.status !== 'waiting') throw fail('ALREADY_VOTED', '你已经投过票了。');

    const reasonText = typeof payload.reason === 'string'
      ? payload.reason.replace(/\s+/g, ' ').trim().slice(0, 120)
      : '';
    if (payload.abstain) {
      votes[playerId] = {status: 'abstained', ...(reasonText ? {reason: reasonText} : {})};
    } else if (voteKind === 'pass') {
      if (typeof payload.pass !== 'boolean') throw fail('BAD_VOTE', '过关投票必须选择通过或不通过。');
      votes[playerId] = {
        status: 'submitted',
        pass: payload.pass,
        ...(reasonText ? {reason: reasonText} : {})
      };
    } else {
      const chain = this.relay.chains[review.chainIndex];
      if (typeof payload.targetId !== 'string' || !chain.route.includes(payload.targetId)) {
        throw fail('BAD_VOTE', '害群之马只能投本链路线中的一位玩家。');
      }
      votes[playerId] = {
        status: 'submitted',
        targetId: payload.targetId,
        ...(reasonText ? {reason: reasonText} : {})
      };
    }
    const allDone = Object.values(votes).every(vote => vote.status !== 'waiting');
    if (allDone) {
      this.settleRelayReviewVotes();
    } else {
      this.changed();
    }
    return {relay: true, review: true, kind: voteKind, status: votes[playerId].status};
  }

  settleRelayReviewVotes() {
    const review = this.relay?.review;
    if (!review) return;
    clearTimeout(this.relayVoteTimer);
    this.relayVoteTimer = null;
    if (review.stage === 'pass-vote') {
      const verdict = tallyPassVotes(review.passVotes);
      review.verdict = verdict;
      this.addMessage('system', {
        text: `第 ${review.chainIndex + 1} 条链过关投票：${verdict.yes} 通过 / ${verdict.no} 不通过 / ${verdict.abstained} 弃权`
      });
      if (verdict.passed === false) {
        review.stage = 'culprit-vote';
        review.culpritVotes = this.resetRelayVotes();
        this.addMessage('system', {text: `第 ${review.chainIndex + 1} 条链未通过，进入害群之马投票：谁是最大害群之马？`});
        this.armRelayVoteTimer();
        this.changed();
        return;
      }
    } else if (review.stage === 'culprit-vote') {
      review.culprits = tallyCulpritVotes(review.culpritVotes);
      this.addMessage('system', {
        text: `第 ${review.chainIndex + 1} 条链害群之马投票结束`
      });
    }
    this.finalizeRelayReview();
  }

  reviewVerdictText(review) {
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

  finalizeRelayReview() {
    const review = this.relay?.review;
    if (!review) return;
    clearTimeout(this.relayVoteTimer);
    this.relayVoteTimer = null;
    review.stage = 'result';
    let text = this.reviewVerdictText(review);
    if (review.culprits?.winners?.length) {
      const names = review.culprits.winners.map(id =>
        this.relay.names?.[id] || this.players.get(id)?.name || '已离开'
      );
      text += ` · 最大害群之马：${names.join('、')}（${review.culprits.highest} 票）`;
      this.addMessage('system', {
        text: `第 ${review.chainIndex + 1} 条链最大害群之马：${names.join('、')}（${review.culprits.highest} 票）`
      });
    } else if (review.culprits) {
      text += ' · 害群之马投票无有效票';
    }
    this.addMessage('system', {text: `第 ${review.chainIndex + 1} 条链评议结果：${text}`});
    const hasConnectedAgent = [...this.players.values()].some(player => player.kind === 'agent' && player.connected);
    if (hasConnectedAgent) {
      this.beginReviewBanter();
    } else {
      this.scheduleRelayReviewNext();
      this.changed();
    }
  }

  scheduleRelayReviewNext() {
    clearTimeout(this.relayReviewTimer);
    this.relayReviewTimer = setTimeout(() => {
      this.relayReviewTimer = null;
      if (this.phase === 'relay-review' && this.relay?.review?.stage === 'result') {
        this.advanceRelayReview();
      }
    }, this.relayReviewDelayMs);
    this.relayReviewTimer.unref?.();
  }

  advanceRelayReview() {
    if (!this.relay?.review) return;
    clearTimeout(this.relayReviewTimer);
    this.relayReviewTimer = null;
    const nextIndex = this.relay.review.chainIndex + 1;
    if (nextIndex < this.relay.chains.length) {
      this.beginRelayReveal(nextIndex);
    } else {
      this.finishRelay();
    }
  }

  beginReviewBanter() {
    const review = this.relay?.review;
    if (!review) return;
    this.clearTimers();
    const hasConnectedAgent = [...this.players.values()].some(player => player.kind === 'agent' && player.connected);
    if (!hasConnectedAgent) {
      this.scheduleRelayReviewNext();
      this.changed();
      return;
    }
    const now = this.now();
    this.phase = 'banter';
    this.banterStartedAt = now;
    this.banterEndsAt = this.banterTimeoutMs > 0 ? now + this.banterTimeoutMs : 0;
    this.addMessage('system', {text: `第 ${review.chainIndex + 1} 条链 · 斗嘴模式开启：每位玩家最多 ${this.banterMaxMessages} 条公开消息`});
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

  skipCurrentRelayStage(reason = '房主跳过了未交卷内容。') {
    if (this.phase !== 'relay' || !this.relay) return;
    const stage = this.relay.stage;
    const kind = stage % 2 === 0 ? 'draw' : 'guess';
    for (const chain of this.relay.chains) {
      const playerId = chain.route[stage];
      const task = this.relay.tasks.get(playerId);
      if (!task || (task.status !== 'waiting' && task.status !== 'submitted')) continue;
      if (task.status === 'waiting') {
        chain.steps[stage] = {
          position: stage,
          playerId,
          kind,
          skipped: true,
          skipReason: '房主跳过，本棒留空。'
        };
        task.status = 'skipped';
        task.skipReason = '房主跳过，本棒留空。';
      }
    }
    this.addMessage('system', {text: `第 ${stage + 1} 棒：房主跳过了未交卷任务`});
    clearTimeout(this.relayAdvanceTimer);
    clearTimeout(this.relayStageTimer);
    this.relayAdvanceTimer = null;
    this.relayStageTimer = null;
    this.advanceRelayStage();
  }

  submitRelayDrawing(playerId, inputShapes) {
    const player = this.getPlayer(playerId);
    const task = this.relay.tasks.get(playerId);
    if (!task) throw fail('NO_TASK', '这一棒没有你的任务。');
    if (task.kind !== 'draw') throw fail('BAD_TASK', '你这一棒的任务是猜词，不是画图。');
    if (task.status !== 'waiting') throw fail('ALREADY_SUBMITTED', '你这一棒已经交卷或已留空。');
    if (!Array.isArray(inputShapes)) throw fail('BAD_DRAWING', 'shapes 必须是笔画数组。');
    let shapes;
    try {
      shapes = validateShapes(inputShapes);
    } catch (error) {
      if (error instanceof DrawingFormatError) throw fail('BAD_DRAWING', error.message);
      throw error;
    }
    const chain = this.relay.chains.find(item => item.id === task.chainId);
    chain.steps[this.relay.stage] = {
      position: this.relay.stage,
      playerId,
      kind: 'draw',
      shapes
    };
    task.status = 'submitted';
    task.input = null;
    this.touch();
    this.changed();
    if (this.relayStageReady()) this.scheduleRelayAdvance();
    return {relay: true, ok: true, stage: this.relay.stage, kind: 'draw', status: 'submitted'};
  }

  submitRelayGuess(playerId, rawText) {
    this.getPlayer(playerId);
    const task = this.relay.tasks.get(playerId);
    if (!task) throw fail('NO_TASK', '这一棒没有你的任务。');
    if (task.kind !== 'guess') throw fail('BAD_TASK', '你这一棒的任务是画图，不是猜词。');
    if (task.status !== 'waiting') throw fail('ALREADY_SUBMITTED', '你这一棒已经交卷或已留空。');
    const text = String(rawText ?? '').replace(/\s+/g, ' ').trim();
    if (!text || Array.from(text).length > RELAY_GUESS_MAX_LENGTH) {
      throw fail('BAD_GUESS', `接龙猜词需要 1–${RELAY_GUESS_MAX_LENGTH} 个字符。`);
    }
    if (/[\u0000-\u001f\u007f]/.test(text)) throw fail('BAD_GUESS', '接龙猜词包含不可用字符。');
    const chain = this.relay.chains.find(item => item.id === task.chainId);
    chain.steps[this.relay.stage] = {
      position: this.relay.stage,
      playerId,
      kind: 'guess',
      text
    };
    task.status = 'submitted';
    task.input = null;
    this.touch();
    this.changed();
    if (this.relayStageReady()) this.scheduleRelayAdvance();
    return {relay: true, ok: true, stage: this.relay.stage, kind: 'guess', status: 'submitted', text};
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
    if (this.mode === 'relay' && this.relay?.review) {
      this.advanceRelayReview();
      return;
    }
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
    if (this.phase === 'relay') return this.submitRelayDrawing(playerId, inputShapes);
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
    if (this.phase === 'relay') return this.submitRelayGuess(playerId, rawText);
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
    if (this.phase === 'relay-word' && this.relay) {
      const filled = this.fillMissingRelayWords();
      if (filled) this.addMessage('system', {text: `未提交的起始词已用题库随机词补全（${filled} 个）`});
      this.buildRelayChainsFromWords();
      this.beginRelayStage(0);
      return {reason: 'relay_words_filled'};
    }
    if (this.phase === 'relay' && this.relay) {
      this.skipCurrentRelayStage();
      return {reason: 'relay_stage_skipped'};
    }
    if (this.phase === 'relay-reveal' && this.relay?.reveal) {
      const chainIndex = this.relay.reveal.chainIndex;
      this.relay.reveal = null;
      clearTimeout(this.relayRevealTimer);
      this.relayRevealTimer = null;
      this.beginRelayReview(chainIndex);
      return {reason: 'relay_reveal_skipped'};
    }
    if (this.phase === 'relay-review' && this.relay?.review) {
      const review = this.relay.review;
      if (review.stage === 'pass-vote' || review.stage === 'culprit-vote') {
        this.abstainPendingRelayVotes('房主跳过投票，未投票记为弃权');
        this.settleRelayReviewVotes();
        return {reason: 'relay_vote_skipped'};
      }
      if (review.stage === 'result') {
        this.advanceRelayReview();
        return {reason: 'relay_review_skipped'};
      }
    }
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

  publicRelayChain(chain, chainIndex) {
    const nameOf = id => this.relay.names?.[id] || this.players.get(id)?.name || '已离开';
    return {
      id: chain.id,
      chainIndex,
      ownerId: chain.ownerId,
      ownerName: nameOf(chain.ownerId),
      answer: chain.answer,
      route: chain.route.map(id => ({id, name: nameOf(id)})),
      steps: chain.steps.map(step => step ? {
        position: step.position,
        playerId: step.playerId,
        playerName: nameOf(step.playerId),
        kind: step.kind,
        skipped: Boolean(step.skipped),
        ...(step.skipReason ? {skipReason: step.skipReason} : {}),
        ...(step.kind === 'draw'
          ? {shapes: step.skipped ? [] : structuredClone(step.shapes || [])}
          : {text: step.skipped ? '' : step.text || ''})
      } : null)
    };
  }

  publicVoteRecords(votes, kind) {
    if (!votes) return null;
    const nameOf = id => this.relay.names?.[id] || this.players.get(id)?.name || '已离开';
    return Object.entries(votes).map(([id, vote]) => ({
      playerId: id,
      playerName: nameOf(id),
      status: vote.status,
      ...(vote.status === 'submitted'
        ? kind === 'pass' ? {pass: vote.pass} : {targetId: vote.targetId, targetName: nameOf(vote.targetId)}
        : {}),
      ...(vote.reason ? {reason: vote.reason} : {})
    }));
  }

  publicRelayReview(review) {
    if (!review) return null;
    const nameOf = id => this.relay.names?.[id] || this.players.get(id)?.name || '已离开';
    return {
      chainIndex: review.chainIndex,
      automatic: review.automatic,
      verdict: review.verdict ? {...review.verdict} : null,
      culprits: review.culprits ? {
        highest: review.culprits.highest,
        winners: review.culprits.winners.map(id => ({id, name: nameOf(id)})),
        counts: Object.fromEntries(Object.entries(review.culprits.counts || {}).map(([id, count]) => [id, count]))
      } : null,
      passVotes: this.publicVoteRecords(review.passVotes, 'pass'),
      culpritVotes: this.publicVoteRecords(review.culpritVotes, 'culprit')
    };
  }

  relayReviewSnapshotFor(playerId) {
    const review = this.relay?.review;
    if (!review) return null;
    const chain = this.relay.chains[review.chainIndex];
    const nameOf = id => this.relay.names?.[id] || this.players.get(id)?.name || '已离开';
    const snapshot = {
      chainIndex: review.chainIndex,
      totalChains: this.relay.chains.length,
      stage: review.stage,
      automatic: review.automatic,
      chain: this.publicRelayChain(chain, review.chainIndex),
      verdict: review.verdict ? {...review.verdict} : null,
      culprits: review.culprits ? {
        highest: review.culprits.highest,
        winners: review.culprits.winners.map(id => ({id, name: nameOf(id)})),
        counts: Object.fromEntries(Object.entries(review.culprits.counts || {}).map(([id, count]) => [id, count]))
      } : null,
      vote: null,
      passVotes: null,
      culpritVotes: null
    };
    if (review.stage === 'pass-vote' || review.stage === 'culprit-vote') {
      const isPass = review.stage === 'pass-vote';
      const votes = isPass ? review.passVotes : review.culpritVotes;
      const mine = votes?.[playerId];
      snapshot.vote = {
        kind: isPass ? 'pass' : 'culprit',
        doneCount: Object.values(votes || {}).filter(vote => vote.status !== 'waiting').length,
        total: Object.keys(votes || {}).length,
        targets: isPass ? null : chain.route.map(id => ({id, name: nameOf(id)})),
        you: mine ? {
          status: mine.status,
          ...(mine.status === 'submitted'
            ? isPass ? {pass: mine.pass} : {targetId: mine.targetId, targetName: nameOf(mine.targetId)}
            : {}),
          ...(mine.reason ? {reason: mine.reason} : {})
        } : null
      };
    } else if (review.stage === 'result') {
      snapshot.passVotes = this.publicVoteRecords(review.passVotes, 'pass');
      snapshot.culpritVotes = this.publicVoteRecords(review.culpritVotes, 'culprit');
    }
    return snapshot;
  }

  relaySnapshotFor(playerId) {
    if (!this.relay) return null;
    const nameOf = id => this.relay.names?.[id] || this.players.get(id)?.name || '已离开';
    if (this.phase === 'relay-reveal' && this.relay.reveal) {
      const reveal = this.relay.reveal;
      const chain = this.relay.chains[reveal.chainIndex];
      const prefixChain = {...chain, steps: chain.steps.slice(0, reveal.stepIndex + 1)};
      return {
        source: this.relay.source,
        totalStages: this.relay.totalStages,
        reveal: {
          chainIndex: reveal.chainIndex,
          totalChains: this.relay.chains.length,
          stepIndex: reveal.stepIndex,
          revealedCount: reveal.stepIndex + 1,
          totalSteps: reveal.totalSteps,
          paused: reveal.paused,
          nextAt: reveal.nextAt || null,
          chain: this.publicRelayChain(prefixChain, reveal.chainIndex)
        }
      };
    }
    if (this.relay.review && (this.phase === 'relay-review' || this.phase === 'banter')) {
      return {
        source: this.relay.source,
        totalStages: this.relay.totalStages,
        review: this.relayReviewSnapshotFor(playerId)
      };
    }
    if (this.phase === 'relay-word') {
      const word = this.relay.submittedWords.get(playerId);
      return {
        source: 'custom',
        totalStages: this.relay.totalStages,
        wordPhase: {
          submittedCount: this.relay.submittedWords.size,
          total: this.relay.totalPlayers,
          youSubmitted: Boolean(word),
          yourWord: word || null
        }
      };
    }
    if (this.phase === 'relay') {
      const task = this.relay.tasks.get(playerId);
      const tasks = [...this.relay.tasks.values()];
      return {
        source: this.relay.source,
        stage: this.relay.stage,
        totalStages: this.relay.totalStages,
        kind: this.relay.stage % 2 === 0 ? 'draw' : 'guess',
        doneCount: tasks.filter(item => item.status === 'submitted' || item.status === 'skipped').length,
        totalTasks: tasks.length,
        myTask: task ? {
          kind: task.kind,
          status: task.status,
          input: task.input
            ? task.kind === 'draw'
              ? {text: task.input.text}
              : {shapes: structuredClone(task.input.shapes || [])}
            : null,
          ...(task.skipReason ? {skipReason: task.skipReason} : {})
        } : null
      };
    }
    if (this.phase === 'finished') {
      return {
        source: this.relay.source,
        totalStages: this.relay.totalStages,
        chains: this.relay.chains.map((chain, index) => ({
          ...this.publicRelayChain(chain, index),
          review: this.publicRelayReview(this.relay.reviews?.[index])
        }))
      };
    }
    return null;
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
        : this.phase === 'relay-reveal' && this.relay?.reveal?.nextAt
          ? this.relay.reveal.nextAt
          : this.phase === 'banter' && this.banterEndsAt > 0
            ? this.banterEndsAt
            : null;

    return {
      serverNow: this.now(),
      room: {
        code: this.code,
        phase: this.phase,
        mode: this.mode,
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
      relay: this.relaySnapshotFor(playerId),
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
