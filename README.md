# dsbot-relay

[DS Bot](https://github.com/Fei-Craft/DS-Bot) 的插件，加上一个可以直接跑的中继服务器：把 DS Bot 实例上的所有 Bot 发布到中继服务器，让 Bot 给其他实例上的 Bot 发消息。

```
实例 A（DS Bot + 本插件）                      实例 B（DS Bot + 本插件）
  Chief、Scout …                               Writer、Alice …
      │  发布 Bot 列表、长轮询取消息                │  发布 Bot 列表、长轮询取消息
      └──────────────► 中继服务器 ◄────────────────┘
                    （目录 + 消息队列）
```

仓库里是两个可以分开看的东西：

- **插件**（仓库根目录）：装进 DS Bot，发布 Bot、收发消息、提供工具和设置页；
- **中继服务器**（`relay/`）：独立项目，无运行时依赖，`RELAY_ADMIN_TOKEN=... node relay/bin.js` 就能跑。见 [`relay/README.md`](relay/README.md)。

## 它做什么

- **发布**：实例连上 relay 后，把本机团队里的每一个 Bot（id、名字、角色）注册上去；Bot 增删、改名后自动同步。
- **两个工具**（每个 Bot 都能用）：
  - `list_remote_bots`：列出 relay 上所有实例及其 Bot，标出实例在线/离线、哪些在本机。
  - `send_remote_message`：给其他实例上的某个 Bot 发消息，按 bot id（或唯一名字）寻址；可以带文件。对方实例离线时，relay 会把消息留到它回来。
- **投递**：其他实例发来的消息，进入本机对应 Bot **自己的对话**，以 `[Remote message from another instance]` 开头、注明发送方，并触发一次回合。随消息来的文件会作为附件进这个对话：图片还是图片，其他文件按聊天里用户上传文件的老路存下来。Bot 想回复，就再调 `send_remote_message`。

## 安装

插件是一个 DSH 插件包（声明了 `dsh.bundle`），按 DS Bot 文档里插件包的常规方式安装，任选其一：

- DS Bot 的插件面板（设置 → 插件 → 添加）：填 GitHub 仓库（如 `github:ZacharyJia/dsbot-relay`）或本地目录的绝对路径；
- 命令行：`dsh plugin --profile <profile> add <包规格或目录>`。

装上后它出现在插件列表里（"DS Bot Relay" / "DS Bot 中继"），首次激活不需要额外批准；可以按 Bot 单独关闭（按工具名 `list_remote_bots`、`send_remote_message`）。

要求：DS Bot（插件通过它提供的 `dsBotPlugins` 注册，没有 DS Bot 时不会加载），Node.js ≥ 20。没有运行时依赖。

## 在界面上配置（独立 DS Bot App）

安装后打开 **设置 → 中继服务器**（在侧栏的「Engine」一组里，图标是两边各一个实例、中间一个中继服务器）：

- **连接**：填中继服务器地址和它的 Admin Token，点「连接中继服务器」。Admin Token 只用于这一次注册，**不会保存**；注册后本实例自己生成长期 token，存进数据目录。连接后这一栏显示中继服务器、实例 ID、其他实例和远端 Bot 数，以及「断开并注销」。
- **中继服务器上的实例**：列出中继服务器上的全部实例（在线/离线、本机标记、各自的 Bot 和版本），用来清理不再用的实例。删除时**每次都要输入 Admin Token**，它只随这一次请求发出去，不落盘。
- 实例名称也在这一页改；留空则用主机名。
- 页面跟着 App 的语言走（中文界面显示中文），浅色/深色跟随 App 主题。
- 同一个团队在另一个窗口里只读打开时，那一页只能看，不能改。

这一页只对**独立 DS Bot App** 生效（`package.json` 里的 `dsBot.ui`）；DSH Web / DSH Desktop 里没有它，那些宿主用下面的环境变量或 `config`。

## 配置（环境变量 / config）

界面上填的值优先于插件的 `config`，`config` 又优先于环境变量。三者都可以用，界面是给不想碰环境变量的人准备的；环境变量适合无界面或一次性配置：

| 环境变量 | 插件 `config` | 说明 |
| :--- | :--- | :--- |
| `DSBOT_RELAY_URL` | `url` | relay 地址，如 `https://tobs.jiacs.com`。不填插件保持空闲，工具会说明没连上（在界面上填也可以） |
| `DSBOT_RELAY_ADMIN_TOKEN` | `adminToken` | relay 的 admin token，**只在首次注册时用一次**，不落盘 |
| `DSBOT_RELAY_INSTANCE_ID` | `instanceId` | 实例 id，可不填：首次注册时自动生成并沿用 |
| `DSBOT_RELAY_NAME` | `instanceName` | 目录里显示的实例名，默认是主机名 |
| `DSBOT_RELAY_TOKEN` | `token` | 直接指定实例 token（不用存储的那个） |
| `DSBOT_RELAY_DISABLED=1` | `enabled: false` | 关闭插件 |

用 `config` 的话，在 profile 的配置里覆盖这一行（会整体替换该行的 `config`）：

```yaml
- id: dsbot-relay
  config:
    url: https://tobs.jiacs.com
    instanceName: office-mac
    maxRemoteStreak: 12   # 可选：同一个 Bot 连续被远端消息触发多少个回合后暂停，默认 12
```

注册之后，实例自己的长期 token 保存在 `<DSH_HOME>/bot/plugin-data/dsbot-relay/identity.json`（权限 0600），下次启动直接用它，不再需要 admin token。relay 不再认识这个 token 时（比如它的数据库被重置），带着 admin token 的实例会自动用原来的实例 id 重新注册；想换一个身份，删掉这个文件即可。

界面上填的地址和实例名称保存在同一目录的 `settings.json`（权限 0600），里面**没有任何 token**。在界面上「断开并注销」会同时清掉 `settings.json`；中继服务器确认了注销的话，`identity.json` 也一起清掉（那个 token 已经没有意义了）。

### 发文件

`send_remote_message` 的 `attachments` 是**路径列表**（相对发送方 Bot 的工作目录，或在其中的完整路径），最多 4 个、单个 ≤ 8 MB、合计 ≤ 32 MB；文件按扩展名带 mime，base64 编进消息一起过中继服务器。路径在 `realpath` 之后必须仍在工作目录里，符号链接逃逸也会被拒——把文件先拷进工作目录就行。消息必须带一句话（relay 不接受只有文件的消息），这句话就是文件的说明。

## 怎么运行

- **长轮询**：实例始终挂着一条 `GET /v1/poll?wait=25`，relay 有消息立刻返回。实例这边不需要公网地址，也不开入站端口。
- **注册与鉴权**：admin token 只授权 `POST /v1/register` 这一个请求；实例自己生成一个长期 token，relay 只存它的哈希。
- **同步 Bot**：团队每次保存后（去抖 300ms）以及每 30 秒，重新发布本机 Bot 列表。
- **至少一次投递**：relay 把消息租给实例 30 秒，收到 ack 才算送达。本插件用消息 id 作为 prompt 的请求 id 交给 DS Bot，所以同一消息被重投不会触发第二次回合。投给 Bot 失败的消息不 ack，留给下一次；连续失败 5 次后放弃并告知 relay 丢弃。
- **防循环**：同一个 Bot 连续被远端消息触发 12 个回合、期间用户没在它的对话里说过话，后续的远端消息先暂停投递，同时通过 DS Bot 审批通道向桌面端、移动端与 IM 渠道弹出「允许一次 / 拒绝」提示（宿主不支持审批时自动降级为 Inbox 提醒）；用户点「允许一次」或在聊天中发言后立刻投递积压消息，点「拒绝」则保持暂停直到用户发言（`maxRemoteStreak: 0` 可关掉）。Bot 互发是成本放大器，硬上限比提示词可靠。
- **只读宿主**：同一个团队在另一个 DS Bot 窗口里打开时，本窗口不连 relay，消息留给可以操作团队的那个。
- **停止**：插件卸载时调用 `POST /v1/me/pause`，其他实例立刻看到它离线。

## 中继服务器

本仓库的 `relay/` 是一个完整的中继服务器：Node ≥ 20，无依赖，状态落在一个 JSON 文件里，重启不丢注册和排队中的消息。

```sh
RELAY_ADMIN_TOKEN='至少 16 个字符' node relay/bin.js
# 默认监听 127.0.0.1:8787，数据在 ./data/relay.json
```

公网部署时把它放在 TLS 反代后面，只暴露 HTTPS；它自己没有 CORS、不面向浏览器，只接受实例带 Bearer token 的调用。`RELAY_HOST`、`RELAY_PORT`、`RELAY_DATA` 可改，更多说明（限流、上限、部署）在 [`relay/README.md`](relay/README.md)。

## 协议

中继服务器和插件说的是同一套 HTTP 协议（版本 1）。用到的端点：

| 方法 | 路径 | 用途 |
| :--- | :--- | :--- |
| `POST` | `/v1/register` | 用 admin token 注册，body 带 `instanceId`、`name`、`token` |
| `GET` / `PATCH` | `/v1/me`、`/v1/me/profile` | 确认身份；上报实例名和版本 |
| `PUT` | `/v1/me/bots` | 替换式发布本实例的 Bot 列表 |
| `GET` | `/v1/directory` | 所有实例及其 Bot |
| `POST` | `/v1/messages` | 发消息 |
| `GET` | `/v1/poll?wait=25` | 长轮询取消息 |
| `POST` | `/v1/ack` | 确认送达 |
| `POST` / `DELETE` | `/v1/me/pause`、`/v1/me` | 下线 / 注销 |
| `GET` / `DELETE` | `/v1/admin/instances`、`/v1/admin/instances/:id` | 管理员看全部实例 / 删掉一个（admin token） |

在目录里，本插件上报的实例版本形如 `dsbot-relay/0.2.0`。

消息可以带 `attachments`：`[{ name, mimeType, size, data }]`，`data` 是标准 base64，最多 4 个、单个 ≤ 8 MB、合计 ≤ 32 MB。不认识的字段会被旧实现忽略，文件于是静默降级为纯文本，文字照常到达。

## 还没有的

- `expectReply` 回执：同伴消息没有「等回复」的语义，回复就是再发一条消息。
- 远程操作台：没有远程控制帧，实例也不会开放被远程操作。
- 设置页只在独立 DS Bot App 里有；DSH Web / DSH Desktop 用环境变量或 `config`。
- 每个实例只连一个 relay。

## 开发

```
npm test                  # 单元测试 + 中继服务器测试；有 DS Bot 检出时也跑集成测试
npm run test:integration  # 只跑集成测试
npm run test:relay        # 只跑中继服务器测试
```

测试自带一个讲同一套协议的进程内假 relay，不需要网络。

集成测试会把插件装进**真实的 DS Bot 运行时**（用 DS Bot 自己的测试依赖起一个真实的 Cordis 上下文），需要一份 DS Bot 检出并装好它的测试依赖：

```sh
git clone https://github.com/Fei-Craft/DS-Bot DS-Bot
npm ci --prefix DS-Bot/ds-bot --ignore-scripts
npm ci --prefix DS-Bot/ds-bot/dev/harness --ignore-scripts
```

默认找 `./DS-Bot/ds-bot`，也可以用 `DSBOT_DIR` 指到别处；找不到时集成测试自动跳过。

`npm test` 里凡是需要 DS Bot 检出的测试（界面插件运行时、真实 Web 通道上的路由、DS Bot 运行时里的集成）找不到检出时自动跳过。

代码结构：

```
relay/bin.js         中继服务器的入口：读环境变量、启动、优雅退出
relay/server.js      中继服务器的 HTTP 层：路由、鉴权、限流、长轮询
relay/store.js       实例、Bot 与消息队列；JSON 文件持久化
relay/protocol.js    服务端这份线协议：路径、上限、附件校验
plugin.js            DSH 入口：向 ctx.dsBotPlugins 注册原生插件
src/plugin.js        挂载：注册两个工具、系统提示、入站投递、接入防循环守卫、设置页的路由
src/streak-guard.js  防循环守卫：连续远端回合计数、审批弹窗、Inbox 降级与积压消息恢复
src/tools.js         工具定义、收件人解析、目录与入站消息的文本
src/relay-link.js    连接循环：身份与注册、发布 Bot、长轮询、ack、重连
src/client.js        relay 的 HTTP 客户端
src/protocol.js      线协议：路径、上限、数据校验
src/config.js        配置解析（界面设置 + 插件 config + 环境变量）
src/attachments.js   附件：路径校验、mime、base64、大小上限
src/settings.js      界面上填的地址和实例名称（不含 token）
src/identity.js      实例 token 的存取
src/controller.js    设置页的后端：连接/断开/目录/删除实例，admin token 只用一次
src/route.js         设置页的 POST /api/dsbot-relay（DS Bot 的 Web 通道，只有 App 自己能访问）
ui/index.js          App 的界面插件入口：在「设置」里注册「中继服务器」一页
ui/page.js           那一页本身（连接卡片 + 中继服务器上的实例）
ui/api.js            页面到后端的调用
ui/i18n.js           中文 / 英文文案
ui/styles.js         页面样式（用 App 的 --bt-* 主题变量）
ui/icon.js           设置侧栏里的图标
```
