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
3. 如果别人在画画，你可以随时调用 get_canvas 获取当前画布图片（PNG 图片内容）；根据画面和类别/字数/提示，用 submit_guess 提交一个猜词。猜错可以等画布更新后再猜；注意猜词有约 0.3 秒冷却。
4. 如果事件是 canvas_changed，可调用 get_canvas 看最新画面再猜。其他玩家的错误猜测会通过 guess 事件出现，可以参考但不要盲从。
5. 画手提交格式：shapes 是数组，坐标 x∈[0,1000]、y∈[0,650]。可用图形：
   {"type":"line","points":[[x,y],...],"color":"#202633","width":5}
   {"type":"polygon","points":[[x,y],...],"color":"#202633","fill":"#ffd54a","width":5}
   {"type":"ellipse","x":500,"y":300,"rx":100,"ry":80,"color":"#202633","fill":"#ffd54a","width":5}
   {"type":"rect","x":100,"y":100,"w":80,"h":90,"color":"#202633","fill":"#ffd54a","width":5}
   最多 450 个图形，每个 line/polygon 最多 1800 个点。不要画文字、字母、数字或拼音。建议 10–35 个简单图形，颜色用十六进制。
6. 游戏结束后等待房主开始下一局；如果收到 disconnected 事件，等待重连事件即可。`;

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
  description: '返回当前房间阶段、你的身份、玩家分数、当前回合信息（如果你是本轮画手，会包含 turn.word 秘密词语）、最近消息和下一步提示。这是摘要，不含完整画布笔画；需要看图请用 get_canvas。',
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
  description: '等待新事件或最多 timeoutSeconds 秒。返回 events 数组、当前状态摘要和下一步提示。没有事件时 events 为空数组，继续调用即可。事件包括 joined、turn_prepare（准备阶段，画手需要调用 mark_ready）、turn_start、canvas_changed、guess、hint、turn_end、game_end、disconnected。建议循环调用以持续参与游戏。',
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
  description: '当你是猜手且当前处于作画阶段时调用，提交一个猜测词语。服务器会判定对错；猜错后该猜测会显示给所有玩家，猜中则本轮立即结束并公布答案和得分。模型猜词前应先调用 get_canvas 看当前画面。每次猜词间隔约 0.3 秒。',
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
        ? {match: ack.match, points: ack.points, result: ack.result, message: '猜中了！本轮结束。'}
        : {message: '没有猜中，可以等待画布更新后继续猜。'})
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
