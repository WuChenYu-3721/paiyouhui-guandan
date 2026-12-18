# 牌友汇 · 在线掼蛋

一个可直接部署、可分享链接的在线娱乐网页：主菜单 + 掼蛋大厅 + 真人在线四人掼蛋对局。  
技术栈：**Node.js + Express 5 + Socket.IO 4 + 原生 ES Modules 前端**，房间与牌局状态先保存在服务端内存中。

![首页](docs/screenshots/home.jpg)

## 目录

- [功能一览](#功能一览)
- [界面预览](#界面预览)
- [项目结构](#项目结构)
- [快速开始（本地预览）](#快速开始本地预览)
- [环境变量](#环境变量)
- [使用流程与操作说明](#使用流程与操作说明)
- [掼蛋规则实现口径](#掼蛋规则实现口径)
- [实时通信与权限设计](#实时通信与权限设计)
- [自测结果](#自测结果)
- [部署步骤](#部署步骤)
- [公网分享链接](#公网分享链接)
- [已知限制与注意事项](#已知限制与注意事项)

## 功能一览

| 需求 | 实现情况 |
| --- | --- |
| 主菜单与功能入口 | 首页含「掼蛋」入口与斗地主/麻将/跑得快「筹备中」入口；各页面可返回首页 |
| 掼蛋大厅 | 可创建房间，或输入 4 位字母/数字房间号加入；邀请链接自动带入并加入 |
| 房间号唯一防冲突 | 服务端 `crypto.randomInt` 生成 4 位房间号，创建时检查现有房间并自动重试 |
| 4 个座位与选座 | 1、2、3、4 号位；1&3 为红队、2&4 为蓝队；可自由选座/换座；满座后不能再坐 |
| 旁观与等待 | 座满后加入的玩家自动进入旁观席；本局结束后有人退出座位即可补位 |
| 房主与开局 | 第一个进入房间的人为房主（默认不自动占座）；四座坐满且全员准备后房主才能开始 |
| 标准掼蛋规则 | 两副牌 108 张、2v2、级牌、红桃级牌逢人配、进贡/还贡/抗贡、全部常见牌型与比较、升级与过 A |
| 单局结算与弹窗 | 一局结束弹出「你赢了 / 你输了」（旁观者为「X 队获胜」），列出名次、级数变化、下一局打几 |
| 倒计时 | 默认 60 秒、房主可配置（界面 15~120 秒，服务端允许 5~300 秒）；界面显示剩余秒数和进度 |
| 超时自动处理 | 跟牌超时自动「不出」；领出超时自动打最小单张；还贡超时自动还最小合法牌，不会卡死 |
| 房主权限 | 只有房主可「结束本局」（作废并返回房间，不结算、不产生进贡）；解散/退出也仅房主可操作 |
| 结算后选择 | 「再来一局」留在座位并标记准备；「退出」离开座位但仍留在房间旁观 |
| 房主退出即解散 | 房主在房间内点解散、在结算弹窗点退出或掉线超时，房间立即解散并通知所有人 |
| 刷新/掉线重连 | 同一标签页刷新、短暂断网后 Socket.IO 自动重连并恢复座位/手牌；房主掉线有重连保护期 |
| 真实多人联机 | 全部状态由服务端权威计算与广播，每个玩家只收到自己的手牌；非本地模拟、无机器人 |
| 云托管部署 | 提供 `Dockerfile`、`render.yaml`、`Procfile`、`docker-compose.yml` 和部署步骤 |

## 界面预览

| 大厅 | 等待与选座 |
| --- | --- |
| ![大厅](docs/screenshots/lobby.jpg) | ![等待与选座](docs/screenshots/room-waiting.jpg) |

| 对局（选牌与牌型提示） | 结算弹窗 |
| --- | --- |
| ![对局](docs/screenshots/game-table.jpg) | ![结算](docs/screenshots/result-win.jpg) |

| 第二局进贡阶段 | 手机端对局 |
| --- | --- |
| ![进贡](docs/screenshots/game-tribute.jpg) | ![手机端](docs/screenshots/mobile-game.jpg) |

## 项目结构

```text
.
├── package.json                 # 依赖与脚本
├── package-lock.json
├── server/
│   ├── index.js                 # 启动入口：读取 .env、启动 HTTP/Socket.IO、优雅关闭
│   ├── app.js                   # Express 应用、安全响应头、静态资源、/healthz、/api/config、Socket.IO 初始化
│   ├── socket-handlers.js       # Socket.IO 事件入口：输入校验、错误码返回
│   ├── rooms.js                 # RoomManager + Room：房间号、座位、房主、准备、进出、解散、定时器、状态脱敏
│   └── game/
│       ├── cards.js             # 108 张牌、牌面文本、排序、单张大小
│       ├── rules.js             # 牌型识别（含逢人配多解）、大小比较、选择默认读法
│       └── game.js              # 单局引擎：发牌、进贡/还贡/抗贡、出牌/过牌/接风、名次升级、过 A、超时托管、结算快照
├── public/
│   ├── index.html               # 单页外壳
│   ├── favicon.svg
│   ├── css/style.css            # 全部界面样式与响应式布局
│   └── js/
│       ├── app.js               # 前端状态机、Socket.IO 客户端、各页面渲染、操作处理、弹窗
│       ├── dom.js               # DOM 工具、图标、扑克牌渲染
│       └── rules.js             # 规则弹窗的静态内容
├── tests/
│   ├── helpers.js               # 构牌、等待、种子随机数等测试辅助
│   ├── rules.test.js            # 牌型/大小/逢人配规则单元测试
│   ├── game.test.js             # 单局引擎单元测试（接风、升级、过 A、进贡、超时等）
│   ├── e2e.test.js              # Socket.IO 真实多人端到端测试（含房间号唯一性、权限、重连、解散）
│   └── ui.test.js               # 无头 Edge/Chrome 浏览器端到端测试（真实点击、截图）
├── scripts/
│   └── smoke-deploy.js          # 云部署后最小检查：首页/healthz/WebSocket/建房与加入
├── docs/screenshots/            # README 使用的界面截图
├── Dockerfile
├── docker-compose.yml
├── render.yaml                  # Render Blueprint
├── Procfile                     # Railway / Heroku 风格平台
├── .env.example
└── README.md
```

## 快速开始（本地预览）

要求：**Node.js ≥ 20**（推荐 22 LTS）与 npm。无需数据库，无需构建步骤。

```bash
# 1. 安装依赖
npm install

# 2. 启动服务（默认端口 3000）
npm start
```

启动后访问：

- 本机：<http://localhost:3000>
- 局域网其他设备：`http://<本机局域网IP>:3000`（默认监听 `0.0.0.0`，Windows 防火墙需放行）
- 健康检查：<http://localhost:3000/healthz>

其他常用命令：

```bash
npm run dev                    # node --watch，开发时自动重启
PORT=8080 npm start            # 换端口（Windows PowerShell：$env:PORT=8080; npm start）
npm test                       # 单元测试 + Socket.IO 端到端测试
npm run test:ui                # 浏览器端到端测试（需要本机 Edge/Chrome）
npm run smoke -- https://your-service.onrender.com   # 部署后最小检查（首页、健康检查、WebSocket、建房/加入）
```

> 本机体验四人联机：**一个标签页就是一名玩家**。在同一个浏览器里新开 4 个普通标签页（不要在已进房的标签页上「复制标签页」，否则会沿用同一个身份），各自输入同一房间号即可；或者用无痕窗口/手机加入。

## 环境变量

复制 `.env.example` 为 `.env` 即可使用（Node 20.12+ 会自动读取；也可以直接由云平台注入环境变量）。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | HTTP 与 WebSocket 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `TURN_SECONDS` | `60` | 新房间默认每步倒计时（秒），范围 5~300 |
| `HOST_RECONNECT_GRACE_SECONDS` | `20` | 房主掉线后的重连保护期（秒）；期内重连保留房间，超时未回则解散 |
| `MAX_MEMBERS` | `16` | 单个房间最多成员数（4 个座位 + 旁观席） |
| `ALLOWED_ORIGINS` | 空 | 可选，逗号分隔的跨域来源；同源部署不需要 |

## 使用流程与操作说明

1. 首页点击「进入掼蛋大厅」，设置/修改昵称（右上角昵称按钮）。
2. **创建房间**：选择倒计时并创建，成为房主。把「复制邀请链接」得到的链接或 4 位房间号发给好友。
3. **加入房间**：好友输入 4 位房间号加入；或直接打开邀请链接（自动带入房间号并加入）。座满后加入的人自动成为旁观者。
4. **选座**：等待页点击空位旁「坐下」；已入座玩家可点击其他空位换座。1&3 号位红队、2&4 号位蓝队。
5. **开始**：四座坐满且所有在座玩家都准备好后，房主点「开始游戏」。首局无需手动准备（入座即视为准备好）。
6. **对局**：轮到自己时点击手牌选择，系统实时判断牌型并给出可选出牌读法；点「出牌」或「不出」。还贡阶段按提示选择一张牌点「还贡」。
7. **结算**：本局结束弹出结算；在座玩家点「再来一局」留在座位准备，或点「退出」离开座位、留在房间旁观。
8. **下一局**：离开的座位空出后，其他玩家（包括旁观者）可以补位；全员准备后房主开始下一局。
9. **房主权限**：对局中房主可点「结束本局」（需二次确认，本局作废、不结算、不产生进贡）；点「解散房间」或通过首页标志/结算弹窗选择退出会立即解散并通知所有人。
10. **刷新与重连**：同一标签页刷新或网络闪断后会自动重连并恢复原座位与手牌；房主掉线时其他人会看到倒计时提示，房主在保护期内重连则房间保留。

## 掼蛋规则实现口径

采用江苏通行打法，牌型识别与比较均在服务端完成。详细说明内置于页面「规则」弹窗，这里列出实现口径与各地差异点：

- **牌**：两副牌共 108 张，每人 27 张；级牌、逢人配、王都不进贡（进贡取最大非逢人配牌）。
- **逢人配**：红桃级牌可当除大小王外的任意点数、任意花色；单出算级牌，两张一起出算一对级牌，不能代替王，不能用于还贡。
- **牌型**：单张、对子、三张、三带二、顺子、三连对、钢板、炸弹、同花顺、四王炸。三带二只比三张部分，可带一对同点王；王不能进顺子类牌型。
- **顺子类**：A 可作最小（A2345、AA2233、AAA222）或最大（10JQKA、QQKKAA、KKKAAA），不能绕圈；级牌在顺子类中按自然点数比较。
- **炸弹**：4～10 张同点（8 张自然牌 + 2 张逢人配可成 10 张炸）；大小顺序为 4 张 < 5 张 < 同花顺 < 6 张 < 7 张 < 8 张 < 9 张 < 10 张 < 四王炸。
- **多解**：同一组牌可能有多种读法（主要出现在逢人配），界面会列出可点选的牌型；默认按「炸弹优先，再按牌型/点数强度」读取，也可点选其他读法后出牌。
- **回合**：领出者不能不出；其余在场玩家（手牌未出完者）都不出后，最后出牌者重新领出；若最后出牌者已出完，则由其**对家接风**。
- **结束**：头游所在队的两人都出完（双下）或已有三人出完时本局结束；头游队伍获胜，另一人自动列为末游。
- **升级**：头游 + 二游（双下）升 3 级；头游 + 三游升 2 级；头游 + 末游升 1 级；封顶到 A，下一局打头游队伍升级后的级数。
- **过 A**：打自己队伍的 A 时拿头游且队友不是末游，算过 A、赢下整场，下一局双方回到 2 重新开始；打自己的 A 但队友末游则继续打 A；打对方级时拿头游不算过 A，下一局改打自己的 A。
- **进贡/还贡**：单下由末游向头游进贡最大牌；双下两人各进最大牌，大的给头游、小的给二游，一样大时头游下家给头游；由给头游进贡的人先出。收贡者还一张不大于 10 的非逢人配牌，若手里没有不大于 10 的牌才可还其他非逢人配牌；还贡牌不公开。进贡牌公开。
- **抗贡**：进贡一方合计握有两张大王（双下时两人合计）即可抗贡，本局不进贡，由上一局头游先出牌。
- **首局/中止**：首局或上一局被房主中止时无进贡，随机一家先出牌。
- **双下时三游/末游的补位**：一队两人都出完后，另一队两人按剩余手牌数从少到多补为三游、末游（相同则按座位序）；双下进贡牌的分配只按牌力大小与头游下家规则，不依赖三/末游顺序。

## 实时通信与权限设计

- **服务端权威**：洗牌、发牌、牌型判断、超时处理、升级与结算都在服务端进行；客户端只发送操作意图（选牌/不出/还贡），所有状态通过 `room:state` 按视角脱敏后单独下发。每个玩家的 `game.hand` 只包含自己的手牌；旁观者 `hand` 为 `null`；还贡牌不进入公开状态或记录；`lastResult.revealedHands` 仅在结算后公开未出完的手牌。
- **身份**：标签页启动时生成 `playerId`（`crypto.randomUUID()`，存入 `sessionStorage`）；Socket.IO 握手时携带。刷新/断线重连后服务端依据 `playerId` 自动把新连接接回原座位或旁观席。同一 `playerId` 在别处打开会顶替旧连接（旧页面收到 `session:replaced` 并停用）。
- **房主掉线**：`disconnect` 不立即删房，而是设置保护期。期内重连取消倒计时；超时未回才解散并广播 `room:dissolved`。房主主动退出/解散则立即解散。
- **定时器**：`RoomManager` 每 250ms 检查各房间的截止时间；`room:timer` 广播当前行动者、截止时间与房主保护期截止时间用于校准客户端时钟。客户端用服务端时间偏移平滑显示倒计时，到 0 后等待服务端动作，不在本地伪造出牌。
- **主要 Socket.IO 事件**：
  - 客户端 → 服务端：`room:create`、`room:join`、`room:sync`、`room:sit`、`room:leaveSeat`、`room:leave`、`room:rematch`、`room:kickSeat`、`room:setConfig`、`room:start`、`room:endGame`、`game:preview`、`game:play`、`game:pass`、`game:returnTribute`
  - 服务端 → 客户端：`session:ready`、`session:replaced`、`room:state`、`room:timer`、`room:notice`、`room:dissolved`
  - 所有操作类事件都使用 ack 返回 `{ ok:true, ... }` 或 `{ ok:false, code, message }`。
- **HTTP 接口**：`/` 静态前端；`/healthz` 健康检查；`/api/config` 前端配置（默认倒计时、可选档位、房主保护期等）；`/api/stats` 在线人数与房间数。

## 自测结果

本次交付前已实际运行并通过以下测试（Node v24.22、Windows）：

```bash
# 规则单元测试 17 项 + 单局引擎单元测试 19 项 + Socket.IO 端到端测试 4 项 = 40 项全部通过
node --test tests/rules.test.js tests/game.test.js tests/e2e.test.js

# 浏览器端到端测试（真实 Edge 无头浏览器，4 个独立浏览器上下文 + 2 个旁观页 + 手机尺寸页）
npm run test:ui

# 云部署最小检查（本次部署准备阶段已在本地通过 8 项；部署后用公网 URL 再跑一次）
npm run smoke -- http://127.0.0.1:3000
```

覆盖的关键流程：

- **单元**：108 张牌与级牌/逢人配；全部牌型；A 低/高与不绕圈；4～10 张炸弹、同花顺、四王炸大小；多解读法与 `declaredType`；接风；单下/双下升级；过 A 与不过 A；过 A 后新的一场首局不进贡；单下/双下进贡、还贡限制、还贡牌不公开、抗贡；领出/跟牌/还贡超时；连续超时自动完局；状态脱敏。
- **Socket.IO 端到端**：房间号唯一性（5000 次连续生成无冲突）；健康检查与配置接口；建房、错误/小写房间号加入、5 人房；选座冲突与座满旁观；权限拒绝；4 人 27 张牌；隐藏手牌不泄露；5 秒倒计时首出超时自动打最小单张；完整打完一局产生「你赢了/你输了」数据；再来一局/退出座位/旁观补位；第二局升级与进贡/抗贡；房主结束本局并重开；房主退出全员收到解散通知；普通玩家与房主重连；房主掉线保护期与超时解散。
- **浏览器 UI 端到端**：真实点击创建房间、填写房间号加入、邀请链接自动加入、选座、开始、选牌高亮、牌型提示、倒计时递减、用真实点击打完一整局（186 次操作）、4 个座位弹窗标题恰好为 2 个「你赢了」+ 2 个「你输了」、旁观者与手机端弹窗、再来一局、退出后留在房间、手机端补位、第二局进贡还贡 UI、房主「结束本局」二次确认、房主解散通知所有页面；全程无页面运行错误。测试使用 4 个独立浏览器上下文作为在座玩家，另有 2 个旁观页（其中 1 个为手机尺寸页面，并在第二局补位为玩家以验证手机手牌/还贡界面）。测试截图见 `docs/screenshots/`（由 `.dsh-tmp/ui-shots/` 生成）。
- **部署就绪最小检查**：`npm run smoke` 在本地 `PORT=3000 / HOST=0.0.0.0` 下 8 项全通过：首页 200、`/healthz` status=ok、两个 WebSocket 会话连接、创建房间、第二个会话加入、双方成员数 2、房主解散并通知他人。该脚本不启动浏览器、不生成截图，适合部署后对公网地址复验。

> 说明：在受限沙箱中运行 `node --test` 可能因禁止创建子进程而报 `spawn EPERM`，可使用 `node --test --test-isolation=none ...` 在同进程运行；正常本机/CI 环境直接 `npm test` 即可。浏览器测试需要本机可执行 Edge/Chrome（默认路径为 Windows Edge，可用环境变量 `EDGE_PATH` 指定）。

## 部署步骤

本项目是**单进程、内存存储**的实时应用：请只运行 **1 个实例**（不要开多副本/自动扩缩容），否则不同实例的房间互不可见。需要横向扩展时，应改用 Redis Adapter + 共享状态存储（当前版本未包含）。

云环境兼容性已检查：

- **端口与监听地址**：`server/index.js` 使用 `process.env.PORT`，默认 `3000`；`HOST` 默认 `0.0.0.0`，可直接被 Render/Railway/Docker 注入端口并访问。
- **WebSocket**：前端使用同源 `window.io(...)`，HTTPS 页面下 Socket.IO 会自动走 `wss://` 当前域名；CSP 的 `connect-src` 已允许 `'self' ws: wss:`，无需改代码。
- **健康检查**：`GET /healthz` 返回 `{"status":"ok",...}`，可作为 Render/Railway 的探活地址。
- **压缩**：已启用 gzip（compression），静态资源和接口在慢网下加载更快。
- **当前部署状态**：代码与配置已就绪，但**尚未完成公网部署**。当前 DSH 环境中没有检测到可用的 TianaCloud 等云端部署插件，也没有 Render/Railway/云服务器凭据，因此需要你登录/授权后才能继续。

### 方式 A：Render（推荐，最省事）

1. 将项目推送到 GitHub / GitLab 仓库（`render.yaml` 已在仓库根目录，`.gitignore` 已排除依赖与临时文件）。
   如果还没有远程仓库，可在项目根目录执行（GitHub 上先创建一个空仓库，不要勾选 README）：

   ```bash
   git init -b main
   git add .
   git commit -m "Deploy paiyouhui-guandan"
   git remote add origin https://github.com/<你的账号>/<仓库名>.git
   git push -u origin main
   ```

   本交付目录已经完成 `git init` 与提交，只需把上面的 `git remote add` 和 `git push` 换成自己的仓库地址执行。
2. 登录 [Render](https://render.com) → **New** → **Blueprint**，选择该仓库；Render 会读取根目录的 `render.yaml`。
3. 按提示确认服务（免费套餐可能因地区/政策调整而不可选，可在控制台把 Plan 改成可用的免费/低价套餐），点击 **Apply**。
4. 部署完成后 Render 会给出 `https://<service>.onrender.com` 访问地址；打开即为可分享链接，`/healthz` 应返回 `{"status":"ok",...}`。
5. 可选：在 Render 控制台绑定自定义域名并开启 HTTPS。

Render 免费套餐的实际限制（以 Render 控制台当日政策为准）：

- 免费 Web Service 支持 HTTP 与 **WebSocket**，无需额外开关。
- 免费实例在一段时间（通常约 15 分钟）没有入站流量后会**休眠**；休眠或任何重启/重新部署后，内存中的房间与牌局全部清空；再次访问需要等待冷启动（常见为几十秒）。
- 免费套餐有每月实例小时数等配额限制，免费实例不带持久磁盘；本项目没有使用本地文件存房间，所以不需要磁盘。
- 如果只是演示，休眠可接受；要稳定长期使用，请升级为不自动休眠的实例或自建 VPS。

### 方式 B：Railway

1. 把项目推到 GitHub，登录 [Railway](https://railway.com) → **New Project** → **Deploy from GitHub repo**。
2. Railway 会识别 Node 项目（`package.json` / `Procfile` / `Dockerfile`），执行 `npm ci` 后以 `npm start` 启动。
3. 在服务的 **Settings → Networking** 中点击 **Generate Domain** 获得公开 HTTPS 链接。
4. 可选环境变量：`PORT` 由 Railway 注入，无需手动设置；可添加 `TURN_SECONDS=60`、`HOST_RECONNECT_GRACE_SECONDS=20`。

Railway 也支持从本地上传代码（无需先推 GitHub），但需要浏览器登录授权：

```bash
npx @railway/cli login --browserless      # 按终端提示在浏览器完成登录
npx @railway/cli up                       # 从当前目录上传并部署
npx @railway/cli domain                   # 生成公开 HTTPS 域名
```

Railway 的免费试用额度/计费政策会变化，通常需要绑定支付方式或仅提供有限试用额度；如果你目标是长期零费用，优先用 Render 的免费实例（接受休眠）。

### 方式 C：Docker（任意云主机 / 自建服务器 / Fly.io / Koyeb / 阿里云等）

```bash
# 构建并运行
docker build -t paiyouhui-guandan .
docker run -d --name guandan -p 3000:3000 \
  -e TURN_SECONDS=60 \
  -e HOST_RECONNECT_GRACE_SECONDS=20 \
  --restart unless-stopped \
  paiyouhui-guandan

# 或者用 docker compose
docker compose up -d --build
```

容器内监听 `0.0.0.0:3000`，带 `/healthz` 健康检查。把云主机的安全组/防火墙放行 3000（或通过反向代理暴露 80/443）即可访问 `http://<服务器IP>:3000`；生产环境建议配置域名 + HTTPS。

Fly.io 示例：

```bash
fly launch --dockerfile Dockerfile --name <你的唯一应用名> --region sin
fly deploy
```

### 方式 D：直接 Node 进程 + Nginx 反向代理（VPS）

```bash
npm ci --omit=dev
PORT=3000 HOST=127.0.0.1 TURN_SECONDS=60 npm start
# 生产可用 pm2 / systemd 守护进程
```

Nginx 需要转发 WebSocket：

```nginx
server {
  listen 80;
  server_name your-domain.example;
  location /socket.io/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 600s;
  }
  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  }
}
```

> 云平台若要求 HTTPS/WSS：Socket.IO 客户端会按当前页面协议自动使用 `wss://`，无需改代码。`ALLOWED_ORIGINS` 仅在前后端不同源时需要设置。

## 公网分享链接

- 本地预览：<http://localhost:3000>
- **当前正式公网链接：尚未生成**。需要先用 Render / Railway / 云服务器账号完成登录授权与部署，部署完成后把控制台给出的 `https://...` 地址填到这里。
- 临时隧道（Serveo / localtunnel / cloudflared quick tunnel 等）仅用于一次性演示，链接会在数分钟到数小时内失效，**不作为本项目的正式分享方案，也不再保留有效链接**。
- 邀请链接格式：`https://你的域名/?room=ABCD`。打开后会自动带入房间号并加入；座满则进入旁观席。
- 部署完成后的最小验证（不需要浏览器 UI 测试）：

  ```bash
  npm run smoke -- https://你的公网域名
  ```

  该脚本只检查：首页 200、`/healthz` 正常、两个 Socket.IO 客户端通过 WebSocket 连接、一个会话创建房间、另一个会话加入房间、房主解散测试房间。

## 已知限制与注意事项

- **内存存储**：房间与牌局不落盘，进程重启/休眠后全部清空；只适合单实例。需要持久化或多实例时需接入数据库与 Redis。
- **云平台免费额度**：Render 免费实例在无入站流量一段时间后会休眠，冷启动需要等待；休眠、重启或重新部署都会清空进行中的房间。Railway 等平台的免费额度/试用政策可能变化，通常需要支付方式，具体以控制台为准。免费链接适合朋友临时约局，不适合正式长期运营。
- **标签页身份**：座位身份保存在 `sessionStorage`，所以刷新/断线可恢复，但关闭标签页后重新打开会被视为新玩家；房主关闭标签页会在保护期后解散房间。这是为了支持在同一浏览器里用多个普通标签页本地体验四人联机。
- **房主掉线处理**：为兼顾「刷新/掉线重连」与「房主掉线按解散处理」，房主掉线有默认 20 秒保护期；可通过 `HOST_RECONNECT_GRACE_SECONDS` 调整。主动退出/解散则立即生效。
- **中途退出**：对局进行中只有房主能结束或解散；普通玩家不能主动离开座位/房间（可刷新或等待本局结束），掉线或超时会按自动规则处理。房主结束本局不产生结算、不产生进贡；下一局从当前级数重新开始且无进贡。
- **双下时名次顺序**：按剩余手牌数决定三游/末游，相同则按座位序；不影响头游/二游和升级数。双下进贡时按牌力大小分配贡牌（相同时头游下家给头游）。
- **规则地方差异**：本实现按 README「掼蛋规则实现口径」与页面规则弹窗执行；若你的牌桌采用其他地方规则（例如炸弹最多 8 张、A 不能作小、打 A 不过降级等），可在 `server/game/rules.js` / `game.js` 中调整。
- **没有聊天、表情、托管开关、提示/记牌器**：需求之外未实现；倒计时自动处理已在超时场景下起到托管作用。
- **浏览器兼容**：面向现代浏览器（Chrome/Edge/Safari/Firefox 近两年版本）；Safari 旧版对 `color-mix()` 等新 CSS 的降级只影响少量描边。
- **安全**：不收集账号与密码，无支付/充值功能；昵称与房间号均经过长度与字符白名单处理，前端使用 DOM API 输出文本避免 XSS；页面配置了 CSP、`X-Content-Type-Options`、`Referrer-Policy` 等安全响应头。请勿把 `ALLOWED_ORIGINS` 设为 `*` 除非确有跨域需要。

## License

MIT（可自由用于学习、内部娱乐与二次开发；请遵守当地法律法规，勿用于赌博）。
