# Novel Studio · 小说创作工坊

**写到第一百章，也不忘第一章埋下的伏笔。**

Novel Studio 是一款开源、**本地优先的 AI 小说写作工具（AI Novel Writing Studio）**，面向长篇小说、网文连载与系列故事。它把**章节编辑器、故事设定库（Story Bible）、人物状态追踪、伏笔管理、剧情线体检与一致性检查**放进同一个工作台，让前后矛盾在变成漏洞之前浮出来。

**本地写作 · AI 可选 · 零 npm 运行依赖。** 基于 Node.js + SQLite：无须注册账号、订阅服务、独立部署数据库或构建前端；作品保存在本机的 SQLite 文件里。

[![CI](https://github.com/bbaz123/novel-studio/actions/workflows/ci.yml/badge.svg?branch=Experimental-Version-v1.0)](https://github.com/bbaz123/novel-studio/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 22.13+](https://img.shields.io/badge/Node.js-%E2%89%A522.13-339933?logo=node.js&logoColor=white)](package.json)
[![Zero npm dependencies](https://img.shields.io/badge/npm%20dependencies-0-2ea44f)](package.json)
[![版本 1.3.0 正式版](https://img.shields.io/badge/version-1.3.0%20%E6%AD%A3%E5%BC%8F%E7%89%88-blue)](https://github.com/bbaz123/novel-studio/releases/tag/v1.3.0)

[English README](README.md) · **简体中文** · [新手入门](docs/新手入门.md) · [更新日志](docs/CHANGELOG.md)

> **版本说明：** 当前正式版为 **v1.3.0**，见 [Releases](https://github.com/bbaz123/novel-studio/releases/tag/v1.3.0) 与 [`package.json`](package.json)。本文对应仓库默认分支 `Experimental-Version-v1.0`，它是这个版本的持续迭代线（不是旧版 `main` 的使用文档）。
>
> **一键成书提示：** 相较 1.2.7，一键成书（AI 托管）已修改（连续性三态、必达条目校验、提案与正文原子提交），但**本版未实测**——没有针对改动后的链路跑过真实付费成书。若要用它连续成书，请先小范围试跑，并自行确认费用与结果。

## 这是什么、不是什么

- **以手稿为核心的写作软件。** 章节、卷、场景、人物、事件、剧情线、伏笔与长期记忆都在同一个工作台里，可查、可改、可审。
- **默认本地。** 服务默认绑定 `127.0.0.1`，作品保存在本机 SQLite；AI 是可选能力，且只连接你自己配置的服务商。
- **不是云协作/同步服务。** 没有账号体系、托管存储或自动跨设备同步。
- **不是聊天界面，也不承诺可直接发布。** AI 产出是提案，要经作者审核才成为故事事实；自动检查也可能漏判或误报。

## 🚀 3 分钟快速开始

**不配置 AI、不购买 API，也能直接开始写小说。** 请先安装 **Node.js 22.13.0 或更高版本**（推荐 Node.js 24）。

```bash
git clone https://github.com/bbaz123/novel-studio.git
cd novel-studio
npm start
```

浏览器打开 **http://localhost:3737**。**不需要执行 `npm install`。**

Windows 用户也可以下载仓库 ZIP 并解压，直接双击根目录的 `start-novel-studio.cmd`。

**第一次打开，建议这样体验：**

1. 在 **「我的作品」** 页面导入内置示例小说 **《雾都缝匠》**，然后打开示例作品。
2. 依次浏览 **「总览 → 正文写作 → 小说设定」**，快速理解章节、人物与设定之间的关系。
3. 点击 **「新建作品」**，创建卷和章节，开始自己的故事。
4. 如果需要 AI 续写或审稿，再去配置模型；**手动写作、设定管理和导出不依赖 AI**。

![Novel Studio 正文写作界面：章节树与富文本编辑器](assets/screenshot-writing.png)

> 想跟着图文一步步操作？阅读 [《新手入门：从零到写出第一章》](docs/新手入门.md)。运行要求与常见问题见下方[安装说明](#-安装说明)。

## ⭐ 主要功能

| 功能 | 可以解决什么问题 |
| --- | --- |
| **长篇小说写作工作台** | 多作品、卷、章节、场景；富文本编辑、自动保存、字数统计、多栏布局与历史版本。 |
| **世界观与设定库（Story Bible）** | 集中管理大纲（含「大纲基石」与可一键 AI 填充的「章节细纲」）、剧情线、术语、世界设定、角色卡与长期故事记忆。 |
| **人物一致性与人物弧里程碑** | 维护人物档案、当前状态、关系与剧情线中的状态；成长弧拆成与章节/事件绑定的里程碑，只有「已达成且章序 ≤ 当前章」的里程碑进入 AI 上下文。 |
| **伏笔追踪** | 在事件账本中记录线索，区分未闭合与已回收状态，写到后续章节时可查找未回收伏笔。 |
| **剧情线体检** | 把事件挂到一条或多条剧情线上，检查断线、交汇与未登记收束，不用靠脑子记。 |
| **确定性连续性预检** | 审稿之前先算掉机器能判的部分：角色时点冲突、系统/实体出场、篇幅异常、剧情线缺口，不调用模型。 |
| **AI 上下文装配** | 将 **18 层创作资料（14 层基础 + 4 层按作品开关）** 按预算装配进模型上下文；裁剪内容保留查询线索，语义召回可选。 |
| **审稿工作区与修稿保护** | 审稿发现带证据、逐项验收、局部/闭环状态、修稿范围约束与作者确认；可选的 DSH 质量审计插件支持盲审并返回结构化结论。 |
| **⚡ 一键成书（AI 托管）** | 完成一次整体设置并明确授权后，自动逐章完成：上下文 → 蓝图 → 正文 → 红线/连续性/质检 → 有限修复 → 状态提案 → 章节提交。保留预算/调用次数上限、暂停/恢复/取消/重试、断点恢复、完成页预览与 hash 校验导出。 |
| **本地优先、接口开放** | 无 AI 时可离线写作；需要时接入 OpenAI 兼容 API 或可选的 DeepSeek Harness，并通过本地 HTTP API 扩展流程。 |

**请注意：** 规则命中不代表原文一定有错，未命中也不保证没有问题；AI 生成内容与文学质量仍需要作者判断。

## 🎯 为什么需要 Novel Studio？

普通 AI 对话工具可以帮助写出一段文字，却不能仅靠聊天历史可靠维护上百章的故事事实。Novel Studio 的核心思路是：**把人物、事件、设定与伏笔从聊天记录中抽出来，变成可以维护、查询、审查的结构化资料。**

| 长篇创作中的问题 | Novel Studio 的处理思路 |
| --- | --- |
| 第十二章已经死亡或失踪的人物，在第四十章突然正常出现 | 维护人物状态和事件记录，装配相关上下文，并在成文后提示可能的冲突。 |
| 埋下的线索写着写着就忘了 | 用可查询的事件账本追踪未闭合和已回收的伏笔。 |
| 每次调用 AI 都要重新粘贴整本人物设定 | 自动选取与当前章节相关的资料，并按上下文预算裁剪。 |
| AI 润色时顺手改掉了人物关系或故事事实 | 将审稿意见、授权修改范围、修订建议和最终写入确认分开处理。 |
| 不想把全部作品都放在第三方平台 | 默认在本机 `127.0.0.1` 运行，作品使用本地 SQLite 保存。 |

**真正的差异化：** 这是一款**以手稿和故事状态为核心**的写作软件，而不仅是 AI 聊天界面，也不是承诺"无需设定与审稿就自动写出成品"的工具。一键成书同样要先完成设定向导、执行完整性检测并明确授权，硬门禁与预算上限不会因为"自动"而跳过。

### 适合哪些人？

- **网文作者、长篇小说创作者**：需要长期跟踪多卷、多人物、多条剧情线。
- **在意隐私和数据所有权的写作者**：希望稿件存在自己电脑上，AI 可用也可不用。
- **开发者、研究者**：希望研究结构化故事状态、AI 写作工作流或本地 HTTP API。

如果你需要的是开箱即用的**多人云协作、跨设备自动同步**，或未经审稿就直接发表的自动写书服务，本项目暂时并不适合。

### 与其他工具如何选择？

| 主要需求 | 也可以了解 | Novel Studio 侧重点 |
| --- | --- | --- |
| AI 辅助小说成文 | [Sudowrite](https://www.sudowrite.com/)、[Novelcrafter](https://www.novelcrafter.com/) | 本地故事状态、长篇连续性和作者审批流程。 |
| 文件式写作和知识整理 | [novelWriter](https://novelwriter.io/)、[Obsidian](https://obsidian.md/) | 一体化章节编辑、结构化人物状态、事件与伏笔记录。 |
| 与 LLM 自由对话 | [SillyTavern](https://github.com/SillyTavern/SillyTavern)、[Open WebUI](https://github.com/open-webui/open-webui) | 围绕作品章节、故事设定库和成文后检查组织写作。 |

这些工具各有侧重，选择时应以自己的写作习惯为准。

## 🖼 界面截图与示例

下方均为项目内置小说 **《雾都缝匠》** 的实际界面截图，并非设计稿。界面为「纸白书房」皮肤，并提供可切换的等价深色主题。

| 作品库与示例导入 | 正文写作 |
| --- | --- |
| ![作品库及示例作品](assets/screenshot-home.png) | ![章节正文编辑界面](assets/screenshot-writing.png) |

| 人物档案与当前状态 | 设定词条与世界观 |
| --- | --- |
| ![人物资料与关系](assets/screenshot-settings-characters.png) | ![设定库与术语](assets/screenshot-settings-terms.png) |

启动后，可以直接从作品库导入示例，体验已经填写好章节、角色、设定、记忆和事件记录的完整工作台。

## 📦 安装说明

| 项目 | 要求 |
| --- | --- |
| **Node.js** | **22.13.0+** 可以运行应用；执行完整验证工具链建议 **22.15.0+**；推荐 Node.js 24。 |
| **系统** | Windows / macOS / Linux。Windows 有可选双击启动脚本；macOS/Linux 使用 `npm start`。CI 覆盖 Windows 和 Linux，但平台特有行为仍可能存在差异。 |
| **浏览器** | Chrome、Edge、Firefox 等现代浏览器。 |
| **其他依赖** | 核心应用无第三方 npm 运行依赖，使用 Node 内置的 `node:sqlite`；无需单独安装 SQLite，也不用前端打包。 |

检查 Node.js 版本：

```bash
node -v
```

**Windows 桌面快捷方式（可选）：**

```powershell
powershell -ExecutionPolicy Bypass -File .\create-desktop-shortcut.ps1
```

**升级：** 先关闭程序并完整备份 `data/`，在当前开发分支拉取最新代码后重新启动：

```bash
git pull
npm start
```

项目支持启动时执行数据库迁移，但不意味着任何升级都可以不备份。卸载时，先停止服务，**保留需要的 `data/` 数据**，再删除程序目录。

## 💻 使用方法

### 1. 手动创作

创建作品、卷与章节，在编辑器中写正文，内容会自动保存。写作过程中，可以通过参考面板查阅人物、剧情线、词条和设定，并持续维护**角色状态、事件记录、伏笔与剧情线**。

### 2. 可选：接入 AI 写作

进入 **「✨ AI 创作 → ⚙️ AI 设置」**，填写兼容 OpenAI 接口的服务商 **Base URL、API Key 和模型名称**。然后在正文写作界面选择 **「✍️ AI 写作」**，先确认需求，再调用模型。AI 识别的事件和记忆等信息会以提案形式等待审核，不应被理解为自动写入的最终事实。

如果需要更复杂的分阶段创作流程，可以另外配置 **DeepSeek Harness** 和仓库自带的 [`harness-plugins/novel-writing/`](harness-plugins/novel-writing/) 插件。详见 [AI 内核说明](docs/ai-core.md)。**日常写作无需安装 Harness。**

### 3. 可选：一键成书（AI 托管）

侧栏的 **「⚡ 一键成书」** 是一个独立全屏页面（未进入作品时也可打开）：

1. **作品通道**：新建作品从名称开始逐步填写；已有作品先从正式 SQLite 作品库选择，并执行**确定性完整性检测**（基础信息/结构/设定/剧情状态/AI 工具）。
2. **AI 执行通道**：自动（按现有模型路由）、直连流式、DeepSeek Harness。模型、推理强度、价格都由服务端配置读取；浏览器不提交 Base URL 或 API Key。
3. **设置向导与最终确认**：作品名称 → 基础设定 → 世界观 → 角色 → 剧情线/大纲 → 文风与编辑规则 → 自动托管策略 → 费用估算与最终确认。展示预计章节、调用次数、token、P50/P90/最大费用与不确定性；确认后才会创建运行并开始付费生成。
4. **运行与完成**：真实进度、阶段时间线、调用次数、token、预计/实际费用，可暂停/恢复/取消/重试，刷新或重启后可断点恢复且已完成步骤不重复计费。完成页只把已提交章节作为正式内容预览，可导出 Markdown / TXT / DOCX / EPUB；本机有 Edge 渲染能力时还可导出 PDF，不支持的格式会如实说明缺什么，不生成空文件。

> 旧的**离线确定性一键成书**（[`book-project/`](book-project/) 文件模式、零模型调用）仍然保留；两种模式在界面、状态、费用与导出证据上明确区分。实现与 API 契约见 [一键成书 AI 模式](docs/one-click-book/ai-mode.md)。

### 4. 可选：通过本地 HTTP API 扩展

启动服务后，在终端执行：

```bash
# 检查服务是否正常运行
curl http://localhost:3737/api/novel/ping

# 通过接口导入自带示例（也可以使用界面按钮）
curl -X POST http://localhost:3737/api/demo/install \
  -H 'Content-Type: application/json' \
  -d '{}'

# 查看作品上下文：将 1 替换为实际存在的作品 ID
curl 'http://localhost:3737/api/novel/context?work_id=1'
```

以上多行 `curl` 示例使用 Bash 格式；Windows PowerShell 可使用 `curl.exe` 并写成单行命令。写入接口有本地来源限制，**不要直接把该服务暴露到公网**。

## 🏗 项目架构

```text
浏览器界面 (public/)
        |
        v
本地 HTTP 服务 (server.js) <----> SQLite (db.js, data/novel.db)
        |
        +--> 故事状态：人物 / 时间线 / 事件 / 伏笔 / 剧情线 / 人物弧
        |
        +--> 上下文装配：18 层（14 层基础 + 4 层按作品开关）
                     |
                     v
                可选 AI 服务
                     |
                     v
                草稿 / 审稿 / 提案
                     |
                     v
                作者确认与修订
```

| 位置 | 作用 |
| --- | --- |
| `public/` | 原生浏览器界面，无需前端构建。 |
| `server.js`、`db.js` | 本地服务器、API、数据库及迁移。 |
| `ai/context/` | 上下文分层、预算、装配和完整性信息。 |
| `ai/story-state/` | 人物、时间线、事件、时态状态及状态迁移。 |
| `ai/continuity-guard.mjs` | 章节成文后的确定性连续性检查。 |
| `harness-plugins/novel-writing/` | 可选的小说创作插件。 |
| `scripts/`、`tests/` | 离线测试与隔离验证。 |

深入阅读：[AI 内核](docs/ai-core.md) · [上下文契约](docs/context-contract.md) · [宿主契约](docs/host-contract.md) · [技术文档索引](docs/README.md)。

## ⚙️ 配置说明

大部分写作和 AI 配置都可以在界面中完成。以下环境变量主要面向开发者与本地多实例使用：

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `PORT` | `3737` | 本地服务端口。 |
| `NOVELSTUDIO_DATA_DIR` | `./data` | 本地作品数据目录。 |
| `NOVELSTUDIO_DSH_REPO` | 自动检测 | 本地 DeepSeek Harness 代码路径。 |
| `NOVELSTUDIO_OV_DISABLED` | 未设置 | 设为 `1` 时禁用可选 OpenViking 集成。 |
| `NOVELSTUDIO_TRACE_KEEP` | `20` | 保留的运行追踪会话数量。 |

```bash
# macOS / Linux：修改端口与数据目录
PORT=3738 NOVELSTUDIO_DATA_DIR=/tmp/novel-studio-data npm start
```

```powershell
# Windows PowerShell
$env:PORT=3738
$env:NOVELSTUDIO_DATA_DIR="D:\novel-studio-data"
npm start
```

## 🔒 隐私、数据与备份

- **默认只监听 `127.0.0.1`**，作品数据库默认保存在 **`data/novel.db`**。
- `data/` 中可能有**私人稿件、日志和 API 密钥**。虽然目录已被 Git 忽略，仍不要主动提交、分享或打包公开。
- **手动写作可以离线完成。** 但当你主动调用远程 AI 接口时，相关请求内容以及认证信息会发送给所配置的模型服务商。涉及未公开稿件时，请先了解服务商的数据处理政策。
- **正确备份方式：先关闭服务，再复制整个 `data/` 文件夹。** SQLite 使用 WAL 模式，只复制 `novel.db` 可能漏掉最新写入。
- 当前不提供内置多人在线协作或自动云同步。

如发现安全漏洞，请阅读 [安全政策](SECURITY.md)，不要直接在公开 Issue 中披露敏感细节。

## 🧪 验证与项目状态

项目的基础自动化检查旨在**不调用付费 AI 模型**的情况下运行。完整验证工具链需要 Node.js 22.15.0+（推荐 Node.js 24）：

```bash
# 运行仓库配置的离线测试
npm test

# 其他工程检查
node .p1-baseline/verify-phase-map.mjs
node .p1-baseline/check-utf8.mjs

# 使用隔离的临时实例检查 HTTP API
node scripts/ci-isolated-run.mjs --port 3738 -- node api-test-suite.mjs
```

查看：[GitHub Actions](https://github.com/bbaz123/novel-studio/actions/workflows/ci.yml) · [验证状态](docs/nsdsh/STATUS.md) · [平台支持矩阵](docs/nsdsh/support-matrix.md)。请以当前 CI 结果为准，不要把历史通过次数当成永久保证。

本项目仍在**实验版持续迭代**阶段。不同系统、可选运行时和模型质量场景可能存在尚未覆盖的情况；自动检查不能代替作者或编辑的文学判断。

## 📚 文档

- [文档索引](docs/README.md) —— 当前全部文档，按主题分组。
- [新手入门](docs/新手入门.md) —— 安装、启动、写出第一章、出错排查。
- [AI 内核](docs/ai-core.md) —— 内核结构与一次成文请求的数据流。
- [上下文契约](docs/context-contract.md) —— 不变量 I1–I7、层规格、预算。
- [宿主契约](docs/host-contract.md) —— 宿主 / 插件 / 服务端边界。
- [一键成书 · AI 模式](docs/one-click-book/ai-mode.md) —— 向导、逐章流水线、费用账本、导出闸门。
- [更新日志](docs/CHANGELOG.md) —— 版本与改造轮记录。

各轮历史报告与作者任务书**不再随仓库分发**；需要追溯时用 `git log`。

## 🗺 后续方向

以下为当前关注方向，**不代表已承诺的发布日期或完成状态**：

- 更便捷的 macOS / Linux 一键启动。
- 在保证默认本地安全的前提下，探索可选局域网访问（默认不暴露公网）。
- 持续改进人物状态、一致性检查、审稿修订和可选 AI 运行性能。
- 更完整的导入/导出互操作（Markdown/TXT/DOCX/EPUB 已可通过一键成书导出；PDF 依赖本机 Edge 渲染）。

具体进展请关注 [待决事项](docs/pending-decisions.md) 与 [更新日志](docs/CHANGELOG.md)。

## 🤝 参与贡献

**欢迎提交问题、改善文档、贡献代码，或分享真实写作体验。**

- **发现可复现的 Bug？** [提交 Issue](https://github.com/bbaz123/novel-studio/issues/new/choose)，附上操作系统、Node 版本、复现步骤和必要的错误信息。
- **有使用问题或新功能想法？** 在 [Discussions](https://github.com/bbaz123/novel-studio/discussions) 交流。
- **准备提交 PR？** 请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。核心应用遵守零 npm 运行依赖和 ESM 等约束，较大的改动建议先讨论方向。
- **发现安全问题？** 请按 [SECURITY.md](SECURITY.md) 的方式私密报告。

如果这个项目帮助你更好地管理长篇创作，欢迎给仓库一个 **Star ⭐**。

## 📄 开源协议与致谢

Novel Studio 以 **[MIT License](LICENSE)** 开源。仓库中打包的部分第三方材料可能适用不同许可证，请阅读 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

可选的 AI 创作集成使用 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)；更多设计背景与依赖说明见应用内「借鉴与致谢」及 [技术文档](docs/README.md)。

---

**故事可以天马行空，已经写下的事实值得认真管理。**
