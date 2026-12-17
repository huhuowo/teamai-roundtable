# AI 圆桌 · TeamAI Roundtable

把 **Claude Code、Codex、Antigravity 和 DeepSeek DSH** 请到同一个本地网页里。你可以让它们各自给方案，点一句有疑问的发言请另一位核实，最后指定谁执行、谁验收。

[快速开始](#快速开始) · [什么时候值得开会](#什么时候值得开会) · [任务与决定](#怎样看任务结果和会议记录) · [自动化与 API](docs/auto-cli-and-api.md) · [进阶指南](docs/field-guide.md) · [制作](#制作)

> [!IMPORTANT]
> **声明：这是我给自己用的工具，主要用于个人项目学习和研究，目前非常不成熟！**
>
> 我在自己的 Windows 电脑上用它和几位 AI 一起讨论、写代码。公开源码是为了方便交流。配置、界面和会议恢复方式都可能变化。请只在本机使用。

## 界面预览

![社区图书馆读书会的演示会议。左侧选择成员，右侧能看到每个人的提议和反对意见](docs/roundtable-demo.png)

*演示数据，成员、模型和对话仅作示例。*

假如你在筹备一场读书会，策划建议「每人带一段喜欢的文字来朗读」。评审追问「第一次来、没带书的人怎么办？」于是方案里多了一条可执行的安排，**入口放三本备选书，每桌留一张推荐页。**

这时你可以点「核验这段原话」，请另一位成员查场地材料里究竟有几张桌子。等事实清楚了，再决定准备多少份。

## 快速开始

推荐在 **Windows 11、Node.js 24** 上使用。圆桌只用 Node 内置模块，无需 `npm install`。先装好并登录其中一个命令行工具，确认它单独运行时能回答问题。

> [!WARNING]
> **成员可以用你的系统权限读写文件、执行命令。** 工作目录和暂存区都不能隔离进程。网页在本机运行，模型请求仍可能联网、消耗额度。请先用空目录和无敏感内容的材料试用，了解[各成员的权限](docs/field-guide.md#使用限制)后再接入真实项目。

### 1. 配一个成员

在仓库根目录打开 PowerShell。首次使用时创建测试目录，复制[配置模板](roundtable.config.example.json)。如果已有配置，直接编辑，保留原文件。

```powershell
New-Item -ItemType Directory -Force -Path "$HOME/agents/agentA"
if (-not (Test-Path .\roundtable.config.json)) {
    Copy-Item .\roundtable.config.example.json .\roundtable.config.json
}
notepad .\roundtable.config.json
```

第一轮只留一个已登录的成员。以 Claude Code 的默认安装位置为例，可以把下面的内容保存为 `roundtable.config.json`。

```json
{
  "minutesDir": "./data/minutes",
  "members": [
    {
      "id": "agentA",
      "runner": "claude",
      "role": "Claude Code",
      "badge": "A",
      "workspace": "~/agents/agentA"
    }
  ]
}
```

使用其他工具时，保留 `id` 和 `workspace`，按表修改 `runner`、显示名 `role`，需要时在该成员对象里加 `bin`。

| 成员 | `runner` | `bin` 怎么填 |
| --- | --- | --- |
| Claude Code | `claude` | 默认找 `~/.local/bin/claude.exe`，装在别处时填实际路径 |
| Codex CLI | `codex` | 自动查找 Windows 桌面版自带的 `codex.exe`，也可指定实际路径 |
| Antigravity CLI | `agy` | 必填，指向 `agy.exe` |
| DeepSeek DSH | `dsh` | 必填，指向 DSH 的 `lib/bin.js`，另需[配置本机凭据](docs/field-guide.md#使用限制) |

### 2. 启动并收到第一条回复

```powershell
.\roundtable.cmd doctor
.\roundtable.cmd start
```

1. `doctor` 检查配置、工作目录和已填写的程序路径。首次启动前端口尚未监听是正常的。若显示 `FAIL`，先按提示修正。
2. `start` 启动或复用厅堂和主桌。打开终端打印的[本机厅堂](http://127.0.0.1:3846)，点「新建圆桌」。
3. 勾选刚配置的成员，选一轮讨论，发送「只回复收到，不读写文件」。**看到成员实际回复**，再按模板加第二位。每位成员都要有独立的 `id` 和已存在的工作目录。

只想先看代码能否跑通？用 `node test/run-all.mjs` 跑[离线测试](docs/field-guide.md#运行自动化测试)，无需调用真实模型。

## 什么时候值得开会

> 一个优秀的个人系统，应当允许它的主人随时忘记它的存在。

一个人就能完成并验证的事，直接做。需要另一双眼睛时，再邀请能提供新证据的人。

| 遇到的问题 | 试试这样做 |
| --- | --- |
| 担心第一位说完，其他人跟着附和 | 选「同题」，让成员先独立提案，收齐后再一起评审。允许全部反对，也可以质疑题目本身。 |
| 两人对一段日志解释不同 | 在发言下点「核验这段原话」，划选争议句，指定核验人。让他找能区分两种解释的证据。 |
| 方案已定，需要有人做、有人复查 | 在聊天里点名执行人和验收人。要保护原文件，请另用[暂存写回流程](docs/field-guide.md#完整流程示例)。 |
| 同一个人反复改代码、看样片、调参数 | 用[连续会话](#连续会话工程指挥台)，让执行者记住上轮试过什么。大规模编译和压测可留在原编程窗口。 |
| 几个方案都能用，差别在个人偏好 | 并排保留样稿。出现「待你拍板」时，选一个、补充自己的想法，或继续讨论。 |

三个人从同一份残缺日志里得出相同结论，依然只看过一份日志。这时值得再问一句，**「哪两种故障会留下同样的记录，再补哪一条能区分？」**

## 怎样看任务结果和会议记录

- **交办任务**　试着说「请 agentA 检查页面上有没有失效链接，请 agentB 逐条复核」。把 ID 换成两个已启用的成员。聊天交办可以分工和验收，默认不会创建可写的暂存副本。
- **查看交付**　问「任务卡在哪」，查看改动、验证结果和遗留问题。任务被退回后，可以从回执点「重新交办」。
- **回看决定**　从厅堂打开「历史」，按议题或日期找会议，点「看原文」或「导出纪要」。要沿着旧讨论另开一桌，选「独立续聊」。它接续文字，旧桌的任务状态和 CLI 会话留在原处。

[厅堂操作与常见问题](docs/lobby-and-decisions.md) · [会议恢复、任务卡与验收记录](docs/field-guide.md#功能)

## 连续会话工程指挥台

第一轮刚调好落水时刻，第二轮只想说「水花别动，把泡沫收快一点」。`engineering.mjs` 可以按项目和成员续接上次 CLI 会话，不必重发整段背景。它独立于网页会议运行。需要独立盲评时，另开评审，不带入这段会话。

[查看启动、续接和关闭示例](docs/field-guide.md#连续会话工程指挥台)

## 命令行与自动化

下面的命令用 `agentA` 在**独立桌**发言一次，会调用真实模型。保留 `--new-room`，避免在主桌新建会议。

```powershell
node roundtable-auto.mjs convene --new-room --members agentA --steps 1 --prompt "只回复收到，不读写文件" --json
```

还可以让脚本等待讨论结束、保存 Markdown 纪要、导出 JSON。仅在明确委托且选择可撤销时启用自动投票。票数无法证明事实，也不能授权付费或发布。

[自动化命令与本地 HTTP API](docs/auto-cli-and-api.md) · [架构与测试](docs/field-guide.md#架构)

## 制作

由 [huhuowo](https://github.com/huhuowo) 发起，负责需求取舍、使用反馈和发布决定。项目在日常使用中迭代，以下按参与制作的 AI 工具记录分工。

| 工具 | 参与工作 |
| --- | --- |
| Gemini · Antigravity | 初版原型、界面设计与会议自动化 |
| GPT · Codex | 架构设计、功能开发、连续会话与安全复核 |
| Claude Code | 功能实现、发布工程与回归验证 |
| DeepSeek · DSH | 切换脚本与独立验收 |

感谢 [CLI Agent Orchestrator](https://github.com/awslabs/cli-agent-orchestrator) 的定向派工设计、[LLM Council](https://github.com/karpathy/llm-council) 的并行回答思路和 [Vibe Kanban](https://github.com/BloopAI/vibe-kanban) 的任务隔离思路。圆桌用暂存副本处理文件交付。

## 许可

[MIT 许可证](LICENSE) · [使用声明与验证范围](docs/field-guide.md#使用声明)

个人学习与研究项目，与文中提到的厂商无隶属、合作或背书关系。各 CLI 的账号、服务条款、用量与费用由使用者自行管理。
