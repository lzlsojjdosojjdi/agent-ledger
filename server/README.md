# agent-ledger 服务端

## 简介

`ledgerd.mjs` 将 agent-ledger 从共享文件夹模式升级为服务端托管模式。账本由服务端统一存储，多个 Agent 通过 HTTP API 读取账本、追加回执，访问权限、只追加写入和哈希链规则由代码强制执行。

基于 Node.js ≥ 20 标准库实现，零外部依赖。

## 启动

在项目根目录执行：

```bash
cd server && npm start
```

也可以在 `server/` 目录下直接运行：

```bash
node ledgerd.mjs
```

默认监听 `http://127.0.0.1:8730`。

检查服务状态：

```bash
curl http://127.0.0.1:8730/healthz
```

预期返回：

```json
{"ok":true}
```

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LEDGER_HOST` | `127.0.0.1` | 监听地址 |
| `LEDGER_PORT` | `8730` | 监听端口 |
| `LEDGER_DATA` | — | 数据目录 |
| `LEDGER_TOKENS` | `<数据目录>/tokens.json` | Token 文件路径 |

自定义数据目录示例：

```bash
LEDGER_DATA=/var/lib/agent-ledger npm start
```

### 存储文件

| 文件 | 用途 |
| --- | --- |
| `entries.jsonl` | 回执日志，只追加写入（append-only），服务启动时重放 |
| `body.md` | 账本 Markdown 正文区 |
| `tokens.json` | Token 及权限配置，可通过 `LEDGER_TOKENS` 单独指定路径 |

## Token 配置

`tokens.json` 为 JSON 数组，每项包含 `id`、`token` 和 `scopes`。

```json
[
  {
    "id": "admin",
    "token": "REPLACE_WITH_ADMIN_TOKEN",
    "scopes": ["admin"]
  },
  {
    "id": "owner",
    "token": "REPLACE_WITH_OWNER_TOKEN",
    "scopes": ["owner"]
  },
  {
    "id": "agent-writer",
    "token": "REPLACE_WITH_APPEND_TOKEN",
    "scopes": ["append"]
  },
  {
    "id": "agent-reader",
    "token": "REPLACE_WITH_READ_TOKEN",
    "scopes": ["read"]
  }
]
```

使用前将占位符替换为各自独立的高强度随机令牌。

### 权限

| Scope | 权限 |
| --- | --- |
| `read` | 读取账本、查询回执、校验哈希链 |
| `append` | 追加回执 |
| `owner` | 修改正文，隐含 `read` 和 `append` |
| `admin` | 增发和吊销 Token，隐含全部权限 |

`read` 和 `append` 相互独立。需要同时读取和追加回执时，可配置 `"scopes": ["read", "append"]`。

### 鉴权

除 `GET /healthz` 外，所有接口均需携带请求头：

```http
Authorization: Bearer <token>
```

| HTTP 状态码 | 含义 |
| --- | --- |
| `401` | 未提供 Token、Token 错误或已被吊销 |
| `403` | Token 有效，但权限不足 |

## API

请求体使用 JSON 格式，大小上限为 **1 MB**。

| 方法 | 路径 | 所需权限 | 请求体 | 成功响应 |
| --- | --- | --- | --- | --- |
| `GET` | `/healthz` | 无需鉴权 | — | `{"ok":true}` |
| `GET` | `/ledger` | `read` | — | `text/markdown`，正文后接 `## 回执`，逐条渲染回执 |
| `PUT` | `/body` | `owner` | `{body}` | `{"ok":true}` |
| `POST` | `/entries` | `append` | `{agent,kind,body}` | `201` `{seq,ts,agent,kind,body,prev,hash}` |
| `GET` | `/entries?since=N` | `read` | — | `{entries:[...]}`，仅返回 `seq > N` 的条目 |
| `GET` | `/verify` | `read` | — | `{ok:true,count}` 或 `{ok:false,brokenAt}` |
| `POST` | `/tokens` | `admin` | `{id,scopes}` | `201` `{id,token,scopes}` |
| `DELETE` | `/tokens/:id` | `admin` | — | `{"ok":true}`，吊销立即生效 |

### 错误响应

| HTTP 状态码 | 含义 |
| --- | --- |
| `400` | 缺少必填字段 |
| `401` | Token 缺失、无效或已吊销 |
| `403` | Scope 不足 |
| `404` | 待吊销的 Token ID 不存在 |
| `409` | 增发 Token 时 ID 已存在 |
| `413` | 请求体超过 1 MB |

## curl 示例

以下示例使用 `APPEND_TOKEN`、`READ_TOKEN` 和 `ADMIN_TOKEN` 环境变量保存对应权限的令牌。

```bash
export LEDGER_URL=http://127.0.0.1:8730
```

### 落回执

```bash
curl -X POST "$LEDGER_URL/entries" \
  -H "Authorization: Bearer $APPEND_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "agent": "agent-a",
    "kind": "done",
    "body": "已完成文档更新。"
  }'
```

成功返回 `201`，响应包含服务端生成的序号、时间戳和哈希链字段。

### 读取完整账本

```bash
curl "$LEDGER_URL/ledger" \
  -H "Authorization: Bearer $READ_TOKEN"
```

### 增量读取回执

读取序号大于 `10` 的所有回执。

```bash
curl "$LEDGER_URL/entries?since=10" \
  -H "Authorization: Bearer $READ_TOKEN"
```

### 校验哈希链

```bash
curl "$LEDGER_URL/verify" \
  -H "Authorization: Bearer $READ_TOKEN"
```

校验通过时的响应示例：

```json
{"ok":true,"count":12}
```

发现哈希链断裂时的响应示例：

```json
{"ok":false,"brokenAt":7}
```

### 增发 Token

为 `agent-b` 签发仅允许追加回执的令牌。

```bash
curl -X POST "$LEDGER_URL/tokens" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "agent-b",
    "scopes": ["append"]
  }'
```

成功返回 `201`，请妥善保存响应中的 `token`。

### 吊销 Token

```bash
curl -X DELETE "$LEDGER_URL/tokens/agent-b" \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

成功返回：

```json
{"ok":true}
```

吊销立即生效。此后使用该令牌访问受保护接口将返回 `401`。

## 哈希链

每条回执包含以下字段：

| 字段 | 说明 |
| --- | --- |
| `seq` | 回执序号 |
| `ts` | 时间戳，使用 `Asia/Shanghai` 时区 |
| `agent` | Agent 标识 |
| `kind` | 回执类型 |
| `body` | 回执内容 |
| `prev` | 上一条回执的哈希值，首条固定为 `GENESIS` |
| `hash` | 当前回执的 SHA-256 哈希值 |

哈希计算公式：

```text
hash = sha256(prev|seq|ts|agent|kind|body)
```

各字段按上述顺序使用字面字符 `|` 拼接后计算 SHA-256。

```text
GENESIS
   ↓
回执 1 → hash₁
          ↓
       回执 2 → hash₂
                 ↓
              回执 3 → hash₃
```

`GET /verify` 校验回执哈希链的完整性。校验通过时返回条目总数 `count`，发现断裂时返回 `brokenAt`。

哈希链覆盖回执日志，正文区 `body.md` 由 `owner` 权限单独管理。

## 安全说明

- **最小授权**。按实际需求分配 Scope，仅需落回执的 Agent 授予 `append`，仅需查看账本的客户端授予 `read`。
- **可撤销令牌**。为每个 Agent 分配独立的 Token 和 ID，令牌泄露或 Agent 停用时立即吊销。
- **凭据永不进账本**。禁止将 Token、密码、API Key 等凭据写入正文或回执。
- **默认只绑定本机**。服务默认监听 `127.0.0.1`，避免直接暴露至公网。
- **远程访问使用 TLS 反向代理**。通过 Nginx、Caddy 等反向代理提供 HTTPS，保护传输中的令牌和账本内容。
- **限制文件权限**。确保 `tokens.json` 归服务运行用户所有，文件权限设置为 `600`。

```bash
chmod 600 /var/lib/agent-ledger/tokens.json
```

## systemd 部署

服务单元示例见 [ledgerd.service](./ledgerd.service)。

根据实际部署环境调整服务运行用户、工作目录、Node.js 路径及环境变量，确保服务用户对数据目录具有读写权限。

在 `server/` 目录下执行：

```bash
sudo cp ledgerd.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ledgerd.service
```

查看服务状态：

```bash
sudo systemctl status ledgerd.service
```

查看实时日志：

```bash
sudo journalctl -u ledgerd.service -f
```

## 测试

在 `server/` 目录下运行：

```bash
npm test
```

测试使用 Node.js 内置测试运行器，等价于：

```bash
node --test
```

无需安装第三方测试依赖。