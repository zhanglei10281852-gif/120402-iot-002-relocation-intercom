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
