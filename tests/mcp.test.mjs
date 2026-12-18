import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import WebSocket from 'ws';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {createMultiplayerServer} from '../multiplayer/server.mjs';
import {GameBridge, summarizeState} from '../mcp/bridge.mjs';

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function connectWs(url) {
  const ws = new WebSocket(url);
  const messages = [];
  const waiters = [];
  const client = {
    ws,
    send(msg) {
      ws.send(JSON.stringify(msg));
    },
    waitFor(type, predicate = () => true, timeoutMs = 3000) {
      const index = messages.findIndex(msg => msg.type === type && predicate(msg));
      if (index >= 0) return Promise.resolve(messages.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = {type, predicate, resolve};
        waiters.push(waiter);
        waiter.timer = setTimeout(() => {
          const idx = waiters.indexOf(waiter);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`等待 ${type} 超时；已收到：${messages.map(m => m.type).join(',')}`));
        }, timeoutMs);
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
    const index = waiters.findIndex(waiter => waiter.type === msg.type && waiter.predicate(msg));
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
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

async function waitBridgeEvent(bridge, predicate, timeoutMs = 2000) {
  const collected = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await bridge.waitForEvents(Math.min(300, Math.max(1, deadline - Date.now())), 500);
    collected.push(...result.events);
    if (collected.some(predicate)) return collected;
  }
  throw new Error(`等待 MCP 事件超时；已收到：${collected.map(e => e.type).join(',')}`);
}

function pngBuffer(base64) {
  return Buffer.from(base64, 'base64');
}

test('MCP 桥接：加入房间、事件轮询、看图与作为画手/猜手行动', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'drawguess-mcp-'));
  const app = createMultiplayerServer({revealDelayMs: 20, logger: {error() {}, warn() {}, log() {}}});
  const address = await app.listen(0, '127.0.0.1');
  const url = `ws://127.0.0.1:${address.port}/ws`;
  const host = connectWs(url);
  const bridge = new GameBridge({
    url,
    roomCode: 'PLACEHOLDER',
    name: '测试 Agent',
    tokenPath: join(dir, 'token.json'),
    canvasNotifyDelayMs: 30,
    log: {error() {}}
  });

  t.after(async () => {
    await bridge.close().catch(() => {});
    await host.close().catch(() => {});
    await app.close().catch(() => {});
    await rm(dir, {recursive: true, force: true});
  });

  await host.opened;
  host.send({type: 'join', reqId: 1, name: '房主', kind: 'human'});
  const welcome = await host.waitFor('welcome');
  const code = welcome.state.room.code;
  bridge.roomCode = code;

  await bridge.start();
  await bridge.waitJoined(3000);
  assert.equal(bridge.state.you.kind, 'agent');
  assert.equal(bridge.state.room.code, code);
  const initialEvents = await bridge.waitForEvents(100);
  assert.ok(initialEvents.events.some(event => event.type === 'joined'));

  host.send({type: 'start_game', reqId: 2});
  const hostPrepare = await host.waitFor('state', state => state.room.phase === 'preparing');
  const prepareEvents = await waitBridgeEvent(bridge, event => event.type === 'turn_prepare');
  const turnPrepare = prepareEvents.find(event => event.type === 'turn_prepare');
  assert.equal(typeof turnPrepare.youAreDrawer, 'boolean');
  assert.equal(turnPrepare.youAreDrawer, hostPrepare.turn.drawerId === bridge.state.you.id);
  assert.equal(summarizeState(bridge.state).turn.word, undefined);

  const shapes = [{type: 'ellipse', x: 500, y: 300, rx: 120, ry: 90, color: '#202633', fill: '#ffd54a', width: 6}];

  if (turnPrepare.youAreDrawer) {
    const readyAck = await bridge.request({type: 'mark_ready'});
    assert.equal(typeof readyAck.word, 'string');
    assert.ok(readyAck.word.length > 0);
    const startEvents = await waitBridgeEvent(bridge, event => event.type === 'turn_start');
    const turnStart = startEvents.find(event => event.type === 'turn_start');
    assert.equal(turnStart.word, readyAck.word);
    const summary = summarizeState(bridge.state);
    assert.equal(summary.turn.word, readyAck.word);
    const canvas = bridge.getCanvas();
    assert.equal(canvas.mimeType, 'image/png');
    assert.equal(pngBuffer(canvas.base64).toString('hex', 0, 8), '89504e470d0a1a0a');

    const drawingAck = await bridge.request({type: 'submit_drawing', shapes});
    assert.equal(drawingAck.ok, true);
    assert.equal(drawingAck.changed, true);
    const hostDraw = await host.waitFor('drawing');
    assert.equal(hostDraw.shapes.length, 1);

    await host.waitFor('state', state => state.room.phase === 'drawing');
    host.send({type: 'submit_guess', reqId: 3, text: readyAck.word});
    const guessAck = await host.waitFor('ack', msg => msg.reqId === 3);
    assert.equal(guessAck.correct, true);
  } else {
    const hostIsDrawer = hostPrepare.turn.drawerId === hostPrepare.you.id;
    assert.equal(hostIsDrawer, true);
    host.send({type: 'mark_ready', reqId: 40});
    const readyAck = await host.waitFor('ack', msg => msg.reqId === 40);
    assert.equal(typeof readyAck.word, 'string');
    const startEvents = await waitBridgeEvent(bridge, event => event.type === 'turn_start');
    const turnStart = startEvents.find(event => event.type === 'turn_start');
    assert.equal(turnStart.youAreDrawer, false);
    const hostDrawingState = await host.waitFor('state', state => state.room.phase === 'drawing');
    assert.equal(hostDrawingState.turn.word, readyAck.word);
    host.send({type: 'submit_drawing', reqId: 3, shapes});
    await host.waitFor('ack', msg => msg.reqId === 3);
    await waitBridgeEvent(bridge, event => event.type === 'canvas_changed');
    const canvas = bridge.getCanvas();
    assert.equal(canvas.meta.shapeCount, 1);
    assert.equal(canvas.meta.category, hostDrawingState.turn.category);
    assert.equal(pngBuffer(canvas.base64).toString('hex', 0, 8), '89504e470d0a1a0a');

    const guessAck = await bridge.request({type: 'submit_guess', text: readyAck.word});
    assert.equal(guessAck.correct, true);
  }

  const endEvents = await waitBridgeEvent(bridge, event => event.type === 'turn_end');
  const turnEnd = endEvents.find(event => event.type === 'turn_end');
  assert.equal(turnEnd.reason, 'guessed');
  assert.equal(turnEnd.answer, bridge.state.result.answer);
  await host.waitFor('state', state => state.room.phase === 'reveal');

  // 斗嘴阶段：收到 banter_start，给人类发公开消息，结束后进入下一题准备
  const banterEvents = await waitBridgeEvent(bridge, event => event.type === 'banter_start');
  const banterStart = banterEvents.find(event => event.type === 'banter_start');
  assert.equal(banterStart.answer, turnEnd.answer);
  assert.equal(banterStart.maxMessages, 3);
  const humanPlayer = bridge.state.players.find(player => player.kind === 'human');
  assert.ok(humanPlayer);
  const banterAck = await bridge.request({type: 'send_banter', targetId: humanPlayer.id, text: '测试阴阳怪气'});
  assert.equal(banterAck.message.fromId, bridge.state.you.id);
  assert.equal(banterAck.message.targetId, humanPlayer.id);
  assert.equal(banterAck.message.text, '测试阴阳怪气');
  assert.equal(banterAck.banter.counts[bridge.state.you.id], 1);
  const hostBanter = await host.waitFor('banter', msg => msg.text === '测试阴阳怪气');
  assert.equal(hostBanter.targetId, humanPlayer.id);
  await waitBridgeEvent(bridge, event => event.type === 'banter_message' && event.text === '测试阴阳怪气');
  await bridge.request({type: 'finish_banter'});
  // 人类还没跳过，斗嘴不会因为 Agent 完成就结束
  host.send({type: 'send_banter', reqId: 60, targetId: bridge.state.you.id, text: 'Agent 已经跑路了吗'});
  const hostMentionAck = await host.waitFor('ack', msg => msg.reqId === 60);
  assert.equal(hostMentionAck.ok, true);
  await waitBridgeEvent(bridge, event => event.type === 'banter_message' && event.text === 'Agent 已经跑路了吗');
  // 被人类点名后，已完成斗嘴的 Agent 可以被动回一嘴
  const passiveAck = await bridge.request({type: 'send_banter', targetId: humanPlayer.id, text: '回你一嘴'});
  assert.equal(passiveAck.message.passive, true);
  const hostPassive = await host.waitFor('banter', msg => msg.text === '回你一嘴');
  assert.equal(hostPassive.fromId, bridge.state.you.id);
  // 同一句点名不能重复回
  await assert.rejects(bridge.request({type: 'send_banter', targetId: humanPlayer.id, text: '再多说一句'}), /结束|最多/);
  host.send({type: 'finish_banter', reqId: 61});
  const hostFinishAck = await host.waitFor('ack', msg => msg.reqId === 61);
  assert.equal(hostFinishAck.ok, true);
  await waitBridgeEvent(bridge, event => event.type === 'banter_end');
  const nextPrepareState = await host.waitFor('state', state => state.room.phase === 'preparing' && state.room.turnIndex === 1);
  assert.equal(nextPrepareState.room.turnIndex, 1);
});

test('MCP 桥接：传画接龙自定义起始词、画图、看图猜词与最终揭晓', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'drawguess-relay-'));
  const app = createMultiplayerServer({relayAdvanceDelayMs: 20, logger: {error() {}, warn() {}, log() {}}});
  const address = await app.listen(0, '127.0.0.1');
  const url = `ws://127.0.0.1:${address.port}/ws`;
  const host = connectWs(url);
  const bridge = new GameBridge({
    url,
    roomCode: 'PLACEHOLDER',
    name: '接龙Agent',
    tokenPath: join(dir, 'token.json'),
    log: {error() {}}
  });

  t.after(async () => {
    await bridge.close().catch(() => {});
    await host.close().catch(() => {});
    await app.close().catch(() => {});
    await rm(dir, {recursive: true, force: true});
  });

  await host.opened;
  host.send({type: 'join', reqId: 1, name: '房主', kind: 'human'});
  const welcome = await host.waitFor('welcome');
  const code = welcome.state.room.code;
  bridge.roomCode = code;
  await bridge.start();
  await bridge.waitJoined(3000);

  host.send({
    type: 'update_settings',
    reqId: 2,
    settings: {mode: 'relay', relaySource: 'custom', category: '成语', level: 'easy', rounds: 1, turnSeconds: 90}
  });
  await host.waitFor('ack', msg => msg.reqId === 2);
  host.send({type: 'start_game', reqId: 3});
  await host.waitFor('ack', msg => msg.reqId === 3);
  await host.waitFor('state', state => state.room.phase === 'relay-word');

  const wordEvents = await waitBridgeEvent(bridge, event => event.type === 'relay_word_start');
  assert.ok(wordEvents.some(event => event.type === 'relay_word_start'));
  assert.equal(bridge.state.relay.totalStages, 2);
  assert.equal(bridge.state.relay.wordPhase.total, 2);
  const wordAck = await bridge.request({type: 'submit_word', word: '宇航员钓鱼'});
  assert.equal(wordAck.ok, true);
  assert.equal(wordAck.relay, true);
  host.send({type: 'submit_word', reqId: 4, word: '雨夜便利店'});
  const hostWordAck = await host.waitFor('ack', msg => msg.reqId === 4);
  assert.equal(hostWordAck.ok, true);
  await host.waitFor('state', state => state.room.phase === 'relay' && state.relay.stage === 0);

  const stageOneEvents = await waitBridgeEvent(bridge, event => event.type === 'relay_stage_start');
  const stageOne = stageOneEvents.find(event => event.type === 'relay_stage_start');
  assert.equal(stageOne.stageNumber, 1);
  assert.equal(stageOne.totalStages, 2);
  assert.equal(stageOne.myTask.kind, 'draw');
  assert.equal(stageOne.myTask.status, 'waiting');
  assert.equal(typeof bridge.state.relay.myTask.input.text, 'string');
  assert.ok(['宇航员钓鱼', '雨夜便利店'].includes(bridge.state.relay.myTask.input.text));
  assert.equal(bridge.state.relay.chains, undefined);

  const shapes = [{type: 'rect', x: 80, y: 80, w: 160, h: 120, color: '#202633', fill: '#ffd54a', width: 5}];
  const drawAck = await bridge.request({type: 'submit_drawing', shapes});
  assert.equal(drawAck.relay, true);
  assert.equal(drawAck.status, 'submitted');
  host.send({type: 'submit_drawing', reqId: 5, shapes});
  const hostDrawAck = await host.waitFor('ack', msg => msg.reqId === 5);
  assert.equal(hostDrawAck.relay, true);
  assert.equal(hostDrawAck.status, 'submitted');

  const stageTwoEvents = await waitBridgeEvent(bridge, event => event.type === 'relay_stage_start');
  const stageTwo = stageTwoEvents.find(event => event.type === 'relay_stage_start');
  assert.equal(stageTwo.stageNumber, 2);
  assert.equal(stageTwo.myTask.kind, 'guess');
  assert.equal(stageTwo.myTask.input.shapeCount, 1);
  const canvas = bridge.getCanvas();
  assert.equal(canvas.meta.roomPhase, 'relay');
  assert.equal(canvas.meta.taskKind, 'guess');
  assert.equal(canvas.meta.shapeCount, 1);
  assert.equal(pngBuffer(canvas.base64).toString('hex', 0, 8), '89504e470d0a1a0a');

  const guessAck = await bridge.request({type: 'submit_guess', text: '猜出来的接力词'});
  assert.equal(guessAck.relay, true);
  assert.equal(guessAck.text, '猜出来的接力词');
  host.send({type: 'submit_guess', reqId: 6, text: '另一个接力词'});
  const hostGuessAck = await host.waitFor('ack', msg => msg.reqId === 6);
  assert.equal(hostGuessAck.relay, true);
  await host.waitFor('state', state => state.room.phase === 'relay-reveal' && state.relay.reveal.chainIndex === 0);

  // 第 1 条链先逐棒揭晓：只暴露当前步，房间主控可暂停/下一步/跳过展示
  const revealEvents = await waitBridgeEvent(bridge, event => event.type === 'relay_reveal_start');
  const revealStart = revealEvents.find(event => event.type === 'relay_reveal_start');
  assert.equal(revealStart.chainNumber, 1);
  assert.equal(revealStart.totalChains, 2);
  assert.equal(revealStart.totalSteps, 2);
  const revealSummary = summarizeState(bridge.state);
  assert.equal(revealSummary.relay.reveal.stepIndex, 0);
  assert.equal(revealSummary.relay.reveal.revealedCount, 1);
  assert.equal(revealSummary.relay.reveal.chain.steps.length, 1);
  const revealSheet = bridge.getCanvas();
  assert.equal(revealSheet.meta.relayReveal, true);
  assert.equal(revealSheet.meta.revealedCount, 1);
  assert.equal(pngBuffer(revealSheet.base64).toString('hex', 0, 8), '89504e470d0a1a0a');
  host.send({type: 'host_reveal_pause', reqId: 20});
  await host.waitFor('ack', msg => msg.reqId === 20);
  await host.waitFor('state', state => state.room.phase === 'relay-reveal' && state.relay.reveal.paused === true);
  host.send({type: 'host_reveal_next', reqId: 21});
  await host.waitFor('ack', msg => msg.reqId === 21);
  const revealStepTwo = await host.waitFor('state', state =>
    state.room.phase === 'relay-reveal' && state.relay.reveal.stepIndex === 1 && state.relay.reveal.paused === true
  );
  assert.equal(revealStepTwo.relay.reveal.revealedCount, 2);
  assert.equal(revealStepTwo.relay.reveal.chain.steps.length, 2);
  host.send({type: 'host_reveal_pause', reqId: 22});
  await host.waitFor('ack', msg => msg.reqId === 22);
  host.send({type: 'host_skip', reqId: 23});
  const revealSkipAck = await host.waitFor('ack', msg => msg.reqId === 23);
  assert.equal(revealSkipAck.result.reason, 'relay_reveal_skipped');
  await host.waitFor('state', state => state.room.phase === 'relay-review' && state.relay.review.stage === 'pass-vote');

  // 第 1 条链：末棒猜词与原词不同 → 全员过关投票 → 通过 → 斗嘴 → 下一条链
  const voteOneEvents = await waitBridgeEvent(bridge, event => event.type === 'relay_vote_start');
  const voteOne = voteOneEvents.find(event => event.type === 'relay_vote_start');
  assert.equal(voteOne.voteKind, 'pass');
  assert.equal(voteOne.chainNumber, 1);
  assert.equal(voteOne.totalChains, 2);
  const reviewState = summarizeState(bridge.state);
  assert.equal(reviewState.relay.review.stage, 'pass-vote');
  assert.equal(reviewState.relay.review.chain.steps.length, 2);
  const voteSheet = bridge.getCanvas();
  assert.equal(voteSheet.meta.relayReview, true);
  assert.equal(voteSheet.meta.chainNumber, 1);
  assert.equal(voteSheet.meta.drawingCount, 1);
  assert.equal(pngBuffer(voteSheet.base64).toString('hex', 0, 8), '89504e470d0a1a0a');
  const voteAck = await bridge.request({type: 'submit_relay_vote', kind: 'pass', pass: true, reason: '核心意思还在'});
  assert.equal(voteAck.ok, true);
  assert.equal(voteAck.relay, true);
  assert.equal(voteAck.status, 'submitted');
  host.send({type: 'submit_relay_vote', reqId: 7, kind: 'pass', pass: true});
  const hostVoteAck = await host.waitFor('ack', msg => msg.reqId === 7);
  assert.equal(hostVoteAck.ok, true);
  const resultOneEvents = await waitBridgeEvent(bridge, event => event.type === 'relay_result');
  const resultOne = resultOneEvents.find(event => event.type === 'relay_result');
  assert.equal(resultOne.chainNumber, 1);
  assert.equal(resultOne.verdict.passed, true);
  assert.equal(resultOne.verdict.yes, 2);
  const banterOneEvents = await waitBridgeEvent(bridge, event => event.type === 'banter_start');
  const banterOne = banterOneEvents.find(event => event.type === 'banter_start');
  assert.equal(banterOne.chainIndex, 0);
  assert.ok(banterOne.review);
  await host.waitFor('state', state => state.room.phase === 'banter' && state.relay.review.chainIndex === 0);
  await bridge.request({type: 'finish_banter'});
  host.send({type: 'finish_banter', reqId: 8});
  await host.waitFor('ack', msg => msg.reqId === 8);
  await host.waitFor('state', state => state.room.phase === 'relay-reveal' && state.relay.reveal.chainIndex === 1);
  await waitBridgeEvent(bridge, event => event.type === 'relay_reveal_start' && event.chainNumber === 2);
  host.send({type: 'host_skip', reqId: 24});
  await host.waitFor('ack', msg => msg.reqId === 24);

  // 第 2 条链同样逐棒揭晓（房主跳过展示）、投票通过并斗嘴
  const voteTwoEvents = await waitBridgeEvent(bridge, event =>
    event.type === 'relay_vote_start' && event.chainNumber === 2);
  const voteTwo = voteTwoEvents.find(event => event.type === 'relay_vote_start' && event.chainNumber === 2);
  assert.equal(voteTwo.voteKind, 'pass');
  await host.waitFor('state', state => state.room.phase === 'relay-review' && state.relay.review.chainIndex === 1 && state.relay.review.stage === 'pass-vote');
  await bridge.request({type: 'submit_relay_vote', kind: 'pass', pass: true});
  host.send({type: 'submit_relay_vote', reqId: 9, kind: 'pass', pass: true});
  await host.waitFor('ack', msg => msg.reqId === 9);
  const resultTwoEvents = await waitBridgeEvent(bridge, event =>
    event.type === 'relay_result' && event.chainNumber === 2);
  const resultTwo = resultTwoEvents.find(event => event.type === 'relay_result' && event.chainNumber === 2);
  assert.equal(resultTwo.verdict.passed, true);
  await waitBridgeEvent(bridge, event => event.type === 'banter_start' && event.chainIndex === 1);
  await host.waitFor('state', state => state.room.phase === 'banter' && state.relay.review.chainIndex === 1);
  await bridge.request({type: 'finish_banter'});
  host.send({type: 'finish_banter', reqId: 10});
  await host.waitFor('ack', msg => msg.reqId === 10);

  await host.waitFor('state', state => state.room.phase === 'finished');
  const finishEvents = await waitBridgeEvent(bridge, event => event.type === 'relay_finish');
  assert.ok(finishEvents.some(event => event.type === 'relay_finish'));
  const finalSummary = summarizeState(bridge.state);
  assert.equal(finalSummary.relay.chains.length, 2);
  assert.equal(finalSummary.relay.totalStages, 2);
  for (const chain of finalSummary.relay.chains) {
    assert.equal(chain.steps.length, 2);
    assert.equal(chain.steps[0].kind, 'draw');
    assert.equal(chain.steps[0].shapeCount, 1);
    assert.equal(chain.steps[1].kind, 'guess');
    assert.ok(chain.steps[1].text);
    assert.equal(chain.review.verdict.passed, true);
    assert.equal(chain.review.passVotes.length, 2);
  }
});

test('MCP 桥接：运行时切换房间，房间不存在报错，切回旧房间自动恢复', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'drawguess-switch-'));
  const app = createMultiplayerServer({revealDelayMs: 20, logger: {error() {}, warn() {}, log() {}}});
  const address = await app.listen(0, '127.0.0.1');
  const url = `ws://127.0.0.1:${address.port}/ws`;
  const hostA = connectWs(url);
  const hostB = connectWs(url);
  const bridge = new GameBridge({
    url,
    roomCode: 'PLACEHOLDER',
    name: '切换测试',
    tokenPath: join(dir, 'token.json'),
    log: {error() {}}
  });

  t.after(async () => {
    await bridge.close().catch(() => {});
    await hostA.close().catch(() => {});
    await hostB.close().catch(() => {});
    await app.close().catch(() => {});
    await rm(dir, {recursive: true, force: true});
  });

  await Promise.all([hostA.opened, hostB.opened]);
  hostA.send({type: 'join', reqId: 1, name: '房主A', kind: 'human'});
  hostB.send({type: 'join', reqId: 1, name: '房主B', kind: 'human'});
  const [welcomeA, welcomeB] = await Promise.all([hostA.waitFor('welcome'), hostB.waitFor('welcome')]);
  const codeA = welcomeA.state.room.code;
  const codeB = welcomeB.state.room.code;
  assert.notEqual(codeA, codeB);

  bridge.roomCode = codeA;
  await bridge.start();
  await bridge.waitJoined(3000);
  assert.equal(bridge.state.room.code, codeA);
  await hostA.waitFor('state', state => state.players.length === 2);

  const switched = await bridge.switchRoom(` ${codeB.toLowerCase()} `);
  assert.equal(switched.room.code, codeB);
  assert.equal(bridge.state.room.code, codeB);
  assert.equal(bridge.state.you.name, '切换测试');
  await hostB.waitFor('state', state => state.players.length === 2);
  // 旧房间连接关闭后 Agent 从大厅成员中移除
  await hostA.waitFor('state', state => state.players.length === 1);

  await assert.rejects(bridge.switchRoom('ZZZZZZ'), /房间不存在/);
  assert.equal(bridge.state, null);

  // 切回旧房间：旧 token 已随大厅离开失效，桥接自动降级为重新加入
  const back = await bridge.switchRoom(codeA);
  assert.equal(back.room.code, codeA);
  await hostA.waitFor('state', state => state.players.length === 2);
});

test('MCP stdio 服务：工具列表、get_state、get_canvas、wait_for_events', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'drawguess-stdio-'));
  const app = createMultiplayerServer({revealDelayMs: 20, logger: {error() {}, warn() {}, log() {}}});
  const address = await app.listen(0, '127.0.0.1');
  const wsUrl = `ws://127.0.0.1:${address.port}/ws`;
  const host = connectWs(wsUrl);
  let client;
  let transport;

  t.after(async () => {
    if (client) await client.close().catch(() => {});
    if (transport) await transport.close().catch(() => {});
    await host.close().catch(() => {});
    await app.close().catch(() => {});
    await rm(dir, {recursive: true, force: true});
  });

  await host.opened;
  host.send({type: 'join', reqId: 1, name: '房主', kind: 'human'});
  const welcome = await host.waitFor('welcome');
  const code = welcome.state.room.code;

  const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => typeof value === 'string'));
  Object.assign(env, {
    GAME_WS_URL: wsUrl,
    GAME_ROOM: code,
    GAME_NAME: 'MCP测试',
    GAME_TOKEN_PATH: join(dir, 'token.json')
  });
  transport = new StdioClientTransport({
    command: process.execPath,
    args: ['mcp/server.mjs'],
    env,
    stderr: 'ignore',
    cwd: process.cwd()
  });
  client = new Client({name: 'drawguess-test', version: '0.1.0'});
  await client.connect(transport);
  const tools = await client.listTools();
  const names = tools.tools.map(tool => tool.name).sort();
  assert.deepEqual(names, ['change_room', 'finish_banter', 'get_canvas', 'get_state', 'mark_ready', 'send_banter', 'submit_drawing', 'submit_guess', 'submit_relay_vote', 'submit_word', 'wait_for_events']);

  const stateResult = await client.callTool({name: 'get_state', arguments: {}});
  assert.equal(stateResult.isError ?? false, false);
  const statePayload = JSON.parse(stateResult.content[0].text);
  assert.equal(statePayload.state.room.code, code);
  assert.equal(statePayload.state.you.kind, 'agent');
  assert.equal(statePayload.state.room.phase, 'lobby');
  assert.ok(typeof statePayload.hint === 'string');

  const canvasResult = await client.callTool({name: 'get_canvas', arguments: {}});
  assert.equal(canvasResult.isError ?? false, false);
  const image = canvasResult.content.find(item => item.type === 'image');
  assert.ok(image);
  assert.equal(image.mimeType, 'image/png');
  assert.equal(Buffer.from(image.data, 'base64').toString('hex', 0, 8), '89504e470d0a1a0a');

  const waitResult = await client.callTool({name: 'wait_for_events', arguments: {timeoutSeconds: 1}});
  assert.equal(waitResult.isError ?? false, false);
  const waitPayload = JSON.parse(waitResult.content[0].text);
  assert.ok(Array.isArray(waitPayload.events));
  assert.ok(waitPayload.state);

  // 猜词格式或阶段错误的工具调用应返回 isError 而不是崩溃
  const badDrawing = await client.callTool({name: 'submit_drawing', arguments: {shapes: [{type: 'line', points: [[1, 1]]}]}});
  assert.equal(badDrawing.isError, true);
  assert.match(badDrawing.content[0].text, /错误|笔画|画手/);

  const earlyReady = await client.callTool({name: 'mark_ready', arguments: {}});
  assert.equal(earlyReady.isError, true);
  assert.match(earlyReady.content[0].text, /准备阶段|画手/);

  const earlyWord = await client.callTool({name: 'submit_word', arguments: {word: '猫在弹钢琴'}});
  assert.equal(earlyWord.isError, true);
  assert.match(earlyWord.content[0].text, /起始词|收集/);

  const earlyVote = await client.callTool({name: 'submit_relay_vote', arguments: {kind: 'pass', pass: true}});
  assert.equal(earlyVote.isError, true);
  assert.match(earlyVote.content[0].text, /评议|投票/);

  const earlyBanter = await client.callTool({name: 'send_banter', arguments: {targetId: 'someone', text: '还不该出现'}});
  assert.equal(earlyBanter.isError, true);
  assert.match(earlyBanter.content[0].text, /斗嘴阶段/);

  // 合法形状应通过输入 schema 校验，再被服务器以“当前不在作画阶段”拒绝
  const validShapeButWrongPhase = await client.callTool({
    name: 'submit_drawing',
    arguments: {shapes: [{type: 'line', points: [[10, 10], [20, 20]], color: '#202633', width: 5}]}
  });
  assert.equal(validShapeButWrongPhase.isError, true);
  assert.match(validShapeButWrongPhase.content[0].text, /作画阶段|画手/);

  // 运行时切换房间：创建第二个房间后调用 change_room，不重启 MCP 进程
  const host2 = connectWs(wsUrl);
  await host2.opened;
  host2.send({type: 'join', reqId: 1, name: '房主2', kind: 'human'});
  const welcome2 = await host2.waitFor('welcome');
  const code2 = welcome2.state.room.code;
  const changeResult = await client.callTool({name: 'change_room', arguments: {roomCode: ` ${code2.toLowerCase()} `}});
  assert.equal(changeResult.isError ?? false, false);
  const changePayload = JSON.parse(changeResult.content[0].text);
  assert.equal(changePayload.ok, true);
  assert.equal(changePayload.roomCode, code2);
  assert.equal(changePayload.state.room.code, code2);
  await host2.waitFor('state', state => state.players.length === 2);
  await host2.close();
});
