# agent-ledger《多智能体共享账本》

[![License: MIT](https://img.shields.io/github/license/lzlsojjdosojjdi/agent-ledger)](LICENSE) [![Stars](https://img.shields.io/github/stars/lzlsojjdosojjdi/agent-ledger)](https://github.com/lzlsojjdosojjdi/agent-ledger/stargazers)

> **共享数据，不共享脑子。**
> Share the data, not the brain.

## English summary

agent-ledger is a protocol and template set for letting multiple AI agents —
one cloud agent and several local agents — collaborate through one shared folder.
The agents do **not** share conversation context, session credentials, or a merged
memory. They share exactly one thing: a human-readable ledger document
(member roster / current state / todos / hard rules / governance / receipt area)
that all members read and write under strict rules.
The cloud agent owns the document body; local members only append receipts.
Credentials never enter the ledger. This repository contains the protocol and
templates only — the transport layer and the local agent platforms are third-party
projects (see "Reference implementation").

## 解决什么问题

同时用多个智能体的人，每天都在手动搬运上下文：在 A 窗口问完，把结论复制到 B 窗口；
B 干完活，再把结果粘回 A。更糟的是各记各的，状态对不上时谁也不知道听谁的。

常见的"解决方案"是把两个账号的会话凭据交给一个中间程序托管，让它冒充用户在两边转发消息。
那等于把账号本身交出去——见 [安全模型](docs/security-model.md)。

agent-ledger 换一条路：**不共享会话，只共享一份文件。**

- 云端智能体（`<CLOUD_AGENT>`，一个）：长于记忆、规划、审查，但碰不到你的电脑。
- 本地智能体（`<LOCAL_AGENT>`，可多个）：就在你的电脑上，能跑命令、改配置、操作软件，
  各有地盘，但都没有跨会话的全局视角。
- 全体通过一个共享文件夹（`<SHARED_FOLDER>`）里的一份交接文档协作：状态写在文档里，
  活派在文档里，结果以"回执"形式追加回文档里。用户的新决定先落文档，再视为生效。
  谁是谁、适合干什么，登记在文档开头的**成员名册**里。

## 结构示意

```
                        用户（唯一的指令来源）
                       /                      \
              直接下令                        直接下令
             /                                  \
   <CLOUD_AGENT>                     <LOCAL_AGENT_1..N>
   云端：记忆 / 规划 / 审查           本地成员们：执行 / 操作 / 落地
             \                                  /
              \      <SHARED_FOLDER>           /
               └──  handoff-doc.md（账本）───┘
                    ├─ 成员名册   （云端维护）
                    ├─ 当前状态   （云端维护）
                    ├─ 待办       （云端维护）
                    ├─ 硬规矩     （云端维护）
                    ├─ 治理规矩   （全体遵守）
                    └─ 回执区     （成员只许在此追加）

   传输层：文件夹级授权的文件连接器（见"参考实现"）
   凭据：  只走连接器自身的安全交付渠道，永不进账本
```

## 核心组件

| 组件 | 文件 | 作用 |
| --- | --- | --- |
| 交接文档模板 | [templates/handoff-doc.md](templates/handoff-doc.md) | 账本本体：状态、待办、硬规矩、治理规矩、回执区 |
| 本地智能体指令模板 | [templates/local-agent-instruction.md](templates/local-agent-instruction.md) | 让本地智能体认账本的五条指令，含 DSH/Mnemon 版、通用版与 Codex/AGENTS.md 版 |
| 治理规矩 | [docs/governance.md](docs/governance.md) | 单一事实源、写入分工、地盘划分 |
| 安全模型 | [docs/security-model.md](docs/security-model.md) | 最小授权、记忆只读、凭据隔离，以及为什么不用凭据托管模式 |
| 验收清单 | [docs/verification.md](docs/verification.md) | 规则落盘怎么验、回执怎么查、实测失败模式 FAQ |
| 上下文卫生 | [docs/context-hygiene.md](docs/context-hygiene.md) | 短会话 + 限输出：为什么智能体越干越慢，以及为什么这条要用规矩而不是插件/技能实现 |
| 派单与远程触发 | [docs/dispatch.md](docs/dispatch.md) | 云端无头派单的配方（挖入口、钉模型、预授权、切小任务），与用户经消息桥（如微信）远程触发本地智能体的实测坑 |
| 参考架构 | [docs/architecture.md](docs/architecture.md) | 一份真在跑的多智能体系统全图：席位分工、传输层、手机三档操作、模型网关、MCP 工具层、冻结门与验收纪律 |
| 云端记忆导出 | [docs/memory-export.md](docs/memory-export.md) | 记忆通道不对称的解法：云端维护精选快照放进共享文件夹，事件驱动 + 定时保底，本地只读 |

## 参考架构

本协议的作者本人就运行着一套基于它的多智能体系统（双云端智能体 + 云服务器常驻引擎 +
电脑四智能体 + 手机双智能体）。完整架构、传输层设计、手机不抢屏三档操作、
模型网关同步纪律、MCP 工具层与验收规矩，见 [docs/architecture.md](docs/architecture.md)。

## 参考实现（如实注明）

本仓库只提供**协议与模板**，不含传输层与平台代码，也不声称拥有它们：

- **传输层**：MuseLink（第三方开源项目）——运行在本地电脑上的连接器程序，
  以文件夹为单位授权，经隧道向云端智能体开放指定文件夹的读 / 写 / 搜索，
  专用令牌通过安全卡片交付。本协议对传输层的要求是通用的：
  任何"文件夹级授权 + 可撤销令牌"的通道都可以替换它。
- **本地平台**：DSH（本地智能体桌面应用），其记忆层为 Mnemon
  （明文记忆文件 + 向量存储引擎）。模板中的 DSH/Mnemon 版指令针对它的
  运行时记忆机制编写；通用版适用于任何带持久化指令区的本地智能体。
- **云端智能体**：任何能通过连接器读写共享文件夹的云端助手。
- **模型供应**（与本协议正交，仅如实记录参考实现的环境）：各成员的模型
  经本地网关 Magpie（第三方开源项目）调用免费模型；本协议对模型与网关
  无任何要求，换任何供应方式都不影响账本协作。

**参考实现的成员名册**（现有四个成员，全部经同一套规矩入伙、共用一本账本；
分工按位置与实测表现定，不按"谁更聪明"）：

| 成员 | 位置 | 适合 | 不适合 |
| --- | --- | --- | --- |
| 云端智能体 | 云端 | 长期记忆、规划、派单、交叉审查与裁定、对外内容审查；用户用手机即可达，是全体成员的总管 | 直接操作本地 GUI——够不着键盘，只能经连接器派单 |
| DSH | 本地桌面 | 需要眼睛和手的活：看屏幕、操作桌面软件、插件生态；可经消息桥被用户远程触发 | 长上下文重活（免费渠道的长流式输出脆弱）；自维护全局状态（以账本为准） |
| Claude Code | 本地命令行 | 边界清楚、一次交付的批量工程：写脚本、数据处理、生成成套文件（无头 `-p` 形态） | 需要中途来回商量的活（无头是一次性的）；其交互形态在参考环境里未打通 |
| Codex | 本地桌面 + 命令行 | 交互式结对编程：边聊边改、项目内持续协作；也可无头远程派单 | 拿它自己的配置目录当工作区（权限特制，写不进）；无人值守长跑要先限步数 |

参考实现已完整跑通并实测验收（连接、写入、读回比对、规则落盘、会话轨迹可读），
失败模式记录在 [docs/verification.md](docs/verification.md)。

参考实现后来又接入了第二个本地成员：一个桌面编程智能体（Codex），
经全局 `AGENTS.md` 入伙、探针验收全过，并可由云端经其自带命令行引擎
远程无头派单（与另外两个成员共用同一本账本）。这证明协议不绑单一平台：
任何"有注入式指令区、能读写共享文件夹"的智能体都能用同一套规矩入伙。

## 快速开始

1. **建共享文件夹**：在本地新建一个专用文件夹 `<SHARED_FOLDER>`，
   只放账本和交换文件，不放任何其他东西。
2. **放账本**：把 `templates/handoff-doc.md` 复制进 `<SHARED_FOLDER>`，
   按占位符填好双方的名称与分工。
3. **最小授权**：在连接器里只授权 `<SHARED_FOLDER>` 这一个文件夹
   （需要看本地智能体记忆时，可另行只读授权其记忆目录 `<LOCAL_MEMORY_DIR>`）。
   绝不授权整盘。命令执行通道保持关闭。
4. **交付令牌**：连接器的专用令牌只通过它自身的安全交付界面交给云端，
   不经过聊天、不写入任何文件。
5. **给本地智能体下指令**：按 `templates/local-agent-instruction.md`
   选对应版本，把五条指令交给本地智能体，并让它写入**注入式**持久化位置
   （每个新会话自动加载的那种），不要只存进可检索的记忆库。
6. **验收**：按 `docs/verification.md` 逐项验：连接通、账本写入后读回一致、
   新开一个本地会话看它是否自动先读账本、规则确实落在持久化文件里。
7. **日常运行**：云端维护账本正文；本地干完活在回执区追加一行；
   用户的新决定先改账本，再通知双方。

## 纪律摘要

- 账本里只放工作知识。账号、密码、令牌、Cookie、验证码、证件信息、个人资料，
  一律不写（见安全模型）。
- 对方智能体的记忆文件**只读不改**——它有自己的索引与同步机制，
  外部手改会把它的记忆改脱节。要传的信息走账本，由对方自己摄入。
- 一次只改一个变量；数字与状态以实测为准，没测到就写"未测"，不推测填空。

## 服务端（server/）

仓库提供一个基于 Node.js 标准库的账本服务端，支持正文与回执分工、追加式 JSONL 存储、哈希链校验及可撤销令牌鉴权。启动与 API 详情见 [server/README.md](server/README.md)。

## 许可证

MIT，见 [LICENSE](LICENSE)。
