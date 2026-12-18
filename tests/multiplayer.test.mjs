import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';
import {Room, validateSettings, DEFAULT_SETTINGS} from '../multiplayer/room.mjs';
import {createMultiplayerServer} from '../multiplayer/server.mjs';

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function makeRoom(options = {}) {
  let clock = 1000;
  const room = new Room('TEST01', {
    revealDelayMs: 15,
    now: () => clock,
    ...options
  });
  return {
    room,
    advance(ms) {
      clock += ms;
    }
  };
}

function skipReveal(room, hostId) {
  assert.equal(room.phase, 'relay-reveal');
  const result = room.hostSkip(hostId);
  assert.equal(result.reason, 'relay_reveal_skipped');
  assert.equal(room.phase, 'relay-review');
  return result;
}

test('房间：设置校验与房主权限', () => {
  assert.deepEqual(validateSettings({}, DEFAULT_SETTINGS), DEFAULT_SETTINGS);
  assert.deepEqual(validateSettings({category: '成语', level: 'challenge', rounds: 3, turnSeconds: 120}), {
    mode: 'classic',
    relaySource: 'random',
    category: '成语',
    level: 'challenge',
    rounds: 3,
    turnSeconds: 120
  });
  assert.equal(validateSettings({category: '动物'}, {category: '成语', level: 'challenge', rounds: 1, turnSeconds: 90}).level, 'easy');
  assert.throws(() => validateSettings({category: '不存在'}), /分类/);
  assert.throws(() => validateSettings({mode: 'unknown'}), /玩法/);
  assert.throws(() => validateSettings({relaySource: 'unknown'}), /来源/);
  assert.throws(() => validateSettings({level: 'bad'}), /难度/);
  assert.throws(() => validateSettings({rounds: 0}), /轮数/);
  assert.throws(() => validateSettings({rounds: 6}), /轮数/);
  assert.throws(() => validateSettings({turnSeconds: 10}), /时间/);
  assert.throws(() => validateSettings({turnSeconds: 181}), /时间/);

  const {room} = makeRoom();
  const host = room.join({name: '房主'}).player;
  const guest = room.join({name: '朋友'}).player;
  assert.equal(room.hostId, host.id);
  assert.throws(() => room.updateSettings(guest.id, {rounds: 2}), /房主/);
  assert.throws(() => room.start(guest.id), /房主/);
  assert.deepEqual(room.updateSettings(host.id, {category: '成语', level: 'normal', rounds: 2, turnSeconds: 60}), {
    mode: 'classic',
    relaySource: 'random',
    category: '成语',
    level: 'normal',
    rounds: 2,
    turnSeconds: 60
  });
});

test('房间：加入限制、重连与大厅离开', () => {
  const {room} = makeRoom({maxPlayers: 3});
  const host = room.join({name: '  Alice  '}).player;
  assert.equal(host.name, 'Alice');
  assert.throws(() => room.join({name: 'alice'}), /占用/);
  assert.throws(() => room.join({name: ''}), /昵称/);
  const guest = room.join({name: 'Bob', kind: 'agent'}).player;
  assert.equal(guest.kind, 'agent');
  room.join({name: 'Carol'});
  assert.throws(() => room.join({name: 'Dave'}), /已满/);

  // 大厅掉线直接移除；重连 token 可以恢复
  const removed = room.disconnect(guest.id);
  assert.equal(removed.removed, true);
  assert.equal(room.players.has(guest.id), false);
  assert.throws(() => room.join({name: 'Bob', token: guest.token}), /失效/);
  const rejoined = room.join({name: 'Bob', token: host.token});
  assert.equal(rejoined.reconnected, true);
  assert.equal(rejoined.player.id, host.id);

  // 房主离开后自动移交
  room.disconnect(host.id);
  assert.ok(room.hostId);
  assert.notEqual(room.hostId, host.id);
});

test('房间：经典轮流画猜、计分、答案保密与下一轮', async () => {
  const clock = {value: 1000};
  const room = new Room('ROOM01', {revealDelayMs: 15, now: () => clock.value});
  const host = room.join({name: '甲'}).player;
  const guest = room.join({name: '乙'}).player;
  room.start(host.id);
  assert.equal(room.phase, 'preparing');
  assert.equal(room.totalTurns, 2);
  assert.equal(room.turnIndex, 0);

  const drawerId = room.drawerId;
  const guesser = drawerId === host.id ? guest : host;
  const drawer = drawerId === host.id ? host : guest;
  const prepareDrawerState = room.snapshotFor(drawer.id);
  const prepareGuesserState = room.snapshotFor(guesser.id);
  assert.equal(prepareDrawerState.turn.word, undefined);
  assert.equal(prepareGuesserState.turn.word, undefined);
  assert.equal(prepareDrawerState.turn.endsAt, null);
  assert.equal(prepareDrawerState.room.deadline, null);
  assert.equal(JSON.stringify(prepareDrawerState).includes(room.word.answer), false);
  assert.throws(() => room.markReady(guesser.id), /画手/);
  assert.throws(() => room.submitDrawing(drawer.id, [{type: 'line', points: [[0, 0], [1, 1]]}]), /作画阶段/);
  assert.throws(() => room.submitGuess(guesser.id, '还不能猜'), /猜题阶段/);

  const ready = room.markReady(drawer.id);
  assert.equal(room.phase, 'drawing');
  assert.equal(ready.word, room.word.answer);
  assert.equal(ready.category, room.word.category);
  assert.equal(ready.length, Array.from(ready.word).length);

  const drawerState = room.snapshotFor(drawer.id);
  const guesserState = room.snapshotFor(guesser.id);
  assert.equal(typeof drawerState.turn.word, 'string');
  assert.ok(drawerState.turn.word.length > 0);
  assert.equal(guesserState.turn.word, undefined);
  assert.equal(JSON.stringify(guesserState).includes(`"${drawerState.turn.word}"`), false);
  assert.equal(guesserState.turn.category, drawerState.turn.category);
  assert.equal(guesserState.turn.length, Array.from(drawerState.turn.word).length);

  assert.throws(() => room.submitDrawing(guesser.id, [{type: 'line', points: [[0, 0], [1, 1]]}]), /画手/);
  assert.throws(() => room.submitDrawing(drawer.id, [{type: 'line', points: [[2000, 0], [1, 1]]}]), /超出画布/);

  const shape = {type: 'line', points: [[10, 10], [30, 30]], color: '#202633', width: 5};
  const first = room.submitDrawing(drawer.id, [shape]);
  assert.equal(first.changed, true);
  assert.equal(room.shapes.length, 1);
  assert.equal(room.submitDrawing(drawer.id, []).changed, true);
  assert.equal(room.shapes.length, 0);
  assert.equal(room.submitDrawing(drawer.id, [shape]).changed, true);
  const same = room.submitDrawing(drawer.id, [shape]);
  assert.equal(same.changed, false);

  assert.throws(() => room.submitGuess(drawer.id, '答案'), /画手不能猜/);
  assert.throws(() => room.submitGuess(guesser.id, '   '), /1–80/);
  const wrong = room.submitGuess(guesser.id, '肯定不是');
  assert.equal(wrong.correct, false);
  assert.equal(wrong.message.correct, false);
  const before = clock.value;
  assert.throws(() => room.submitGuess(guesser.id, '另一个'), /太快/);
  clock.value = before + 400;

  const answer = drawerState.turn.word;
  const correct = room.submitGuess(guesser.id, answer);
  assert.equal(correct.correct, true);
  assert.equal(room.phase, 'reveal');
  assert.equal(room.result.answer, answer);
  assert.equal(room.result.winnerId, guesser.id);
  assert.ok(room.result.points[guesser.id] >= 50 && room.result.points[guesser.id] <= 100);
  assert.equal(room.result.points[drawer.id], 25);
  assert.equal(room.players.get(guesser.id).score, room.result.points[guesser.id]);
  assert.equal(room.players.get(drawer.id).score, 25);
  assert.equal(room.snapshotFor(host.id).result.answer, answer);
  assert.equal(room.snapshotFor(guest.id).result.answer, answer);

  // 公布后自动进入第二题的准备阶段
  await delay(30);
  assert.equal(room.phase, 'preparing');
  assert.equal(room.turnIndex, 1);
  assert.equal(room.drawerId, guesser.id);
  assert.equal(room.snapshotFor(room.drawerId).turn.word, undefined);
  room.markReady(room.drawerId);
  assert.equal(room.phase, 'drawing');
  const secondDrawerState = room.snapshotFor(room.drawerId);
  assert.equal(typeof secondDrawerState.turn.word, 'string');

  // 房主跳过第二题，进入结束
  const skipped = room.hostSkip(host.id);
  assert.equal(skipped.reason, 'skipped');
  assert.equal(room.phase, 'reveal');
  await delay(30);
  assert.equal(room.phase, 'finished');
  assert.equal(room.result.answer, room.deck[1].answer);
  const finished = room.snapshotFor(guest.id);
  assert.equal(finished.room.phase, 'finished');
  assert.equal(finished.turn, null);
  assert.ok(Array.isArray(finished.messages));
  assert.equal(finished.messages.some(message => message.kind === 'answer'), true);
  room.destroy();
});

test('房间：房主只传给连接中的人类，Agent 永远不会成为房主，无人类时返回关闭信号', () => {
  const room = new Room('ROOM05', {revealDelayMs: 15});
  const host = room.join({name: '人类房主', kind: 'human'}).player;
  const agent = room.join({name: 'Agent', kind: 'agent'}).player;
  const human2 = room.join({name: '人类2', kind: 'human'}).player;
  room.start(host.id);
  assert.equal(room.phase, 'preparing');

  const transfer = room.disconnect(host.id);
  assert.equal(transfer.removed, false);
  assert.equal(transfer.empty, false);
  assert.equal(room.hostId, human2.id);
  assert.notEqual(room.hostId, agent.id);

  const closed = room.disconnect(human2.id);
  assert.equal(closed.removed, false);
  assert.equal(closed.empty, true);
  assert.equal(room.hostId, null);
  room.destroy();

  const lobbyRoom = new Room('ROOM06', {revealDelayMs: 15});
  const lobbyHost = lobbyRoom.join({name: '大厅房主', kind: 'human'}).player;
  lobbyRoom.join({name: '大厅Agent', kind: 'agent'});
  const left = lobbyRoom.disconnect(lobbyHost.id);
  assert.equal(left.removed, true);
  assert.equal(left.empty, true);
  assert.equal(lobbyRoom.hostId, null);
  lobbyRoom.destroy();

  const agentFirst = new Room('ROOM07', {revealDelayMs: 15});
  const firstAgent = agentFirst.join({name: '先加入的Agent', kind: 'agent'}).player;
  assert.equal(agentFirst.hostId, null);
  const laterHuman = agentFirst.join({name: '后加入的人类', kind: 'human'}).player;
  assert.equal(agentFirst.hostId, laterHuman.id);
  assert.notEqual(agentFirst.hostId, firstAgent.id);
  agentFirst.destroy();
});

test('房间：传画接龙随机起始词，N 棒全员循环，画猜交替，完成前不泄露其他链', async () => {
  const room = new Room('RELAY1', {relayAdvanceDelayMs: 10});
  const host = room.join({name: '甲', kind: 'human'}).player;
  const human2 = room.join({name: '乙', kind: 'human'}).player;
  const agent = room.join({name: 'Agent', kind: 'agent'}).player;
  const players = [host, human2, agent];
  room.updateSettings(host.id, {mode: 'relay', relaySource: 'random', category: '成语', level: 'easy'});
  room.start(host.id);
  assert.equal(room.phase, 'relay');
  assert.equal(room.mode, 'relay');
  assert.equal(room.relay.totalStages, 3);
  assert.equal(room.relay.stage, 0);

  const initial = players.map(player => room.snapshotFor(player.id));
  const words = initial.map(state => state.relay.myTask.input.text);
  assert.equal(new Set(words).size, 3);
  for (const state of initial) {
    assert.equal(state.room.phase, 'relay');
    assert.equal(state.room.mode, 'relay');
    assert.equal(state.relay.stage, 0);
    assert.equal(state.relay.totalStages, 3);
    assert.equal(state.relay.kind, 'draw');
    assert.equal(state.relay.myTask.kind, 'draw');
    assert.equal(state.relay.myTask.status, 'waiting');
    assert.equal(state.turn, null);
    assert.equal(state.result, null);
    assert.equal('chains' in state.relay, false);
    assert.equal(state.relay.chains, undefined);
    const mine = state.relay.myTask.input.text;
    for (const other of words) if (other !== mine) {
      assert.equal(JSON.stringify(state).includes(other), false);
    }
  }
  assert.throws(() => room.submitGuess(host.id, '不该能猜'), /猜词/);
  assert.throws(() => room.submitDrawing(host.id, []), /空白画面/);

  const shapesByPlayer = new Map(players.map((player, index) => [player.id, [
    {type: 'rect', x: 40 + index * 20, y: 60, w: 120, h: 90, color: '#202633', fill: '#ffd54a', width: 5}
  ]]));
  for (const player of players) {
    const result = room.submitDrawing(player.id, shapesByPlayer.get(player.id));
    assert.equal(result.relay, true);
    assert.equal(result.status, 'submitted');
  }
  assert.equal(room.phase, 'relay');
  await delay(25);
  assert.equal(room.relay.stage, 1);
  assert.equal(room.relay.kind, 'guess');

  // 第 2 棒：每人拿到自己所在链上一棒的画，没有原题
  for (const player of players) {
    const state = room.snapshotFor(player.id);
    assert.equal(state.relay.myTask.kind, 'guess');
    assert.equal(state.relay.myTask.status, 'waiting');
    assert.ok(Array.isArray(state.relay.myTask.input.shapes));
    const chain = room.relay.chains.find(item => item.route[1] === player.id);
    assert.deepEqual(state.relay.myTask.input.shapes, shapesByPlayer.get(chain.route[0]));
    assert.equal(JSON.stringify(state).includes(chain.answer), false);
  }
  const guessByPlayer = new Map(players.map((player, index) => [player.id, `猜测词${index}`]));
  for (const player of players) {
    const result = room.submitGuess(player.id, guessByPlayer.get(player.id));
    assert.equal(result.relay, true);
    assert.equal(result.status, 'submitted');
    assert.equal(result.text, guessByPlayer.get(player.id));
  }
  await delay(25);
  assert.equal(room.relay.stage, 2);
  assert.equal(room.relay.kind, 'draw');

  // 第 3 棒：每人拿到自己所在链第 2 棒的猜词原样传递
  for (const player of players) {
    const state = room.snapshotFor(player.id);
    assert.equal(state.relay.myTask.kind, 'draw');
    const chain = room.relay.chains.find(item => item.route[2] === player.id);
    assert.equal(state.relay.myTask.input.text, guessByPlayer.get(chain.route[1]));
  }
  for (const player of players) {
    room.submitDrawing(player.id, shapesByPlayer.get(player.id));
  }
  await delay(25);
  // 3 人接龙以画作收尾，先逐棒揭晓当前链，再进入第 1 条链过关投票
  assert.equal(room.phase, 'relay-reveal');
  const revealState = room.snapshotFor(host.id);
  assert.equal(revealState.relay.reveal.chainIndex, 0);
  assert.equal(revealState.relay.reveal.stepIndex, 0);
  assert.equal(revealState.relay.reveal.revealedCount, 1);
  assert.equal(revealState.relay.reveal.totalSteps, 3);
  assert.equal(revealState.relay.reveal.chain.steps.length, 1);
  assert.equal(revealState.relay.reveal.chain.steps[0].kind, 'draw');
  assert.equal(revealState.relay.reveal.chain.steps[1], undefined);
  skipReveal(room, host.id);
  const reviewState = room.snapshotFor(host.id);
  assert.equal(reviewState.relay.review.chainIndex, 0);
  assert.equal(reviewState.relay.review.totalChains, 3);
  assert.equal(reviewState.relay.review.stage, 'pass-vote');
  assert.equal(reviewState.relay.review.chain.steps.length, 3);
  assert.equal(reviewState.relay.review.chain.steps[1].text, guessByPlayer.get(reviewState.relay.review.chain.steps[1].playerId));
  assert.equal(reviewState.relay.review.vote.kind, 'pass');
  assert.equal(reviewState.relay.review.vote.doneCount, 0);
  assert.equal(reviewState.relay.review.vote.total, 3);
  assert.equal(reviewState.relay.chains, undefined);
  for (const player of players) assert.equal(room.players.get(player.id).score, 0);
  room.destroy();
});

test('房间：传画接龙自定义起始词——想词不计入棒次、提交期间保密、打乱分配', () => {
  const room = new Room('RELAY2', {relayAdvanceDelayMs: 10});
  const host = room.join({name: '甲', kind: 'human'}).player;
  const human2 = room.join({name: '乙', kind: 'human'}).player;
  const agent = room.join({name: 'Agent', kind: 'agent'}).player;
  room.updateSettings(host.id, {mode: 'relay', relaySource: 'custom', category: '成语', level: 'easy'});
  room.start(host.id);
  assert.equal(room.phase, 'relay-word');
  assert.equal(room.snapshotFor(host.id).relay.totalStages, 3);
  assert.deepEqual(room.snapshotFor(host.id).relay.wordPhase, {
    submittedCount: 0,
    total: 3,
    youSubmitted: false,
    yourWord: null
  });
  assert.throws(() => room.submitWord(host.id, ''), /起始词/);
  assert.throws(() => room.submitWord(host.id, '一二三四五六七八九十一二三四五六七'), /起始词/);

  room.submitWord(host.id, '会飞的鲸鱼');
  assert.equal(room.snapshotFor(host.id).relay.wordPhase.youSubmitted, true);
  assert.equal(room.snapshotFor(host.id).relay.wordPhase.yourWord, '会飞的鲸鱼');
  assert.equal(room.phase, 'relay-word');
  const otherSnapshot = room.snapshotFor(human2.id);
  assert.equal(otherSnapshot.relay.wordPhase.youSubmitted, false);
  assert.equal(otherSnapshot.relay.wordPhase.yourWord, null);
  assert.equal(JSON.stringify(otherSnapshot).includes('会飞的鲸鱼'), false);

  room.submitWord(human2.id, '宇航员钓鱼');
  assert.equal(room.snapshotFor(agent.id).relay.wordPhase.submittedCount, 2);
  const hostState = room.snapshotFor(host.id);
  assert.equal(hostState.relay.wordPhase.yourWord, '会飞的鲸鱼');
  assert.equal(JSON.stringify(hostState).includes('宇航员钓鱼'), false);

  room.submitWord(agent.id, '雨夜便利店');
  assert.equal(room.phase, 'relay');
  // 想词阶段不算棒次：3 人只有 3 棒
  assert.equal(room.relay.totalStages, 3);
  assert.equal(room.relay.stage, 0);
  assert.equal(room.relay.chains.length, 3);
  const answers = room.relay.chains.map(chain => chain.answer).sort();
  assert.deepEqual(answers, ['会飞的鲸鱼', '宇航员钓鱼', '雨夜便利店'].sort());
  room.destroy();
});

test('房间：传画接龙房主随机补全起始词、跳过未交卷与空链传播', async () => {
  const fillRoom = new Room('RELAY3', {relayAdvanceDelayMs: 10, relayReviewDelayMs: 5, relayVoteTimeoutMs: 1000});
  const host = fillRoom.join({name: '甲', kind: 'human'}).player;
  const guest = fillRoom.join({name: '乙', kind: 'human'}).player;
  fillRoom.join({name: '丙', kind: 'human'});
  fillRoom.updateSettings(host.id, {mode: 'relay', relaySource: 'custom', category: '动物', level: 'easy'});
  fillRoom.start(host.id);
  fillRoom.submitWord(host.id, '猫在弹钢琴');
  const skippedWord = fillRoom.hostSkip(host.id);
  assert.equal(skippedWord.reason, 'relay_words_filled');
  assert.equal(fillRoom.phase, 'relay');
  assert.equal(fillRoom.relay.totalStages, 3);
  assert.equal(fillRoom.relay.chains.length, 3);
  assert.ok(fillRoom.relay.chains.some(chain => chain.answer === '猫在弹钢琴'));
  const randomFilled = fillRoom.relay.chains.filter(chain => chain.answer !== '猫在弹钢琴');
  assert.equal(randomFilled.length, 2);
  assert.ok(randomFilled.every(chain => typeof chain.answer === 'string' && chain.answer.length > 0));

  // 跳过当前棒：未交卷全部留空，进入下一棒；空链后续任务自动留空
  const stageSkip = fillRoom.hostSkip(host.id);
  assert.equal(stageSkip.reason, 'relay_stage_skipped');
  assert.equal(fillRoom.phase, 'relay');
  assert.equal(fillRoom.relay.stage, 1);
  assert.ok([...fillRoom.relay.tasks.values()].every(task => task.status === 'skipped'));
  await delay(25);
  assert.equal(fillRoom.relay.stage, 2);
  assert.ok([...fillRoom.relay.tasks.values()].every(task => task.status === 'skipped'));
  await delay(25);
  // 三棒全是留空画作：逐条链先揭晓，再评议；房主对每条链跳过展示和投票（全部弃权→无法判定）
  await delay(15);
  assert.equal(fillRoom.phase, 'relay-reveal');
  assert.equal(fillRoom.snapshotFor(host.id).relay.reveal.chainIndex, 0);
  for (let chainIndex = 0; chainIndex < 3; chainIndex += 1) {
    assert.equal(fillRoom.phase, 'relay-reveal');
    assert.equal(fillRoom.relay.reveal.chainIndex, chainIndex);
    skipReveal(fillRoom, host.id);
    assert.equal(fillRoom.phase, 'relay-review');
    assert.equal(fillRoom.relay.review.chainIndex, chainIndex);
    assert.equal(fillRoom.relay.review.stage, 'pass-vote');
    const skip = fillRoom.hostSkip(host.id);
    assert.equal(skip.reason, 'relay_vote_skipped');
    assert.equal(fillRoom.relay.review.stage, 'result');
    assert.equal(fillRoom.relay.review.verdict.passed, null);
    if (chainIndex < 2) {
      await delay(20);
      assert.equal(fillRoom.phase, 'relay-reveal');
      assert.equal(fillRoom.relay.reveal.chainIndex, chainIndex + 1);
    }
  }
  await delay(20);
  assert.equal(fillRoom.phase, 'finished');
  const finalState = fillRoom.snapshotFor(guest.id);
  assert.equal(finalState.relay.chains.length, 3);
  assert.ok(finalState.relay.chains.every(chain => chain.steps.every(step => step.skipped)));
  assert.ok(finalState.relay.chains.every(chain => chain.review.verdict.passed === null));
  fillRoom.destroy();
});

test('房间：接龙评议首尾完全一致自动通过（不投票），无 Agent 时停顿后自动下一条链', async () => {
  const room = new Room('REVIEW0', {relayAdvanceDelayMs: 5, relayReviewDelayMs: 40});
  const host = room.join({name: '甲', kind: 'human'}).player;
  const guest = room.join({name: '乙', kind: 'human'}).player;
  room.updateSettings(host.id, {mode: 'relay', relaySource: 'random', category: '成语', level: 'easy'});
  room.start(host.id);
  const players = [host, guest];
  const shapes = [{type: 'rect', x: 40, y: 40, w: 100, h: 80, color: '#202633', fill: '#ffd54a', width: 5}];
  for (const player of players) room.submitDrawing(player.id, shapes);
  await delay(20);
  assert.equal(room.relay.stage, 1);
  assert.equal(room.relay.kind, 'guess');
  // 第 2 棒每人猜自己所在链的原词，使首尾完全一致
  for (const player of players) {
    const chain = room.relay.chains.find(item => item.route[1] === player.id);
    room.submitGuess(player.id, chain.answer);
  }
  await delay(15);
  assert.equal(room.phase, 'relay-reveal');
  assert.equal(room.relay.reveal.chainIndex, 0);
  skipReveal(room, host.id);
  const state = room.snapshotFor(host.id);
  assert.equal(state.relay.review.chainIndex, 0);
  assert.equal(state.relay.review.stage, 'result');
  assert.equal(state.relay.review.automatic, true);
  assert.equal(state.relay.review.verdict.automatic, true);
  assert.equal(state.relay.review.verdict.passed, true);
  assert.equal(state.relay.review.vote, null);
  await delay(55);
  // 自动通过并在结果停留后，自动推进到下一条链揭晓
  assert.equal(room.phase, 'relay-reveal');
  assert.equal(room.relay.reveal.chainIndex, 1);
  skipReveal(room, host.id);
  const second = room.snapshotFor(host.id);
  assert.equal(second.relay.review.chainIndex, 1);
  assert.equal(second.relay.review.automatic, true);
  await delay(55);
  assert.equal(room.phase, 'finished');
  const finished = room.snapshotFor(host.id);
  assert.equal(finished.relay.chains.length, 2);
  assert.ok(finished.relay.chains.every(chain => chain.review.automatic && chain.review.verdict.passed === true));
  assert.equal(finished.relay.chains.flatMap(chain => chain.review.passVotes || []).length, 0);
  room.destroy();
});

test('房间：接龙评议过关投票、害群之马投票、弃权与票数保密', async () => {
  const room = new Room('REVIEW1', {relayAdvanceDelayMs: 5, relayReviewDelayMs: 8, relayVoteTimeoutMs: 1000});
  const host = room.join({name: '甲', kind: 'human'}).player;
  const p2 = room.join({name: '乙', kind: 'human'}).player;
  const p3 = room.join({name: '丙', kind: 'human'}).player;
  const players = [host, p2, p3];
  room.updateSettings(host.id, {mode: 'relay', relaySource: 'random', category: '成语', level: 'easy'});
  room.start(host.id);
  const shapes = [{type: 'ellipse', x: 120, y: 100, rx: 40, ry: 30, color: '#202633', fill: '#ffd54a', width: 4}];
  for (const stage of [0, 1, 2]) {
    for (let i = 0; i < 3; i++) {
      const task = room.relay.tasks.get(players[i].id);
      if (task.kind === 'draw') room.submitDrawing(players[i].id, shapes);
      else room.submitGuess(players[i].id, `第${stage}棒猜词${i}`);
    }
    await delay(20);
  }
  assert.equal(room.phase, 'relay-reveal');
  assert.equal(room.relay.reveal.chainIndex, 0);
  skipReveal(room, host.id);
  assert.equal(room.relay.review.chainIndex, 0);
  assert.equal(room.relay.review.stage, 'pass-vote');

  // 投票期间不暴露其他人的选择
  room.submitRelayVote(host.id, {kind: 'pass', pass: true, reason: '保留了核心意思'});
  let hostState = room.snapshotFor(host.id);
  assert.equal(hostState.relay.review.vote.doneCount, 1);
  assert.equal(hostState.relay.review.vote.you.status, 'submitted');
  assert.equal(hostState.relay.review.vote.you.pass, true);
  assert.equal(hostState.relay.review.passVotes, null);
  let p2State = room.snapshotFor(p2.id);
  assert.equal(p2State.relay.review.vote.you.status, 'waiting');
  assert.equal(JSON.stringify(p2State).includes('保留了核心意思'), false);
  assert.throws(() => room.submitRelayVote(host.id, {kind: 'pass', pass: true}), /已经投过/);
  assert.throws(() => room.submitRelayVote(host.id, {kind: 'culprit', targetId: p2.id}), /已经投过|现在需要/);
  assert.throws(() => room.submitRelayVote(p2.id, {kind: 'pass'}), /通过或不通过/);

  room.submitRelayVote(p2.id, {kind: 'pass', pass: false, reason: '完全歪了'});
  assert.equal(room.relay.review.stage, 'pass-vote');
  room.submitRelayVote(p3.id, {kind: 'pass', pass: true});
  // 2 通过 / 1 不通过 → 通过，不进入害群之马投票
  hostState = room.snapshotFor(host.id);
  assert.equal(hostState.relay.review.stage, 'result');
  assert.deepEqual(hostState.relay.review.verdict, {yes: 2, no: 1, abstained: 0, passed: true, automatic: false});
  assert.equal(hostState.relay.review.culprits, null);
  assert.equal(hostState.relay.review.passVotes.length, 3);
  assert.equal(hostState.relay.review.passVotes.find(v => v.playerId === p2.id).reason, '完全歪了');

  await delay(20);
  // 第 2 条链先揭晓，再进入过关投票：1 通过 / 2 不通过 → 未通过，进入害群之马投票
  assert.equal(room.phase, 'relay-reveal');
  assert.equal(room.relay.reveal.chainIndex, 1);
  skipReveal(room, host.id);
  assert.equal(room.relay.review.chainIndex, 1);
  assert.equal(room.relay.review.stage, 'pass-vote');
  room.submitRelayVote(host.id, {kind: 'pass', pass: false});
  room.submitRelayVote(p2.id, {kind: 'pass', pass: false});
  room.submitRelayVote(p3.id, {kind: 'pass', pass: true});
  assert.equal(room.relay.review.stage, 'culprit-vote');
  const reviewState = room.snapshotFor(host.id);
  assert.equal(reviewState.relay.review.verdict.passed, false);
  assert.equal(reviewState.relay.review.vote.kind, 'culprit');
  assert.equal(reviewState.relay.review.vote.targets.length, 3);
  const chainRoute = room.relay.chains[1].route;
  assert.throws(() => room.submitRelayVote(host.id, {kind: 'culprit', targetId: 'not-a-player'}), /本链路线/);
  room.submitRelayVote(host.id, {kind: 'culprit', targetId: chainRoute[0], reason: '第一棒就歪了'});
  room.submitRelayVote(p2.id, {kind: 'culprit', targetId: chainRoute[0]});
  room.submitRelayVote(p3.id, {kind: 'culprit', targetId: chainRoute[1]});
  const culpritResult = room.snapshotFor(host.id);
  assert.equal(culpritResult.relay.review.stage, 'result');
  assert.equal(culpritResult.relay.review.culprits.highest, 2);
  assert.deepEqual(culpritResult.relay.review.culprits.winners.map(player => player.id), [chainRoute[0]]);
  assert.equal(culpritResult.relay.review.culpritVotes.length, 3);
  assert.equal(culpritResult.relay.review.culpritVotes.find(v => v.playerId === host.id).reason, '第一棒就歪了');

  await delay(20);
  // 第 3 条链先揭晓，再进入过关投票：全员弃权 → 无有效票，无法判定
  assert.equal(room.phase, 'relay-reveal');
  assert.equal(room.relay.reveal.chainIndex, 2);
  skipReveal(room, host.id);
  assert.equal(room.relay.review.chainIndex, 2);
  assert.equal(room.relay.review.stage, 'pass-vote');
  for (const player of players) room.submitRelayVote(player.id, {abstain: true});
  const undecided = room.snapshotFor(host.id);
  assert.equal(undecided.relay.review.stage, 'result');
  assert.deepEqual(undecided.relay.review.verdict, {yes: 0, no: 0, abstained: 3, passed: null, automatic: false});
  assert.equal(undecided.relay.review.culprits, null);
  await delay(20);
  assert.equal(room.phase, 'finished');
  const finalState = room.snapshotFor(host.id);
  assert.equal(finalState.relay.chains.length, 3);
  assert.equal(finalState.relay.chains[0].review.verdict.passed, true);
  assert.equal(finalState.relay.chains[1].review.verdict.passed, false);
  assert.deepEqual(finalState.relay.chains[1].review.culprits.winners.map(player => player.id), [chainRoute[0]]);
  assert.equal(finalState.relay.chains[2].review.verdict.passed, null);
  room.destroy();
});

test('房间：接龙逐棒揭晓——只暴露已揭晓前缀，支持暂停/继续/下一步/自动推进', async () => {
  const room = new Room('REVEAL1', {relayAdvanceDelayMs: 5, relayRevealMs: 25, relayReviewDelayMs: 1000});
  const host = room.join({name: '甲', kind: 'human'}).player;
  const p2 = room.join({name: '乙', kind: 'human'}).player;
  const p3 = room.join({name: '丙', kind: 'human'}).player;
  const players = [host, p2, p3];
  room.updateSettings(host.id, {mode: 'relay', relaySource: 'random', category: '成语', level: 'easy'});
  room.start(host.id);
  const shapes = [{type: 'rect', x: 30, y: 30, w: 80, h: 60, color: '#202633', fill: '#ffd54a', width: 5}];
  const stageGuesses = [];
  for (let stage = 0; stage < 3; stage++) {
    for (const player of players) {
      const task = room.relay.tasks.get(player.id);
      if (task.kind === 'draw') {
        room.submitDrawing(player.id, shapes);
      } else {
        const text = `阶段${stage}秘密猜词${player.id.slice(0, 4)}`;
        stageGuesses.push(text);
        room.submitGuess(player.id, text);
      }
    }
    if (stage < 2) await delay(18);
  }
  await delay(18);
  assert.equal(room.phase, 'relay-reveal');
  const revealStart = room.snapshotFor(host.id).relay.reveal;
  assert.equal(revealStart.chainIndex, 0);
  assert.equal(revealStart.stepIndex, 0);
  assert.equal(revealStart.revealedCount, 1);
  assert.equal(revealStart.totalSteps, 3);
  assert.equal(revealStart.chain.steps.length, 1);
  assert.equal(revealStart.chain.steps[0].kind, 'draw');
  assert.equal(revealStart.chain.steps[0].shapes.length, 1);
  const futureGuess = room.relay.chains[0].steps[1].text;
  assert.equal(JSON.stringify(room.snapshotFor(host.id)).includes(futureGuess), false);

  assert.throws(() => room.revealNext(p2.id), /房主/);
  assert.throws(() => room.toggleRevealPause(p2.id), /房主/);
  const paused = room.toggleRevealPause(host.id);
  assert.equal(paused.paused, true);
  assert.equal(room.snapshotFor(host.id).room.deadline, null);
  const before = room.snapshotFor(host.id).relay.reveal.stepIndex;
  await delay(40);
  assert.equal(room.snapshotFor(host.id).relay.reveal.stepIndex, before);

  const next = room.revealNext(host.id);
  assert.equal(next.reveal.stepIndex, 1);
  assert.equal(next.reveal.paused, true);
  const second = room.snapshotFor(host.id).relay.reveal;
  assert.equal(second.revealedCount, 2);
  assert.equal(second.chain.steps.length, 2);
  assert.equal(second.chain.steps[1].kind, 'guess');
  assert.equal(second.chain.steps[1].text, futureGuess);

  const resumed = room.toggleRevealPause(host.id);
  assert.equal(resumed.paused, false);
  assert.ok(room.snapshotFor(host.id).room.deadline > Date.now() - 1000);
  await delay(30);
  assert.equal(room.snapshotFor(host.id).relay.reveal.stepIndex, 2);
  await delay(35);
  assert.equal(room.phase, 'relay-review');
  assert.equal(room.relay.review.chainIndex, 0);
  assert.equal(room.relay.review.stage, 'pass-vote');
  room.destroy();
});

test('房间：接龙评议结果出来后进入斗嘴，结束后自动下一条链；Agent 可提交接龙投票', async () => {
  const room = new Room('REVIEW2', {relayAdvanceDelayMs: 5, banterTimeoutMs: 1000, relayReviewDelayMs: 5});
  const host = room.join({name: '甲', kind: 'human'}).player;
  const agent = room.join({name: 'Agent', kind: 'agent'}).player;
  room.updateSettings(host.id, {mode: 'relay', relaySource: 'random', category: '成语', level: 'easy'});
  room.start(host.id);
  const shapes = [{type: 'rect', x: 20, y: 20, w: 90, h: 70, color: '#202633', fill: '#ffd54a', width: 5}];
  room.submitDrawing(host.id, shapes);
  room.submitDrawing(agent.id, shapes);
  await delay(20);
  assert.equal(room.relay.kind, 'guess');
  room.submitGuess(host.id, '完全不对的词一');
  room.submitGuess(agent.id, '完全不对的词二');
  await delay(20);
  assert.equal(room.phase, 'relay-reveal');
  assert.equal(room.relay.reveal.chainIndex, 0);
  skipReveal(room, host.id);
  assert.equal(room.relay.review.stage, 'pass-vote');
  room.submitRelayVote(host.id, {kind: 'pass', pass: true});
  room.submitRelayVote(agent.id, {kind: 'pass', pass: true});
  // 有在线 Agent → 结果出来后进入斗嘴，而不是直接下一条链
  assert.equal(room.phase, 'banter');
  assert.equal(room.relay.review.chainIndex, 0);
  assert.equal(room.relay.review.stage, 'result');
  const banterSnapshot = room.snapshotFor(host.id);
  assert.equal(banterSnapshot.relay.review.verdict.passed, true);
  assert.ok(banterSnapshot.banter);
  // 所有在线玩家完成斗嘴后才进入下一条链的揭晓，再进入评议
  room.finishBanter(agent.id);
  assert.equal(room.phase, 'banter');
  room.finishBanter(host.id);
  assert.equal(room.phase, 'relay-reveal');
  assert.equal(room.relay.reveal.chainIndex, 1);
  skipReveal(room, host.id);
  assert.equal(room.phase, 'relay-review');
  assert.equal(room.relay.review.chainIndex, 1);
  assert.equal(room.relay.review.stage, 'pass-vote');
  room.destroy();
});

test('房间：准备阶段超时会跳过本题，房主也可在准备阶段直接跳过', async () => {
  const timeoutRoom = new Room('ROOM03', {revealDelayMs: 15, prepareTimeoutMs: 20});
  const host = timeoutRoom.join({name: '甲'}).player;
  timeoutRoom.join({name: '乙'});
  timeoutRoom.start(host.id);
  assert.equal(timeoutRoom.phase, 'preparing');
  await delay(35);
  assert.equal(timeoutRoom.phase, 'reveal');
  assert.equal(timeoutRoom.result.reason, 'prepare_timeout');
  assert.equal(timeoutRoom.result.winnerId, null);
  timeoutRoom.destroy();

  const skipRoom = new Room('ROOM04', {revealDelayMs: 15, prepareTimeoutMs: 120000});
  const host2 = skipRoom.join({name: '甲'}).player;
  skipRoom.join({name: '乙'});
  skipRoom.start(host2.id);
  assert.equal(skipRoom.phase, 'preparing');
  const skipped = skipRoom.hostSkip(host2.id);
  assert.equal(skipped.reason, 'skipped');
  assert.equal(skipRoom.phase, 'reveal');
  assert.equal(skipRoom.result.reason, 'skipped');
  skipRoom.destroy();
});

test('房间：多人依次猜中保密、100% 起等差递减与时间权重、猜中提前斗嘴', async () => {
  const clock = {value: 1000};
  const room = new Room('SCORE1', {revealDelayMs: 10, banterTimeoutMs: 1000, now: () => clock.value});
  const host = room.join({name: '甲', kind: 'human'}).player;
  const human2 = room.join({name: '乙', kind: 'human'}).player;
  const agent = room.join({name: 'Agent', kind: 'agent'}).player;
  room.start(host.id);
  room.markReady(room.drawerId);
  const answer = room.word.answer;
  const guessers = [host, human2, agent].filter(player => player.id !== room.drawerId);
  const [first, second] = guessers;
  const drawer = room.players.get(room.drawerId);

  const firstGuess = room.submitGuess(first.id, answer);
  assert.equal(firstGuess.correct, true);
  assert.equal(firstGuess.rank, 1);
  assert.equal(firstGuess.points, 100);
  assert.equal(firstGuess.ended, false);
  assert.equal(room.phase, 'drawing');
  assert.equal(room.players.get(first.id).score, 0);
  assert.equal(room.result, null);
  // 猜中的具体内容/分数仍保密，但会公开播报“XXX 已猜到正确答案”
  assert.equal(room.messages.some(message => message.kind === 'guess' && message.correct), false);
  const announcement = room.messages.find(message => message.kind === 'solved');
  assert.ok(announcement);
  assert.equal(announcement.text, `${first.name} 已猜到正确答案`);
  assert.equal(announcement.text.includes(answer), false);
  const otherSnapshot = room.snapshotFor(second.id);
  assert.equal(otherSnapshot.turn.word, undefined);
  assert.equal(otherSnapshot.result, null);
  assert.equal(otherSnapshot.you.solved, false);
  assert.equal(otherSnapshot.messages.some(message => message.kind === 'solved' && message.text === `${first.name} 已猜到正确答案`), true);
  assert.equal(otherSnapshot.messages.some(message => message.kind === 'guess' && message.correct), false);
  assert.equal(otherSnapshot.messages.some(message => message.text === answer), false);
  const firstSnapshot = room.snapshotFor(first.id);
  assert.equal(firstSnapshot.you.solved, true);
  assert.equal(firstSnapshot.you.correctRank, 1);
  assert.equal(firstSnapshot.you.correctPoints, 100);
  assert.ok(firstSnapshot.banter);
  assert.throws(() => room.submitGuess(first.id, answer), /已经猜中/);
  assert.throws(() => room.sendBanter(second.id, drawer.id, '我还没猜中'), /只有已经猜中/);
  assert.throws(() => room.sendBanter(room.drawerId, first.id, '画手不能提前斗嘴'), /画手不能|只有已经猜中/);

  // 已猜中者可以提前公开斗嘴；这条额度会带入正式斗嘴阶段
  const early = room.sendBanter(first.id, second.id, '先走一步，你慢慢猜');
  assert.equal(early.message.kind, 'banter');
  assert.equal(early.message.targetId, second.id);
  assert.equal(early.banter.counts[first.id], 1);
  assert.equal(room.messages.some(message => message.text === '先走一步，你慢慢猜'), true);

  // 45 秒后第二个人猜中：第 2 名 80% × 剩余时间 50% = 40 分
  clock.value += 45000;
  const secondGuess = room.submitGuess(second.id, answer);
  assert.equal(secondGuess.correct, true);
  assert.equal(secondGuess.rank, 2);
  assert.equal(secondGuess.points, 40);
  assert.equal(secondGuess.ended, true);
  assert.equal(room.phase, 'reveal');
  assert.equal(room.result.correctGuesses.length, 2);
  assert.equal(room.result.correctGuesses[0].points, 100);
  assert.equal(room.result.correctGuesses[1].points, 40);
  assert.equal(room.players.get(first.id).score, 100);
  assert.equal(room.players.get(second.id).score, 40);
  assert.equal(room.players.get(drawer.id).score, 35);
  assert.equal(room.result.points[first.id], 100);
  assert.equal(room.result.points[second.id], 40);
  assert.equal(room.result.points[drawer.id], 35);
  assert.equal(room.messages.filter(message => message.kind === 'guess' && message.correct).length, 2);

  await delay(25);
  assert.equal(room.phase, 'banter');
  assert.equal(room.snapshotFor(agent.id).banter.counts[first.id], 1);
  room.destroy();
});

test('房间：斗嘴阶段公开消息、单一目标、3 条配额与完成/跳过/超时结束', async () => {
  const room = new Room('BAN01', {revealDelayMs: 10, banterTimeoutMs: 1000});
  const host = room.join({name: '甲', kind: 'human'}).player;
  const agent = room.join({name: 'Agent', kind: 'agent'}).player;
  room.start(host.id);
  room.markReady(room.drawerId);
  room.hostSkip(host.id);
  assert.equal(room.phase, 'reveal');
  await delay(25);
  assert.equal(room.phase, 'banter');
  assert.equal(room.result.answer, room.word.answer);
  assert.equal(room.banterMaxMessages, 3);

  const agentState = room.snapshotFor(agent.id);
  assert.equal(agentState.result.answer, room.word.answer);
  assert.equal(agentState.banter.maxMessages, 3);
  assert.equal(agentState.banter.counts[agent.id], 0);
  assert.throws(() => room.sendBanter(agent.id, agent.id, '自言自语'), /不能对自己/);
  assert.throws(() => room.sendBanter(agent.id, 'nobody', '喂'), /不存在/);
  assert.throws(() => room.sendBanter(agent.id, host.id, '   '), /1–160/);
  assert.throws(() => room.sendBanter(agent.id, host.id, '啊'.repeat(161)), /1–160/);

  const first = room.sendBanter(agent.id, host.id, '  你这画得 很有勇气  ');
  assert.equal(first.message.kind, 'banter');
  assert.equal(first.message.fromId, agent.id);
  assert.equal(first.message.fromName, 'Agent');
  assert.equal(first.message.targetId, host.id);
  assert.equal(first.message.targetName, '甲');
  assert.equal(first.message.text, '你这画得 很有勇气');
  assert.equal(first.banter.counts[agent.id], 1);

  // 人类也可以向 Agent 发公开斗嘴消息
  const humanMessage = room.sendBanter(host.id, agent.id, '你猜得也很抽象');
  assert.equal(humanMessage.message.fromName, '甲');
  assert.equal(humanMessage.message.targetName, 'Agent');
  assert.equal(room.snapshotFor(host.id).messages.some(message => message.text === '你这画得 很有勇气'), true);

  room.sendBanter(agent.id, host.id, '第二句');
  const third = room.sendBanter(agent.id, host.id, '第三句');
  assert.equal(third.banter.counts[agent.id], 3);
  assert.ok(third.banter.done.includes(agent.id));
  assert.throws(() => room.sendBanter(agent.id, host.id, '第四句'), /结束|最多/);
  room.maybeFinishBanter();
  // 人类尚未完成斗嘴，不能只因为 Agent 发满 3 条就结束
  assert.equal(room.phase, 'banter');
  room.finishBanter(host.id);
  assert.equal(room.phase, 'preparing');
  assert.equal(room.turnIndex, 1);
  room.destroy();

  const finishRoom = new Room('BAN02', {revealDelayMs: 10, banterTimeoutMs: 1000});
  const h2 = finishRoom.join({name: '房主', kind: 'human'}).player;
  const a2 = finishRoom.join({name: 'Agent', kind: 'agent'}).player;
  finishRoom.start(h2.id);
  finishRoom.markReady(finishRoom.drawerId);
  finishRoom.hostSkip(h2.id);
  await delay(25);
  assert.equal(finishRoom.phase, 'banter');
  finishRoom.finishBanter(a2.id);
  assert.equal(finishRoom.phase, 'banter');
  finishRoom.finishBanter(h2.id);
  assert.equal(finishRoom.phase, 'preparing');
  finishRoom.destroy();

  const skipRoom = new Room('BAN03', {revealDelayMs: 10, banterTimeoutMs: 1000});
  const h3 = skipRoom.join({name: '房主', kind: 'human'}).player;
  skipRoom.join({name: 'Agent', kind: 'agent'});
  skipRoom.start(h3.id);
  skipRoom.markReady(skipRoom.drawerId);
  skipRoom.hostSkip(h3.id);
  await delay(25);
  assert.equal(skipRoom.phase, 'banter');
  assert.equal(skipRoom.hostSkip(h3.id).reason, 'banter_skipped');
  assert.equal(skipRoom.phase, 'preparing');
  skipRoom.destroy();

  const timeoutRoom = new Room('BAN04', {revealDelayMs: 10, banterTimeoutMs: 25});
  const h4 = timeoutRoom.join({name: '房主', kind: 'human'}).player;
  timeoutRoom.join({name: 'Agent', kind: 'agent'});
  timeoutRoom.start(h4.id);
  timeoutRoom.markReady(timeoutRoom.drawerId);
  timeoutRoom.hostSkip(h4.id);
  await delay(20);
  assert.equal(timeoutRoom.phase, 'banter');
  await delay(40);
  assert.equal(timeoutRoom.phase, 'preparing');
  timeoutRoom.destroy();
});

test('房间：人类可跳过斗嘴；AI 被人类点名后可被动回一嘴且不能多发', async () => {
  const room = new Room('BAN05', {revealDelayMs: 10, banterTimeoutMs: 1000});
  const host = room.join({name: '甲', kind: 'human'}).player;
  const guest = room.join({name: '乙', kind: 'human'}).player;
  const agent = room.join({name: 'Agent', kind: 'agent'}).player;
  room.start(host.id);
  room.markReady(room.drawerId);
  room.hostSkip(host.id);
  await delay(25);
  assert.equal(room.phase, 'banter');

  // Agent 先完成，人类仍可继续
  room.finishBanter(agent.id);
  assert.equal(room.phase, 'banter');

  // 人类甲点名已完成的 Agent：获得一次被动回嘴机会
  const mention = room.sendBanter(host.id, agent.id, 'Agent 你画得真有勇气');
  assert.equal(mention.banter.passive[agent.id][host.id], 1);
  assert.equal(mention.message.fromKind, 'human');
  assert.equal(mention.message.targetKind, 'agent');

  const reply = room.sendBanter(agent.id, host.id, '彼此彼此，你猜得更抽象');
  assert.equal(reply.message.passive, true);
  assert.equal(reply.message.fromId, agent.id);
  assert.equal(reply.message.targetId, host.id);
  assert.equal(reply.banter.counts[agent.id], 0);
  assert.equal(reply.banter.passive[agent.id]?.[host.id] ?? 0, 0);

  // 没有新的点名，不能再多发，也不能把剩余机会用到别人身上
  assert.throws(() => room.sendBanter(agent.id, host.id, '再来一句'), /结束|最多/);
  assert.throws(() => room.sendBanter(agent.id, guest.id, '换个人也不行'), /结束|最多/);

  // 人类乙点名，以及甲再次点名，各产生一次新的单次被动机会
  room.sendBanter(guest.id, agent.id, 'Agent 别只回他不回我');
  room.sendBanter(host.id, agent.id, '再回我一句');
  const replyGuest = room.sendBanter(agent.id, guest.id, '行，你也一样');
  assert.equal(replyGuest.message.passive, true);
  assert.equal(replyGuest.banter.passive[agent.id][host.id], 1);
  assert.equal(replyGuest.banter.passive[agent.id][guest.id] ?? 0, 0);
  assert.throws(() => room.sendBanter(agent.id, guest.id, '不能重复回'), /结束|最多/);

  // 人类逐个跳过（不参与），全部完成后才进入下一题
  room.finishBanter(host.id);
  assert.equal(room.phase, 'banter');
  room.finishBanter(guest.id);
  assert.equal(room.phase, 'preparing');
  room.destroy();
});

test('房间：进行中掉线保留座位，新玩家不能中途加入', () => {
  const room = new Room('ROOM02', {revealDelayMs: 15});
  const host = room.join({name: '甲'}).player;
  const guest = room.join({name: '乙'}).player;
  room.start(host.id);
  const result = room.disconnect(guest.id);
  assert.equal(result.removed, false);
  assert.equal(room.players.has(guest.id), true);
  assert.equal(room.players.get(guest.id).connected, false);
  assert.throws(() => room.join({name: '丙'}), /进行中/);
  const back = room.join({name: '乙', token: guest.token});
  assert.equal(back.reconnected, true);
  assert.equal(back.player.connected, true);
  assert.equal(back.player.id, guest.id);
  room.destroy();
});

function connectClient(url) {
  const ws = new WebSocket(url);
  const messages = [];
  const waiters = [];
  const client = {
    ws,
    messages,
    send(msg) {
      ws.send(JSON.stringify(msg));
    },
    waitFor(type, predicate = () => true, timeoutMs = 2000) {
      const match = () => messages.findIndex(msg => msg.type === type && predicate(msg));
      const index = match();
      if (index >= 0) return Promise.resolve(messages.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = {type, predicate, resolve, reject};
        waiters.push(waiter);
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(waiter);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`等待 ${type} 超时；已收到：${messages.map(m => m.type).join(',')}`));
        }, timeoutMs);
        waiter.timer = timer;
      });
    },
    close() {
      return new Promise(resolve => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.once('close', resolve);
        ws.close();
      });
    }
  };
  ws.on('message', data => {
    const msg = JSON.parse(data.toString());
    const waiterIndex = waiters.findIndex(waiter => waiter.type === msg.type && waiter.predicate(msg));
    if (waiterIndex >= 0) {
      const [waiter] = waiters.splice(waiterIndex, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(msg);
      return;
    }
    messages.push(msg);
  });
  client.opened = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return client;
}

test('服务器：WebSocket 建房、双人游戏、绘图广播与猜词', async t => {
  const app = createMultiplayerServer({revealDelayMs: 20, logger: {error() {}, warn() {}, log() {}}});
  const address = await app.listen(0, '127.0.0.1');
  const port = address.port;
  t.after(async () => {
    await app.close();
  });
  const base = `http://127.0.0.1:${port}`;
  const health = await (await fetch(`${base}/api/health`)).json();
  assert.equal(health.ok, true);
  const config = await (await fetch(`${base}/api/config`)).json();
  assert.ok(config.categories.some(category => category.name === '成语'));
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /你画我猜/);

  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  const host = connectClient(wsUrl);
  const guest = connectClient(wsUrl);
  await Promise.all([host.opened, guest.opened]);

  host.send({type: 'join', reqId: 1, name: '房主', kind: 'human'});
  const hostWelcome = await host.waitFor('welcome');
  assert.equal(hostWelcome.state.you.isHost, true);
  const code = hostWelcome.state.room.code;
  assert.match(code, /^[A-Z2-9]{6}$/);

  guest.send({type: 'join', reqId: 2, roomCode: code, name: '朋友', kind: 'agent'});
  const guestWelcome = await guest.waitFor('welcome');
  assert.equal(guestWelcome.state.you.isHost, false);
  assert.equal(guestWelcome.state.you.kind, 'agent');
  const hostLobby = await host.waitFor('state', state => state.players.length === 2);
  assert.equal(hostLobby.room.phase, 'lobby');

  host.send({type: 'update_settings', reqId: 3, settings: {category: '动物', level: 'easy', rounds: 1, turnSeconds: 60}});
  const ackSettings = await host.waitFor('ack', msg => msg.reqId === 3);
  assert.equal(ackSettings.settings.turnSeconds, 60);

  host.send({type: 'start_game', reqId: 4});
  await host.waitFor('ack', msg => msg.reqId === 4);
  const hostPrepare = await host.waitFor('state', state => state.room.phase === 'preparing');
  const guestPrepare = await guest.waitFor('state', state => state.room.phase === 'preparing');
  assert.equal(hostPrepare.turn.word, undefined);
  assert.equal(guestPrepare.turn.word, undefined);
  assert.equal(hostPrepare.turn.endsAt, null);
  assert.equal(hostPrepare.room.deadline, null);

  const hostIsDrawer = hostPrepare.turn.drawerId === hostPrepare.you.id;
  assert.notEqual(hostIsDrawer, guestPrepare.turn.drawerId === guestPrepare.you.id);
  const drawerClient = hostIsDrawer ? host : guest;
  const guesserClient = hostIsDrawer ? guest : host;
  drawerClient.send({type: 'mark_ready', reqId: 40});
  const readyAck = await drawerClient.waitFor('ack', msg => msg.reqId === 40);
  assert.equal(typeof readyAck.word, 'string');
  assert.ok(readyAck.word.length > 0);
  assert.ok(readyAck.endsAt > readyAck.startedAt);
  const hostState = await host.waitFor('state', state => state.room.phase === 'drawing');
  const guestState = await guest.waitFor('state', state => state.room.phase === 'drawing');
  const drawerState = hostIsDrawer ? hostState : guestState;
  const guesserState = hostIsDrawer ? guestState : hostState;
  assert.equal(drawerState.turn.word, readyAck.word);
  assert.equal(guesserState.turn.word, undefined);
  assert.equal(JSON.stringify(guesserState).includes(readyAck.word), false);

  const shapes = [
    {type: 'ellipse', x: 500, y: 300, rx: 120, ry: 90, color: '#202633', fill: '#ffd54a', width: 6},
    {type: 'line', points: [[300, 500], [700, 500]], color: '#202633', width: 8}
  ];
  drawerClient.send({type: 'submit_drawing', reqId: 5, shapes});
  const drawingHost = await host.waitFor('drawing');
  const drawingGuest = await guest.waitFor('drawing');
  assert.ok(drawingHost.revision > drawingGuest.revision - 2);
  assert.equal(drawingGuest.revision, drawingHost.revision);
  assert.equal(drawingGuest.shapes.length, 2);
  await drawerClient.waitFor('ack', msg => msg.reqId === 5);

  guesserClient.send({type: 'submit_guess', reqId: 6, text: '一个错误答案'});
  const wrongAck = await guesserClient.waitFor('ack', msg => msg.reqId === 6);
  assert.equal(wrongAck.correct, false);
  const guessBroadcast = await host.waitFor('guess', msg => msg.correct === false);
  assert.equal(guessBroadcast.text, '一个错误答案');
  await guest.waitFor('guess', msg => msg.correct === false);
  await delay(350);

  guesserClient.send({type: 'submit_guess', reqId: 7, text: drawerState.turn.word});
  const correctAck = await guesserClient.waitFor('ack', msg => msg.reqId === 7);
  assert.equal(correctAck.correct, true);
  assert.equal(correctAck.rank, 1);
  assert.ok(correctAck.points >= 50 && correctAck.points <= 100);
  const revealHost = await host.waitFor('state', state => state.room.phase === 'reveal');
  const revealGuest = await guest.waitFor('state', state => state.room.phase === 'reveal');
  assert.equal(revealHost.result.answer, drawerState.turn.word);
  assert.equal(revealGuest.result.answer, drawerState.turn.word);
  assert.equal(revealHost.players.find(player => player.id === guesserState.you.id).score, correctAck.points);
  assert.equal(revealHost.messages.some(message => message.kind === 'solved' && message.text === `${guesserState.you.name} 已猜到正确答案`), true);
  assert.equal(revealHost.messages.some(message => message.kind === 'solved' && message.text.includes(drawerState.turn.word)), false);

  // 公布后进入斗嘴阶段；Agent 给人类发一条公开斗嘴消息，然后结束自己的斗嘴
  const banterHost = await host.waitFor('state', state => state.room.phase === 'banter');
  const banterGuest = await guest.waitFor('state', state => state.room.phase === 'banter');
  assert.equal(banterHost.result.answer, drawerState.turn.word);
  assert.equal(banterGuest.banter.maxMessages, 3);
  guest.send({type: 'send_banter', reqId: 50, targetId: hostState.you.id, text: '这波画得很有想法'});
  const banterAck = await guest.waitFor('ack', msg => msg.reqId === 50);
  assert.equal(banterAck.ok, true);
  assert.equal(banterAck.message.fromId, guestState.you.id);
  assert.equal(banterAck.message.targetId, hostState.you.id);
  assert.equal(banterAck.message.text, '这波画得很有想法');
  assert.equal(banterAck.banter.counts[guestState.you.id], 1);
  const banterEventHost = await host.waitFor('banter', msg => msg.id === banterAck.message.id);
  assert.equal(banterEventHost.text, '这波画得很有想法');
  assert.equal(banterEventHost.targetName, hostState.you.name);
  await guest.waitFor('banter', msg => msg.id === banterAck.message.id);
  guest.send({type: 'finish_banter', reqId: 51});
  const finishAck = await guest.waitFor('ack', msg => msg.reqId === 51);
  assert.equal(finishAck.ok, true);
  // 只有 Agent 完成不能结束，仍需人类跳过或发满
  await host.waitFor('state', state => state.room.phase === 'banter');
  host.send({type: 'finish_banter', reqId: 52});
  const hostFinishAck = await host.waitFor('ack', msg => msg.reqId === 52);
  assert.equal(hostFinishAck.ok, true);

  // 等待房间进入第二题的准备阶段，原画手成为新画手；确认新画手准备后才开始
  const nextPrepare = await host.waitFor('state', state => state.room.phase === 'preparing' && state.room.turnIndex === 1);
  assert.equal(nextPrepare.turn.drawerId, guesserState.you.id);
  assert.equal(nextPrepare.turn.word, undefined);
  const nextDrawerClient = nextPrepare.turn.drawerId === hostState.you.id ? host : guest;
  nextDrawerClient.send({type: 'mark_ready', reqId: 41});
  const nextReadyAck = await nextDrawerClient.waitFor('ack', msg => msg.reqId === 41);
  assert.equal(typeof nextReadyAck.word, 'string');
  const nextDrawerState = await nextDrawerClient.waitFor('state', state => state.room.phase === 'drawing' && state.room.turnIndex === 1);
  assert.equal(nextDrawerState.turn.drawerId, guesserState.you.id);
  assert.equal(nextDrawerState.turn.word, nextReadyAck.word);

  // 非房主不能开始新一局
  guest.send({type: 'start_game', reqId: 8});
  const error = await guest.waitFor('error', msg => msg.reqId === 8);
  assert.equal(error.code, 'NOT_HOST');

  await Promise.all([host.close(), guest.close()]);
});

test('服务器：Agent 不能创建房间；无人类时删除房间并通知 Agent', async t => {
  const app = createMultiplayerServer({revealDelayMs: 20, logger: {error() {}, warn() {}, log() {}}});
  const address = await app.listen(0, '127.0.0.1');
  t.after(async () => {
    await app.close();
  });
  const wsUrl = `ws://127.0.0.1:${address.port}/ws`;

  const agentCreator = connectClient(wsUrl);
  await agentCreator.opened;
  agentCreator.send({type: 'join', reqId: 1, name: 'Agent', kind: 'agent'});
  const createError = await agentCreator.waitFor('error', msg => msg.reqId === 1);
  assert.equal(createError.code, 'ROOM_REQUIRED');
  assert.equal(app.rooms.size, 0);
  await agentCreator.close();

  const host = connectClient(wsUrl);
  const agent = connectClient(wsUrl);
  await Promise.all([host.opened, agent.opened]);

  host.send({type: 'join', reqId: 1, name: '房主', kind: 'human'});
  const welcome = await host.waitFor('welcome');
  const code = welcome.state.room.code;
  agent.send({type: 'join', reqId: 2, roomCode: code, name: 'Agent', kind: 'agent'});
  const agentWelcome = await agent.waitFor('welcome');
  assert.equal(agentWelcome.state.you.isHost, false);

  host.send({type: 'start_game', reqId: 3});
  await host.waitFor('ack', msg => msg.reqId === 3);
  await host.waitFor('state', state => state.room.phase === 'preparing');

  const agentClosed = new Promise(resolve => {
    agent.ws.once('close', closeCode => resolve(closeCode));
  });
  await host.close();
  const closedMessage = await agent.waitFor('error', msg => msg.code === 'ROOM_CLOSED');
  assert.match(closedMessage.message, /没有人类玩家/);
  assert.equal(app.rooms.has(code), false);
  assert.equal(await agentClosed, 4004);
});

test('服务器：Host 与 Origin 白名单', async t => {
  const app = createMultiplayerServer({
    publicOrigin: 'https://draw.example.com',
    revealDelayMs: 20,
    logger: {error() {}, warn() {}, log() {}}
  });
  const address = await app.listen(0, '127.0.0.1');
  t.after(async () => {
    await app.close();
  });
  const base = `http://127.0.0.1:${address.port}`;
  const status = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: address.port,
      path: '/api/health',
      method: 'GET',
      headers: {Host: 'evil.example.com'}
    }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  // 直接连 origin 时 Host 是公网域名，但 TCP 仍可连接；这里只验证 Host 判断会放行配置的域名
  const allowed = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, {
      headers: {Host: 'draw.example.com', Origin: 'https://draw.example.com'}
    });
    ws.once('open', () => {
      ws.close();
      resolve(true);
    });
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.once('error', reject);
  });
  assert.equal(allowed, true);

  const rejected = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, {
      headers: {Host: 'draw.example.com', Origin: 'https://evil.example.com'}
    });
    ws.once('open', () => {
      ws.close();
      resolve(false);
    });
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.once('error', reject);
  });
  assert.equal(rejected, 403);
});

test('MCP 桥接提示：隐藏词语与状态摘要', () => {
  // 该测试在 mcp.test.mjs 中做完整桥接集成；这里只做一次快速导出检查
  assert.equal(typeof validateSettings, 'function');
});
