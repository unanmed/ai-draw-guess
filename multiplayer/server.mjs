import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {readFileSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {randomInt} from 'node:crypto';
import {WebSocketServer} from 'ws';
import {Room, CATEGORIES, DEFAULT_SETTINGS} from './room.mjs';

const MULTI_DIR = fileURLToPath(new URL('../public/multi/', import.meta.url));
const DRAWING_FILE = fileURLToPath(new URL('../public/drawing.mjs', import.meta.url));

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function newRoomCode(rooms) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
  throw new Error('无法生成房间码，请重试。');
}

function isLoopbackHost(host) {
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(host || ''));
}

function sendJson(res, data, status = 200) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function send(ws, payload) {
  if (ws.readyState !== 1) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function createMultiplayerServer({
  publicOrigin = process.env.PUBLIC_ORIGIN || '',
  allowedHosts = String(process.env.ALLOWED_HOSTS || '').split(',').map(value => value.trim()).filter(Boolean),
  allowedOrigins = String(process.env.ALLOWED_ORIGINS || '').split(',').map(value => value.trim().replace(/\/$/, '')).filter(Boolean),
  maxPlayers = Number(process.env.MAX_PLAYERS || 8),
  revealDelayMs = Number(process.env.REVEAL_DELAY_MS ?? 4000),
  roomTtlMs = Number(process.env.ROOM_TTL_MS ?? 30 * 60 * 1000),
  prepareTimeoutMs = Number(process.env.PREPARE_TIMEOUT_MS ?? 120000),
  banterTimeoutMs = Number(process.env.BANTER_TIMEOUT_MS ?? 90000),
  relayAdvanceDelayMs = Number(process.env.RELAY_ADVANCE_DELAY_MS ?? 1200),
  relayStageTimeoutMs = Number(process.env.RELAY_STAGE_TIMEOUT_MS ?? 0),
  relayRevealMs = Number(process.env.RELAY_REVEAL_MS ?? 3500),
  relayReviewDelayMs = Number(process.env.RELAY_REVIEW_DELAY_MS ?? 5000),
  relayVoteTimeoutMs = Number(process.env.RELAY_VOTE_TIMEOUT_MS ?? 90000),
  heartbeatMs = Number(process.env.HEARTBEAT_MS ?? 20000),
  staleMs = Number(process.env.STALE_MS ?? 65000),
  tlsCert = process.env.TLS_CERT || '',
  tlsKey = process.env.TLS_KEY || '',
  logger = console
} = {}) {
  const rooms = new Map();
  const connections = new Map();
  const hostAllowlist = new Set();
  const originAllowlist = new Set(allowedOrigins);

  if (publicOrigin) {
    try {
      const url = new URL(publicOrigin);
      hostAllowlist.add(url.host.toLowerCase());
      hostAllowlist.add(url.hostname.toLowerCase());
      originAllowlist.add(url.origin.replace(/\/$/, ''));
    } catch {
      logger.warn?.('[multi] PUBLIC_ORIGIN 不是有效的 URL，将被忽略。');
    }
  }
  for (const host of allowedHosts) hostAllowlist.add(host.toLowerCase());

  const hostAllowed = host => {
    const value = String(host || '').toLowerCase();
    if (!value) return false;
    return isLoopbackHost(value) || hostAllowlist.has(value);
  };

  const originAllowed = (origin, host) => {
    if (!origin) return true;
    const normalized = String(origin).replace(/\/$/, '');
    if (originAllowlist.has(normalized)) return true;
    try {
      const url = new URL(normalized);
      if (url.host.toLowerCase() === String(host || '').toLowerCase() && (url.protocol === 'http:' || url.protocol === 'https:')) {
        return true;
      }
    } catch {
      return false;
    }
    return false;
  };

  const staticFiles = new Map([
    ['/', {file: join(MULTI_DIR, 'index.html'), type: 'text/html; charset=utf-8'}],
    ['/index.html', {file: join(MULTI_DIR, 'index.html'), type: 'text/html; charset=utf-8'}],
    ['/app.mjs', {file: join(MULTI_DIR, 'app.mjs'), type: 'text/javascript; charset=utf-8'}],
    ['/style.css', {file: join(MULTI_DIR, 'style.css'), type: 'text/css; charset=utf-8'}],
    ['/drawing.mjs', {file: DRAWING_FILE, type: 'text/javascript; charset=utf-8'}]
  ]);

  const requestHandler = async (req, res) => {
    try {
      const host = req.headers.host;
      if (!hostAllowed(host)) {
        return sendJson(res, {error: 'Host 不在允许列表。请在后端设置 PUBLIC_ORIGIN 或 ALLOWED_HOSTS。', code: 'HOST_NOT_ALLOWED'}, 403);
      }
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");

      const url = new URL(req.url || '/', `http://${host}`);
      if (req.method === 'GET' && url.pathname === '/api/health') {
        return sendJson(res, {
          ok: true,
          app: 'ai-draw-guess-multiplayer',
          rooms: rooms.size,
          serverNow: Date.now()
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/config') {
        return sendJson(res, {
          categories: CATEGORIES,
          defaults: DEFAULT_SETTINGS,
          limits: {rounds: [1, 5], turnSeconds: [30, 180]},
          maxPlayers
        });
      }
      if (req.method === 'GET' && staticFiles.has(url.pathname)) {
        const entry = staticFiles.get(url.pathname);
        const body = await readFile(entry.file);
        res.writeHead(200, {'Content-Type': entry.type, 'Cache-Control': 'no-cache'});
        return res.end(body);
      }
      return sendJson(res, {error: '未找到。'}, 404);
    } catch (error) {
      logger.error?.('[multi] HTTP error:', error);
      if (!res.headersSent) sendJson(res, {error: '服务器内部错误。'}, 500);
      else res.end();
    }
  };

  const wss = new WebSocketServer({noServer: true, maxPayload: 1024 * 1024});

  const upgradeHandler = (req, socket, head) => {
    const host = req.headers.host;
    if (!hostAllowed(host) || !originAllowed(req.headers.origin, host)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    let pathname = '';
    try {
      pathname = new URL(req.url || '/', `http://${host}`).pathname;
    } catch {
      pathname = '';
    }
    if (pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  };

  // 默认纯 HTTP；配置 TLS_CERT/TLS_KEY 后在同一端口同时兼容 HTTP 与 HTTPS/WSS
  // （Cloudflare 在 Full/Full(strict) 模式下用 HTTPS 回源，浏览器 HTTP 也可继续工作）。
  const hasTls = Boolean(tlsCert && tlsKey);
  let httpServer;
  let httpsServer = null;
  let frontServer = null;
  const frontSockets = new Set();
  if (hasTls) {
    try {
      const credentials = {cert: readFileSync(tlsCert), key: readFileSync(tlsKey)};
      httpServer = http.createServer(requestHandler);
      httpsServer = https.createServer(credentials, requestHandler);
      httpServer.on('upgrade', upgradeHandler);
      httpsServer.on('upgrade', upgradeHandler);
      frontServer = net.createServer(socket => {
        frontSockets.add(socket);
        socket.on('close', () => frontSockets.delete(socket));
        socket.on('error', () => {});
        socket.once('data', chunk => {
          socket.pause();
          const target = chunk[0] === 0x16 ? httpsServer : httpServer;
          target.emit('connection', socket);
          socket.unshift(chunk);
          // HTTPS/TLS 层会自己接管底层 socket；普通 HTTP 需要恢复流动模式。
          if (target === httpServer) socket.resume();
        });
      });
      frontServer.on('error', error => logger.error?.('[multi] listener error:', error));
    } catch (error) {
      throw new Error(`加载 TLS 证书失败：${error.message}`);
    }
  } else {
    httpServer = http.createServer(requestHandler);
    httpServer.on('upgrade', upgradeHandler);
  }

  function roomForSocket(ws) {
    const room = ws.roomCode ? rooms.get(ws.roomCode) : null;
    if (!room || !ws.playerId) return null;
    if (!room.players.has(ws.playerId)) return null;
    return room;
  }

  function broadcastState(room) {
    for (const socket of connections.values()) {
      if (socket.roomCode !== room.code || socket.readyState !== 1) continue;
      try {
        const state = room.snapshotFor(socket.playerId);
        send(socket, {type: 'state', ...state});
      } catch {
        // A socket that no longer maps to a player is ignored; close handler cleans it up.
      }
    }
  }

  function broadcastDrawing(room, shapes, revision) {
    const payload = {type: 'drawing', drawerId: room.drawerId, revision, shapes};
    for (const socket of connections.values()) {
      if (socket.roomCode !== room.code || socket.readyState !== 1) continue;
      send(socket, payload);
    }
  }

  function broadcastGuess(room, message) {
    const payload = {type: 'guess', ...message};
    for (const socket of connections.values()) {
      if (socket.roomCode !== room.code || socket.readyState !== 1) continue;
      send(socket, payload);
    }
  }

  function broadcastBanter(room, message, banter) {
    const payload = {type: 'banter', ...message, banter};
    for (const socket of connections.values()) {
      if (socket.roomCode !== room.code || socket.readyState !== 1) continue;
      send(socket, payload);
    }
  }

  function broadcastSolvedGuess(room, message) {
    const payload = {type: 'solved_guess', ...message};
    for (const socket of connections.values()) {
      if (socket.roomCode !== room.code || socket.readyState !== 1) continue;
      send(socket, payload);
    }
  }

  function removeRoom(room, reason = '房间已关闭。') {
    if (!room || rooms.get(room.code) !== room) return;
    rooms.delete(room.code);
    for (const [key, socket] of [...connections.entries()]) {
      if (socket.roomCode !== room.code) continue;
      connections.delete(key);
      socket.roomCode = null;
      socket.playerId = null;
      socket.joined = false;
      send(socket, {type: 'error', code: 'ROOM_CLOSED', message: reason});
      try {
        socket.close(4004, 'room closed');
      } catch {
        // ignore
      }
    }
    room.destroy();
  }

  function sendError(ws, reqId, error) {
    const isErrorLike = error instanceof Error;
    send(ws, {
      type: 'error',
      ...(reqId !== undefined ? {reqId} : {}),
      code: isErrorLike ? (error.code || 'ERROR') : 'ERROR',
      message: isErrorLike ? error.message : String(error)
    });
  }

  function handleJoin(ws, msg) {
    const reqId = msg.reqId;
    if (ws.joined) throw fail('ALREADY_JOINED', '已经加入房间。');
    const codeInput = String(msg.roomCode ?? '').trim().toUpperCase();
    let room;
    let created = false;
    if (codeInput) {
      room = rooms.get(codeInput);
      if (!room) throw fail('ROOM_NOT_FOUND', '房间不存在，请检查房间码。');
    } else {
      if (msg.token) throw fail('ROOM_REQUIRED', '重连需要提供房间码。');
      if (msg.kind === 'agent') throw fail('ROOM_REQUIRED', 'Agent 需要提供房间码，不能创建房间。');
      const code = newRoomCode(rooms);
      room = new Room(code, {
        maxPlayers: Number.isFinite(maxPlayers) ? maxPlayers : 8,
        revealDelayMs: Number.isFinite(revealDelayMs) ? revealDelayMs : 4000,
        prepareTimeoutMs: Number.isFinite(prepareTimeoutMs) ? prepareTimeoutMs : 120000,
        banterTimeoutMs: Number.isFinite(banterTimeoutMs) ? banterTimeoutMs : 90000,
        relayAdvanceDelayMs: Number.isFinite(relayAdvanceDelayMs) ? relayAdvanceDelayMs : 1200,
        relayStageTimeoutMs: Number.isFinite(relayStageTimeoutMs) ? relayStageTimeoutMs : 0,
        relayRevealMs: Number.isFinite(relayRevealMs) ? relayRevealMs : 3500,
        relayReviewDelayMs: Number.isFinite(relayReviewDelayMs) ? relayReviewDelayMs : 5000,
        relayVoteTimeoutMs: Number.isFinite(relayVoteTimeoutMs) ? relayVoteTimeoutMs : 90000,
        onChange: changedRoom => broadcastState(changedRoom)
      });
      rooms.set(code, room);
      created = true;
    }

    let result;
    try {
      result = room.join({name: msg.name, token: msg.token, kind: msg.kind});
    } catch (error) {
      if (created && room.isEmpty()) {
        rooms.delete(room.code);
        room.destroy();
      }
      throw error;
    }
    const {player} = result;
    const key = `${room.code}:${player.id}`;
    const old = connections.get(key);
    if (old && old !== ws) {
      old.roomCode = null;
      old.playerId = null;
      old.joined = false;
      try {
        old.close(4001, 'replaced');
      } catch {
        // Ignore sockets that are already closing.
      }
    }
    connections.set(key, ws);
    ws.roomCode = room.code;
    ws.playerId = player.id;
    ws.joined = true;

    send(ws, {
      type: 'welcome',
      reqId,
      token: player.token,
      playerId: player.id,
      roomCode: room.code,
      state: room.snapshotFor(player.id)
    });
    broadcastState(room);
  }

  function handleMessage(ws, msg) {
    const type = msg.type;
    const reqId = msg.reqId;
    if (type === 'ping') {
      send(ws, {type: 'pong', t: msg.t});
      return;
    }
    if (type === 'pong') return;
    if (type === 'join') {
      handleJoin(ws, msg);
      return;
    }
    const room = roomForSocket(ws);
    if (!room) throw fail('NOT_JOINED', '请先加入房间。');
    const playerId = ws.playerId;

    switch (type) {
      case 'update_settings': {
        const settings = room.updateSettings(playerId, msg.settings);
        send(ws, {type: 'ack', reqId, ok: true, settings});
        return;
      }
      case 'start_game': {
        room.start(playerId);
        send(ws, {type: 'ack', reqId, ok: true});
        return;
      }
      case 'mark_ready': {
        const result = room.markReady(playerId);
        send(ws, {type: 'ack', reqId, ok: true, ...result});
        return;
      }
      case 'submit_word': {
        const result = room.submitWord(playerId, msg.word);
        send(ws, {type: 'ack', reqId, ok: true, ...result});
        return;
      }
      case 'submit_relay_vote': {
        const result = room.submitRelayVote(playerId, msg);
        send(ws, {type: 'ack', reqId, ok: true, ...result});
        return;
      }
      case 'submit_drawing': {
        const result = room.submitDrawing(playerId, msg.shapes);
        if (result.relay) {
          send(ws, {type: 'ack', reqId, ok: true, relay: true, status: result.status, kind: result.kind});
          return;
        }
        if (result.changed) broadcastDrawing(room, result.shapes, result.revision);
        send(ws, {type: 'ack', reqId, ok: true, changed: result.changed, revision: result.revision});
        return;
      }
      case 'submit_guess': {
        const result = room.submitGuess(playerId, msg.text);
        if (result.relay) {
          send(ws, {type: 'ack', reqId, ok: true, relay: true, status: result.status, kind: result.kind, text: result.text});
          return;
        }
        if (!result.correct) {
          broadcastGuess(room, result.message);
          send(ws, {type: 'ack', reqId, ok: true, correct: false, text: result.text});
        } else {
          // 猜中答案本身保密；只公开播报“XXX 已猜到正确答案”，并给猜中者本人发私有状态。
          if (result.announcement) broadcastSolvedGuess(room, result.announcement);
          if (!result.ended) {
            send(ws, {type: 'state', ...room.snapshotFor(playerId)});
          }
          send(ws, {
            type: 'ack',
            reqId,
            ok: true,
            correct: true,
            match: result.match,
            text: result.text,
            rank: result.rank,
            points: result.points,
            message: result.message,
            ended: result.ended,
            ...(result.result ? {result: result.result} : {})
          });
        }
        return;
      }
      case 'send_banter': {
        const result = room.sendBanter(playerId, msg.targetId, msg.text);
        broadcastBanter(room, result.message, result.banter);
        room.maybeFinishBanter();
        send(ws, {type: 'ack', reqId, ok: true, message: result.message, banter: result.banter});
        return;
      }
      case 'finish_banter': {
        const banter = room.finishBanter(playerId);
        send(ws, {type: 'ack', reqId, ok: true, banter});
        return;
      }
      case 'host_skip': {
        const result = room.hostSkip(playerId);
        send(ws, {type: 'ack', reqId, ok: true, result});
        return;
      }
      case 'host_reveal_next': {
        const result = room.revealNext(playerId);
        send(ws, {type: 'ack', reqId, ok: true, reveal: result.reveal});
        return;
      }
      case 'host_reveal_pause': {
        const result = room.toggleRevealPause(playerId);
        send(ws, {type: 'ack', reqId, ok: true, paused: result.paused, nextAt: result.nextAt});
        return;
      }
      default:
        throw fail('UNKNOWN_TYPE', `未知消息类型：${String(type)}`);
    }
  }

  wss.on('connection', ws => {
    ws.lastSeen = Date.now();
    ws.roomCode = null;
    ws.playerId = null;
    ws.joined = false;
    ws.msgWindowStart = Date.now();
    ws.msgCount = 0;

    ws.on('message', data => {
      ws.lastSeen = Date.now();
      const now = Date.now();
      if (now - ws.msgWindowStart > 1000) {
        ws.msgWindowStart = now;
        ws.msgCount = 0;
      }
      if (++ws.msgCount > 60) {
        sendError(ws, undefined, fail('RATE_LIMITED', '消息过于频繁，请稍后再试。'));
        return;
      }
      let msg;
      try {
        msg = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
      } catch {
        sendError(ws, undefined, fail('BAD_JSON', '消息不是有效的 JSON。'));
        return;
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        sendError(ws, undefined, fail('BAD_MESSAGE', '消息格式无效。'));
        return;
      }
      try {
        handleMessage(ws, msg);
      } catch (error) {
        sendError(ws, msg.reqId, error);
      }
    });

    ws.on('close', () => {
      if (!ws.joined) return;
      const roomCode = ws.roomCode;
      const playerId = ws.playerId;
      ws.joined = false;
      ws.roomCode = null;
      ws.playerId = null;
      if (!roomCode || !playerId) return;
      const key = `${roomCode}:${playerId}`;
      if (connections.get(key) === ws) connections.delete(key);
      const room = rooms.get(roomCode);
      if (!room) return;
      const {empty} = room.disconnect(playerId);
      if (empty) removeRoom(room, '房间已没有人类玩家，房间已关闭。');
    });

    ws.on('error', () => {
      // close event handles cleanup
    });
  });

  const heartbeatTimer = setInterval(() => {
    const now = Date.now();
    for (const ws of wss.clients) {
      if (now - (ws.lastSeen || 0) > staleMs) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      if (ws.readyState === 1) send(ws, {type: 'ping', t: now});
    }
  }, Math.max(1000, heartbeatMs));
  heartbeatTimer.unref?.();

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
      const allDisconnected = [...room.players.values()].every(player => !player.connected);
      if (allDisconnected && now - room.lastActivity > roomTtlMs) {
        removeRoom(room, '房间长时间无人，已关闭。');
      }
    }
  }, 60_000);
  cleanupTimer.unref?.();

  function listen(port = 3212, host = '127.0.0.1') {
    const listener = frontServer || httpServer;
    return new Promise((resolve, reject) => {
      const onError = error => {
        listener.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        listener.off('error', onError);
        resolve(listener.address());
      };
      listener.once('error', onError);
      listener.once('listening', onListening);
      listener.listen(port, host);
    });
  }

  async function close() {
    clearInterval(heartbeatTimer);
    clearInterval(cleanupTimer);
    for (const ws of wss.clients) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    for (const socket of frontSockets) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    frontSockets.clear();
    for (const room of rooms.values()) room.destroy();
    rooms.clear();
    connections.clear();
    await new Promise(resolve => {
      wss.close(() => resolve());
    });
    if (frontServer?.listening) {
      await new Promise(resolve => frontServer.close(() => resolve()));
    } else if (httpServer.listening) {
      await new Promise((resolve, reject) => {
        httpServer.close(error => error ? reject(error) : resolve());
      });
    }
  }

  return {
    httpServer,
    httpsServer,
    frontServer,
    wss,
    rooms,
    connections,
    listen,
    close,
    broadcastState
  };
}

async function main() {
  const port = Number(process.env.MULTI_PORT || 3212);
  const host = process.env.BIND_HOST || '127.0.0.1';
  const app = createMultiplayerServer();
  try {
    const address = await app.listen(port, host);
    const actualPort = typeof address === 'object' && address ? address.port : port;
    console.log(`多人在线你画我猜已启动：http://${host}:${actualPort}`);
    if (process.env.PUBLIC_ORIGIN) console.log(`公网入口：${process.env.PUBLIC_ORIGIN}`);
    else console.log(`提示：通过 Cloudflare 域名访问前需要设置 PUBLIC_ORIGIN=https://你的域名`);
  } catch (error) {
    console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用。` : error.message);
    process.exitCode = 1;
  }
  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
