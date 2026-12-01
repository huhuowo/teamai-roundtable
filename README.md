# AI 圆桌 · 多 CLI 智能体协作台（草稿）

> **状态：草稿，未发布。** 本文件随发布闸门推进更新；闸门未全过之前不推送。
> 闸门：① `tools/scan-hardcoded.mjs` 归零 ② 配置外置 ③ 全新目录真派一张可写卡 ④ `tools/scan-privacy.mjs` 归零 ⑤ 用户确认后推送。

把本机已经装好的几家命令行智能体（Claude Code、Codex、Gemini 系 CLI、DeepSeek 系 CLI 等）请进同一个网页会议室：可以像群聊一样自由讨论，也可以开任务卡，让指定成员干活、指定成员验收，过程全程留痕、可恢复。

个人项目，与 Anthropic、OpenAI、Google、DeepSeek 等厂商无关。

## 能做什么

| 能力 | 说明 | 状态 |
|---|---|---|
| 群聊讨论 | 顺序接力、并发齐答、讨论至收敛（全员 PASS 自动结束）；随时插话 | 已在本机长期使用 |
| 事件日志与恢复 | 只追加、哈希成链的事件日志；服务中断后按日志恢复会议，未结算回合交给人核对，不自动重跑 | 已在本机长期使用 |
| 任务卡定向派工 | 一卡一执行人一验收人，只启动当前该接活的人；改派后旧验收人失效 | 真卡验过 |
| 并发派工 | 借鉴 [awslabs/cli-agent-orchestrator](https://github.com/awslabs/cli-agent-orchestrator) 的非阻塞 `assign` + 成员收件箱：多名成员同时做不同的卡，用户随时插话 | 真卡验过 |
| 自动提交 / 自动验收 | 执行人以结构化 JSON 交付，自动转给验收人，验收人回 accept / return 与理由 | 真卡验过（只读卡） |
| 上下文快照 | 卡上选项目文件，首次派发冻结成快照（逐文件 + 总 SHA-256），执行人与验收人读同一份；源文件删改不影响 | 真卡验过 |
| 暂存写入 | 执行人只改副本；验收通过后按哈希写回，原文件期间被改则整批拒绝 | 预发布环境真卡验过 |
| 写入预约 / 基线 | 同一文件不被两张卡同时声明；派发前给可写文件拍基线 | 能跑 |
| 回合进度与阶段摘要 | 侧栏显示每个回合在干什么、改了哪些文件、命令成败、是否疑似卡住；只有「疑似卡住」会推到群聊 | 真卡验过（定时摘要、卡住推送未真跑） |
| 材料包 / 额度面板 | 会议资料上传随卡定向分发；能拿到的额度如实显示，拿不到写「未提供」不填 0 | 能跑 |

## 不能做什么（请先读）

- **不是沙箱。** 成员 CLI 以你本机账号和各自 CLI 的权限运行。暂存区只保证「按规矩走的改动可撤回、冲突可拒绝」，挡不住进程直接写原文件。
- 只在 Windows 11 上用过。
- 需要你自己装好并登录各家 CLI；本项目不保存、不读取任何凭据。

## 快速开始

### 环境要求

- **Node.js 20+**（零外部 npm 依赖，纯 Node 内置模块运行）
- **Windows 11**（已实测环境；其他系统未验证）
- 至少安装并登录 1 个受支持的命令行智能体：`claude`（Claude Code）、`codex`（Codex CLI）、`agy`（Antigravity CLI）或 `dsh`（DeepSeek DSH）

### 1. 准备配置文件

复制模板并按本机环境修改：

```powershell
Copy-Item roundtable.config.example.json roundtable.config.json
```

`roundtable.config.json` 关键字段（支持绝对路径、相对配置文件路径或 `~` 开头，该文件已加入 `.gitignore`，不会提交）：

- `minutesDir`：会议纪要导出目录（如 `./data/minutes`）
- `sharedDir`：可选，需要额外挂载给 CLI 读取的共享目录（可填 `null`）
- `stickerDir`：可选，自定义表情图片目录（可填 `null`）
- `members[]`：参会成员列表，每项包含：
  - `id`：成员唯一标识（示例用 `agentA`–`agentD`）
  - `runner`：运行器类型，只能是 `claude` / `codex` / `agy` / `dsh`
  - `role` / `badge`：界面显示的角色名与徽章
  - `workspace`：该成员的工作目录
  - `bin`：可选，CLI 可执行文件或入口脚本路径（未填时自动从环境变量 `PATH` 查找）

> 也可通过环境变量 `ROUNDTABLE_CONFIG=/path/to/config.json` 指定配置文件位置。

### 2. 启动服务

```powershell
node server.mjs --port 3847
```

浏览器打开 `http://127.0.0.1:3847` 即可使用。若要在独立数据目录中做预发布验收，可加 `--data ./tmp-data`。

### 3. 运行自动化测试（不调用真实模型）

```powershell
node test/run-all.mjs
```

内置 8 套离线模块与联调回归测试（摘要、卡住提醒、收件箱、暂存区、上下文快照、材料包并发、并发派工联调），约 1 秒跑完，不消耗模型额度。

## 架构

```text
  浏览器（public/index.html + app.js + md-renderer.js）
       │  HTTP API（/api/state, /api/tasks, /api/materials, /api/graph）
       │  + SSE 实时事件流（/api/events）
       ▼
  圆桌服务端（server.mjs + config.mjs）
       ├── 派工与托管闭环
       │     ├── meeting-tasks.mjs      任务卡状态机、结构化交付/验收解析
       │     ├── task-inbox.mjs         按成员收件箱（pending / delivered / acked / failed）
       │     ├── task-reservations.mjs  派发前写入预约（防多卡撞同一文件）
       │     ├── context-snapshot.mjs   上下文文件冻结（逐文件 + bundle SHA-256）
       │     ├── card-staging.mjs       每卡暂存副本 + 哈希校验写回
       │     └── card-baseline.mjs      派发前文件基线与越界检查
       ├── 资料与运行器
       │     ├── materials.mjs          本场材料包（串行落盘 + 磁盘自愈）
       │     ├── quota.mjs              按运行器类型聚合额度（缺数据显「未提供」）
       │     └── runners.mjs            按 runner 类型拉起 claude / codex / agy / dsh
       └── 单一事实源：只追加哈希链事件日志（eventlog.mjs -> .meetings/<id>/events.jsonl）
             ├── meeting-recovery.mjs   重启后重放恢复（未结算回合交给人核对）
             ├── progress-heartbeat.mjs 侧栏实时回合进度投影
             └── progress-summary.mjs   阶段/定时摘要卡 + 静默 120s 疑似卡住提醒
```

- **核心原则**：事件日志（`events.jsonl`）是唯一状态真相源，不维护易漂移的外部数据库；侧栏进度、阶段摘要、卡住提醒与重启恢复都从同一条日志确定性重放得出。
- **并发模型**：借鉴 CAO 的非阻塞 `assign`，每个成员维护独立收件箱与运行态；多张卡可并行执行，用户随时插话不被任务回合阻塞。

## 参考与致谢

- [awslabs/cli-agent-orchestrator](https://github.com/awslabs/cli-agent-orchestrator)：定向派工、非阻塞 assign、收件箱投递
- [karpathy/llm-council](https://github.com/karpathy/llm-council)：并行齐答
- Vibe Kanban：按任务隔离改动的思路（本项目用暂存区代替 git worktree）

## 制作

| | |
| :- | :- |
| 制作 | Claude Opus 5.5 |
| 立绘与图标 | GPT Image 2.5 |
| 语录与界面设计 | Gemini（`gemini-4-neon`） |
| 代码与安全复审 | GPT（`gpt-6.2-sol`） |
| 体验与视觉复审 | Gemini（`gemini-4-neon`） |
| 切换脚本与验收 | DeepSeek（`deepseek-v4-pro`） |

## 许可

> 待定（发布前由用户确认）。
