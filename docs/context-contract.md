# 上下文契约（P1 冻结 · P5 校正引用）

> **状态**：冻结于 2026-09-15（P1）。这是**现状的事实描述 + 目标不变量**，不是设计愿望。
> **用途**：P2 重建装配器时，本文件是验收基准；任何偏离都必须显式记录，不得静默。
> **机读规格**：`ai/context/layers.mjs`（活的那份）+ `.p1-baseline/context-floor.mjs`（P1 冻结快照，可自动核算下限）。
>
> 为什么需要这份文档：2026-09-13 那轮上下文优化，改动很小却仍需两轮重审才发现 5 个失误——
> 根因是「上下文」当时没有可比对的契约：既无法证明没丢内容，也无法证明改前改后等价。
>
> ⚠️ **引用约定（P5 自审时校正）**：P2–P5 把预算、层规格、收敛循环从 `server.js` 搬进了
> `ai/context/`，本文原来那一批 `server.js:行号` 引用**全部失效**。现在改为：
> **能引用模块/符号就引用符号**（不随重构漂移），只有确实需要定位时才给行号，
> 且行号一律标注为「当时的快照」。要找当前行号请用符号名搜，不要信旧行号。

---

## 一、四条装配路径

「上下文」在本项目里不是一个函数，而是四条互不相同的路径。它们取的数据源、渲染方式、
是否有预算**全都不一样**——这是当前最大的结构性风险。

### P1 · `/api/novel/context`（创作内核，有预算）

- **入口**：`server.js` 的 `novel/context` 路由 → `buildNovelContext(workId, chapterId, mode)`（`server.js:1659`）
- **模式**：`full` / `continuation` / `fragment` / `settings`
- **输出**：结构化字段 + `assembled`（拼好的分层文本）+ `context_manifest` / `context_overflow` / `context_stats`（P2 新增）
- **消费者**：前端上下文预览页签；dsh 侧 `novel_context` 工具
- **预算**：14 层分层 cap + 总预算收敛（**实现在 `ai/context/`**，见 §三）

### P2 · `mode=settings`（设定类生成，轻量装配）

- **入口**：前端 `genWorkContextBlock`（`public/app.js`）→ P1 端点 `mode=settings`
- **差异**：跳过「当前场景 / 本章蓝图 / 前文衔接」三层——由层规格的 `skipInSettings` 声明
  （`ai/context/layers.mjs`），层数 14 → 11
- **注意**：源码注释曾称「三层合计最多省 ~6,700 字」——那是**三层 cap 之和**，
  不是实际节省；实际节省取决于这三层当时的真实长度（可能远小于上限）。

### P3 · `/api/ai_context`（主成文路径）

- **入口**：`server.js` 的 `ai_context` 路由 → `buildAIContext(chapterId)`（`server.js:1226`）
  → 前端 `state.aiContext` → `aiContextBlock()`（`public/app.js:4854`）
- **输出**（P2 起）：`buildAIContext` 的结构化字段**仍返回**（界面预览面板在用），
  但**提示词使用的那段文本改由服务端装配器产出**（响应里的 `assembled`）——
  即 P3 与 P1 共用同一段文本、同一份预算。
- **消费者（12 处提示词）**：成文 / 蓝图 / 质检 / 修复 / 润色 / 扩写 / 审稿 / 修稿 / 批量的提示词。
  找当前调用点请用 `grep -n 'aiContextBlock()' public/app.js`，**不要用行号列表**（会漂移）。
- **改造前的风险**（已消除，留档）：`aiContextBlock` 的前端拼装没有任何预算，
  压力数据下同一章会喂进约 **7.4 万字**，而受预算约束的路径只有 2.4 万字。

### P4 · 工作台流水线（0 层）

- **入口**：`public/app.js` 的 `PIPELINE_STAGES` / 流水线执行处
- **特征**：不使用分层上下文，只把前阶段产出拼进提示词

---

## 二、分层规格

> **P5 校正**：层规格现在有**唯一来源** `ai/context/layers.mjs` 的 `LAYERS`；
> 下表是它的人类可读版本。P2 已实测两者一致（抽取前后装配结果 55/55 逐字节相同）。
> 原来的 `server.js:1757-1773` 引用已失效——那份内联层数组**已被删除**。

| # | 层 | cap | 类型 | 数据来源 |
|---|---|---|---|---|
| 1 | 作品 | 900 | 不收缩 | `works.title/description` + 目标字数/总章数/结构/视角 |
| 2 | 卷/剧情线/章节进度（大纲） | 2800 | **弹性** | `volumes` + `plotlines` + `chapters(title/summary)`；>70 章时只列前 30 + 最近 40 |
| 3 | 长期记忆（已发生的故事摘要） | 2200 | 不收缩 | `story_memories`（版本化，可回滚） |
| 4 | 相关记忆检索（语义召回） | 1400 | 条件层 | OpenViking `find`（top-8 / 阈值 0.3 / 每段截 300 字） |
| 5 | 最近事件（事件账本） | 1800 | 不收缩 | `story_events` 近 30 条 × 每条 200 字 |
| 6 | 未闭合伏笔（写作时必须照顾） | 1200 | 不收缩 | `story_events` `kind=foreshadow` 未回收 ≤20 × 160 字 |
| 7 | 当前场景 | 1200 | 条件层 | `chapters`（position/title/summary/author_note） |
| 8 | 本章蓝图（写作必须遵守） | 1500 | 条件层 | `chapters.blueprint_json`（5 字段各截 600 字） |
| 9 | 前文衔接 | 1600 / **4000**(continuation) | **弹性** | `chapters.content` 尾部 |
| 10 | 出场角色卡 | ∞（实体上限 4000） | 不收缩 | `characters`（评分制选 ≤16）+ `buildCharacterCards` 5 级降级 |
| 11 | 人物关系 | 800 | 条件层 | `character_relations`（仅出场角色之间） |
| 12 | 激活的世界观设定（优先级排列） | 3000 | **弹性** | `world_entries`（pinned / 关键词命中 ≤30 × 每条 600 字） |
| 13 | 相关设定词条（写作约束） | 800 | 条件层 | `terms`（标题/标签/正文关键词命中 + 最近更新优先，≤12 × 每条 300 字） |
| 14 | 写作风格红线 | 4000 | 不收缩 | `writing_redlines` + `style_positive` |

**门控层（默认不存在，不计入可执行下限）**：下面 4 层由作品开关或作者显式打开；关闭时该层**根本不存在**（也不进 `excluded`、不计入下限），因此上表 1–14 的编号与预算核算不受影响：

| 门控层 | 位置 | cap / floor | 打开条件 | 数据来源 |
|---|---|---|---|---|
| 参考资料（非本书事实） `library` | `recall` 之后 | 1200 / **600** | 作品开关 `library_enabled:<workId>`（缺省即关闭） | OpenViking 共享资料根 `novel-studio-library`；条目 canon 记 `reference`，**永不 canon** |
| 故事状态（正典/时间线/契约/知识边界） `story_state` | `terms` 之后 | 2400 / **800** | 作品开关（确定性故事状态，既有作品默认 `0`） | `story_facts` / `story_timeline_entries` / `character_knowledge` / `chapter_contracts` 等 |
| 编辑规则（保护规则 / 档位 / 能力 / 题材档） `edit_rules` | `story_state` 之后 | 2400 / **800** | 作者在「创作上下文 → 编辑规则」里显式打开 | `ai/editing/rules.mjs`（`EDITING_RULE_VERSION` + `ruleHash`） |
| 作者意图与文风证据 `author_intent` / 样文统计 | `edit_rules` 之后 | 2400 / **800** | 作品里有作者意图，或启用过样文时 | `author_intents` / `author_samples` / `style_profiles`（`ai/style/`）；样文只作证据，不进事实 |

> **门控层的类型（2026-12-06 M1 校正）**：4 层都是 `kind:'flex'`——打开后可以被总预算收缩
> （不然开满时 `computeFloor` 会把 4 层 cap 全算成 fixedBody，下限 29,875 远超 26,000），
> `floor` 是保底、收敛循环不得压穿它。`FLEX_ORDER` 把它们排在核心层（`story_tail`/`outline`/`world`）
> **之前**：预算不够时先压可选层，核心层最后才动。未打开时 `assembled`/`manifest` 逐字节不变。

> **门控层的验收口径**：关闭时 `assembled` / `manifest` 与接入前**逐字节一致**——`library` 有 `.p1-baseline/verify-library-identity.mjs` 的 4/4 对照；故事状态与编辑规则由 `verify-all` 的装配回归 + `capture-baseline` / `compare-baseline` 逐字节对照覆盖（见 `docs/phase-map.md` 对应阶段）。

**弹性层顺序**：`ai/context/layers.mjs` 的 `FLEX_ORDER` —— 门控层 `library`、`story_state`、
`edit_rules`、`author_intent` 在前，核心层 `story_tail`、`outline`、`world` 在后
（即「先压可选层，前文衔接/大纲/世界观最后压」）。门控层未启用时收缩循环按 id 跳过；
`manifest` 的 `trimPriority` 只在**本次实际出现**的弹性层之间排名，因此未开门控的作品里
`story_tail` 仍是 1。

**角色卡的隐藏边界**：层 cap 声明为 `Infinity`（层渲染不做二次截断），真实边界在
`buildCharacterCards(chars, 4000)`（`server.js:1169`）：5 级字段降级
（背景 500→300→150→80→0；对话示例/系统提示/外貌 400→200→100→0；标签 200→100→0），
**每张卡的 name/identity/personality/status 永不丢弃**；仍超限时按 `max(160, cap/卡数)` 逐卡截断，
并追加 ≈28 字提示语。

---

## 三、预算与可执行下限

> **P5 校正**：下列常量与算法现在都在 `ai/context/`，不在 `server.js`。

- **总预算**：`layers.mjs` 的 `TOTAL_BUDGET` —— `full/continuation/fragment` = 26,000；`settings` = 22,000（**上限**）。
  实际传入由 `assembler.mjs` 的 `totalBudgetOf(mode, enabledGated)` 决定：未推进任何门控层时 settings 回落 **19,000**
  （22,000 − 门控层 floor 合计 3,000），有任一门控层在场才用 22,000（M1b，2026-12-06）。
- **收缩档位**：`layers.mjs` 的 `FLEX_CAPS = [2400, 1600, 800, 400]`；声明了 `floor` 的弹性层不会被压穿 floor
- **收敛算法**：`assembler.mjs` 的 `assemble()` —— 按 `FLEX_ORDER` **顺序**逐个压到能压的最小档，
  超限才轮到下一层；压到下限仍超预算时产出 `context_overflow`（P2 新增，不再静默）
- **可执行下限自动核算**：`layers.mjs` 的 `computeFloor(mode, opts)`
  - `computeFloor(mode)`：未开门控（默认，与旧值逐值一致）
  - `computeFloor(mode, {enabledGated: ['story_state']})`：按**实际启用**的门控层核算
  - `computeFloor(mode, {includeGated: true})`：全部 4 个门控层都打开

**自动核算结果**：

| 模式 | 口径 | 总预算 | 不收缩层 | 弹性层下限 | 标题+分隔 | 截断提示 | **可执行下限** | 预算可达 |
|---|---|---|---|---|---|---|---|---|
| full / continuation / fragment | 未开门控 | 26,000 | 19,800 | 1,200 | 196 | 168 | **21,364** | ✅ |
| settings | 未开门控 | 19,000（运行时回落） | 17,100 | 800 | 161 | 112 | **18,173** | ✅ |
| full | 开满 4 门控 | 26,000 | 19,800 | 4,200 | 307 | 392 | **24,699** | ✅ |
| settings | 开满 4 门控 | 22,000 | 17,100 | 3,800 | 272 | 336 | **21,508** | ✅ |

> **数字口径**：上表是**活规格** `ai/context/layers.mjs` 的 `computeFloor()` 输出。
> P1 冻结快照 `.p1-baseline/context-floor.mjs` 给的是 **20,523 / 17,340**——
> 差 24 / 16 字，因为那份快照产生于「截断提示语还不带查回工具名」的时候（每条提示语少算一个工具名的长度）。
> 两者都不越预算，但**引用下限时请用活规格的数**。
>
> **2026-12-06 校正（M1 上下文预算账）**：4 个门控层从 `kind:'cond'` 改为 `kind:'flex'`
> （floor 600/800/800/800）。改前 `computeFloor('full', {includeGated:true})` = **29,875**，
> 因为门控层的 cap 被当成 fixedBody 全量计入——预算常量因此不可达。改后开满门控：
> full = **24,699** ≤ 26,000；settings = **21,508**。settings 档下限已越过旧常量 19,000，
> 按本文 §三 的规则（先算下限再定值、不压质量层迁就过期常量）抬到 **22,000**
> （= 21,508 + 492 余量）。未开门控时下限仍为 **21,364 / 18,173**，逐值不变。
> **M1b 回落**：`TOTAL_BUDGET.settings` 只是上限；`totalBudgetOf()` 对「零门控层」的作品传 **19,000**，
> 只有推进了任一 gated 层才传 22,000——否则所有作品都会替不存在的四层空出 3,000 字额度。
>
> **2026-09-22 校正**：V 轮新增 `terms` 层（相关设定词条，cap 800）后，settings 档下限
> 从 17,356 涨到 **18,173**，**越过了当时的预算常量 18,000**——「预算可达」从此为假，
> 而单元测试与本文档对账会同时报红。处置是抬预算（18,000 → **19,000** = 现行下限 + 827 余量），
> 而不是压小某个质量层去迁就旧常量（那等于拿形式达标换真实质量损失）。
> 这条校正与新增层的顺序值得记住：**加层的同一轮就要重算下限**，否则常量会在下一轮静默过期。
>
> 顺带一个被单元测试抓到的教训：P5 给提示语加上工具名后，我一度把样本工具名**写死**为
> `novel_memory_read`(17)，而 `novel_style_contract`(20) 更长——于是红线层的真实渲染
> **超出了我核算的上界**。现在样本从 `RETRIEVAL` 派生，新增工具会自动跟上。

**满配（所有层顶到 cap，含层标题 / 分隔 / 截断提示）≈ 27,564 字** > 26,000 → 收敛循环会被触发，即：
**总预算不是「能不能装下」的常量，而是「压缩到什么程度」的开关。**

> 「可执行下限」的定义：所有不参与收缩层的 cap 之和 + 收缩层的最小 cap + 格式开销。
> 规则来自历史失误 1——曾把 settings 总预算设成 12,000，而下限约 13,100，收敛永远压不到，
> 常量误导。**凡设预算常量，先算下限。**

---

## 四、契约不变量（P2 必须逐条满足）

| 编号 | 不变量 | 现状 | 证据 |
|---|---|---|---|
| **I1** | 装配结果 ≤ 总预算；压不动时必须**显式标记溢出**，不得静默超限 | ❌ **违反** | 收敛循环（现 `assembler.mjs` 的 `assemble()`）结束时无最终断言 |
| **I2** | 每层渲染长度 ≤ 该层 cap（cap 是硬上界） | ❌ **违反** | `layers.mjs` 的 `truncationNotice` 追加在 cap **之外**；被截断的层可超 cap ~40-60 字 |
| **I3** | 零损失层永不参与收缩 | ✅ 成立 | `FLEX_ORDER` 只含**可收缩层**（3 个核心 flex 层 + 4 个门控 flex 层）；红线/伏笔/角色卡/长期记忆/最近事件/作品均不在内 |
| **I4** | **凡被裁剪的内容，模型必须能查回原文** | ❌ **违反** | 长期记忆超出 2200 字的尾部无检索路径（`search` 只覆盖 terms/chapters/characters/plotlines）；事件账本无对应工具；未激活世界词条连标题都不给；角色卡降级丢弃的字段 `novel_lookup` 取不到 |
| **I5** | 同一份数据在不同路径上的渲染一致，或差异被显式记录 | ❌ **违反** | 角色卡：P1 走 `buildCharacterCards`（5 级降级 + 4000 上限），P3 走 `aiContextBlock`（background/性格/对话示例/系统提示**全文无上限**） |
| **I6** | 所有调用 AI 的路径都走受预算约束的装配器 | ❌ **违反** | P3 的 `aiContextBlock` 零预算，覆盖 12 处提示词 |
| **I7** | 装配结果可被记录与复现（供基线与回归） | ⚠️ 部分 | P1 返回 `assembled`；P3 只活在前端内存 `state.aiContext` |

（上表是 **P1 冻结时的状态快照**——各项的当前处置见后面的「P2/P3/P5 处置状态」。）

**I4 是「零损失」承诺的机器可判定形式**——它把一句口头承诺变成一条可执行断言。
P3（检索覆盖面扩展）的目标就是让 I4 全绿：**做不到查回的层，就不允许裁剪。**

---

## 五、当前已证实的偏离清单（P1 冻结时的快照）

> ⚠️ 本节描述的是 **P1 当时的现状**，多数已被后续阶段处置（见下节状态表）。
> 保留原文是为了留下「改之前长什么样」的证据。

1. **截断提示语溢出 cap**（I2）——提示语拼在 `body.slice(0, cap)` 之后（现 `layers.mjs`）。
2. **收敛循环无兜底断言**（I1）——弹性层全压到 400 仍超限时静默返回。
3. **主成文路径零预算**（I6）——`aiContextBlock` 对角色卡长字段、世界观 `w.content`、长期记忆全文均不截断。
4. **角色卡双渲染分叉**（I5）——两条路径对同一份角色数据给出不同长度、不同字段集的内容。
5. **长期记忆尾部不可查回**（I4）——超出 2200 字的部分既进不了上下文，也检索不到；
   且 `mergeMemoryDraft`（`server.js:1897`）是**纯文本拼接、无长度上限**，
   长期记忆会随章节线性膨胀，膨胀后又被 2200 字截断，形成「越写越丢」。
   （**P5 更正**：该函数把新进展放在**最前**——`${delta}\n\n【此前进度】${base}`——
   所以头截断保留的正是最新进度，不是最古老的。原文的「越写越丢」只对**中段**成立。）
6. **条件层整层消失**（I4 相关）——语义召回 `status !== 'ok'` 时整层不存在
   （`buildNovelContext` 里的 `recallLayer` 构造），模型与作者都无从得知「本该有一层召回但没来」。
7. **恒空占位符**——`mode=full` 且未传 `chapter_id` 时，「当前场景」渲染为
   「（未指定具体章节）」、蓝图层渲染为默认提示、前文衔接渲染为「（无）」
   （`buildNovelContext` 里各层的 fallback 文案）。dsh 交互会话若缺 `NOVELSTUDIO_CHAPTER_ID` 即落此坑。
8. **语义召回层对部分作品完全失效**（I4/I6）——真实作品 work#2 的召回命中为 0：
   OpenViking `find` 的前 5 条原始命中**全部是记忆库自己的元数据文件**
   （`world/.abstract.md`、`chapters/.overview.md`、`settings/.overview.md`、`.overview.md`、
   `characters/.overview.md`），被 `isRecallNoise`（`openviking-sync.js:486-492`）正确丢弃，
   真正的内容文件从未排进前 8。该层 1400 字预算对该作品是永久空转。
9. **上下文缓存无时间维度**（I7）——`CONTEXT_CACHE` / `cacheGetContext`（`server.js`）只按写操作递增的
   `CONTEXT_DATA_VERSION` 失效。实证：压力作品建索引期间产生的 `no-hits` 被整份缓存，
   同一请求在**重启实例前后**分别得到 23,275 / 24,738（召回层从无到有）。

### P2 处置状态（2026-09-15）

| 偏离 | 状态 | 说明 |
|---|---|---|
| 1 截断提示语溢出 cap | **口径澄清** | `cap` 明确为**正文上限**；层真实占用 = 标题+cap+提示语，由 `verify-invariants.mjs` 断言。正文未减少（不是靠砍内容修的） |
| 2 收敛循环无兜底断言 | **已修** | 装配器在压到下限仍超限时产出 `context_overflow`（防御性；当前数据下不可达，**未被真实用例触发过**） |
| 3 主成文路径零预算 | **已修** | `/api/ai_context` 改由同一装配器产出文本；压力章 #227 从 91,560 字收敛到 24,738 字（−73%） |
| 4 角色卡双渲染分叉 | **已修** | 提示词文本统一走服务端装配器；前端旧拼装降级为兜底 |
| 5 长期记忆尾部不可查回 | **已修（P3）** | 新增 `novel_memory_read`；实测端点返回 9,000 字（层里只带 2,200） |
| 6 条件层整层消失 | **待处理** | 召回不可用时整层不存在，模型与作者都无从得知——应改为「显式声明本层不可用」 |
| 7 恒空占位符 | 未处理 | 与 P2/P3 目标无关，留待后续 |
| 8 召回对部分作品失效 | **根因已查明，待你决策** | 不是过滤问题：记忆库目录**只剩骨架**（`.overview.md` 头部标注 `trigger: content_delete`、`total_entries: 0`），而 `ov_indexed_at` 仍声称已索引。138 个作品目录中 **79 个（57%）**如此。详见 `docs/p3-retrieval-verification.md` §4.1 |
| 9 上下文缓存无时间维度 | **已修（P2）** | 加 120s TTL（可用 `NOVELSTUDIO_CONTEXT_CACHE_TTL_MS` 覆盖）；已用 1ms/600000ms 对照实验验证 |

**I4（凡裁剪必可查回）**：P3 已为全部 14 层声明查回路径，并用
`.p1-baseline/verify-retrieval.mjs` **端到端实测**（不看声明、实际调端点）——
9 个被裁层全部可取回，`recall` 为 intrinsic（本层自身就是检索结果）。

> **2026-09-15 晚补正（I4 的静态面）**：本段原先写「新增会被裁剪的层时必须同时声明路径，
> 否则验证器会报缺口」——这句话**当时并不成立**：`verify-retrieval.mjs` 是**数据相关**的，
> 它只检查"当前数据里实际被裁的那几层"；新增一个还没被裁到的层、或把工具改个名，它都不会报。
> 那条保证当时只是**声明**。现补上静态保证 `.p1-baseline/verify-retrieval-map.mjs`
>（不碰网络与数据库）：**A** 每层都必须有 `RETRIEVAL` 声明；**B** 可截断层必须有查回工具
> 或显式 `intrinsic` 理由；**C** 声明的工具名必须真的存在于插件清单 `plugin.json`；
> **D** 不得有指向已删除层的陈旧声明。四条判据各有阴性对照
>（改工具名 → C 报；去掉 intrinsic → B 报；删声明 → A 报；加陈旧项 → D 报）。

> **2026-09-15 晚补正（F8）**：`entityCap` 此前在 `server.js` 里被抄了**两份**——
> 调用处 `buildCharacterCards(sceneCharacters, 4000)` 与函数默认值 `cap = 4000`，
> 与规格里的 `entityCap: 4000` 共三份。规格里只留了一句"改动时要同步"的注释，**没有检查**；
> 一旦改了规格忘了调用处，`budgetCapOf`（用 `entityCap` 核算预算）就与实际渲染脱节，I2 对该层的上界成了空话。
> 现已**收成单点**：`layers.mjs` 导出 `entityCapOfId()` / `capOfId()`，`server.js` 一律经它们取值，
> `buildCharacterCards` 不再自带默认值（缺失上限直接抛错），前文衔接的取文长度也从规格取。
> 由 `.p1-baseline/verify-layer-constants.mjs` 定点拦住"再抄一份"的写法
>（四条判据各有阴性对照）。**改动是惰性的**：压力 50/50、真实 20/20 逐字节一致。

**P5 补充**：截断提示语现在**由 `RETRIEVAL` 派生**，写明该层真实可用的查回工具。
此前提示语写死「可用 `novel_lookup` 查证」，而它查不到长期记忆与事件账本——
等于让模型去查一个查不到的地方。没有路径的层如实说明，不编一个查不到的工具名。

**P5 埋点**：新增 `ai_eval_events` 表与 `/api/ai/eval` 端点，记录
生成 / 采纳 / 丢弃、送进模型的上下文字数、产出规模与耗时。
契约的结构化不变量回答不了「上下文质量有没有变好」，这是唯一能回答它的东西。
详见 `docs/p5-memory-eval-verification.md`。

装配器与验收工具的实测结果见 `docs/p2-assembler-verification.md`。

### 规模依赖：以上偏离在真实数据下**全部不可见**

真实库（2 部作品、7 章）的装配结果只有 5,196–9,210 字，**没有一层被截断，收敛循环从未触发**。
上述 1/2/5/8 四项都是在**压力数据**（`主作品 120 章 / 50 角色 / 18.4 万字`）上才暴露的。

> **结论**：凡与规模、预算、收敛相关的断言，一律在压力数据上跑（`.p1-baseline/stress-data/`）。
> 这是历史失误 2「规模断言用小数据侥幸通过」的直接落实。

### 实测数值（以压力作品 w16/c227 的 full 模式为例）

| 层 | cap | 实测 | 超出 |
|---|---|---|---|
| 卷/剧情线/章节进度（大纲） | 2800 | 2866 | +66 |
| 长期记忆 | 2200 | 2265 | +65 |
| 相关记忆检索（语义召回） | 1400 | 1463 | +63 |
| 最近事件 | 1800 | 1861 | +61 |
| 未闭合伏笔 | 1200 | 1265 | +65 |
| 本章蓝图 | 1500 | 1563 | +63 |
| 人物关系 | 800 | 855 | +55 |
| 激活的世界观设定 | 3000 | 3067 | +67 |
| 写作风格红线 | 4000 | 4055 | +55 |

超出量与该层「已按预算截断」提示语的长度一致——即偏离 1 的量化确认。

---

## 六、复现

> **活规格 vs 冻结快照**：层规格与预算的**活的那份**在 `ai/context/layers.mjs`
> （`LAYERS` / `TOTAL_BUDGET` / `FLEX_ORDER` / `FLEX_CAPS` / `computeFloor()`）；
> `.p1-baseline/context-floor.mjs` 是 P1 冻结的**抄本**，用于「改前改后是否一致」的对照。
> 改规格改前者，别改后者。

```powershell
# 可执行下限核算（零依赖、无需服务）
node .p1-baseline/context-floor.mjs
node .p1-baseline/context-floor.mjs --json     # 机读

# 真实数据与压力数据基线（隔离实例，不触碰主库与真实库）
#   端口 3738 -> .p1-baseline/data/          （真实库副本）
#   端口 3739 -> .p1-baseline/stress-data/   （副本 + 压力作品）
node .p1-baseline/capture-baseline.mjs --base http://127.0.0.1:3738 --db .p1-baseline/data/novel.db
node .p1-baseline/capture-baseline.mjs --base http://127.0.0.1:3739 --db .p1-baseline/stress-data/novel.db --out .p1-baseline/baselines-stress

# 基线剖面与 P1 发现全文
#   .p1-baseline/README.md
#   .p1-baseline/baselines/summary.json（真实） / baselines-stress/summary.json（压力）
```

---

## 七、P2 的验收口径（承上）

P2 重建装配器后，必须能用**同一份输入**产出与本次基线**可对比**的结果，并逐条满足 I1–I7：

- I1/I2 用不变量断言（免费、可回归）
- I3 用「零损失层集合」断言（集合相等）
- I4 用「裁剪清单 → 查回」端到端断言（每条被裁内容必须能被工具取回）
- I5/I6 用单一装配器消除分叉（结构性成立，非断言）
- I7 由装配器返回可落盘的 `manifest`

---

## 八、身份 · 完整性 · 溯源（2026-09-24 主体 V2 增补）

> 这一节加在**既有契约之上**，不改任何一条已有不变量，也不改装配结果。
> 它回答三个此前只能靠翻日志回答的问题：**这一份上下文是哪一次调用发的**、
> **清单描述的东西和真正发出去的文字是不是同一份**、**每一段字是从哪来的**。

### 8.1 两个身份，别混用

| 字段 | 含义 | 什么时候变 |
|---|---|---|
| `context_id` | **内容**的稳定哈希（`sha256(文字)` 前 12 位十六进制） | 只要有一个字不同就变；同一份上下文永远同一个 id（可复现、可对照、可回归） |
| `context_request_id` | **这一次请求**的身份（由调用方给的 `requestId`，缺省为空串） | 每次调用不同；用来回答"界面上这份上下文是哪一次发出去的" |

两者都由装配器产出（`ai/context/assembler.mjs` 的 `assemble()` 返回值），
并由两条端点随响应下发：`/api/novel/context` 与 `/api/ai_context` 都会带
`context_id` / `context_request_id` / `context_integrity` / `context_envelope`。

### 8.2 完整性判定：清单必须与真正发出的文字一致（PASS / WARNING / FAIL）

判据在 `ai/context/integrity.mjs`（纯函数、零依赖，可离线断言）。**同一份清单 + 同一段文字**
每次得到同样的结论；它不是"抽查"，而是**逐条重算**：

| 判据 | 检查什么 | 不合格的等级 |
|---|---|---|
| C1 | 清单里各层的渲染长度之和（含层间分隔符）= 真正发出去的文字长度 | FAIL |
| C2 | 每层都没超过自己的 `cap`（`entity` 层 cap 为 ∞，跳过） | FAIL |
| C3 | 零损失层（`kind=fixed`）**没有被总预算收敛压过** | FAIL |
| C4 | 总长与预算的关系：超了但**已显式标记**（`context_overflow`）记 WARNING；超了且**没有标记**记 FAIL | FAIL / WARNING |
| C5 | 凡被截断/丢字，必须有查回路径（工具名，或该层本身就是检索结果） | WARNING |
| C6 | 文字的内容哈希 = 清单里的 `contextId`（钉住"装配后被改写"） | FAIL |
| C7 | 每一层都能回答"这段字从哪来"（有 `source` 溯源声明） | WARNING |
| C8 | 不许有**静默裁剪**：丢了字就必须标成截断 | FAIL |

WARNING **不是通过**：它表示"现状可以接受，但这是**已知缺口**"，必须一直看得见
（例如某个被裁的层暂时没有查回工具）。理由与 I4 同源——把缺口标出来，好过假装完整。

**FAIL 为什么不拦截生成**：「拦截」是改变真实用户可观察的行为（这一章会写不出来）。
按"最小行为变更"的纪律，FAIL 的做法是**响亮记录**：写 `error` 级日志
（`layer=ai, kind=context_integrity`，含 `context_id` 与逐条明细）、随响应下发、
并由验收工具断言。是否升级为硬拦截属产品决策，不在本轮范围内自行决定。

### 8.3 溯源（每一层都能被追问）

`ai/context/layers.mjs` 的 `PROVENANCE` 给每一层声明六件事（静态的那一半，与数据无关）：

- `source`：这层的话**取自哪张表/哪个数据源**（如 `story_memories`、`volumes + plotlines + chapters`）；
- `temporal_scope`：时间视角（`past` / `present` / `future` / `plan` / `work` / `any`）；
- `knowledge_scope`：谁知道（`author` / `mixed` / `derived` / …）；
- `selection`：怎么选的（`direct` 直取 / `retrieval` 检索 / `recent` 取最近 N 条）；
- `reason`：**为什么需要它**（没有它模型会犯什么错）；
- `known_gap`：**已知的缺口**（如超长作品的章纲只列前 30 + 最近 40，中间靠 `novel_lookup` 查回）。

动态的那一半（这一次到底用了哪几条 id、检索命中的分数分布）由 `server.js` 的取数处提供，
随清单逐层落进 `sourceIds` / `scores`。**两半都不手写进清单**，避免清单与实际取数漂移。
裁剪优先级 `trimPriorityOf()` 也是**从 `FLEX_ORDER` 派生**的（零损失层 = `never`，弹性层 = 位置序，
条件/实体层 = `null` 不参与收敛），不另设一张会腐烂的优先级表。

### 8.4 本次装配的"信封"（谁被选中、谁被裁、谁压根没来）

`context_envelope` 是给审计与界面看的**单一信封**，字段与含义：

| 字段 | 含义 |
|---|---|
| `requestId` / `contextId` / `workId` / `chapterId` / `mode` / `budget` | 身份与预算 |
| `length` | 真正发出去的文字长度（字符） |
| `estimatedTokens` + `tokenEstimateNote` | **规模估算**（CJK 感知的近似值）。⚠️ **不参与任何预算/裁剪决策**，只用于横向比较与趋势观察 |
| `selected` | 本次进了上下文的层 id（顺序 = 实际拼装顺序） |
| `trimmed` | 被裁过的层：`dropped`（丢了多少字）/ `emitted` / `bodyLength` / 查回工具 |
| `excluded` | **声明了却没进这次装配**的层，以及原因（settings 模式按规格跳过 / 本次没有数据） |

`estimatedTokens` 的纪律值得单独写一句：它是**附加信息**，不是预算单位。
把预算从"字符"改成"token 估算"会改变每一层的实际容量——那是会直接改变模型看到什么的改动，
必须单独论证、单独回归，不允许借着"加个估算"顺手改掉。

### 8.5 三条禁令（本次增补再次确认）

1. **不许重新引入无预算的兜底上下文**：提示词正文只有一个来源——装配器的 `assembled`。
   前端在拿不到 `assembled` 时是去**重新请求** `/api/novel/context`，而不是自己再拼一份；
2. **不许静默截断**：任何丢字都必须标成 `truncated`（C8 会抓）；
3. **不许不可追踪的裁剪**：被裁的层必须留查回路径（C5 会提醒；没有的话如实记 WARNING）。

### 8.7 运行时贡献记录（2026-09-27，R05）

8.3 说的是**静态声明**（每层"应该"来自哪、为什么需要），8.4 是**本次装配的信封**。
两者之间还差一问：「这一层**实际**带进来了什么、又被怎么处理了？」——由 `ai/context/contributions.mjs`
产出的**运行时贡献记录**回答，随只读端点 `GET /api/novel/context/contributions?work_id=&chapter_id=` 下发：

| 记录项 | 含义 |
|---|---|
| 来源 id / 版本 hash | 这一层这一次实际读的是哪条数据、内容指纹是什么 |
| 长度 | 进入装配的字符数（用来解释"为什么轮到它被裁"） |
| 去重标识与动作 | 来源感知去重：默认 `dedup_action: 'off'`（**只标注不删除**，旧作品行为不变）；作品打开 `ov_recall_dedup` 后才真正去掉重复条目 |
| 使用 / 省略原因 | 进了装配，或没进（没数据 / 模式跳过 / 被预算裁掉 / 召回来源校验没通过） |

**边界（同样是纪律）**：只记结构与元信息——**不记完整正文与密钥**；这条链是一次**附加**，
不改装配结果（`test-context-contributions.mjs` 27/27，含"默认行为不变"的对照）。

### 8.8 怎么复现这一节（P6 之后各轮的补验）

```powershell
# 离线：判据真值表 + 阴性对照 + 溯源/信封形状（不需要实例、零计费）
node .p1-baseline/test-context-manifest.mjs

# 活实例：真实作品上的实际装配（含分层耗时与规模估算）
node .p1-baseline/bench-context-build.mjs --base http://127.0.0.1:3739 --work 16 --chapter 108
node .p1-baseline/bench-context-build.mjs --base http://127.0.0.1:3739 --work 16 --chapter 108 --cold   # 作废缓存后重测
```

## 九、I5：必达约束（mandatory）的送达契约（2026-11-26 anti-drift）

### 9.1 为什么需要第二层保证

本文件的 I1/I2 都只保证**装配结果**满足预算与可核算；它们不保证"某条硬约束真的进了请求"。
一键成书实测到三条独立的丢失路径，任何一条都能让设定静默缺席：

| 丢失点 | 机制 | 结果 |
|---|---|---|
| 层内 cap | `renderSection` 按 cap 从**头部**截断正文 | 尾部内容消失（story_state 的契约块曾挂在末尾；2026-12-07 起契约与人物弧固定在层头，见 §9.5） |
| 收敛循环 | `FLEX_ORDER = library → story_state → edit_rules → author_intent → story_tail → outline → world` 逐档压 cap（先压门控层，核心层最后） | 被压的层只剩开头（声明了 floor 的层停在 floor） |
| 外层 slice | 手工写作路径已移除（2026-12-07）；一键成书引擎的 `buildBlueprintPrompt` / `buildProsePrompt` 仍对 `contextText` 做 `slice(0, 26000)` | 该路径下整层尾部可能被切掉；必达区块在 `slice` 之前单独发送，硬约束本身不受影响 |

`is_pinned` 只影响**入选**，不保证完整性；`fixed` 只表示不参与收敛，**仍受自身 cap 限制**。
所以"置顶/固定 = 一定送达"是错的，不能作为修复。

### 9.2 契约（可执行，不是声明）

来源只取**权威状态**（`ai/context/mandatory.mjs` 的 `buildMandatoryItems`）：

1. 本章生效契约 `chapter_contracts`（version 最大的一条）的 `required_beats / forbidden_beats /
   required_events / continuity_constraints`，每条一个条目，id 形如 `contract.required_beat.1`；
2. 作品里 `world_entries.is_pinned = 1` 的条目：整条（≤600 字）或降级后送达——超长时先试
   "标题+首句"，仍超长（条目式设定、没有句末标点）则"标题+硬截断（带省略号）"，并如实记
   `oversized`（`fallback: hard_truncate | title_and_first_sentence` + `delivered_chars`）。
   **不允许静默丢弃**：标题与正文都空的条目进 `empty_items`，不进必达区块。
   **去重（P2-04，2026-12-09）**：已经被必达层逐条送达的置顶条目，会从 `world` 层里摘掉
   （只摘真送出去的那些；降级与空条目仍留在世界层可见），避免同一段硬约束在请求里出现两遍、
   并各占一份预算。

送达校验（`verifyMandatoryDelivery` / `preflightMandatory`）：

- 每条必须**完整出现在同一个 message** 里（system 与 user 都算；拼接多条求并集不算）；
- 匹配的针是区块里的**条目标记 `[<id>] <text>`**，不是裸文本：世界层与 `story_state` 层会把
  同一批文字逐字渲染一遍，只用裸文本会让"必达区块被整块丢掉"仍然判通过（2026-12-08 修）；
- 单条上限 `600` 字，区块上限 `12000` 字，条目上限 `40` 条；
- OCB 引擎在调用前逐条校验，装不下就停：`MANDATORY_ITEM_TOO_LONG`（契约条目超长）/
  `MANDATORY_TOO_MANY_ITEMS`（条目超量）/ `MANDATORY_ITEM_EMPTY`（空文本条目）/
  `MANDATORY_CONTEXT_OVERFLOW`（区块超限）/ `MANDATORY_NOT_PROVIDED`（宿主没给清单）；
  都会先把 ID 写进决策账本，**不发起付费调用**；
- 手工写作路径（`buildNovelContext` 的 `mandatory` 层）用同一套判据
  （`mandatoryDeliveryProblems`）：区块超限 / 条目超量 / blocking 单条超长 / blocking 空条目任一命中，
  返回 **409 `MANDATORY_CONTEXT_INCOMPLETE`**，不构造"只截前 12,000 字"的部分送达层；
  active 契约的原始 JSON 损坏（`readContract` 会 safeParse 成 `{}`）同样 409
  （`CONTRACT_JSON_CORRUPT`），不把"读不出来"折成"0 条必达"。

### 9.3 提示词里的位置

- **OCB**：宿主装配时传 `omitMandatoryLayer: true`，不再构造 `mandatory` 层；引擎把**唯一一份**
  必达区块放在 `buildBlueprintPrompt` / `buildProsePrompt` / `buildRepairPrompt` 三个入口的顶部，
  并在每次付费调用前按条目复核。旧实现宿主层 + 引擎块各一份，同一份硬约束最多 12,000 字被发两遍。
- **手工写作**：`mandatory` 层随 `assembled` 进入提示词（层内头部）；`story_state` 里的完整契约
  （chapter_goal / 实体 / 验收项等）同样在层头，二者分别承担"四类硬字段兜底"与"完整契约"。
  因此即使 `assembled` 的尾部被层 cap（或 OCB 的外层 `slice`）切掉，硬约束本身仍然逐字出现在请求里。

> 仍然是**字符**预算（UTF-16 码元），不是 tokenizer token：本文件不引入"字符数÷常数=token"的伪精确。

### 9.4 怎么复现

```powershell
node scripts/test-one-click-book-ai.mjs     # D4/D5：必达条目出现在真实请求里；超长时 0 次调用即停
node scripts/test-one-click-book-ai-http.mjs # E20：手工路径短契约 200；40×600 / 单条 601 → 409
```

### 9.5 story_state 的头部优先级（2026-12-07）

- 时态状态层：`【本章契约】` 紧跟状态头部与"未确认章节"警告之后，先于角色状态 / 剧情线 /
  知识边界 / 读者披露 / 世界事实；契约不再挂在层尾。
- 非时态状态层：正常长度保持原带序；一旦总长超过 `maxChars`，把本章契约摘到层头、
  其余块按原带序填剩余额度（2026-12-07 独立复审补充，防止长篇里契约整块被 cap 切掉）。
- 手工路径：人物弧里程碑块 `prepend` 到 story_state 文本最前（无弧时逐字节不变）。
- 证据：`tests/temporal/12-context-temporal.test.mjs` 的 C1c——12 条长剧情线把 story_state 推过
  cap 2400（manifest `truncated:true`）后，契约标记与人物弧标记仍在 `assembled`，且契约索引小于
  后续状态段索引。

---

## 十、一键成书优化（2026-12-22）：窗口选条、corpus 扩展与事实块

> 本节是 2026-12-22《时光秘境》一键成书优化的上下文相关增量。**不改层数/层序/cap/预算/下限**（`ai/context/layers.mjs` 与 §二/§三 数字全部不变；`test-host-contract`/`verify-layer-constants` 仍绿）；只改「层里选哪些条」与「OCB 提示词顶部的固定块」。

### 10.1 事件层与伏笔层的选条（`layer id` 不变，cap 不变）

- **events（30 条 × 200 字）**：原先纯取最近 30 条 → 早先写入的规则/关键承诺会被挤出窗口（本次 run 的 canon `world_entry`/早期规则事件即因此失效）。现在 `selectContextEvents` = **最近 12 条 + 按「未闭合承诺 / 规则句（`RULE_FACT_KEYWORDS` 等）/ 与本章材料（title/summary/goal/blueprint 等 corpus）相关度」打分补齐到 30 条**，仍按原时间序输出。`buildNovelContext` 的 `allEventsRaw` 上限 500（取候选池），排序用 `julianday(created_at)`。
- **foreshadows（20 条 × 160 字）**：`listOpenForeshadowEvents(workId, 240)` 取全量未闭合伏笔，`selectOpenForeshadowEvents` = **最近 10 + 最早 10 条开篇承诺**（不足互相补足）；早先被 200 事件窗口截断的开篇伏笔（如《时光秘境》ch1 的 #2103/#2104）回到上下文。
- **时间格式**：`story_events.created_at` 统一 ISO 8601（`isoEventCreatedAt`/`normalizeStoryEventTimestamps`，canon 应用后与 server 启动时幂等归一，只改格式不改时刻）——避免空格格式与 `T` 格式在字符串排序下错乱。
- **world/terms/角色命中 corpus（`pickWorldEntries` / `pickTerms` / 角色名命中）**：在原作品 title/description、本章 title/summary/已写正文、上一章 title/summary 之外，**补入本章蓝图 JSON 与 `run.plan` 当前章目标**（`goal / must_include / hook / title`；`castPlanCorpus` 同步）——否则新章几乎无词条可命中。`world_entries.keywords` 为空的历史行在**读取时**按 `suggestWorldEntryKeywords` 从标题/内容派生（与写入同源，不改库）。
- **大纲层无 goal 收窄**：`ocbAutopilotBuildContext` 能定位到本章 `planEntry` 就传 `chapterPlan`（不再以 goal 非空为前提）；`buildNovelContext` 的 `renderPlanScopedOutline` 对无 goal 章也收窄为 当前线摘要 + 章节前后各 1 章（回落章摘要），不再注入全量 240 章（24,000+ 字被 2800 cap 截成前 30 + 最近 40 的旧行为）。未传 `chapterPlan` 的调用（非 OCB 路径）输出逐字节不变。

### 10.2 事实块 `factBlock`（OCB 提示词级固定块，不是上下文层）

- **位置**：`ai/one-click-book/autopilot/engine.mjs` 的 `buildBlueprintPrompt` / `buildProsePrompt` / `buildRepairPrompt` / `buildProposalPrompt`（以及 `buildDshProseRepairPrompt`）——作为独立参数 `factBlock` 插入，位于 `contextText.slice(0,26000)` **之前**、与 `mandatory` 同区，**不经过**上下文装配器的层 cap/预算收缩，也不会被 `slice(0,26000)` 截掉。
- **来源与上限**：`formatFactBlock(entries, { maxChars: 1200, chapterId })`（`ai/one-click-book/autopilot/fact-ledger.mjs`，只含 `effective` 条目；硬上限 1200 字，可传 800；超预算追加「另有 N 条已省略」）。结构：物件（数量/位置/持有者/字数/笔锋…）、规则（触发→效果）、称法（正名/别名）、承诺、空间。
- **不在上下文层/预算里**：`ai/context/layers.mjs` 的 `LAYERS`、`TOTAL_BUDGET`、`FLOOR`、`computeFloor` **均未改动**（15 层/26,000 预算/§三 下限数字逐值不变）；事实块是 OCB 引擎在 prompt 顶部额外携带的**固定块**（计入模型调用成本但不占上下文 26,000 字装配预算）。
- **缺省兼容**：`loadFactLedger` 未接线或账本为空时 `factBlock = ''`，各提示词输出与旧调用**逐字节相同**（旧 sha 冻结断言只在 P0-2 生成端硬约束处有意更新并写明理由）；`trimmed_layers` / `CONTEXT` 审计字段（`sources` 读 `sourceId`、`layer_sources` 逐层 `sourceIds/bodyLength/emitted/dropped/truncated`）由宿主返回，见 `docs/one-click-book/ai-mode.md` §五「上下文 / canon / 状态接线」。
- **提交前核对**：`checkFactsAgainstLedger` 在门禁阶段对正文做确定性核对（`FACT_LEDGER_CONFLICT`），事实账本本身同事务落 `ocb_fact_ledger`（见 ai-mode.md §五）。

## 十一、已有作品的阶段编排与长期记忆

### 11.1 挂靠和细纲

章节编号从 1 开始，复用一键成书的卷、章、场景阅读顺序。同级按 `position, id` 排序。界面和运行计划使用相同编号。每章挂靠一条剧情线，主线和支线都能作为阶段。操作不重写正文。以下路径均相对于 `/api`。

| 操作 | 接口 | 约束 |
| --- | --- | --- |
| 指定区间 | `POST /plotlines/bind-chapters` | 传 `work_id` 与 `items`，每项含 `plotline_id, from_index, to_index`，首尾均包含。拒绝跨书、重叠及越界 |
| 按顺序分配 | `POST /plotlines/auto-bind-chapters` | 指定 `plotline_ids`，可选 `counts` 和章号范围。默认均分，余数从第一条起分配。`single` 用单个 `plotline_id` |
| 恢复挂靠 | `POST /plotlines/restore-bindings` | 仅恢复本书最近登记的挂靠备份。核验作品、章节顺序及剧情线，拒绝客户端文件路径 |
| 读取审核表 | `GET /one-click-book/works/:workId/chapter-plan` | 返回剧情线、实际区间和章节行。优先取细纲目标，缺失时取生效契约的目标 |
| 估算及生成 | `POST /one-click-book/works/:workId/chapter-plan/generate` | `chapter_indexes` 指定章节，`plotline_ids` 限制阶段。先取报价，再携带 `quote` 确认。价格未知或超预算时阻断 |
| 应用选中行 | `POST /novel/chapter-plan/apply` | 只改 `goal, must_include, hook`，保留其他字段。`force: true` 允许覆盖，`clear: true` 清除这三项，契约不变 |

默认预览。正式写入传 `dry_run: false`，覆盖挂靠、恢复、应用细纲与调用生成须同时传 `confirmed: true`。挂靠默认 `fill-empty`。界面回传预览指纹，细纲回传原值和绑定以检查并发变化。挂靠及细纲写入前在数据目录的 `backups/` 留存 JSON，数据库更新在同一事务内完成。

阶段＋里程碑模式和逐章细纲模式都可审核候选。每块最多 12 章，分块不跨阶段，每次最多 24 块。12 个连续阶段各 20 章时共 24 块。待审核候选保存在当前页面内，刷新前请先应用。续跑可只提交 `missing`，落库后默认跳过有目标的章节。弧线模式按阶段和位置临时推导目标，不改细纲。

### 11.2 写作边界

已有作品界面显式选择模式，未完成挂靠或缺少必要目标时预检返回 `NEEDS_OUTLINE_PLAN`。旧客户端既未指定模式又无剧情线时保留历史流程。确认时将有效挂靠和非空目标写入计划。运行中以计划与本书绑定校验阶段，阶段进度取自提交记录。蓝图明显偏离时纠正一次，仍不符则以 `OUTLINE_STAGE_MISMATCH` 阻断正文。自动剧情线变更限于当前绑定线的摘要。

预检只针对本次待写章节，按阅读顺序列出挂靠缺口、阶段断点和缺目标的章号。弧线模式允许用非空阶段摘要推导缺失目标。若已有目标但阶段摘要缺失，或多章目标重复，会提示核对，允许接受警告后继续。

阶段模式的蓝图 JSON 示例包含当前剧情线的数字编号。只有新生成的蓝图完全省略编号、目标和节拍有内容，且服务端已核对当前挂靠和确认计划时，才可补入编号并记录事件。显式空值、非法编号、错误编号和旧蓝图均不自动纠正编号。补号后仍检查跨阶段目标、后续章独有情节、上一章动作重演、节拍和设定变更。蓝图和状态提案对剧情线只允许按当前 ID 更新非空摘要。

阻断时显示章序、数据库 ID、计划阶段与目标。阶段错误重试前核对章节顺序、挂靠和尚未提交的细纲。发现变化返回 `OUTLINE_PLAN_CHANGED`，不发起模型调用。若要使用修改后的编排，请取消旧运行，重新打开已有作品向导检测并确认。旧运行的通用错误码无法还原当时的具体模型输出。

大纲层优先显示阶段进度、故事基石和当前阶段摘要（最多 1200 字），总上限 2800 字。其他阶段只展示标题。已有作品的未来章节不展示目标或摘要。旧新书向导保留同阶段相邻目标预览。缺少 `chapterPlan` 的调用保留原装配规则。

### 11.3 记忆、同步与回看

- `GET /novel/story_memory` 返回 `source, degraded, pending, ov_available, last_sync`。`through_chapter_index` 是从 0 开始的含末章索引，`-1` 表示第一章之前。自动写作按章前读取，编辑器可使用当前稿。
- 手改、压缩、采纳提案、导入和回滚都由 `memory-store.js` 写入本地摘要、分段、最近 200 个版本和待同步令牌。事务提交后异步同步 `long-memory.md`。同一作品合并为一条待同步状态。失败后在下次读取或约 45 秒一次的轮询中重试。禁用 OV 时不发出请求。
- 有待同步内容时本地优先。无待同步内容时远端有效值回填缓存，不增加版本。远端缺失或占位为空时可从本地补写。读取等待上限 2 秒。序列化结果超过 40000 字符时保留完整本地内容和待同步状态，需缩短摘要后再同步。
- 连续同线构成一个窗口，未挂靠区间每 10 章一个窗口。逐章增量保留已结束段。回看只使用段尾已写且章节顺序匹配的段。整篇摘要均分时无法确定每条事实的时间，跨窗口批次会记录覆盖终点，在该终点之前隐藏整批。
- 压缩召回限定本书并过滤超前章节、未来阶段、归档角色、噪声及重复记忆。单条最多 400 字，合计最多 2400 字。无可用召回时复用原压缩提示词。自动压缩仍默认关闭。日志可查 `memory_store_read`、`memory_store_reconcile`、`compress_recall`。

离线回归入口为 `node .p1-baseline/test-memory-store.mjs` 和 `node .p1-baseline/test-outline-integration.mjs`。前者模拟 OV，后者运行临时数据库及本地模拟模型。两者均已加入 `scripts/ci-offline-checks.mjs`。真实索引延迟及真实模型效果需单独验证。
