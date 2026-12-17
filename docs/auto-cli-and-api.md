# 本地 HTTP 接口与全自动托管 CLI（`roundtable-auto.mjs`）

> 仅限本机回环地址（`127.0.0.1` / `localhost`）使用。所有自动化客户端调用均禁止连接非回环主机。

除浏览器界面外，圆桌服务端原生暴露一套零依赖的本地 `HTTP + JSON` 接口，可用于：

- 由外部 Agent 或脚本自动开会、注入背景材料与多席位配置；
- 在人旁观或不介入时开启**全自动托管（`--autopilot majority`）**，按并发投票的**选票数最高**规则自动拍板；
- 会后自动导出 Markdown 纪要并输出**结构化 JSON 交接包**，让上游 Agent 自动读取结论并无缝推进下一阶段工程。

---

## 在开启自动投票前

先问「这个决定能否撤销，参与者是否有权做决定？」只有在两者都成立、用户已明确委托时才启用 `--autopilot majority`。以下是使用约定，命令不会替你识别所有高风险事项。

| 议题 | 建议做法 |
| --- | --- |
| 哪一种原型先在本地试做 | 先确认所有备选均可接受，再用票决确定试做顺序 |
| 两个报告对同一事件的解释不同 | 暂停计票，核对原始记录、计数单位和漏选事件 |
| 题目假设可能有误 | 不预设必须二选一，先收独立意见，允许撤题 |
| 作品取舍、真实付费、使用凭据或外部发布 | 留给有权决定的人。CLI 成功退出不能代替授权 |

即使采用了最高票选项，也保留能推翻它的关键反例。参见[协作与简化](../README.md#什么时候值得开会)。

## 一、一键命令行工具（`roundtable-auto.mjs`）

零外部依赖 Node.js ESM 脚本，位于仓库根目录，可通过 `node roundtable-auto.mjs <子命令>` 或 `roundtable.cmd auto <子命令>` 调用。

### 1. 支持的 5 个子命令

| 子命令 | 作用 | 典型场景 |
| --- | --- | --- |
| `convene` | 自动确保厅堂运行 → 激活主桌或新建独立桌 → 建会并配置成员/模型/总结人 → 发起讨论或盲答盲评 → 可选最高票自动拍板 → 保存纪要并吐出 JSON 交接包 | 一条命令跑完「立题 → 讨论 → 投票拍板 → 读纪要交接」全流程 |
| `watch` | 挂接正在进行的房间，等待本轮讨论收敛，可选执行最高票自动拍板并自动保存/提取纪要 | 人先在界面或上游发起会议，脚本接管后续等待、收尾与下一步交接 |
| `vote` | 对当前未决拍板卡（或 `--ballot-options` 自定义选项）发起一次并发投票并按最高票定案 | 讨论已经充分但需要快速并发计票收敛 |
| `minutes` | 保存并读取当前会议（或 `--file <路径>`）纪要，输出结构化交接 JSON | 会议刚结束，供上游 Agent 自动读取定案并开始下一步施工 |
| `status` | 查看厅堂房间列表、当前会议 ID、忙闲、当前发言人与未决拍板卡 | 自动化脚本调度前探活与查状态 |

### 2. 常用命令示例

#### 场景 A：一键开会 + 全自动最高票托管 + 输出交接包

```powershell
node roundtable-auto.mjs convene `
  --topic "下一阶段技术路线拍板" `
  --members "agentA,agentB,agentC" `
  --setting "agentB:gpt-6.2-astra:high:fast" `
  --summary-speaker "agentD" `
  --prompt-file ./brief.md `
  --autopilot majority `
  --on-tie revote `
  --tie-fallback pause `
  --open `
  --out-json ./handoff.json `
  --json
```

等价简写（Windows）：

```powershell
.\roundtable.cmd auto convene --topic "下一阶段技术路线拍板" --members "agentA,agentB,agentC" --prompt-file ./brief.md --autopilot majority --out-json ./handoff.json --json
```

> 说明：
> - 加上 `--open` 会同时弹开浏览器页面，人可以坐前排实时观看讨论与计票；不加则静默跑完。
> - 若不想占用主桌（`main`），加上 `--new-room` 自动从厅堂新建一张独立桌。
> - 若 `--summary-speaker` 指定的总结人不在 `--members` 主讨论席位里，工具会在收敛后临时加入该席位补跑一棒 200–400 字大白话总结，再恢复原席位名单。

#### 场景 B：单轮盲答 + 盲评 + 最高票自动定案

```powershell
node roundtable-auto.mjs convene `
  --mode blind `
  --members "agentA,agentB,agentC" `
  --prompt-file ./proposal-brief.md `
  --autopilot majority `
  --out-json ./blind-handoff.json `
  --json
```

#### 场景 C：接管已有会议，等开完自动看纪要并交接下一步

```powershell
node roundtable-auto.mjs watch --room main --autopilot majority --out-json ./handoff.json --json
```

#### 场景 D：会议已结束，一键保存并提取结构化纪要

```powershell
node roundtable-auto.mjs minutes --room main --out-json ./handoff.json --json
```

---

## 二、全自动最高票托管规则与退出码

### 1. 自由讨论中的并发计票（`--mode discuss` / `parallel-then-discuss`）

1. **触发条件**：讨论收敛后，若发现尚未解决的「请你拍板」卡（`decisionRequest`），或命令行显式传入了 `--ballot-options "选项A||选项B||选项C"`，工具会发起一轮**并发齐答投票**（`POST /api/turn/parallel`），所有参会成员互不偷看同步投票。
2. **严格解析防误读**：每名成员只计本轮最后一条发言，严格解析 `VOTE: A` / `投票：B` / `{"vote":"C"}` 等显式标记；若同一条发言里出现相互冲突的多个选项字母，一律记为 `ambiguous`（不猜）；`[PASS]` 记为弃权。
3. **最高票裁决**：有效票中得票严格最高者胜出，工具自动调用 `POST /api/decisions/resolve` 提交对应选项索引，并驱动会议围绕定案收敛收尾。
4. **平票处理（`--on-tie`）**：
   - `revote`（默认）：仅保留并列第一的候选，发起一轮并发复投；若复投仍平票则按 `--tie-fallback` 处理（默认 `pause`）。
   - `--chair <member>`：可选指定平票裁决席位，仅当该席位投给了并列第一之一时生效。
   - `pause`：停止自动提交，保存当前纪要并返回**退出码 `2`**（`status: "needs_human_tie"`），把完整票数明细交给人工裁决。
   - `first`：按候选声明顺序选首位破平。

### 2. 盲评自动计票（`--mode blind --autopilot majority`）

直接消费服务端原生盲评结构化结果（`blindProposal.reviews`），按以下确定性优先级排序选出胜者并提交 `/api/turn/blind-decision`（保留前 2–3 个分支）：

1. 若存在零待核验硬伤（`hardVeto.length === 0`）的候选，优先于带硬伤的候选；
2. `support`（支持）票数最高；
3. `oppose`（反对）票数最少；
4. `hardVeto` 条数最少。

### 3. 退出码与结构化交接包

| 退出码 | `status` 字段 | 含义 |
| --- | --- | --- |
| `0` | `completed` / `started` | 流程正常完成，已可读取 `savedPath` / `decisions` / `convergenceSummary` 推进下一步 |
| `2` | `needs_human_tie` | 计票出现平票或有效票不足，已保留明细并暂停等待人工裁决 |
| `1` | — | 参数错误、房间冲突（409）或网络/超时异常 |

`--out-json` / `--json` 输出的核心字段：

```json
{
  "ok": true,
  "status": "completed",
  "roomUrl": "http://127.0.0.1:3847",
  "meetingId": "...",
  "topic": "...",
  "savedPath": ".../minutes/...md",
  "decisions": [{ "question": "...", "label": "B", "selected": "..." }],
  "blindDecision": null,
  "autopilot": [{ "kind": "ballot", "winner": { "label": "B", "votes": 2 } }],
  "convergenceSummary": { "speaker": "agentD", "text": "..." },
  "finalMessages": [...],
  "minutesExcerpt": "..."
}
```

> **安全边界提醒**：全自动最高票托管只适合方案筛选、工程分工与低风险迭代；涉及**消耗真金白银/云端付费算力、对外公开推送、线上发版或使用真实凭据/Token** 的动作，仍应通过提示词约束或人工审核把关，不要把不可逆生产操作完全交给无人值守自动放行。

---

## 三、原生本地 HTTP API 速查

### 厅堂服务（默认 `http://127.0.0.1:3846`）

> 所有 `POST` 请求需带请求头 `Origin: http://127.0.0.1:3846`。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /rooms` | 列出主桌与全部独立桌及忙闲状态 |
| `POST /create?count=1` | 新建 1–50 张独立桌 |
| `POST /activate/<roomId>` | 拉起（或复用）指定房间并返回 `{ url, status }` |
| `POST /close/<roomId>` | 空闲时保留可恢复状态并关闭该房间 |
| `GET /history?room=<roomId>` | 列出历史会议记录 |
| `GET /transcript?room=<roomId>&id=<meetingId>` | 导出历史会议 Markdown 原文 |

### 房间服务（主桌默认 `http://127.0.0.1:3847`）

> 写接口需带 `Content-Type: application/json`，建议附带 `Origin: http://127.0.0.1:<port>`。

| 方法与路径 | 请求体示例 / 说明 |
| --- | --- |
| `GET /api/state` | 读取完整会议状态（`meeting`、`members`、`busy`、`chatBusy`、`currentSpeaker`、`autoRemaining`） |
| `GET /api/room-info` | 读取房间议题、纪要目录与入口脚本指纹 `entryHash` |
| `GET /api/events` | SSE 实时事件流（注意：若仅用脚本轮询，优先调用 `GET /api/state`，避免无浏览器连接断开触发自动散会） |
| `POST /api/meeting/new` | `{ "topic": "标题" }`（房间忙时返回 `409`） |
| `POST /api/meeting/config` | `{ "topic", "memberOrder": [...], "activeMembers": [...], "memberSettings": { "agentA": { "model", "effort", "fast" } }, "summarySpeaker": "agentD" }` |
| `POST /api/user/message` | `{ "text": "...", "untilDone": true }` 或 `{ "text": "...", "autoSteps": 8 }` |
| `POST /api/turn/step` | `{ "who": "agentA" }` 单步点名发言 |
| `POST /api/turn/parallel` | `{ "members": ["agentA", "agentB"] }` 并发齐答（互不偷看） |
| `POST /api/turn/auto` | `{ "untilDone": true }` 或 `{ "steps": 8 }` 启动自动接力 |
| `POST /api/turn/stop` | 暂停当前发言与排队任务 |
| `POST /api/turn/blind` | `{ "stage": "proposal", "question": "..." }` 或 `{ "stage": "review" }` |
| `POST /api/turn/blind-decision` | `{ "meetingId", "roundId", "branchIds": ["P1","P2"], "selectedId": "P2" }` |
| `POST /api/decisions/resolve` | `{ "meetingId", "messageId", "choice": 0, "steps": 8, "mode": "until" }` |
| `POST /api/meeting/save` | 立即保存 Markdown 纪要，返回 `{ ok: true, savedPath }` |
| `POST /api/meeting/end` | 空闲时正式结束本场会议 |
| `POST /api/shutdown?keepRecoverable=1` | 升级或重启前保留恢复点停机 |
| `GET /api/catalog` | 读取脱敏 API 渠道目录（`codexProviders` / `piProviders`，仅返回 `apiKeyEnv` 与是否就绪布尔值）及成员列表 |
| `POST /api/catalog/providers` | 实时登记/更新外部 API 渠道（`kind`: `codexProviders` / `piProviders`；严禁提交明文密钥，只存环境变量名 `apiKeyEnv`） |
| `DELETE /api/catalog/providers/<kind>/<id>` | 删除外部 API 渠道（若仍被席位引用返回 `409`） |
| `POST /api/catalog/members` | 实时添加或更新圆桌席位（支持扩展至 6+ 席并发；同 runner 自动继承本机路径；第三方中转自动收紧为 `read-only` 或 `workspace-write` 硬隔离） |
| `DELETE /api/catalog/members/<id>` | 实时移除闲置席位（发言或排队中返回 `409`；保留历史发言记录） |

### 第三方中转硬隔离说明（v3.3）

- 凡使用第三方中转渠道的席位（`codex` 席位指定非 `openai` 的 `modelProvider`、`dsh` 席位命中 `piProviders` 模型、或成员配置声明 `isThirdPartyRelay: true`），配置层与运行期双重强制禁绝 `danger-full-access`，只允许 `read-only`（默认）或 `workspace-write`，不再附加共享目录 `--add-dir`，并在 DSH 中转子进程内剥离官方 `DEEPSEEK_API_KEY`。
- `codex` 运行器支持按席位传入 `-c model_provider="<id>"` 与内联 provider 参数，同一张圆桌内可同时容纳官方席位与多个第三方中转席位并发讨论。
