# dsbot-relay-server

DS Bot 实例注册用的中继服务器：维护实例与 Bot 的目录，替它们排队和转发消息。实例只主动连出（注册、长轮询、ack），所以 Bot 所在的机器不需要公网地址，也不开入站端口。

无运行时依赖，Node.js ≥ 20；状态落在一个 JSON 文件里。

## 运行

```sh
RELAY_ADMIN_TOKEN='至少 16 个字符' node relay/bin.js
# [relay] dsbot-relay listening on http://127.0.0.1:8787
```

也可以从仓库根目录用 `npm run relay`，或在这个目录里 `npm start`。

| 环境变量 | 默认 | 说明 |
| :--- | :--- | :--- |
| `RELAY_ADMIN_TOKEN` | （必填） | 注册实例、以及 `/v1/admin/*` 用的管理员凭据；至少 16 个字符 |
| `RELAY_HOST` | `127.0.0.1` | 监听地址。公网部署交给 TLS 反代，直接监听时用 `0.0.0.0` |
| `RELAY_PORT` | `8787` | 监听端口 |
| `RELAY_DATA` | `./data/relay.json` | 状态文件；目录不存在会建，文件权限 0600 |

实例那边只需要中继服务器的地址和这个 Admin Token：在 DS Bot 的 **设置 → 中继服务器** 里填一次，或者用 `DSBOT_RELAY_URL` / `DSBOT_RELAY_ADMIN_TOKEN`。Admin Token 只授权注册，注册后每个实例用自己生成的长期 token。

## 它保存什么

`RELAY_DATA` 里是实例（id、名字、版本、token 的 SHA-256、发布的 Bot）、排队中的消息和目录版本号。写入是「临时文件 + rename」，重启后：

- 实例不用重新注册，自己的 token 继续有效；
- 没被 ack 的消息继续排队，到期时间照旧；
- 租约（30 秒）不落盘——重启后消息会被重新投递，这正是至少一次投递允许的。

删掉这个文件等于清空中继服务器：所有实例都要带着 Admin Token 重新注册。

## 行为

- **长轮询**：`GET /v1/poll?wait=25` 挂起直到有消息、目录变了、或到时间（最多 30 秒）。没有入站端口，也没有 WebSocket。
- **至少一次**：消息交给实例后租 30 秒；收到 `POST /v1/ack` 才删。没 ack 的到期再投。消息 7 天没送到就丢弃。
- **在线状态**：实例 75 秒没有轮询就显示离线；`POST /v1/me/pause` 立刻离线，下次轮询才恢复。
- **Bot id 归属**：一个 bot id 属于最先发布它的实例，别的实例再发布同一个 id 会得到 `conflicted`，消息不会被带偏。
- **附件**：消息可以带最多 4 个文件、单个 ≤ 8 MB、合计 ≤ 32 MB，base64 内嵌在消息里，随消息的生命周期一起删除。
- **限流**：注册按来源地址 30 次/分钟；每个实例 600 条消息/分钟；每个 Bot 120 条/分钟。超了答 429 并带 `retry-after`。
- **上限**：一条消息 32000 字符；一个实例最多发布 100 个 Bot；每个实例最多 1000 条待投消息。

## 协议

所有请求和回答都是 JSON；实例带 `Authorization: Bearer <token>`。

| 方法 | 路径 | 用途 |
| :--- | :--- | :--- |
| `GET` | `/v1/health` | `{ ok: true, service: "dsbot-relay", protocol: 1 }`，不需要 token |
| `POST` | `/v1/register` | admin token；body `{ instanceId, name, token, previousToken? }` |
| `GET` | `/v1/me` | 确认身份 |
| `PATCH` | `/v1/me/profile` | `{ name?, version? }` |
| `PUT` | `/v1/me/bots` | `{ bots: [{ id, name, description? }] }` → `{ accepted, conflicted }` |
| `GET` | `/v1/directory` | `{ instances: [{ id, name, online, lastSeenAt, bots, remoteControl, version }] }` |
| `POST` | `/v1/messages` | `{ message: { id, from: { botId }, toBotId, text, attachments?, sentAt? } }` |
| `GET` | `/v1/poll?wait=25` | `{ messages, directoryVersion }` |
| `POST` | `/v1/ack` | `{ ids }` |
| `POST` / `DELETE` | `/v1/me/pause`、`/v1/me` | 下线 / 注销 |
| `GET` / `DELETE` | `/v1/admin/instances`、`/v1/admin/instances/:id` | admin token；看全部实例 / 删掉一个 |

消息交给实例时的形状：

```json
{
  "id": "…",
  "from": { "instanceId": "office", "instanceName": "Office Server", "botId": "writer", "botName": "Writer" },
  "toBotId": "chief",
  "text": "…",
  "attachments": [{ "name": "note.txt", "mimeType": "text/plain", "size": 5, "data": "aGVsbG8=" }],
  "sentAt": 1765000000000
}
```

没有附件时 `attachments` 不出现。重发同一个 `message.id` 不会排第二份。

## 部署

- 默认只听 `127.0.0.1`。对外服务时放在 Caddy / nginx 后面做 TLS，反代到本进程；不要把明文 HTTP 暴露到公网。
- 它没有 CORS、没有浏览器界面，只接受实例的 Bearer 调用；管理员操作也由实例代理，不直接对浏览器开放。
- 进程管理交给 systemd、launchd、Docker 之类：它收到 `SIGINT`/`SIGTERM` 会先刷盘再退出。
- 备份就是备份 `RELAY_DATA`。换 Admin Token 只影响之后的新注册，已注册实例不受影响。

## 测试

```sh
node --test test/relay-server.test.js    # 在仓库根目录
npm test --prefix relay                  # 在 relay/ 里，同一条
```

测试起真实 HTTP 服务（随机端口、临时数据文件），覆盖注册与重新注册、Bot 归属、消息租约与 ack、长轮询唤醒、附件往返、限流、管理接口、重启后恢复，以及插件自己的客户端（`src/relay-link.js`）与它互通的端到端。
