# 临迁联络设备

安装 Node.js 22.23.4 后运行 `npm test` 验证旧门口机的传输帧。只使用 Node.js 标准库。这里提供终端侧联调代码和合成名册，物业服务和接听席需另行运行。

旧门口机连接接听服务的本机 TCP 端口。每帧用大端长度 2 字节、类型 1 字节、序号 2 字节和对应长度的 UTF-8 JSON 正文。序号达到 65535 后回到 0。长度上限 4096 字节。新 TCP 连接可能是同次开机后的恢复，不能用连接编号判断原有业务来件已经失效。

| 帧类型 | 正文中由设备提供的字段 |
| --- | --- |
| 1 登录信息 | terminal、boot、tick_ms、features、buffer_chunks |
| 16 本地按铃 | ring、recipient、tick_ms |
| 17 提示回报 | ring、offer、kind、tick_ms |
| 18 语音片段 | ring、chunk、duration_ms、pcm_base64 |
| 19 接收确认 | ring、offer、chunk |
| 20 设备挂机 | ring、tick_ms |

ring 每次启动内可区分一次按铃，重发仍带原值。设备提示回报中的 kind 可以是 displayed、accepted 或 dialog-open。displayed 只证明界面文字已显示。序号用于观察传输缺口，不能代替来件标识。媒体片段的序号从该次呼叫的 1 开始，设备的 buffer_chunks 指能保留的未确认连续片段数。音频为 8000 Hz 单声道、16 位小端 PCM，使用 base64 传输，合成联调可以使用 1 毫秒的短片段。

便携住户终端经 HTTP 提交 JSON。联调记录里的 device、boot、ring、offer 和 chunk 同样由设备生成，caption 是合成字幕，revision 在同一个 chunk 里递增。屏幕已显示内容和住户已确认内容是两类记录。联系方式名册是合成数据，供服务点导入核实。

接收端开始监听后，用 `node lab/feed.mjs <端口> fixtures/legacy-call.json` 连接旧门口机。用 `node lab/portable.mjs <本机接收URL> fixtures/portable-call.json` 连接字幕端。两处使用点有各自的本机设备端口，名册中的 link 是地点之间的连接名称，在联调中可以单独暂停。可以更换名册、目标住户、呼叫标识和到达次序验证服务。

# 门口呼叫服务（`server.mjs` + `src/`）

在上述终端联调代码之上，仓库新增了一套零依赖（仅 Node.js 标准库与 `lab/codec.mjs`）的门口呼叫服务：事件溯源引擎、旧门口机 TCP 网关、便携终端/服务席 HTTP API、控制台与离线核对工具。`npm test` 全部测试可复跑。

## 启动

```bash
node server.mjs                         # 默认 127.0.0.1:9100(TCP 旧门口机) 9101(HTTP)
node server.mjs --tcp-port 9200 --http-port 9201 --data-dir ./data
INTERCOM_TCP_PORT=9200 INTERCOM_HTTP_PORT=9201 INTERCOM_DATA_DIR=./data node server.mjs
```

- 名册默认读取 `fixtures/directory.json`，可用 `--directory <路径>` 更换（测试与跨区演练使用自备名册）。
- 所有业务事件追加写入 `<data-dir>/events.log`（JSONL）。重启后逐条重放，呼叫、offer、席位、字幕修订、策略与偏好全部恢复；同一 `终端:boot:ring` 的补报仍去重，重启后可继续办理新呼叫。
- 浏览器打开 `http://127.0.0.1:9101/` 即服务席控制台：席位占用、每路呼叫的真实接通状态、当前回应责任人、待确认提示、时限倒计时、可执行动作、链路通断、口径变更与资格变更、呼叫核对。
- 命令行服务席：`node lab/seat.mjs status|calls|answer <key> [mode]|hold <key>|resume <key>|transfer <key> <终端>|reroute <key> [终端]|hangup <key>|links|pause <链路>|resume-link <链路>|policy|set-policy '<json>' [next-shift]|shift|audit <key>|watch`（可用 `--url http://127.0.0.1:9101` 或环境变量 `INTERCOM_HTTP_URL`）。
- 事后核对：`node lab/audit.mjs [events.log] [callKey]`，输出一次呼叫的身份、补报、结局、每条路由腿的资格/回报/片段台账（等待/已发/已确认/缺失/阻断）、通知、被拒修订与关键时间线；HTTP 侧 `GET /api/calls/<key>/audit`。

## 与两类设备联调（两处使用点分别启动）

```bash
# 终端点 A：旧门口机（TCP；fixture 内含两次连接与同一 ring 的补报）
node lab/feed.mjs 9100 fixtures/legacy-call.json
# 终端点 B：便携字幕终端（HTTP；4 个事件含同 chunk 两个修订）
node lab/portable.mjs http://127.0.0.1:9101/api/portable/events fixtures/portable-call.json
```

便携端每个 POST 的 202 响应体 `commands`（以及 `GET /api/portable/<device>/poll`）携带需要该终端执行的下行命令（接入提示、路由请求、字幕修订、移交等），拉取即标记交接，不会重复下发。旧门口机的下行帧复用同一帧协议：服务端发类型 2（语音片段，正文同 type18）与类型 3（控制：`ring-ack/answer-prompt/hold/resume/route-offer/transfer-offer/caption-update/arrival-notice/call-close-notice`）；设备用 type17 回报 `displayed/accepted/dialog-open`（候接确认用 hold offer 的 `accepted`），用 type19 确认收到的下行片段。

断链演练：`POST /api/links/resident-original/pause`（或 `resident-relocation`，名册中每个地点声明的 link 名）断开两地之间的链路；同站点本地路由与交谈不受影响，跨区移交的 offer 进入 `awaiting-link` 且不发命令；`/resume` 后自动补发，目的端 `accepted/dialog-open` 才完成移交与席位交回。控制台“地点链路”面板有同样按钮。

## HTTP API 摘要

| 方法与路径 | 作用 |
| --- | --- |
| `POST /api/portable/events` | 便携终端事件（单对象或数组），返回处理结果与待下发命令 |
| `GET /api/portable/:device/poll` | 便携终端轮询下行命令 |
| `GET /api/state` | 操作者完整快照（席位、呼叫视图+advisor、offer、链路、设备、策略） |
| `GET /api/calls` / `GET /api/calls/:key` | 呼叫列表 / 单呼叫视图（含 `advisor` 下一步动作） |
| `GET /api/calls/:key/trail` / `/audit` | 原始事件流 / 结构化核对报告 |
| `POST /api/calls/:key/answer` | 人工应答（显式授权；席位忙返回 409 `SEAT_BUSY`） |
| `POST /api/calls/:key/hold` | 发起需终端确认的候接；仅 `displayed` 不释放席位，`accepted` 后交回席位并启动解决时限 |
| `POST /api/calls/:key/resume` | 恢复候接（席位被他路占用时拒绝） |
| `POST /api/calls/:key/transfer` | 中途移交另一地点值守终端（需目的端确认；能力不匹配自动 audio→caption 适配） |
| `POST /api/calls/:key/reroute` | 改走住户当前合格路径（也用于候接到期自动改路） |
| `POST /api/calls/:key/seat-media` | 席方下行语音片段 `{chunk,pcm_base64,duration_ms}` |
| `POST /api/calls/:key/hangup` | 结案并向各腿幂等发送结案通知 |
| `POST /api/offers/:id/confirm` | 模拟/代终端确认 offer（`kind` 默认 accepted） |
| `POST /api/links/:name/pause\|resume` | 断开/恢复地点链路 |
| `POST /api/contacts/preference` | 按 `personId/endpoint/purpose` 变更接听资格（失格后旧交付保留、在途未送达标注 blocked） |
| `POST /api/contacts/route` / `/contact-change` | 新增联系点 / 联系点变更（撤销旧点并为在途呼叫改投新点、追赶未确认小段） |
| `POST /api/policy` | 更新接听口径；`{effective:'next-shift'}` 预约下一班；`POST /api/shifts/advance` 换班 |
| `GET /api/seat/events` | 服务席 SSE 事件流 |

## 关键语义落点

- **来件身份**：`callKey = 终端:boot:ring`，与 TCP 连接编号无关；重连登录、type16 补报、再次确认都归并到同一呼叫，全程至多一个活跃 conversation。
- **接通判定**：`displayed` 只表示提示文字已显示；只有远端 `dialog-open`、或门口机 type19 确认了席方下行语音，才置 `connected`。`can_confirm_dialog:false` 的旧门口机不会自行确认对话。
- **资格与能力**：每条路由在创建与每次投递时按当前偏好覆盖、终端 modes 与链路状态判定；`in-person-notice + only_notify` 只在代接后产生一条到场通知，不投递留言内容；未知住户照常建单并可人工应答。
- **一席一话**：唯一服务席同时只允许一个 conversation 占席；第二路应答得 `SEAT_BUSY`。已发出的接听承诺可用 `answerCommitGraceMs` 短时保席，或经终端 `accepted` 确认候接后交席；`holdResolveMs` 内必须恢复接通或改走合格路径，sweep 到期自动执行并留痕；错过 `answerDeadlineMs` 记录逾期且仍可补接。
- **片段续接**：源片段按呼叫内 chunk 编号；每条投递腿独立台账（waiting/sent/confirmed/missing/blocked），按设备登录公布的 `buffer_chunks` 裁剪重发/追赶；超出窗口的旧段判 `missing` 并在会话通知中明确区分等待、缺失、对方已确认；已确认片段不重发、不重复见证；字幕同 chunk 的 revision 递增保留，呼叫结束后的迟到修订进入 `rejected`，绝不改写本呼叫或串到下一通/已撤销端点。
- **跨区**：同站点本地路由不依赖链路；跨区移交先建 offer，链路断时 `awaiting-link`，恢复自动补发；目的端确认后把旧腿已确认片段继承为已见证、只追赶未确认尾段并按新端缓冲裁剪；席位交回与结案通知均幂等，缺结案通知不会触发第二通对话。
- **班次口径**：策略版本随呼叫/会话快照；下一班生效的新口径不改变已接通会话当时采用的时限与交接。

## 测试

```bash
npm test                                  # node --test，发现 lab/*.test.mjs 与 test/*.test.mjs
node --test test/seat-contention.test.mjs # 单文件复跑
```

覆盖：项目自带帧编解码/双连接补报/字幕修订联调；提示与真实接通不一致（displayed vs dialog-open/type19）；过期补报与序号回绕去重；偏好按联系方式生效、仅通知、资格撤销的历史保留与改投；席位争用、候接确认边界、时限错过续办、班次交接争用与策略快照；缓冲窗口重连裁剪、移交追赶与不重复见证；断链本地可达/跨区挂起恢复确认；JSONL 重启恢复与重启后新呼叫；以及 spawn 真实 `server.mjs` + `lab/feed.mjs` + `lab/portable.mjs` 的端到端与真实 TCP 设备模拟器（`test/tcp-device.mjs`）场景。

