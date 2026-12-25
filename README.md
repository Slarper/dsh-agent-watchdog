# dsh-agent-watchdog

DSH（DeepSeek Harness）的 **profile bundle / Host 插件**：为每个本地子代理独立计时，
当子代理超过设定时间没有向**直接父代理**发消息时，通过 DSH 的 Agent 间消息机制给父代理
发一条通知，并进入 `waiting_parent`；父代理再次联系该子代理后重新计时。

- 包名：`@local/dsh-agent-watchdog`
- 插件行 id：`agent-watchdog`
- 类型：profile bundle（不 import 任何 DSH 包，只监听公开事件、调用公开的 Agent 方法）
- 默认超时：**120 秒**
- 兼容：`engines.dsh >= 0.2.2-rc.1`

## 简介与能力

- **每个子代理独立计时**：按子 session id 各自维护状态和 `setTimeout`，互不影响；嵌套时
  每层只监视自己的直接父代理。
- **默认 120 秒**：子代理 120 s 没有向父代理发消息 → 给父代理发一条通知 →
  计时器进入 `waiting_parent`（不再 arm timer，不会自己重复提醒）。
- **父→子即重置**：父代理向该子代理发消息（`agent-message`，`senderSessionId` 为父 id）
  后，计时器从 `timeoutMs` 重新开始计。
- **子→父正常回复/结算也会清理**：子代理主动回复（`agent-message`）或子代理结束
  （`subagent-settled` / `subagent/end`）时重置或清理计时，不会误报。
- **只处理本地子代理**：只监视 `origin === 'subagent'`、有本地 live Agent 和直接父
  Agent 的子代理；外部 one-shot 子代理直接跳过。
- **通知走父代理 Inbox**：构造一条 user-role 消息，`source.kind === 'agent-watchdog'`，
  `form: 'notice'`，父代理空闲用 `followup()`、运行中用 `steer()` 投递。它**不是**
  子代理发言，不会被当成子代理回复，也不会重置上层看门狗。
- **总开关**：`enabled: false` 时插件直接退出，不建立任何 timer。

## 状态机

```text
subagent/start ──▶ counting ──(timeoutMs 内无子→父消息)──▶ waiting_parent
                     ▲                                         │
                     │                                         │ 父→子消息 / 子→父回复
                     └──────────────── reset ─────────────────┘
                     ▲
                     │ 子代理再次激活（subagent/start）
```

| 状态 | 行为 |
|---|---|
| `counting` | 已 arm `timeoutMs` 的计时器 |
| `waiting_parent` | 已通知父代理，不再 arm 计时器；不会自己重复提醒 |

触发 `counting → waiting_parent` 后，父代理收到的通知内容形如：

```text
watchdog: 子代理 <label> (<child-id>) 已超过 120 秒未回复你（父代理）。
它可能仍在执行，也可能已经卡住；请决定是否继续等待，或用
send_message({ agent_id: "<child-id>", message: "..." }) 联系它。
父代理向该子代理发送消息后，计时器会重新从 120 秒开始计时；
在你联系它或它再次回复之前，此提醒不会重复。
```

通知消息的 `source` 形如：

```js
source: {
  kind: 'agent-watchdog',
  form: 'notice',
  summary: '...',
  childSessionId, parentSessionId, childLabel, timeoutMs
}
```

## 行为与事件

插件监听以下公开事件（见 [index.js](index.js)）：

| 事件 | 用途 |
|---|---|
| `subagent/start` | 本地子代理激活开始（`info.local === true`），建立/重启 timer；payload `{ runId, provider, id, local }` |
| `subagent/end` | 子代理激活结束，按 `runId` 清理 timer（不匹配的旧 run 事件被忽略） |
| `agent/inbox/inserted` | 某 Agent 收件箱收到 `UserMessage`，用 `message.source` 判断方向 |
| `agent/disposed` | 子代理或父代理离开 live registry，清理相关 timer |

启用时还会用 `ctx.agents.list()` 扫描当前已经存在的 live 子代理，因此 HMR 重载或
启用插件前已经在跑的子代理也会被重新计时。

### 消息方向判断（关键实现）

DSH 的 Agent 间消息走共享的 Session/Inbox，而不是私有 RPC。方向判断只认 DSH 自己的
`agent-message` 来源，以 `source.senderSessionId` 为准：

- **父 → 子（重置）**：`source.kind === 'agent-message'` 且
  `source.senderSessionId === 该子代理的直接父 id`
- **子 → 父（重置）**：`source.kind === 'agent-message'` 且
  `source.senderSessionId === 该子代理 id`
- **子结束（清理）**：`source.kind === 'subagent-settled'`，或 `subagent/end`
- **其它来源不计入**：别的 Agent、`source.kind === 'user'`（人在浏览器里直接给子代理
  的提示）、以及本插件自己发的 `agent-watchdog` 通知，都不会触发重置，因此不会形成
  自触发循环。

父子关系来自子 Session header：

```text
agent.session.header.origin === 'subagent'
parentSession === 父 session id
```

因此主会话/普通 fork（没有 `origin: 'subagent'`）不会被计时；只对**直接父子**关系负责；
嵌套子代理各自只通知自己的直接父代理。

### 通知为何不走 `subagents.sendMessage()`

`ctx.subagents.sendMessage(sender, targetId, content, { signal })` 要求 `sender` 是一个
精确的 live Agent，且只允许相邻 Agent 通信。插件自身不是 Agent，没有可用的 `sender`。
如果拿子代理当 sender，消息会被记成一条 `agent-message`，父代理会误以为这是子代理的
正式回复，插件自己的看门狗也会把它当成“子代理已回复”而重置计时。

所以采用 DSH 运行时通知父代理的同一路径：构造 user-role 消息，投进父代理的 Inbox。
父代理空闲时会被唤醒并看到正文；在 Web 聊天里 `form: 'notice'` 渲染为可展开的
上下文行。

## 安装

要求 DSH `>= 0.2.2-rc.1`，Node ESM 环境。

### 方式 A：`plugin_manager`（推荐）

在 DSH 里让 agent 调用：

```text
plugin_manager action=install_bundle target=<本仓库绝对路径>
```

例如：

```text
plugin_manager action=install_bundle
  target=/home/naive/Codebases/dsh-plugins/dsh-agent-watchdog
```

插件管理器会安装 bundle、把依赖写进 profile 的 `package.json`，并**默认把它追加进
`dsh.profile.bundles`**（即默认自动启用）。

也可以用 CLI（`dsh plugin` 把参数转发给 pnpm，并在安装后自动选择新 bundle）：

```bash
dsh plugin --profile web add link:/home/naive/Codebases/dsh-plugins/dsh-agent-watchdog
```

### 方式 B：手动编辑 profile

编辑 profile（例如 `~/.dsh/profiles/web/package.json`）：

```json
{
  "dependencies": {
    "@local/dsh-agent-watchdog": "link:/home/naive/Codebases/dsh-plugins/dsh-agent-watchdog"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "@local/dsh-agent-watchdog"
      ]
    }
  }
}
```

保存后重启 DSH（或由 HMR 重载）。

> **运行中 apply 报错**：在正在运行的 DSH 上安装时，apply 阶段可能报
> `HMR transactions cannot be nested`。此时可手工把 `@local/dsh-agent-watchdog`
> 加进 profile 的 `dsh.profile.bundles`（依赖按上面的 `link:` 形式写好），保存后
> 由 HMR 重载；若仍不生效则重启 DSH。

### 默认启用

DSH 是否启用一个 bundle 由 profile 的 `package.json` → `dsh.profile.bundles` 列表决定。
`plugin_manager` 安装新 bundle 时会默认追加到该列表，所以安装完成后就是默认开启；
bundle 自己的 patch 没有 `disabled` 行。`dsh.bundle.listedByDefault` 只控制列表可见性，
不等于激活开关。可在 Web 的 **Plugins** 页面查看/切换；卸载时关闭开关或移除依赖即可。

### 安装位置建议

DSH 全局安装目录内的插件副本（`<dsh 安装目录>/plugins/dsh-agent-watchdog/`）会在
`npm i -g` 升级 DSH 时可能被覆盖。**长期使用请在本仓库维护，再从这个仓库路径
`install_bundle`**，而不是直接改 DSH 全局目录里的那份。

## 配置

在 profile 的 `cordis.patch.yml` 中覆盖 `agent-watchdog` 行的 `config`：

```yaml
- id: agent-watchdog
  name: '@local/dsh-agent-watchdog'
  config:
    enabled: true
    timeoutMs: 120000
```

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关；`false` 时插件直接退出（不建任何 timer） |
| `timeoutMs` | `120000` | 子代理保持沉默的阈值，单位毫秒；必须是正整数且不超过 Node 定时器上限（2147483647） |

非法 `timeoutMs` 会回退到 `120000` 并写一条 warn。
`cordis.patch.yml` 中针对同 id 的 config 是**整块替换**（不是深合并），覆盖时请把想保留的
字段一起写上。

验证生效配置：

```bash
dsh --profile web --dump-config | grep -A3 agent-watchdog
```

> 调试时可以把 `timeoutMs` 临时调短（如 `5000`），验证完恢复 `120000`。短超时会让
> 每个 live 子代理很快各提醒父代理一次；父代理每联系一次子代理又会重新计时，所以短值
> 只适合一次性验证。

## 测试

仓库自带无需 DSH 进程的单测与手工演示：

```bash
node --test test/*.test.mjs
node test/harness.mjs
```

- `node --test test/*.test.mjs`：19 个断言，覆盖超时只通知一次、父→子/子→父重置、
  结算清理、嵌套独立计时、外部子代理忽略、配置解析与非法 timeout 回退等。
- `node test/harness.mjs 500`：用假 cordis context 模拟父/子，以 500 ms 代替 120 s，
  在终端打印“超时通知 → 父→子重置 → 第二轮通知 → 子结束清理”的完整流程。

测试目录：

| 文件 | 内容 |
|---|---|
| `test/watchdog.test.mjs` | 状态机单测（纯逻辑，注入 timer/clock） |
| `test/plugin.test.mjs` | 插件装配、事件接线、通知投递 |
| `test/harness.mjs` | 真实定时器的演示 harness |

在真实 DSH 中验证：把 `timeoutMs` 临时改为 `5000` → 让父代理启动一个长时间不回复的
子代理 → 约 5 秒后父代理应收到 **1 条** `watchdog: 子代理 ...` 通知 → 父代理
`send_message` 给该子代理后计时重置 → 子代理主动回复或结束不再有后续通知 →
恢复 `timeoutMs: 120000`。

## 限制与风险

- **Profile 级生效**：启用/关闭影响该 profile 的所有 session，不是单个会话的选择。
- **仅本地（in-process）子代理**：`subagent/start` 中 `local: false` 的外部 one-shot
  子代理（ACP/SDK/Codex 等）没有本地 Agent 与可寻址的父 Inbox，直接跳过。
- **计时不持久化**：状态只在内存。DSH 重启或插件 HMR 重载后，现存 live 子代理会按
  “插件启用时刻”重新从 `timeoutMs` 开始计时，不保留重启前已等待的时长。
- **每轮只提醒一次**：进入 `waiting_parent` 后不会自动重试；如果 `followup/steer`
  投递失败，只写 warn 日志，**不重试**（避免刷屏）。父代理消失时直接清理。
- **严格按 Agent 消息计数**：只有 `source.kind === 'agent-message'` 的父→子/子→父消息
  以及 `subagent-settled` 会重置/清理。人在浏览器里直接给子代理发的 user 提示不算
  父代理发消息，不会重置。
- **不跨层**：嵌套时只通知直接父代理；看门狗消息的 `kind` 是 `agent-watchdog`，
  不会被当成 `agent-message` 去重置上一层的计时。
- **插件位于 DSH 全局安装目录时可能被升级覆盖**：`npm i -g` 升级 DSH 可能覆盖
  `<dsh 安装目录>/plugins/dsh-agent-watchdog/`；长期请在独立 repo 维护后重新安装。
- **通知文案固定中文**：改文案改 `index.js` 的 `buildNotice`。
- **标签仅用于展示**：标签从父代理的 catalog 读取（2 s 超时兜底）；读不到时退回子 id，
  不影响计时和通知。

## 兼容性

- `package.json` 声明 `engines.dsh: ">=0.2.2-rc.1"`。
- 插件不 import 任何 DSH 包，只依赖公开事件（`subagent/start`、`subagent/end`、
  `agent/inbox/inserted`、`agent/disposed`）和公开 Agent API（`followup()`、`steer()`、
  `agents.get/list`、`subagents.listChildren` 等）。
- 已在 Node v26.3.0 + 本机 DSH 上验证 19 个单测通过。
- 如果 DSH 未来改动上述事件/API 的语义，需要同步更新 `index.js` 与 `lib/watchdog.js`。

## 目录结构

```text
dsh-agent-watchdog/
├── index.js              # 插件入口：装配、事件接线、通知投递
├── lib/
│   └── watchdog.js       # 纯状态机（timer/clock 可注入，便于单测）
├── cordis.patch.yml      # bundle patch：insert agent-watchdog 行
├── locale/
│   ├── zh.json
│   └── en.json
├── package.json
├── test/
│   ├── watchdog.test.mjs
│   ├── plugin.test.mjs
│   └── harness.mjs
├── README.md
├── LICENSE
└── .gitignore
```

## License

[AGPL-3.0](./LICENSE) © 2026 Slarper
