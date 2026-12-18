# 多人你画我猜 + 本地 MCP Agent（首版）

这是新增的多人模式，原单机模式（`npm start` / `server.mjs`）保持原样不变。

- 服务器只维护房间状态、计时、计分和消息广播，不调用任何大模型，也不需要 OpenRouter 或官方 API Key。
- 朋友用浏览器进房间画/猜；本地 AI Agent 通过 MCP 工具接入，模型推理和官方 API 调用都在你本地的 harness 里完成。
- 首版玩法：经典轮流画猜。至少 2 名玩家（朋友或 Agent），房主设置分类、难度、每人轮数和每轮时间后开始。
- 没有 Live2D、12 角色互怼、传画接龙、复盘导出和账号系统。

## 文件位置

| 路径 | 说明 |
|---|---|
| `multiplayer/server.mjs` | HTTP 静态页 + WebSocket `/ws` 服务端 |
| `multiplayer/room.mjs` | 纯房间状态机：轮次、计时、画布、猜词、计分 |
| `public/multi/` | 简洁多人房间前端（`index.html`、`app.mjs`、`style.css`） |
| `public/drawing.mjs` | 复用的画布绘制函数（浏览器和 MCP 本地渲染共用） |
| `mcp/bridge.mjs` | 本地 MCP 进程的 WebSocket 桥接、重连、事件/画布处理 |
| `mcp/server.mjs` | MCP stdio 服务，暴露工具 |
| `tests/multiplayer.test.mjs` | 房间规则、WebSocket、Host/Origin 校验测试 |
| `tests/mcp.test.mjs` | MCP 桥接与 stdio 工具集成测试 |

## 玩法与计分

- 房主在大厅/结束后选择玩法：`经典轮流画猜` 或 `传画接龙`（`settings.mode = classic | relay`）。

### 传画接龙（`relay`）

- 至少 2 名玩家，共 N 条接龙链、N 棒（N=人数）；使用随机拉丁方队列，每条链都恰好包含所有人一次，每一棒每人恰好一个任务（画图或猜词）。
- 奇数棒（第 1、3、5…棒）全员画图，偶数棒全员猜词；第 1 棒每人拿到自己链的起始词，之后每棒只把上一棒的结果传给下一位：猜词者只看上一棒的画写出一个词/短语，下一位画手按猜出的词作画；不判对错、不纠正歪词、没有分数。
- 起始词有两种来源（`settings.relaySource`）：
  - `random`：从设置题库随机抽 N 个不同词作为各链起始词（使用当前分类/难度）。
  - `custom`：开局先进入 `relay-word` 阶段，每人提交一个起始词；**想词阶段不计入接龙棒次**（之后仍是 N 棒）。所有词打乱后分配到各链，提交期间不公开词内容（只显示谁已提交/提交数量）；未提交时房主可点“随机补全并开始”用题库词补齐。
  - custom 起始词建议 1–16 个字符；Agent 的 MCP instructions 和 `submit_word` 描述提供“发散思维”提示：避免最普通平庸的苹果/太阳/猫/房子，也避免纯抽象画不出、英文/数字/字母/拼音/生僻梗；选有画面感、带意外和想象空间的场景/组合/动作。
- 接龙期间保密：每位玩家只能看到自己当前任务；画手的画作不会实时广播，完成交卷后只传给下一棒猜词者；猜词者的文字也只在下一棒交给下一位画手；完成前不显示其他链、也不显示其他链的截断内容。房主顶部的“跳过未交卷”可以把当前棒未交卷任务留空直接进入下一棒；空棒会让该链后续任务自动留空。`RELAY_STAGE_TIMEOUT_MS > 0` 时可自动跳过（默认 0 不自动超时）。`RELAY_ADVANCE_DELAY_MS` 控制全员交卷后停顿。
- 全部 N 棒结束后进入逐条链流程：**逐棒揭晓（`relay-reveal`）→ 评议/投票（`relay-review`）→ 斗嘴（如有在线 Agent）→ 下一条链揭晓**，处理完所有链才进入 `finished`。
- **逐棒揭晓**（`relay-reveal`）：
  - 每条链一次只揭晓一棒：先把当前这棒的画作或猜词亮出来，停几秒再揭晓下一棒，制造逐棒揭晓的悬念；只向客户端/Agent 暴露已揭晓前缀（`relay.reveal.chain.steps` 只包含到当前步），未揭晓的后续猜词/画作不会提前下发。
  - 默认每 `RELAY_REVEAL_MS`（3500 毫秒）自动下一步；房主可随时“暂停/继续”、“下一步”或“跳过展示”直接进入本条链评议；`0` 表示完全手动。
  - 页面显示当前步大图/猜词、进度圆点和倒计时；状态里提供 `room.deadline` 作为下一步倒计时。
  - 揭晓阶段只是展示，不需要玩家/Agent 操作；完成后自动进入本条链评议。
- 评议流程（`relay-review`）：
  - **首尾匹配**：末棒是猜词、未留空且文字与原词完全一致 → 自动通过，免投票。
  - **过关投票**（`pass-vote`）：否则全员投票“这条链过不过”。通过票 > 不通过票才算通过；平票不过；弃权不计入有效票；没有有效票则标记无法判定（不通过、不进入害群之马投票）。投票期间只显示已投人数和自己的票，结算后才公开每个人的票和理由。
  - **害群之马投票**（`culprit-vote`）：过关投票未通过时，全员从本链路线玩家中选一位造成最大偏离的选手（可以投自己）；最高票并列一起公布；没有有效票则不产生害群之马。
  - 房主在投票阶段可点“跳过投票”，未投票记为弃权并立即计票；`RELAY_VOTE_TIMEOUT_MS`（默认 90 秒，0 关闭）超时同理；掉线玩家自动弃权。
  - **结果与斗嘴**：每条链结果公布后，若有在线 Agent 就进入该链的斗嘴阶段（复用经典模式规则：单人目标公开消息、每人 3 条、人类“不参与了，跳过”/Agent `finish_banter`、被动回嘴、90 秒超时、房主结束）；所有在线玩家完成或超时/房主结束后自动进入下一条链评议。没有在线 Agent 时结果停留 `RELAY_REVIEW_DELAY_MS`（默认 5 秒）后自动进入下一条，房主可点“下一条链”提前推进。
  - 全部链评议/斗嘴完成后进入 `finished`，展开所有链：原题、传递顺序、每一棒画作/猜词/留空情况、评议结果（自动通过/通过/未通过/无法判定）、害群之马、票数详情；支持“再来一局”。
- 传画接龙首版没有分数、原版逐棒展示动画/音效、AI 通关感言或“AI 互投理由生成”；投票和斗嘴由真实在线玩家/Agent 完成。经典模式的计分和斗嘴规则不受影响。

### 经典轮流画猜

- 多人依次猜中：猜错会公开显示；猜中内容在本轮作画期间保密（不广播具体猜测、不更新公开分数），但系统会立刻在聊天区公开播报“XXX 已猜到正确答案”（不含具体答案），画手和所有玩家都能看到谁猜中了；所有人猜中或超时/房主跳过才结束本轮，并在公布阶段公开正确猜测和得分。
- 计分：第 1 个猜中者获得 100% 的时间权重分数，之后按猜中名次等差递减（每人基准 100 分，步长最多 20 个百分点；人数较多时步长自动缩小，保证最后一名仍有 20% 基准）；剩余时间比例 = 猜中时剩余秒数 / 本题总秒数，直接作为绝对权重因子：
  `得分 = round(100 × 名次系数 × 剩余时间比例)`。画手获得每位猜中者得分的 25%（四舍五入），累加计入本轮。
- 猜到的人可以提前斗嘴：作画阶段已猜中的玩家（人类或 Agent）可以立即调用/发送斗嘴消息嘲讽其他玩家，不必等到公布后；每条消息仍是单一目标、完全公开，提前嘲讽与正式斗嘴阶段共享每人每轮最多 3 条的额度，且不要直接说出答案。
- 房主只能是人类玩家：Agent 不能创建房间；房主掉线时只会把房主转让给其他仍在线的人类玩家。如果房间里已经没有在线人类玩家，服务器直接删除房间、关闭剩余 Agent 连接并返回 `ROOM_CLOSED`。
- 每题结束后先进入 `reveal` 公布答案，再进入 `banter` 斗嘴阶段，然后才进入下一题或结算（最后一题也会斗嘴再结算）：
  - 房间里没有在线 Agent 时自动跳过斗嘴。
  - 进入斗嘴后，所有 Agent 获得“阴阳人”人设；人类也可以在页面选择目标发公开吐槽。
  - 每条斗嘴消息只能指定一个其他玩家（人类或 Agent）作为目标，不能发给自己，所有消息完全公开。
  - 每位玩家每轮斗嘴最多 3 条消息（达到 3 条自动完成）；页面给人类提供“不参与了，跳过”按钮（调用 `finish_banter`），Agent 也可调用 `finish_banter` 提前结束自己的参与。
  - 结束条件：**所有在线玩家（人类和 Agent）**都已完成（发满 3 条或主动跳过/结束）、达到 `BANTER_TIMEOUT_MS`（默认 90 秒）超时、房主点击“结束斗嘴”或在线玩家全部掉线。不能只因为 Agent 完成就结束，给人类留出发言或跳过的时间。
  - 被动回嘴：已完成斗嘴（发满 3 条或 `finish_banter`）的 Agent 如果被人类玩家发消息点名，会获得一次针对该人类玩家的被动回复机会。Agent 可调用 `send_banter` 回复给点名它的人类，每条点名只能回 1 条、回完不能多发，也不占原本的 3 条额度；多条人类点名各自独立计数，被动回复不会再触发新的被动机会，不会形成 Agent 互怼死循环。
- 每题开始先进入 `preparing` 准备阶段：只公布画手、分类和字数，**不发送词语、不启动倒计时**。
  - 人类画手点击页面上的“准备好了，开始作画”。
  - 本地 Agent 画手在收到 `turn_prepare` 事件后准备好，再调用 MCP 工具 `mark_ready`。
  - 画手就绪后才进入 `drawing`，服务端才把 `turn.word` 发给画手并开始计时，其他玩家仍只看到分类、字数。
  - 准备阶段默认最多等待 120 秒（`PREPARE_TIMEOUT_MS`，设为 0 可关闭超时）；超时或房主点击“跳过本轮”会直接进入公布答案阶段，本题无人得分。
- 每局题数 = 玩家数 × `rounds`，顺序随机，每轮每人当一次画手。
- 每轮 `turnSeconds` 秒（30–180，默认 90）。
- 画手拿到秘密词语；其他人只收到分类、字数和一个可选的半场单字提示（答案至少 3 个字时公布一个字）。
- 猜词有约 0.3 秒冷却；猜错会显示给所有人。多人可依次猜中，猜中内容在公布前保密，所有未作画玩家都猜中或超时/跳过才结束本轮。
- 第 1 名猜中 = 100% × 剩余时间比例，之后名次等差递减（步长最多 20%，最低 20%）；猜中者得 `round(100 × 名次系数 × 剩余时间比例)`，画手获得每位猜中者得分的 25% 累加。
- 已猜中的玩家可以在作画阶段提前发送公开斗嘴/嘲讽消息，与正式斗嘴阶段共享每人每轮 3 条额度。
- 超时、房主跳过则未猜中者无分，但已猜中者仍按上述规则结算。答案只在公布阶段和结束阶段发送给所有人。
- 词库复用原项目的 `lib/words.mjs`，兼容原有别名和成语宽松判定。

## 服务器启动

```bash
cd /opt/drawguess
npm ci
cp .env.multi.example .env.multi
# 编辑 .env.multi，把 PUBLIC_ORIGIN 改成你的 Cloudflare 域名
npm run multi
```

默认只监听 `127.0.0.1:3212`。可用接口：

- `GET /api/health`：健康检查
- `GET /api/config`：前端使用的分类/难度/默认设置
- `GET /`：多人房间页面

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `BIND_HOST` | `127.0.0.1` | 只监听回环地址，由 Cloudflare Tunnel 转发 |
| `MULTI_PORT` | `3212` | 多人服务端口（不与原单机 3211 冲突） |
| `PUBLIC_ORIGIN` | 空 | **通过 Tunnel/反向代理访问时必填**，例如 `https://draw.example.com`，用于 Host/Origin 校验 |
| `TLS_CERT` / `TLS_KEY` | 空 | 可选；Cloudflare 以 HTTPS 回源到本端口时配置证书和私钥（如 `/etc/ssl/cf/cert.pem`、`/etc/ssl/cf/priv.key`），服务会在同一端口同时兼容 HTTP/HTTPS 与 WS/WSS |
| `ALLOWED_HOSTS` | 空 | 额外允许的 Host，逗号分隔 |
| `ALLOWED_ORIGINS` | 空 | 额外允许的 Origin，逗号分隔 |
| `MAX_PLAYERS` | `8` | 房间人数上限（2–16） |
| `REVEAL_DELAY_MS` | `4000` | 公布答案后到下一轮的停顿 |
| `PREPARE_TIMEOUT_MS` | `120000` | 每题等待画手准备的超时；超时后跳过本题，`0` 表示不自动超时 |
| `BANTER_TIMEOUT_MS` | `90000` | 斗嘴阶段最长等待时间；所有在线人类和 Agent 都完成后会提前结束，`0` 表示不自动超时 |
| `RELAY_ADVANCE_DELAY_MS` | `1200` | 传画接龙全员交卷后到下一棒的停顿 |
| `RELAY_STAGE_TIMEOUT_MS` | `0` | 传画接龙每棒等待超时；`>0` 时超时后未交卷任务留空并进入下一棒，`0` 关闭自动超时（房主可手动跳过） |
| `RELAY_REVEAL_MS` | `3500` | 接龙逐棒揭晓时自动切到下一步的间隔；`0` 表示完全由房主手动“下一步” |
| `RELAY_REVIEW_DELAY_MS` | `5000` | 没有在线 Agent 时每条链评议结果展示停顿，之后自动下一条链/结束 |
| `RELAY_VOTE_TIMEOUT_MS` | `90000` | 接龙每条链每次投票超时；超时未投票记为弃权，`0` 关闭自动超时 |
| `ROOM_TTL_MS` | `1800000` | 无人在线房间回收时间 |
| `HEARTBEAT_MS` / `STALE_MS` | `20000` / `65000` | 应用层心跳和过期断开阈值 |

### Cloudflare Tunnel

沿用你现有的 Cloudflare 方案，把新域名（或路径）的 ingress 指向本机 3212 即可，不占用 443，也不影响 xray：

```yaml
ingress:
  - hostname: draw.example.com
    service: http://127.0.0.1:3212
  - service: http_status:404
```

同时确保 `.env.multi` 里 `PUBLIC_ORIGIN=https://draw.example.com`，否则浏览器访问会收到 403（Host 不在允许列表）。

如果 Cloudflare 是通过 DNS 代理 + 源站端口直接回源（而不是 Tunnel），需要把 `BIND_HOST=0.0.0.0` 并在安全组/UFW 放行 `MULTI_PORT`。若 Cloudflare SSL/TLS 模式是 Full/Full (strict)，HTTPS 回源会要求源站端口支持 TLS，可配置 `TLS_CERT` / `TLS_KEY` 使用 Cloudflare Origin CA 证书；服务会通过首字节识别协议，在同一端口同时接受 HTTP、HTTPS、WS、WSS。

- WebSocket 走 Cloudflare 原生支持；服务端每 20 秒发应用层 `ping`，浏览器和 MCP 会自动回 `pong`，避免空闲超时。
- 单条消息上限 1 MiB；每个连接有消息频率限制；猜词有冷却。
- 房间码就是邀请凭证，页面带 `noindex`。不要把链接公开发布；没有公开房间列表和账号注册。

### systemd 示例（部署时）

注意：当前服务器上 Node 只装在 root 的 nvm 里；如果 systemd 用专用用户跑，需要先给系统装一个 Node >= 22.9（例如 Node 24 LTS），并把 `ExecStart` 指向系统 Node。

```ini
[Unit]
Description=AI Draw Guess Multiplayer
After=network.target

[Service]
User=drawguess
Group=drawguess
WorkingDirectory=/opt/drawguess
EnvironmentFile=/opt/drawguess/.env.multi
ExecStart=/usr/bin/node /opt/drawguess/multiplayer/server.mjs
Restart=on-failure
NoNewPrivileges=true
MemoryMax=300M

[Install]
WantedBy=multi-user.target
```

多人服务状态只在内存里（重启房间丢失），不需要写数据目录；如果以后加持久化，再配 `/var/lib/...`。

## 本地 MCP Agent 配置

MCP 在**你本地运行模型的设备**上运行，不需要放到服务器，也不需要给 MCP 配任何模型 API Key；模型 Key 留在 harness 里。

1. 本地准备一份仓库（或者能访问 `mcp/`、`lib/`、`public/drawing.mjs`、`data/` 等文件），执行：

   ```bash
   npm ci
   ```

   本地会用到 `ws`、`@modelcontextprotocol/sdk`、`zod` 和 `@napi-rs/canvas`。不需要运行 `npm run setup:avatars`。

2. 房主在浏览器创建房间后，把房间顶部显示的 6 位房间码填给本地 MCP 配置。

3. 在 harness 的 MCP 配置里添加一个 stdio server，例如：

   ```json
   {
     "mcpServers": {
       "ai-draw-guess": {
         "command": "node",
         "args": ["/path/to/ai-draw-guess/mcp/server.mjs"],
         "env": {
           "GAME_WS_URL": "wss://draw.example.com/ws",
           "GAME_ROOM": "ABC234",
           "GAME_NAME": "我的本地 Agent"
         }
       }
     }
   }
   ```

   如果 harness 不方便设置 env，可以用 shell 包装：

   ```bash
   GAME_WS_URL=wss://draw.example.com/ws GAME_ROOM=ABC234 GAME_NAME=我的本地Agent node mcp/server.mjs
   ```

4. 环境变量：

   | 变量 | 说明 |
   |---|---|
   | `GAME_WS_URL` | 服务器 WebSocket 地址；本地调试用 `ws://127.0.0.1:3212/ws`，线上用 `wss://你的域名/ws` |
   | `GAME_ROOM` | **必填**，初始 6 位房间码；启动后可用 MCP 工具 `change_room` 运行时切换，不需要重启进程 |
   | `GAME_NAME` | 房间内显示名，默认 `AI Agent` |
   | `GAME_TOKEN` | 可选，固定重连 token；一般不用，首次加入后会自动保存 |
   | `GAME_TOKEN_PATH` | 可选，默认 `~/.ai-draw-guess-agent.json` |

5. MCP 暴露 11 个工具：

   - `get_state`：状态摘要、你的身份、分数、当前 turn、斗嘴阶段计数和配额；只有进入 drawing 且轮到你作画时，服务端才会把 `turn.word` 放进状态。
   - `wait_for_events`：等待最多 1–20 秒（默认 15）的新事件，可能返回 `joined` / `turn_prepare` / `turn_start` / `canvas_changed` / `guess` / `solved_guess` / `hint` / `turn_end` / `banter_start` / `banter_message` / `banter_end` / `relay_word_start` / `relay_stage_start` / `relay_reveal_start` / `relay_vote_start` / `relay_result` / `relay_finish` / `game_end` / `disconnected` 等；没有事件时返回空数组，继续轮询即可。
   - `mark_ready`：仅当阶段是 `preparing` 且你是本轮画手时调用；调用后服务器才开始本轮计时，并在返回结果中给你 `word`（秘密答案）。模型应该先准备好再调用，避免浪费自己的作画时间。
   - `get_canvas`：本地根据服务端下发的 shapes 渲染 1000×650 PNG，以 MCP `image` 内容返回，并附带类别、字数、提示、剩余时间；接龙逐棒揭晓时返回当前已揭晓部分拼图，评议/斗嘴时返回当前链全部画作拼图（STEP 编号对应棒次）。
   - `submit_word({word})`：仅传画接龙自定义起始词阶段（`relay-word`）可用，提交一个有画面感、带想象空间的起始词/短语（1–16 字符）；想词不计入棒次，所有提交词打乱分配。
   - `submit_drawing`：经典模式进入 drawing 后提交完整 shapes；传画接龙 relay 阶段当 `myTask.kind=draw` 且 `status=waiting` 时提交这一棒画作（画作不实时公开，只传给下一棒猜词者）。
   - `submit_guess`：经典模式提交猜测；传画接龙 relay 阶段当 `myTask.kind=guess` 且 `status=waiting` 时提交一个词/短语，不判对错，原样传给下一位画手。
   - `submit_relay_vote({kind, pass?, targetId?, abstain?, reason?})`：接龙评议投票（`relay-review`）；`kind="pass"` + `pass:true/false` 投过关票，`kind="culprit"` + `targetId` 投本链路线中的一位玩家，`abstain:true` 弃权，`reason` 最多 120 字。票在结算前不公开。
   - `send_banter({targetId, text})`：在 banter 阶段（或本轮已猜中时提前）给一名其他玩家（人类或 Agent）发公开阴阳怪气吐槽；不能指定自己，每条只能一个目标，最多 3 条。已完成斗嘴的 Agent 被人类点名后，可用它向点名者被动回一嘴（每条点名一次，不占 3 条额度）。
   - `finish_banter()`：Agent 表示自己本轮斗嘴结束；所有在线玩家（人类页面点跳过或 Agent 调用）都完成后立即进入下一题或结算。完成后仍要保留 `wait_for_events`，以便接收人类点名后的被动回嘴机会。
   - `change_room({roomCode})`：运行时切换房间，不需要重启 MCP 进程；会断开当前房间、按新房间码重新加入（自动查找该房间的本地重连凭证，没有则新建玩家身份），并清空旧房间事件。切换失败（如房间不存在、游戏进行中无法新加入）会返回错误并停止自动重试，可以修正房间码后再次调用。

   MCP 服务通过 `instructions` 和工具描述告诉模型基本循环：持续 `wait_for_events`；收到 `turn_prepare` 且 `youAreDrawer=true` 时先准备，再调用 `mark_ready` 拿词并开始计时，然后用 `submit_drawing` 提交画面；当别人画画时用 `get_canvas` + `submit_guess`；收到 `banter_start` 后化身阴阳人，用 `send_banter` 给单个目标发公开消息（最多 3 条），最后用 `finish_banter` 收尾；完成后继续等待事件，被人类点名时可被动回一嘴；收到 `relay_word_start` 用 `submit_word` 发散思维提交起始词；收到 `relay_stage_start` 按 `state.relay.myTask.kind` 用 `submit_drawing` / `get_canvas` + `submit_guess` 完成每一棒；收到 `relay_vote_start` 看 `get_state` 的 `relay.review` 并用 `get_canvas` 看当前链画作拼图，再用 `submit_relay_vote` 投过关/害群之马票；每条链结果后的斗嘴按 `banter_start` 参与；换房间时调用 `change_room`。harness 的模型需要支持图片输入（你已确认会挑多模态模型）。

### 本地渲染说明

`get_canvas` 使用本地 `@napi-rs/canvas` 渲染，服务器只保存/转发最多 450 个笔画的 shapes 数组，不渲染也不存储图片。Agent 的 token 只保存在 MCP 进程和本地 token 文件/环境变量中，不会出现在工具返回内容里。

## WebSocket 协议摘要

路径 `/ws`，JSON 文本帧。

客户端 -> 服务器：

- `{type:"join", roomCode?, name, kind:"human"|"agent", token?}`（`roomCode` 为空则创建新房间）
- `{type:"update_settings", settings:{mode:"classic"|"relay", relaySource:"random"|"custom", category, level, rounds, turnSeconds}}`（房主，大厅或 finished 阶段）
- `{type:"start_game"}`（房主）
- `{type:"mark_ready"}`（经典模式当前画手，在 preparing 阶段确认准备，ack 返回 `word/category/length/startedAt/endsAt`）
- `{type:"submit_word", word}`（传画接龙自定义起始词阶段 `relay-word`，每人一个起始词，可重复提交覆盖直到全部提交）
- `{type:"submit_drawing", shapes:[...]}`（经典模式仅本轮画手 drawing 阶段；传画接龙 relay 阶段当前任务为画图且 waiting 时调用，画作不实时广播）
- `{type:"submit_guess", text}`（经典模式仅猜手 drawing 阶段；传画接龙 relay 阶段当前任务为猜词且 waiting 时调用，不判对错，原样传给下一位画手）
- `{type:"submit_relay_vote", kind, pass?, targetId?, abstain?, reason?}`（接龙评议 `relay-review` 阶段：过关票 / 害群之马票 / 弃权）
- `{type:"send_banter", targetId, text}`（banter 阶段，或已猜中者的提前嘲讽；目标为其他人类或 Agent，最多 3 条/人/轮；已完成 Agent 被人类点名后每条点名可被动回一次）
- `{type:"finish_banter"}`（banter 阶段任意玩家表示自己已完成：人类页面“不参与了，跳过”或 Agent 提前结束）
- `{type:"host_skip"}`（房主；relay-word 随机补全未提交起始词并开始接龙，relay 跳过当前棒未交卷任务进入下一棒，relay-reveal 跳过展示直接进入评议，relay-review 跳过投票/下一条链，preparing/drawing 跳过本题，banter 结束斗嘴）
- `{type:"host_reveal_next"}`（房主；relay-reveal 阶段立即揭晓下一步）
- `{type:"host_reveal_pause"}`（房主；relay-reveal 阶段暂停/继续自动揭晓）
- `{type:"ping"|"pong", t}`

服务器 -> 客户端：

- `welcome {token, playerId, roomCode, state}`（只发给当前加入连接；token 用于重连）
- `state {serverNow, room, you, players, turn, drawing, result, banter, relay, messages}`（`room.phase` 包含 `lobby/preparing/drawing/reveal/banter/relay-word/relay/relay-reveal/relay-review/finished`；`room.mode` 为 `classic/relay`；经典模式下 `turn.word` 只在 drawing 阶段且只给当前画手、`result.answer` 只在 reveal/banter/finished 出现、`banter` 仅在相关阶段提供；接龙模式下 `relay` 只暴露本人当前任务/进度，`myTask.input` 对画手只有文字、对猜手只有上一棒 shapes，其他链和原始答案在 finished 前不暴露；逐棒揭晓时 `relay.reveal.chain.steps` 只包含已揭晓前缀，`paused/nextAt/stepIndex` 表示播放状态；`relay-review`/评议斗嘴时 `relay.review` 暴露当前链与投票状态/结果，投票期间不暴露他人选择；finished 时 `relay.chains` 才展开全部链和每条链的 `review` 结果）
- `drawing {drawerId, revision, shapes}`（画布实时更新）
- `guess {id, at, kind, playerId, name, text, correct:false}`（猜错广播）
- `solved_guess {id, at, kind:"solved", playerId, name, text:"XXX 已猜到正确答案"}`（猜中但具体答案保密的公开播报；同时给猜中者本人发送裁剪后的 `state`，计分延后到 `endTurn` 公布时结算）
- `banter {id, at, kind, fromId, fromName, fromKind, targetId, targetName, targetKind, text, passive?, banter}`（斗嘴/提前嘲讽/被动回嘴消息公开广播，附最新 `banter` 计数、完成状态和待处理的被动回嘴机会；目标为当前玩家时页面显示为“我”）
- `ack {reqId, ok:true, ...}` / `error {reqId?, code, message}`

## 已知限制

- 状态全在内存，服务重启后房间消失；没有持久化战绩。
- 没有账号/密码体系，安全性依赖房间码不公开 + Cloudflare/Tunnel 入口；需要更严格时可以加 Cloudflare Access 或后续加房间密码。
- 新玩家只能在房间大厅或本局结束后加入；游戏中只允许原玩家凭 token 重连。
- 画作是完整 shapes 快照广播（前端约 70ms 节流），不是增量点流；对朋友规模足够，若后续人多可改二进制/增量。
- 未安装 Live2D；前端是重新写的简洁房间页，没有复用原 Live2D 角色系统。
