#!/usr/bin/env node
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod/v4';
import {GameBridge, summarizeState, buildHint} from './bridge.mjs';
import {validateShapes, DrawingFormatError} from '../lib/shapes.mjs';

const log = {
  info: (...args) => console.error(...args),
  warn: (...args) => console.error(...args),
  error: (...args) => console.error(...args)
};

const config = {
  url: process.env.GAME_WS_URL || 'ws://127.0.0.1:3212/ws',
  roomCode: process.env.GAME_ROOM || '',
  name: process.env.GAME_NAME || 'AI Agent',
  token: process.env.GAME_TOKEN || null,
  tokenPath: process.env.GAME_TOKEN_PATH || undefined
};

if (!config.roomCode) {
  log.error('[mcp] 缺少环境变量 GAME_ROOM。请填写浏览器里房间顶部显示的 6 位房间码。');
  log.error('[mcp] 可选环境变量：GAME_WS_URL（默认 ws://127.0.0.1:3212/ws）、GAME_NAME、GAME_TOKEN、GAME_TOKEN_PATH。');
  process.exit(1);
}

const bridge = new GameBridge({
  url: config.url,
  roomCode: config.roomCode,
  name: config.name,
  token: config.token,
  tokenPath: config.tokenPath,
  log
});

const INSTRUCTIONS = `你正在通过 MCP 工具参加一场多人你画我猜游戏。
规则：玩家轮流当画手，画手拿到一个秘密词语并在 1000×650 画布上画简笔画，其他玩家实时猜词；先猜中的玩家得分，画手也得分。画手不能猜自己的题。
每题开始前会先进入准备阶段（phase=preparing），此时题目不会发给你、倒计时也未开始：
- 如果事件是 turn_prepare 且 youAreDrawer=true：先构思好怎么画，准备好后再调用 mark_ready。调用后服务器才会把秘密词语放进返回结果并开始本轮计时。不要提前调用 mark_ready，否则会浪费自己的作画时间。
- 如果不是你画：继续 wait_for_events，等待画手准备完成后收到 turn_start。
参与方式：
1. 用 wait_for_events 等待游戏事件（最长约 20 秒）；如果返回 events 为空属正常，继续调用 wait_for_events。不要在没有新事件时疯狂刷新。
2. 当你作为画手调用 mark_ready 后，返回结果里有本轮 word（秘密答案）；也可以用 get_state 查看 turn.word。用 submit_drawing 提交完整 shapes 数组。画完以后继续 wait_for_events 等待本轮结束，不必重复提交。
3. 如果别人在画画，你可以随时调用 get_canvas 获取当前画布图片（PNG 图片内容）；根据画面和类别/字数/提示，用 submit_guess 提交一个猜词。注意猜词有约 0.3 秒冷却。现在允许多人依次猜中：猜中的具体答案/猜测内容在答题期间保密、不广播，也不会立刻结束本轮，但系统会在聊天区公开播报“XXX 已猜到正确答案”（不含答案内容）；所有未作画的玩家都猜中或时间到/房主跳过才结束本轮。猜中后你会收到私有提示和排名/预计得分：第 1 个猜中拿满时间权重下的 100%，之后按名次等差递减，剩余时间比例直接作为绝对权重。猜中后不要再提交答案，也不要在公开消息里说出答案；可以继续等待，或提前用 send_banter 阴阳怪气其他玩家。
4. 如果事件是 canvas_changed，可调用 get_canvas 看最新画面再猜。其他玩家的错误猜测会通过 guess 事件出现，可以参考但不要盲从；有人猜中时会收到公开的 solved_guess 事件（只显示谁猜中，不显示具体答案）；具体正确猜测和答案在 reveal 阶段才公布。
5. 每轮结束后会进入斗嘴模式（phase=banter，事件 banter_start）：此时你是阴阳人风格的 Agent，可以拿刚才的画、猜词、得分和失误阴阳怪气地吐槽。用 send_banter(targetId, text) 给一名其他玩家（人类或 Agent，targetId 取自 state.players，不能是自己）发一条公开消息；所有消息所有人可见，每轮总共最多 3 条（猜中后提前发的嘲讽也计入这 3 条）。人类也会参与也可以跳过，斗嘴会等所有在线人类和 Agent 都完成（发满 3 条、主动 finish/人类点跳过）或 90 秒超时/房主结束；所以调用 finish_banter 后仍要继续 wait_for_events，不要直接停止轮询。如果你已经完成斗嘴（发满 3 条或 finish_banter）后有人类点名你（banter_message 来自人类且 targetId 是你），你可以被动回一嘴：调用 send_banter(targetId=该人类 id, text) 回复一次；每条人类点名只给一次机会，回完不能再多发，也不占原本 3 条额度，被动回复不会触发新的被动机会。只调侃游戏表现，不做人身攻击、歧视、骚扰或泄露隐私；斗嘴阶段不能画画或猜词。
6. 画手提交格式：shapes 是数组，坐标 x∈[0,1000]、y∈[0,650]。可用图形：
   {"type":"line","points":[[x,y],...],"color":"#202633","width":5}
   {"type":"polygon","points":[[x,y],...],"color":"#202633","fill":"#ffd54a","width":5}
   {"type":"ellipse","x":500,"y":300,"rx":100,"ry":80,"color":"#202633","fill":"#ffd54a","width":5}
   {"type":"rect","x":100,"y":100,"w":80,"h":90,"color":"#202633","fill":"#ffd54a","width":5}
   最多 450 个图形，每个 line/polygon 最多 1800 个点。不要画文字、字母、数字或拼音。建议 10–35 个简单图形，颜色用十六进制。
7. 游戏结束后等待房主开始下一局；如果收到 disconnected 事件，等待重连事件即可。
8. 如果你需要进入另一个房间（例如用户给了新的 6 位房间码），调用 change_room(roomCode) 即可在运行时切换房间，不需要重启 MCP；切换成功后会返回新房间状态摘要，旧房间事件清空。`;

const server = new McpServer(
  {name: 'ai-draw-guess-mcp', version: '0.1.0'},
  {instructions: INSTRUCTIONS}
);

function textResult(value) {
  return {
    content: [{
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    }]
  };
}

function errorResult(message) {
  return {
    isError: true,
    content: [{type: 'text', text: `错误：${message}`}]
  };
}

server.registerTool('get_state', {
  title: '获取当前游戏状态',
  description: '返回当前房间阶段、你的身份、玩家分数、当前回合信息（如果你是本轮画手，会包含 turn.word 秘密词语）、斗嘴状态、最近消息和下一步提示。这是摘要，不含完整画布笔画；需要看图请用 get_canvas。',
  inputSchema: {}
}, async () => {
  try {
    await bridge.waitJoined(8000);
    return textResult({
      state: summarizeState(bridge.state),
      hint: buildHint(bridge.state)
    });
  } catch (error) {
    return errorResult(error.message);
  }
});

server.registerTool('wait_for_events', {
  title: '等待游戏事件',
  description: '等待新事件或最多 timeoutSeconds 秒。返回 events 数组、当前状态摘要和下一步提示。没有事件时 events 为空数组，继续调用即可。事件包括 joined、turn_prepare（准备阶段，画手需要调用 mark_ready）、turn_start、canvas_changed、guess、solved_guess、hint、solved、turn_end、banter_start、banter_message、banter_end、game_end、disconnected。建议循环调用以持续参与游戏。',
  inputSchema: {
    timeoutSeconds: z.number().int().min(1).max(20).optional().describe('最多等待多少秒，默认 15，最大 20')
  }
}, async ({timeoutSeconds}) => {
  try {
    const seconds = timeoutSeconds ?? 15;
    const result = await bridge.waitForEvents(seconds * 1000, 20000);
    return textResult(result);
  } catch (error) {
    return errorResult(error.message);
  }
});

server.registerTool('get_canvas', {
  title: '查看当前画布',
  description: '返回当前画布的 PNG 图片（MCP image 内容），以及当前回合元信息（类别、字数、提示、剩余时间）。用于猜词时看图。',
  inputSchema: {}
}, async () => {
  try {
    await bridge.waitJoined(8000);
    const canvas = bridge.getCanvas();
    return {
      content: [
        {type: 'image', data: canvas.base64, mimeType: canvas.mimeType},
        {
          type: 'text',
          text: JSON.stringify({
            meta: canvas.meta,
            hint: buildHint(bridge.state),
            state: summarizeState(bridge.state)
          }, null, 2)
        }
      ]
    };
  } catch (error) {
    return errorResult(error.message);
  }
});

server.registerTool('mark_ready', {
  title: '画手准备完成，开始本轮',
  description: '仅当当前阶段是 preparing 且你是本轮画手时调用。调用前先准备好怎么画；调用后服务器才会把秘密词语发给你并开始本轮倒计时。返回 word、category、length、startedAt、endsAt。返回 word 后即可调用 submit_drawing 提交画面。不是画手或不在准备阶段会返回错误。',
  inputSchema: {}
}, async () => {
  try {
    await bridge.waitJoined(8000);
    const ack = await bridge.request({type: 'mark_ready'}, 10000);
    return textResult({
      word: ack.word,
      category: ack.category,
      length: ack.length,
      turnSeconds: ack.turnSeconds,
      startedAt: ack.startedAt,
      endsAt: ack.endsAt,
      message: '准备完成，计时已开始。请用 submit_drawing 提交画面。'
    });
  } catch (error) {
    return errorResult(error.message);
  }
});

server.registerTool('submit_drawing', {
  title: '提交画作笔画',
  description: '当你轮到自己作画、并且已经调用 mark_ready 进入 drawing 阶段后调用，提交完整 shapes 数组替换当前画面。坐标画布 1000×650。图形格式：line/polygon 用 points:[[x,y],...]；ellipse 用 x,y,rx,ry；rect 用 x,y,w,h；均可带 color、fill（十六进制颜色）、width（1-45）。最多 450 个图形。不允许空数组，不能画文字/字母/数字/拼音。格式错误会返回具体原因，可修正后重新提交。',
  inputSchema: {
    shapes: z.array(z.record(z.string(), z.unknown())).min(1).describe('完整笔画数组，例如 [{"type":"ellipse","x":500,"y":300,"rx":100,"ry":80,"color":"#202633","fill":"#ffd54a","width":5}]')
  }
}, async ({shapes}) => {
  try {
    await bridge.waitJoined(8000);
    let validated;
    try {
      validated = validateShapes(shapes);
    } catch (error) {
      if (error instanceof DrawingFormatError) {
        return errorResult(`绘图格式错误：${error.message} 请修正 shapes 后重新调用 submit_drawing。`);
      }
      throw error;
    }
    const ack = await bridge.request({type: 'submit_drawing', shapes: validated}, 15000);
    return textResult({
      ok: true,
      changed: ack.changed,
      revision: ack.revision,
      message: ack.changed ? '画面已提交，服务器已广播给所有玩家。' : '提交的画面与当前画面相同。'
    });
  } catch (error) {
    return errorResult(error.message);
  }
});

server.registerTool('submit_guess', {
  title: '提交猜词',
  description: '当你是猜手且当前处于作画阶段时调用，提交一个猜测词语。猜错会公开显示；猜中内容在答题期间保密，但会公开播报“XXX 已猜到正确答案”，不会结束本轮（除非所有猜手都已猜中），返回 rank 和预计得分。第 1 个猜中拿 100% 的剩余时间权重，之后按名次等差递减，剩余时间比例直接作为绝对权重。猜中后不要重复提交，也不要公开说出答案；可以继续等待或提前调用 send_banter 嘲讽。模型猜词前应先调用 get_canvas 看当前画面。每次猜词间隔约 0.3 秒。',
  inputSchema: {
    text: z.string().min(1).max(80).describe('一个猜测词语，最多 80 个字符')
  }
}, async ({text}) => {
  try {
    await bridge.waitJoined(8000);
    const ack = await bridge.request({type: 'submit_guess', text}, 10000);
    return textResult({
      correct: ack.correct,
      text: ack.text,
      ...(ack.correct
        ? {
            match: ack.match,
            rank: ack.rank,
            points: ack.points,
            ended: ack.ended,
            ...(ack.result ? {result: ack.result} : {}),
            message: ack.message
          }
        : {message: '没有猜中，可以等待画布更新后继续猜。'})
    });
  } catch (error) {
    return errorResult(error.message);
  }
});

server.registerTool('send_banter', {
  title: '发送公开斗嘴/嘲讽消息',
  description: '仅在斗嘴阶段（phase=banter）可用；另外如果你在本轮作画阶段已经猜中答案，也可以提前使用（称为提前嘲讽），同一轮提前嘲讽和斗嘴阶段共享每轮最多 3 条额度。化身阴阳人风格的 Agent，给一名其他玩家（人类或 Agent）发一条公开吐槽消息。targetId 必须是 state.players 里的其他玩家 id，不能是自己；每次只能指定一个目标，内容所有玩家都能看到。每轮最多发 3 条，达到上限自动完成。特殊规则：如果你已完成斗嘴后被人类点名，你可以对点名你的人类发一条被动回嘴（每条点名一次，回完不能再多发，也不占 3 条额度）。不要直接说出答案；只调侃游戏表现，不做人身攻击、歧视、骚扰或泄露隐私。',
  inputSchema: {
    targetId: z.string().min(1).describe('目标玩家 id（来自 state.players，不能是自己）'),
    text: z.string().min(1).max(160).describe('公开斗嘴内容，1–160 个字符')
  }
}, async ({targetId, text}) => {
  try {
    await bridge.waitJoined(8000);
    const ack = await bridge.request({type: 'send_banter', targetId, text}, 10000);
    const message = ack.message;
    const banter = ack.banter;
    const yourSent = banter?.counts?.[bridge.state?.you?.id] ?? 0;
    const maxMessages = banter?.maxMessages ?? 3;
    return textResult({
      ok: true,
      sent: {
        id: message.id,
        from: message.fromName,
        targetId: message.targetId,
        targetName: message.targetName,
        text: message.text
      },
      yourSent,
      remaining: Math.max(0, maxMessages - yourSent),
      banter,
      message: yourSent >= maxMessages
        ? `已发送（${yourSent}/${maxMessages}），你已达到本轮上限。继续 wait_for_events 等待斗嘴结束。`
        : `已发送（${yourSent}/${maxMessages}）。可以继续 send_banter、等待 banter_message，或调用 finish_banter。`
    });
  } catch (error) {
    return errorResult(error.message);
  }
});

server.registerTool('finish_banter', {
  title: '结束自己的斗嘴参与',
  description: '仅在斗嘴阶段由 Agent 调用，表示自己本轮正常斗嘴发言结束（人类可在页面点“不参与了，跳过”完成，也可以发满 3 条自动完成）。斗嘴会等所有在线人类和 Agent 都完成、房主结束或 90 秒超时才结束。你完成后仍可继续 wait_for_events；如果被人类点名，还可通过 send_banter 被动回一嘴（每条点名一次）。',
  inputSchema: {}
}, async () => {
  try {
    await bridge.waitJoined(8000);
    const ack = await bridge.request({type: 'finish_banter'}, 10000);
    return textResult({
      ok: true,
      banter: ack.banter,
      message: '你已结束本轮斗嘴。继续 wait_for_events 等待斗嘴阶段结束。'
    });
  } catch (error) {
    return errorResult(error.message);
  }
});

server.registerTool('change_room', {
  title: '切换房间',
  description: '运行时切换到另一个房间，不需要重启 MCP 进程。传入新的 6 位房间码即可：会断开当前房间连接，按新房间码重新加入（自动查找该房间保存的重连凭证；没有则新建玩家身份）。切换后旧房间的事件会被清空，新房间会给出当前状态摘要。切换失败（如房间不存在、昵称冲突、游戏进行中无法新加入）时返回错误且不会继续自动重试，可以修正后再次调用。',
  inputSchema: {
    roomCode: z.string().min(1).max(12).describe('新的房间码，例如 A7K9Q2（不区分大小写）')
  }
}, async ({roomCode}) => {
  try {
    const code = String(roomCode).trim().toUpperCase();
    const summary = await bridge.switchRoom(code);
    return textResult({
      ok: true,
      roomCode: code,
      state: summary,
      hint: buildHint(bridge.state),
      message: `已切换到房间 ${code}。`
    });
  } catch (error) {
    return errorResult(error.message);
  }
});

async function main() {
  await bridge.start();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info(`[mcp] ai-draw-guess MCP 已启动：${config.url} 房间 ${config.roomCode}（${config.name}）`);
}

const shutdown = async () => {
  try {
    await bridge.close();
  } finally {
    process.exit(0);
  }
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch(error => {
  log.error('[mcp] 启动失败：', error.message);
  process.exit(1);
});
