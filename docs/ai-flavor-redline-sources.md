# AI 味红线来源台账与红线目录说明

版本：`2026-12-19.1`（`ai/editing/ai-flavor-corpus.json` / `ai/editing/ai-flavor-redlines.mjs`）
检索日期：2026-12-19（Asia/Shanghai）
本轮范围（G6）：**只交付有来源可追溯的红线目录、format 纯函数、来源台账与离线测试**；服务端扫描接入由 G1 后续完成，本轮不改 `server.js`、`db.js`、`public/app.js`、`engine.mjs`。

## 1. 交付物与口径

| 文件 | 作用 |
| --- | --- |
| `ai/editing/ai-flavor-corpus.json` | 来源台账（36 条来源、检索关键词）+ 130 条红线目录的**唯一真源** |
| `ai/editing/ai-flavor-redlines.mjs` | 导出 `AI_FLAVOR_REDLINE_VERSION`、`SOURCED_AI_FLAVOR_REDLINES`、`AI_FLAVOR_CORPUS`、`matchAiFlavorRule(rule, text)` |
| `ai/editing/ai-flavor-formats.mjs` | 导出 `AI_FLAVOR_FORMATS`、`runAiFlavorFormat(pattern, text)`（`format:<id>` 格式匹配） |
| `docs/ai-flavor-redline-sources.md` | 本文件：检索方式/关键词/日期、来源台账、红线→来源映射、未收录与局限说明、接入说明 |
| `scripts/test-ai-flavor-redlines.mjs` | 零模型、离线测试（来源正例、正常句负例、format 单测、结构校验） |

口径（按用户明确要求执行）：

- **只认搜索结果与抓取页面**：每条词/短语/句式/格式都必须能在被引用来源的摘录（`quote` / `extra_quotes`）里找到字面、例句或明确格式描述；没有来源的“模型记忆词表”一律不加。
- **先搜后归类**：先做多组中英文 `web_search`，再用 `web_fetch` 抓公开页原文；抓不到原文的页面只保留搜索摘要并如实标 `snippet_only`，不伪造 `page_fetched`。
- **确定性优先**：能用规则判断的才做 `word` / `phrase` / `regex` / `format`；只能用语义判断的（如“每段结尾强行升华”“总分总”）只列在 §5.2 语义线索清单，不伪装成确定性正则。
- 红线是**线索**，不是作者身份判决或禁词：来源本身反复强调“单项出现不证明是 AI 写的”；`exceptions` 只做明显的固定词豁免（目前仅 `一丝` 豁免 `一丝不苟`）。

## 2. 检索方式、关键词与日期

- **日期**：检索与抓取均在 **2026-12-19** 完成；来源摘录的 `retrieved_at` 统一为 `2026-12-19`。
- **工具与流程**：
  1. `web_search`：多组中英文关键词（见下），覆盖中文小说去 AI 味清单、中文通用 AI 腔/公文腔清单、英文 AI tells / AI vocabulary、格式与排版线索、书面研究报道；
  2. `web_fetch`：对搜索结果中的公开页面抓原文，摘录必须逐字来自抓取内容或搜索摘要；
  3. 抓取失败的页面：`web_fetch` 对 `en.wikipedia.org`、`github.com`、`raw.githubusercontent.com`、`cdn.jsdelivr.net` 返回 `TypeError: fetch failed`；`baike.baidu.com` 返回 HTTP 403；`toutiao.com` 返回 HTTP 200 但正文为空；`editage.cn` 返回 HTTP 200 但正文被截断为空。这些来源均如实标 `snippet_only`，并在来源 `note` 里说明失败原因，摘录来自 `web_search` 结果页摘要。
  4. **未完成的部分**：尝试用 Playwright 打开 `en.wikipedia.org` 时，浏览器初始化失败（`EPERM: operation not permitted`，无法写入本机 Playwright 浏览器目录）；`pwsh` 下 `curl.exe` 对本机网络返回 `HTTP 000`。因此无法用浏览器/命令行补抓上述页面；没有用模型记忆补内容。
- **关键词（32 组，与 corpus.json 的 `search.keywords` 一致）**：
  - 中文组：
    - `AI味 词汇 列表 写作 高频词`
    - `AI写作 痕迹 不是……而是 句式`
    - `AI味 检测 词表 网文 写作`
    - `AI 味 翻译腔 句式 总结 研究表明`
    - `AI 写作 三段式 排比 小标题 总结 格式`
    - `AI 味 破折号 滥用 句式 排比`
    - `AI 小说 去AI味 句式 模板 摘要`
    - `AI 味 感官描写 段落 模板 描写`
    - `中文 AI 腔 高频词 论文 2026 研究`
    - `去AI味 中文 词表 首先 其次 最后 值得注意的是 综上所述`
    - `AI 写作 滥用破折号 引号 强调 格式`
    - `AI 味 小说 描写 高频词 仿佛 微微 嘴角`
    - `知乎 AI 味 词句 句式 清单`
    - `AI writing detection list Chinese particles 不是 而是 更是`
    - `中文 大模型 写作 高频词 研究 值得注意的是 赋能 助力`
    - `AI 味 网文 禁用词 表 空气中弥漫 时间静止`
    - `AI 小说 陈词滥调 描写 空气仿佛凝固 时间仿佛静止`
  - 英文组：
    - `ChatGPT AI writing tells overused words list`
    - `Wikipedia signs of AI writing patterns`
    - `AI slop words phrases list em dash`
    - `AI generated text common phrases delve tapestry`
    - `ChatGPT overuse bullet points bold headings formatting AI tell`
    - `AI writing rule of three tricolon pattern`
    - `AI-generated text structure short punchy sentences template`
    - `humanizer skill Wikipedia signs of AI writing`
    - `Graphite AI Tells study words em dash`
    - `AI-generated fiction tells phrases clichés novel`
    - `AI writing tells 'it is worth noting' 'in conclusion' phrases list`
    - `Pangram AI phrases not just X but Y list`
    - `Wikipedia Signs of AI writing AI vocabulary delve tapestry`
    - `AI fiction clichés list shiver down spine breath`
    - `AI writing excessive em dash colon quotation marks pattern`
- 上述 32 组关键词均为实际调用 `web_search` 的查询（分 5 次批量检索，8+8+8+4+4），`ai/editing/ai-flavor-corpus.json` 的 `search.keywords` 按原文保存；所有来源 URL 均直接来自检索结果或 `web_fetch` 的最终地址。

## 3. 来源台账（36 条）

状态口径：`page_fetched` ＝ `web_fetch` 抓到正文并从中摘录；`snippet_only` ＝ 摘录仅来自 `web_search` 结果摘要（页面抓取失败或正文为空）；`blocked` ＝ 完全拿不到任何内容（本轮无此状态条目）。表格“摘录”列显示主 `quote`（超过 220 字会截断加 `…`）；完整 `quote` 与 `extra_quotes` 见 corpus.json。

| id | 标题 | 站点 | URL | 状态 | 摘录 |
| --- | --- | --- | --- | --- | --- |
| S01 | 注意规避！研究发现AI辅助论文中这些英文词汇使用量激增 | AJE 美国期刊专家（aje.cn） | <https://www.aje.cn/arc/avoid-ai-writing-words-in-academic-papers> | page_fetched | AI经常使用underscore the importance of、underscore the need for等固定搭配来强化论述。 |
| S02 | 「不是，而是」：AI写作留给文字世界的特洛伊木马 | 网易号 · 虎嗅APP | <https://m.163.com/dy/article/L6GA3MTR051188EA.html> | page_fetched | 最近，我开始在写作中有意识的避免使用“不是…而是…”的句式，甚至还减少了文章中的破折号。这两个形式正在快速成为AI写作的标识。 |
| S03 | AI 满篇的“不是……而是……”，我开始不敢写了 | 36氪（转载果壳） | <https://eu.36kr.com/zh/p/3940739242868104> | page_fetched | “不是……而是……”已经成了最出名的 AI 口癖之一。我愿把它和“破折号”、三段式排比、“接住你”，并称为 AI 的“四大名著”。 |
| S04 | Claude 戒掉了 99% 的破折号，人类却开始染上「AI 味」 | 36氪（转载爱范儿） | <https://eu.36kr.com/zh/p/4091399856323209> | page_fetched | 清晰、礼貌、完整、有条理，通常都是好回答的重要特征，但当这些偏好被反复强化，模型也容易形成固定的写作套路，开头先认可用户，接着分点说明，最后再补上一段总结。 |
| S05 | Common phrases that show you’ve used AI for writing | British Council English Online | <https://englishonline.britishcouncil.org/blog/articles/common-phrases-that-show-youve-used-ai-for-writing/> | page_fetched | \| _tapestry_ \| a complex combination of different elements \| _a mix of_  <br>_a combination of_ \| |
| S06 | humanizer 2.1.1（基于 Wikipedia:Signs of AI writing 的中英改写指南） | 中国科技云 SkillHub（skillhub.cstcloud.cn） | <https://skillhub.cstcloud.cn/skills/69c8f7807f1a8d2a6dfbde76> | page_fetched | **High-frequency AI words:** Additionally, align with, crucial, delve, emphasizing, enduring, enhance, fostering, garner, highlight (verb), interplay, intricate/intricacies, key (adjective), landscape (abstract noun), pi… |
| S07 | 去AI味润笔师——中文去AI痕迹写作技能 | 千问AI平台 Skills 社区（qianwenai.com） | <https://www.qianwenai.com/hub/skills/@user_21z1v/de-ai-writer> | page_fetched | 表现为"不是……而是……更是……"式的整齐三连。 |
| S08 | Xiaohongshu Writing（小红书爆款写作 Skill 中的去AI味检查清单） | 360 安全技能中心（skillhub.360.com） | <https://skillhub.360.com/skills/xiaohongshu-writing> | page_fetched | \| 机械连接词 \| "值得注意的是"、"综上所述"、"不难发现" \| "说实话"、"其实"、"真的" \| |
| S09 | 为了去AI味，人类开始主动写烂文章了...... | 网易号（转载量子位） | <https://m.163.com/dy/article/LBC139SK051181GK.html> | page_fetched | 当训练于人类语言的AI开始一段话里冒出10个雷霆破折号、10个冒号、10个引号、10个不是而是的时候，人类开始退避三舍了 |
| S10 | AI Tells（10,000 human articles + 90,000 AI-generated articles） | Graphite（graphite.io） | <https://graphite.io/five-percent/research/ai-tells> | page_fetched | One well-known example of an AI tell is the overuse of the em dash (“—” or “--”). |
| S11 | AI体 | 百度百科（baike.baidu.com） | <https://baike.baidu.com/item/AI%E4%BD%93/69920885> | snippet_only | AI文本还常高频使用破折号，并常见“精确到离谱的数字”、看似深沉实则空转的抒情表达、“先否定再转折”的写法、“总分总”框架与“首先”“其次”“最后”的分条罗列、“值得一提的是”等高频过渡词，以及给普通词语加引号以示强调 |
| S12 | AI味儿，到底是什么味儿？ | 今日头条（toutiao.com） | <https://www.toutiao.com/article/7718225655540597257/> | snippet_only | 用词方面，“值得一提的是”“综上所述”这类过渡词高频出现，普通词语也常被加上引号以示强调。句式上，AI偏爱“先否定再转折”的写法，“不是……而是……”的句式也反复登场。结构上，它更依赖固定模板，喜欢用“总分总”框架，再以“首先”“其次”“最后”把理由分条罗列。 |
| S13 | novel-humanize/references/banned-words.md（禁用词清单 + AI模板句式清洗表） | GitHub · qi531416/novel-humanize | <https://github.com/qi531416/novel-humanize/blob/main/references/banned-words.md> | snippet_only | 仿佛\|犹如\|一丝\|微微\|轻轻\|淡淡\|然而\|因此\|此外\|似乎\|宛如\|俨然 |
| S14 | novel-creator-skill/references/humanizer-guide.md（去AI味润色指南·中文小说版） | GitHub · leenbj/novel-creator-skill | <https://github.com/leenbj/novel-creator-skill/blob/main/references/humanizer-guide.md> | snippet_only | \| 映入眼帘 \| 陈词滥调的视觉过渡 \| 直接写看到了什么 \| |
| S15 | awesome-novel-agent/knowledge/anti-ai/anti-ai-writing.md（去 AI 味完整指南） | GitHub · modoojunko/awesome-novel-agent | <https://github.com/modoojunko/awesome-novel-agent/blob/main/knowledge/anti-ai/anti-ai-writing.md> | snippet_only | AI 在章节结尾处有强烈的总结和升华倾向： |
| S16 | oh-story-claudecode/skills/story-short-analyze/references/banned-words.md（AI味禁用词与句式表） | GitHub · zenstory-ai/oh-story-claudecode | <https://github.com/zenstory-ai/oh-story-claudecode/blob/4eed2fc91dd94e3e9aa90b9620e647260fbbc1e4/skills/story-short-analyze/references/banned-words.md> | snippet_only | ★★★ \| "仿佛/犹如/宛若……一般" \| "仿佛能穿透一切一般" \| 删掉或白描 |
| S17 | oh-story-claudecode/skills/story-short-write/references/banned-words.md（AI味禁用词与句式表） | GitHub · zenstory-ai/oh-story-claudecode | <https://raw.githubusercontent.com/zenstory-ai/oh-story-claudecode/698c7609f21e5384cabd87f9cc19742ef5529eea/skills/story-short-write/references/banned-words.md> | snippet_only | \| "（浑身）散发着一股X气息/气场" \| "浑身散发着一股生人勿近的气息" \| 万能气场描写；写旁人的反应 \| |
| S18 | oh-story-claudecode/skills/story-deslop/references/banned-words.md（AI 味词句信号索引） | jsDelivr CDN · zenstory-ai/oh-story-claudecode | <https://cdn.jsdelivr.net/gh/zenstory-ai/oh-story-claudecode@main/skills/story-deslop/references/banned-words.md> | snippet_only | \| 弱化与装饰 \| 微微、淡淡、缓缓、轻轻、一丝、一抹、些许、几分、隐约、微不可察、几不可闻、毫无征兆 \| |
| S19 | cn-humanizer/references/cn-ai-patterns.md（中文AI写作模式完整目录） | GitHub · 0xtresser/cn-humanizer | <https://github.com/0xtresser/cn-humanizer/blob/main/references/cn-ai-patterns.md> | snippet_only | ### 2. 空洞归纳 结尾来个"综上所述"然后把前面说过的话再说一遍，信息量为零。 |
| S20 | stop-slop-zh/references/phrases.md（中文 AI 套话词汇黑名单） | GitHub · VincentOld/stop-slop-zh | <https://github.com/VincentOld/stop-slop-zh/blob/main/references/phrases.md> | snippet_only | 值得注意的是 / 值得一提的是 / 值得关注的是 / 不得不说 / 不可否认 / 毫无疑问 / 不容忽视 |
| S21 | Novelist-Skills/novel-ai-lexicon/SKILL.md（AI 味词级分级特征库） | GitHub · KurohaneKaoruko/Novelist-Skills | <https://github.com/KurohaneKaoruko/Novelist-Skills/blob/25183ebcee650c25d39a985322d2698e099f2e5b/novel-ai-lexicon/SKILL.md> | snippet_only | 一级：套路模板（出现即改写） 声音描写框架 的口吻／带着不容置疑的……／回荡着／回荡在／弥漫着／空气中弥漫／空气里弥漫／落针可闻／针落可闻／时间静止／世界仿佛只剩／整个世界安静 |
| S22 | salt-story/references/anti-ai.md（去 AI 味：从检查清单到底层认知） | GitHub · yfge/salt-story | <https://raw.githubusercontent.com/yfge/salt-story/main/references/anti-ai.md> | snippet_only | ❌ "空气中弥漫着……的气息" |
| S23 | cn-humanizer/references/cn-ai-vocabulary.md（中文AI词汇表） | GitHub · 0xtresser/cn-humanizer | <https://raw.githubusercontent.com/0xtresser/cn-humanizer/main/references/cn-ai-vocabulary.md> | snippet_only | \| 赋能 \| 互联网黑话之王 \| 帮、支持、给...用上 \| |
| S24 | de-ai-writer/references/ai-patterns-zh.md（中文 AI 腔模式清单） | GitHub · sickn33/agentic-awesome-skills | <https://github.com/sickn33/agentic-awesome-skills/blob/12c0d66d3c007b8109edb0e7211812119be09d84/skills/de-ai-writer/references/ai-patterns-zh.md> | snippet_only | **识别**：不是……而是……；不仅是……更是……；与其说……不如说……；并非……而是……；拆成两句的版本（"这不意味着 X。它意味着 Y。"）；句尾的否定小尾巴（"……，不是猜的"）。 |
| S25 | boraoztunc/skills ai-writing-detection.md（AI Writing Detection） | GitHub · boraoztunc/skills | <https://raw.githubusercontent.com/boraoztunc/skills/0c1752b5473955443e75e2f17344bd45052060cb/seo-audit/references/ai-writing-detection.md> | snippet_only | \| it is worth noting that \| note that, importantly \| |
| S26 | skills/ai-writing-detection/reference/formatting-patterns.md（Formatting Patterns in AI-Generated Text） | GitHub · Ayiming12/skills | <https://github.com/Ayiming12/skills/blob/3d947c0d453441f4f2d53efd2d375f6e0268b685/ai-writing-detection/reference/formatting-patterns.md> | snippet_only | AI strongly tends to capitalize all main words in section headings. |
| S27 | humanise-text-skill/reference/structural_tells.md（Structural Tells: Patterns That Betray AI Authorship） | GitHub · 199-biotechnologies/humanise-text-skill | <https://github.com/199-biotechnologies/humanise-text-skill/blob/main/reference/structural_tells.md> | snippet_only | ### 1B. Ascending Tricolon (Rule of Three) |
| S28 | clickhouse-docs ai-tells.md（AI Writing Tells -- Detection and Remediation Catalogue） | GitHub · clickhouse/clickhouse-docs | <https://github.com/clickhouse/clickhouse-docs/blob/89036285e33b88b424ebc397cce3cb70e9c2b5a9/.claude/skills/docs-pr-review/references/ai-tells.md> | snippet_only | ### 1.1 Em-dash overuse **Severity:** High (when 3+ per article) / Medium (1-2 instances) **Description:** AI inserts em-dashes where commas, parentheses, or separate sentences would be more natural. |
| S29 | weijt606/anti-vibe-writing Release 1.5.0 commit（strip AI typographic tells + layout forms） | GitHub · weijt606/anti-vibe-writing | <https://github.com/weijt606/anti-vibe-writing/commit/65a88a909d9d59acd56344a33b84362aec24dcf2> | snippet_only | 新增"格式形式"对照表：把 AI 爱用的*排版*（满屏加粗、每小段一个标题、该用句子却列点、`1. 2. 3.` 框架、`> 提示框`、分割线、表格塞两三条信息）一一换成真人随手会打的最朴素形式。 |
| S30 | agentic-awesome-skills ai-tells.md: the 2026 list | GitHub · sickn33/agentic-awesome-skills | <https://github.com/sickn33/agentic-awesome-skills/blob/12c0d66d3c007b8109edb0e7211812119be09d84/plugins/agentic-awesome-skills/skills/boring-marketing-brand-voice/references/ai-tells.md> | snippet_only | REVISED em-dash chains to a model-dependent tell (ChatGPT now under-uses them; only Claude over-uses). |
| S31 | verve-skill/references/wordlist.md（Word and phrase lists） | GitHub · dbhq-uk/verve-skill | <https://raw.githubusercontent.com/dbhq-uk/verve-skill/main/skills/verve/references/wordlist.md> | snippet_only | *delve* dropped off sharply in 2025. |
| S32 | Content Humanizer - 内容人性化助手（去 AI 写作痕迹） | 360 安全技能中心（skillhub.360.com） | <https://skillhub.360.com/skills/content-humanizer-zh> | page_fetched | **高频 AI 词汇**：此外、至关重要、深入探讨、持久的、增强、培养、获得、突出、相互作用、复杂性、关键性的、展示、织锦、证明、强调、宝贵的、充满活力的 |
| S33 | 9 signs of AI writing, backed by data | Pangram（pangram.com） | <https://www.pangram.com/signs-of-ai-writing> | page_fetched | \| [AI words and phrases](#sig-ngrams) \| 45xdelve intoTells of AI WritingAI PhraseWord patterns that appear far more often in AI-generated text \| 3   \| 30  \| 12× \| |
| S34 | Wikipedia:Signs of AI writing | Wikipedia（en.wikipedia.org） | <https://en.wikipedia.org/wiki/Wikipedia:Signs_of_AI_writing> | snippet_only | Words to watch: Additionally (especially beginning a sentence),[14][15] align with,[12][16] boasts (meaning "has"),[17] bolstered,[16] crucial,[1][14][15] deep dive,[18] delve,[12][16][1][19] emphasizing,[12][16] endurin… |
| S35 | AIGC风格词大全：哪些表达最容易触发AI检测？ | 意得辑 Editage（editage.cn） | <https://www.editage.cn/sci-writing/6791/> | snippet_only | 开头类：”值得注意的是”、”不言而喻”、”毋庸置疑”，每一段都用一个，阅稿人读三段就腻了。 |
| S36 | AI写小说的套路被扒光了：Claude爱平铺，GPT总做梦，Gemini只会“他如何如何”（StoryScope 论文报道） | 钛媒体（tmtpost.com） | <https://www.tmtpost.com/8008644.html> | page_fetched | 他感到胸口发紧，冷汗顺着脊背滑落，周围的灯光似乎暗了下来。空气中弥漫着一种说不清的气息，像雨后的泥土，又像某种古老的记忆。 |

**来源统计**：36 条来源条目、36 个独立 URL、17 个独立域名；状态分布 `page_fetched=13`、`snippet_only=23`、`blocked=0`；≥10 个独立公开来源的目标已满足（其中 Wikipedia/百度百科/今日头条/意得辑及若干 GitHub 文件只能保留摘要，已在表中如实标注）。

## 4. 红线 → 来源映射（130 条）

**kind 分布**：`word=34`、`phrase=34`、`regex=54`、`format=8`；**交叉来源（≥2 个来源）=66 条，单源=64 条**（下表“来源数”列为 1 的即单源条目；单源条目已在 corpus 的 `note` 中尽量写明“单源”，便于后续补第二来源）。每条规则的 `pattern`、`note`、`exceptions`、`introduced_in` 以 corpus.json 为准；`word/phrase` 用字面匹配，`regex` 用 `new RegExp(pattern, 'g')`，`format` 用 `format:<id>` 走 `runAiFlavorFormat`。

| key | kind | pattern | source_refs | 来源数 |
| --- | --- | --- | --- | --- |
| zh_word_fangfu | word | `仿佛` | S13, S14, S16, S18 | 4 |
| zh_word_weiyi | word | `微微` | S13, S14, S16, S17, S18 | 5 |
| zh_word_huanhuan | word | `缓缓` | S14, S16, S17, S18 | 4 |
| zh_word_bujin | word | `不禁` | S14, S15, S16, S17, S18 | 5 |
| zh_word_yisi | word | `一丝` | S13, S15, S16, S18 | 4 |
| zh_word_yimo | word | `一抹` | S16, S17, S18 | 3 |
| zh_word_qingqing | word | `轻轻` | S13, S14, S16, S17, S18 | 5 |
| zh_word_dandan | word | `淡淡` | S13, S14, S16, S17, S18 | 5 |
| zh_word_wanru | word | `宛如` | S13, S14, S16, S18 | 4 |
| zh_word_wannuo | word | `宛若` | S14, S16, S18 | 3 |
| zh_word_youyu | word | `犹如` | S13, S16, S18 | 3 |
| zh_word_yingrulian | word | `映入眼帘` | S14, S18 | 2 |
| zh_word_xinzhongandao | word | `心中暗道` | S14, S17 | 2 |
| zh_word_anzisicun | word | `暗自思忖` | S14 | 1 |
| zh_phrase_shenxixiyikouqi | phrase | `深吸一口气` | S15, S17, S18 | 3 |
| zh_phrase_querdainzhideshi | phrase | `取而代之的是` | S16, S17, S18 | 3 |
| zh_word_buzijuzhu | word | `不由自主` | S14, S17, S18 | 3 |
| zh_word_qingbuzijin | word | `情不自禁` | S14, S17, S18 | 3 |
| zh_word_zuijiaoweiyang | word | `嘴角微扬` | S14, S18 | 2 |
| zh_phrase_lianseyibian | phrase | `脸色一变` | S14, S18 | 2 |
| zh_phrase_shenxingyidun | phrase | `身形一顿` | S14 | 1 |
| zh_word_muguangruju | word | `目光如炬` | S14, S18 | 2 |
| zh_word_muguangshenshui | word | `目光深邃` | S14 | 1 |
| zh_phrase_chenshendao | phrase | `沉声道` | S14 | 1 |
| zh_phrase_zuijiaogouqi | phrase | `嘴角勾起` | S16, S18 | 2 |
| zh_phrase_yanzhongshanguo | phrase | `眼中闪过` | S16, S17, S18 | 3 |
| zh_phrase_zhijiefanbai | phrase | `指节泛白` | S13, S16, S17, S18 | 4 |
| zh_phrase_xintiaolouleiyipai | phrase | `心跳漏了一拍` | S13 | 1 |
| zh_word_xinzhongyidong | word | `心中一动` | S17 | 1 |
| zh_phrase_kongqizhongmimanzhe | phrase | `空气中弥漫着` | S13, S21, S22, S36 | 4 |
| zh_phrase_kongqifangfuguning | phrase | `空气仿佛凝固` | S13 | 1 |
| zh_phrase_congzheyikeqi | phrase | `从这一刻起，一切都将不同` | S15 | 1 |
| zh_word_funeng | word | `赋能` | S08, S13, S23, S35 | 4 |
| zh_word_shengeng | word | `深耕` | S23 | 1 |
| zh_word_jujiao | word | `聚焦` | S23 | 1 |
| zh_word_zhuli | word | `助力` | S08, S23 | 2 |
| zh_word_dazao | word | `打造` | S23 | 1 |
| zh_word_yinling | word | `引领` | S23 | 1 |
| zh_word_quanfangwei | word | `全方位` | S13, S23 | 2 |
| zh_word_duoweidu | word | `多维度` | S13, S23 | 2 |
| zh_word_yizhanshi | word | `一站式` | S23 | 1 |
| zh_word_bihuan | word | `闭环` | S08, S23, S35 | 3 |
| zh_word_zhuashou | word | `抓手` | S23 | 1 |
| zh_phrase_dicengluoji | phrase | `底层逻辑` | S23 | 1 |
| zh_phrase_dingcengsheji | phrase | `顶层设计` | S23 | 1 |
| zh_word_jiangbenzenxiao | word | `降本增效` | S23 | 1 |
| zh_word_tizhizengxiao | word | `提质增效` | S23 | 1 |
| zh_word_shuzhihua | word | `数智化` | S23 | 1 |
| zh_phrase_jinxingtantao | phrase | `进行探讨` | S35 | 1 |
| zh_phrase_zhankaifenxi | phrase | `展开分析` | S35 | 1 |
| zh_phrase_zhidezhuyideshi | phrase | `值得注意的是` | S07, S08, S11, S13, S19, S20, S32, S35 | 8 |
| zh_phrase_zhideyitideshi | phrase | `值得一提的是` | S07, S11, S12, S13, S19, S20 | 6 |
| zh_phrase_zongshangsuoshu | phrase | `综上所述` | S07, S08, S12, S13, S19, S20 | 6 |
| zh_phrase_zongeryanzhi | phrase | `总而言之` | S07, S13, S19, S20 | 4 |
| zh_phrase_youcikjian | phrase | `由此可见` | S13, S19, S20, S35 | 4 |
| zh_phrase_zheshiyizhe | phrase | `这意味着` | S15, S35 | 2 |
| zh_phrase_zongdeshuolai | phrase | `总的来说` | S15, S19, S20 | 3 |
| zh_phrase_budebushuo | phrase | `不得不说` | S07, S13, S20 | 3 |
| zh_phrase_buyanyueryu | phrase | `不言而喻` | S13, S35 | 2 |
| zh_phrase_haowuyiwen | phrase | `毫无疑问` | S13, S19, S20 | 3 |
| zh_phrase_suizhekejifeisufazhan | phrase | `随着科技的飞速发展` | S07 | 1 |
| zh_phrase_weilaikeqi | phrase | `未来可期` | S15 | 1 |
| zh_phrase_shimuyidai | phrase | `拭目以待` | S15 | 1 |
| zh_phrase_lairifangchang | phrase | `来日方长` | S15 | 1 |
| zh_regex_bushi_ershi | regex | `不是[^。！？\n]{1,24}而是` | S02, S03, S07, S11, S12, S24, S32 | 7 |
| zh_regex_bushi_ershi_gengshi | regex | `不是[^。！？\n]{1,20}而是[^。！？\n]{1,20}更是` | S07 | 1 |
| zh_regex_buzhishi_gengshi | regex | `不(?:只是\|仅是\|仅仅是)[^。！？\n]{1,24}(?:更是\|而是)` | S03, S24, S32 | 3 |
| zh_regex_bujin_erqie_geng | regex | `不仅[^。！？\n]{1,20}(?:而且\|并且)[^。！？\n]{1,20}更` | S07, S19 | 2 |
| zh_regex_shuzi_coupai | regex | `(?:三个关键\|四大维度\|五大法宝)` | S07 | 1 |
| zh_regex_kuaisijiedeshidai | regex | `在这个(?:快节奏\|快速发展)的时代` | S07, S13 | 2 |
| zh_regex_fangfo_yiban | regex | `(?:仿佛\|犹如\|宛若)[^。！？\n]{0,20}一般` | S16, S17 | 2 |
| zh_regex_yanzhong_shanguo | regex | `(?:眼中\|眼底\|眸中)[^。！？\n]{0,6}(?:闪过\|掠过)(?:一丝\|一抹\|几分)?` | S16, S22 | 2 |
| zh_regex_sanfa_qixi | regex | `(?:浑身\|身上)?散发着?[^。！？\n]{0,12}(?:气息\|气场)` | S17, S18 | 2 |
| zh_regex_shijian_jingzhi | regex | `时间[^。！？\n]{0,6}静止` | S13, S21, S22 | 3 |
| zh_regex_luozhen_kewen | regex | `(?:落针\|针落)可闻` | S21 | 1 |
| zh_regex_xinzhong_yongqi | regex | `心中涌起一股[^。！？\n]{0,8}难以言喻的` | S22 | 1 |
| zh_phrase_yizhongshuobuqing | phrase | `一种说不清道不明的感觉` | S22 | 1 |
| zh_phrase_fangfo_wusheng | phrase | `仿佛在无声地诉说着什么` | S22 | 1 |
| zh_phrase_xiangshi_shuogei | phrase | `像是在说给自己听` | S22 | 1 |
| zh_regex_shishishang | regex | `(?:^\|[\r\n])[ \t\u3000❌*•#>-]*(?:事实上\|["“]事实上["”])` | S22 | 1 |
| en_regex_delve | regex | `\b[Dd]elve(?:s\|d\|ing)?\b` | S01, S05, S06, S31, S33, S34 | 6 |
| en_regex_tapestry | regex | `\b[Tt]apestry\b` | S05, S06, S34 | 3 |
| en_regex_underscore | regex | `\b[Uu]nderscore(?:s\|d\|ing)?\b` | S01, S06, S34 | 3 |
| en_regex_underscore_importance | regex | `\b[Uu]nderscore[ds]? the importance of\b` | S01 | 1 |
| en_regex_pivotal | regex | `\b[Pp]ivotal\b` | S01, S05, S06, S34 | 4 |
| en_regex_intricate | regex | `\b[Ii]ntricate\b` | S01, S06, S34 | 3 |
| en_regex_meticulous | regex | `\b[Mm]eticulous(?:ly)?\b` | S01, S34 | 2 |
| en_regex_showcase | regex | `\b[Ss]howcas(?:e\|es\|ed\|ing)\b` | S01, S05, S06, S34 | 4 |
| en_regex_vibrant | regex | `\b[Vv]ibrant\b` | S06, S34 | 2 |
| en_regex_testament | regex | `\b[Tt]estament\b` | S06, S34 | 2 |
| en_phrase_plays_pivotal_role | phrase | `plays a pivotal role` | S01 | 1 |
| en_regex_provides_valuable_insights | regex | `\b[Pp]rovides valuable insights into\b` | S01 | 1 |
| en_regex_highlights_importance | regex | `\b[Hh]ighlights? the importance of\b` | S05 | 1 |
| en_regex_in_the_realm_of | regex | `\b[Ii]n the realm of\b` | S25 | 1 |
| en_regex_in_the_landscape_of | regex | `\b[Ii]n the landscape of\b` | S25 | 1 |
| en_regex_navigate_landscape | regex | `[Nn]avigate the landscape` | S05 | 1 |
| en_regex_rich_tapestry | regex | `\b[Rr]ich tapestry of\b` | S05 | 1 |
| en_regex_align_with | regex | `\b[Aa]lign with\b` | S06, S34 | 2 |
| en_regex_deep_dive | regex | `\b[Dd]eep dive\b` | S34 | 1 |
| en_regex_furthermore | regex | `\b[Ff]urthermore\b` | S10 | 1 |
| en_regex_additionally | regex | `\b[Aa]dditionally\b` | S06, S34 | 2 |
| en_regex_not_just_but | regex | `\b[Nn]ot just\b[^.!?\n]{1,60}\b(?:but\|it['’]s)\b` | S06, S33, S34 | 3 |
| en_regex_not_merely_its | regex | `\b[Nn]ot merely\b[^.!?\n]{1,60}[,;]\s*it['’]s\b` | S06 | 1 |
| en_regex_is_not_just_a_it_is | regex | `\b[Ii]s not just a\b[^.!?\n]{1,30}\bit is\b` | S10 | 1 |
| en_regex_less_like_more_like | regex | `\b[Ll]ess like\b[^.!?\n]{1,30}\band more like\b` | S10 | 1 |
| en_regex_not_simply | regex | `\b[Nn]ot simply\b` | S10 | 1 |
| en_regex_matters_because | regex | `\b[Mm]atters because\b` | S10 | 1 |
| en_regex_without_sacrificing | regex | `\b[Ww]ithout sacrificing\b` | S10 | 1 |
| en_regex_single_most | regex | `\b[Ss]ingle most\b` | S10 | 1 |
| en_regex_absolutely_essential | regex | `\b[Aa]bsolutely essential\b` | S10 | 1 |
| en_regex_it_is_important_to_note | regex | `\b[Ii]t is important to note that\b` | S06 | 1 |
| en_regex_it_is_worth_noting | regex | `\b[Ii]t is worth noting that\b` | S25 | 1 |
| en_regex_in_conclusion | regex | `\b[Ii]n conclusion\b` | S05 | 1 |
| en_regex_serves_as_testament | regex | `\b[Ss]erves as a testament\b` | S06 | 1 |
| en_regex_i_hope_this_helps | regex | `\bI hope this helps\b` | S06 | 1 |
| en_regex_certainly_heres | regex | `\bCertainly! Here['’]s` | S33 | 1 |
| en_regex_youre_absolutely_right | regex | `\bYou['’]re absolutely right\b` | S06 | 1 |
| en_regex_let_me_know_if_youd_like | regex | `\bLet me know if you['’]d like\b` | S06 | 1 |
| en_regex_future_looks_bright | regex | `\b[Tt]he future looks bright\b` | S06 | 1 |
| en_regex_exciting_times_lie_ahead | regex | `\bExciting times lie ahead\b` | S06 | 1 |
| en_regex_crucial_to_note_that | regex | `[Cc]rucial to note that` | S33 | 1 |
| en_regex_in_todays_fast_paced_world | regex | `[Ii]n today['’]s fast-paced world` | S33 | 1 |
| fmt_markdown_bold | format | `format:markdown-bold` | S06, S29, S33 | 3 |
| fmt_markdown_bullet_list | format | `format:markdown-bullet-list` | S06, S29, S33 | 3 |
| fmt_inline_header_list | format | `format:inline-header-list` | S06 | 1 |
| fmt_title_case_heading | format | `format:title-case-heading` | S06, S26 | 2 |
| fmt_emoji_decorated_line | format | `format:emoji-decorated-line` | S06, S33 | 2 |
| fmt_em_dash_overuse | format | `format:em-dash-overuse` | S06, S28, S10, S04, S30, S09 | 6 |
| fmt_ordinal_sequence_cn | format | `format:ordinal-sequence-cn` | S07, S08, S11, S12, S17, S19, S20, S36 | 8 |
| fmt_list_of_three_en | format | `format:list-of-three-en` | S27, S05, S06, S33 | 4 |

说明：

- 所有规则都有来源正例（测试 C1–C3 会逐条验证：`word/phrase` 的字面确实出现在被引用来源摘录中；`regex` 能在至少一条被引用来源摘录中匹配；`format` 能在至少一条来源摘录上命中）。
- 所有规则都有正常句负例（测试 D1），并且 `regex` 均通过 `ai/editing/regex-safety.mjs` 的结构安全静态检查（嵌套量词 / 重复选择分支 / 可选组被重复 / 重叠的连续可变原子 / 无外层量词的分组连续量化 / 反向引用；第四轮 R4-04/R4-05：选择分支按「长度不等 / 可空 / 首字符相交」计入分支因子，`(a|aa)` 多次拼接被拒而 `(?:而且|并且)` 这类固定等长枚举仍稳定；边界重叠只看前一原子的末字符与后一原子的首字符，有界原子乘有限因子，`(?:^|\n)\s*`、`^\s*(?:#+\s*)?(?:第…章)`、`(?:第…章)[\s\S]{0,30}` 这类合法正则不被误拒；合法可选组与分组量词如 `(?:foo)?\s*bar`、`(ab)+c+` 同样不被误拒；第五轮 R5-01 修正“稳定枚举”判据：固定同长不再是因子 1 的依据，字符类按 UTF-16 码元区间精确判交（`[a-z]` 与 `[m]` 相交），只有分支首字符两两可证明不相交时才按稳定枚举放行——`(a|a)+`、`(?:ab|ab)+`、`(?:ab|a.)+`、`(?:[ab]|a)+`、`(?:[a-z]|[m])+`、`(?:a|a){2,}b` 等歧义分支被重复量词包裹一律拒绝，嵌套组歧义不受 `{1}` 包裹影响向上传播；ES2025 内联修饰组 `(?ims-ims:...)` 被正确解析并携带 `ignoreCase` 作用域（`(?i:a|a)+`、`(?i:a|A)+`、`(?i:[a-z]|[m])+` 等歧义重复组一律拒绝；`(?i:deepseek)` 等无歧义写法仍放行；未知 `(?...` 语法保守拒绝）；`(?:……|——)+`、`(a|b)+`、`(?:ab|cd)+` 等首字符确实互斥的枚举仍放行；`(a|aa)+`、`(a|b?)+` 仍被拒；测试 B10/A14a–e/B22b2/B22c2）。作者自定义正则另在扫描时复验（旧库病态规则跳过并记录），扫描文本上限为 `CUSTOM_REGEX_TEXT_MAX_CHARS = 4000`（第二轮 NR-09）。`format` 的规则阈值与边界单测见测试 F 节。
- 宽泛模式的收窄处理：
  - `事实上` 按来源 S22 的“作为段落开头”判据实现：行首可带列表符号/❌ 标记，`事实上` 本身可被成对引号括起（来源摘录 `❌ "事实上"作为段落开头` 的写法）；句中 `事实上，`、对白中只带单侧引号的 `“事实上，我早就知道。”` 不误伤（第二轮 NR-15 收窄：旧分支 `事实上(?=["“])` 会在句中对白里误报）。`然而`（来源 S22 说全文最多 2 次，属密度判断）与 `此外/另外` 等高频连接词未做单次命中规则，见 §5.3；`毫无疑问` 已在 §4 作为短语规则收录（`zh_phrase_haowuyiwen`），不在"刻意未收录"之列；
  - `en_regex_crucial_to_note_that`、`en_regex_in_todays_fast_paced_world`、`en_regex_navigate_landscape` 去掉了边界断言，以适配来源表格中连写的摘录（`Certainly! Here'sTells...` 等），并在 `note` 中写明；
  - `format:em-dash-overuse` 只在全文 ≥3 次长破折号时返回位置，避免把中文对话里正常的单次 `——` 当成线索；
  - `format:list-of-three-en` 只匹配恰好三项的 `A, B, and C` / `A, B and C`：第二/第三项允许可选冠词（`a map, a compass, and a flashlight` / `pens, paper and a notebook` 命中，NR-14 修正旧实现把冠词当半截第三项而漏报）；第三项后紧跟 `,` 或 ` and ` 不命中（`A, B and C and D`、四项并列 `A, B, C, and D` 均不误报）；两项并列不命中；
  - `format:ordinal-sequence-cn` 要求“首先→其次→最后”按顺序且在相邻两步 200 字窗口内同现，缺项、逆序或超窗口不命中；
  - `format:markdown-bullet-list` 将连续列表行合并为一块；`format:title-case-heading` 对 Markdown 标题与无 `#` 的冒号标题（来源 S26 的 `Global Context: Critical Mineral Demand` 形态）生效，且实词首字母大写比例需 ≥75%；冒号分支还要求冒号左侧本身是 Title Case 短语、不含引号、句末无标点（`He said: "Yes, I Am."` / `One rule: Never Look Back.` / `她轻声说：Good Night My Love` 等对白与普通句不误伤，NR-13）；`format:emoji-decorated-line` 覆盖行首、标题与列表项（含 `- **标题：** 🚀`）的装饰性 emoji，普通句中的 emoji 不误伤。

## 5. 未验证、未收录与语义线索说明

### 5.1 抓取状态与未验证项

- 36 条来源中 **23 条为 `snippet_only`**（无 `blocked` 条目）：包括 3 个新闻/百科页面（百度百科 403、今日头条动态页空正文、意得辑正文截断）与 20 个 GitHub / Wikipedia / CDN 文件（`web_fetch` 对这些域名 `fetch failed`，Playwright 因本机 `EPERM` 不可用，`curl.exe` 返回 `HTTP 000`）。这些条目的摘录均为搜索结果摘要的**逐字截取**，只用于证明对应词/句/格式在公开来源页面的摘要中确实出现；若后续能抓取全文，应升级为 `page_fetched` 并复核摘录。
- 代码仓库来源多数是社区整理的“AI 味清单 / skill 文档”（部分明确基于 Wikipedia:Signs of AI writing），**不是同行评审研究**；S01（AJE 报道 Scientometrics 研究）、S10（Graphite AI Tells 研究）、S33（Pangram 数据）、S36（StoryScope 论文报道）是数据/研究类来源。台账不把社区清单的频次结论当科学定论。

### 5.2 来源写明、但本轮只作语义线索（未伪装成确定性规则）

以下是来源中确实出现的 AI 味特征，但判断需要语义、密度或上下文，**没有**做成单次命中的 `regex/format`（其中一部分有对应短语规则，如“空气仿佛凝固”“从这一刻起，一切都将不同”已收录）：

| 线索 | 来源 | 未做确定性规则的原因 |
| --- | --- | --- |
| 每段结尾强行升华 / 结尾总结腔（“总而言之式”） | S07、S15、S04、S05、S33 | 需要判断段落是否“升华/重复前文”，无固定词面；仅对固定短语（综上所述/总而言之/未来可期等）做了规则 |
| “总分总”结构、开场先认可用户→分点→总结 | S04、S11、S12、S19 | 篇章结构判断，必须语义/结构分析 |
| 给普通词语加引号以示强调 | S11、S12 | 与中文正常引号、对话引号高度混淆，单独规则误伤大 |
| “精确到离谱的数字”（如“嘴角上扬了12.8度”） | S11、S12 | 需要判断数字是否不必要地精确，非词表 |
| 过度身体化 / 五感堆砌（“胸口发紧、冷汗直流、灯光变暗、空气中弥漫着某种气息”） | S36、S13 | 单项可能合理，需判断是否用生理反应替代情绪；S36 报 81% AI 用生理感受/身体隐喻表达情绪 |
| 角色声音同质化 / 对话标签同质 | S14、S18、S22 | 需要比较多个角色的对白，非单句匹配；仅收录了“沉声道”等具体标签 |
| 句长均匀、段落长度均匀、句首重复 | S08（“均匀段落”“开头重复”）、S15（“句长均匀”“段落均匀”） | 需要统计分布与阈值，未做本轮确定性规则 |
| 虚设反驳前提、“先否定再转折”的语义（不是 A 而是 B 无前提） | S02、S03、S11、S12、S24 | 句式本身有 `zh_regex_bushi_ershi` 线索；“是否虚设靶子”需语义判断 |
| 具体性缺失 / 空泛形容词（深刻的洞察、独特的魅力等） | S07、S05、S36 | 形容词范围开放，需语义判断；只收录了来源列出的固定词（赋能/闭环等） |
| 段尾否定小尾巴（“……，不是猜的”）、“这不意味着 X。它意味着 Y。” | S24 | 需要判断是否在否定一个没人主张的观点；本轮未收录（避免过宽正则） |
| “然而”作为段落开头（来源称全文最多 2 次） | S22 | 属密度阈值；`然而` 在正常中文里也高频，单次规则误伤大 |
| 破折号 / 冒号 / 引号整体滥用 | S09、S29、S32 | 只有长破折号做了 ≥3 阈值规则；中文对话冒号/引号属正常标点，未做 |
| 公众号/小红书“AI 味”模因（“接住你”等） | S03 | 口语模因，未在小说清单中交叉；单独来源不足，未收录 |

### 5.3 刻意未收录的高误伤词（来源里有，但需密度或上下文）

- 中文：`此外`、`另外`、`然而`、`因此`、`似乎`、`显然`、`或许`、`可见`、`同时`、`进一步`、`持续`、`不断`、`日益`、`显著`、`深入`、`全面`、`系统`、`核心`、`关键`、`进行`、`作为` 等。它们在 S13/S19/S20/S23/S32 等来源中被列为“高频/连接词/空泛词”，但来源本身也写着“单个出现正常，一段话里出现 3 个以上就很 AI”（S23）或“不是要逐词消灭，是要建立敏感度”（S20）；做成单次命中会大面积误伤正常小说叙述与人物口语，故只在台账记录，不进入本轮红线。`事实上` 仅收录了来源 S22 明确限定的“段落开头”规则（见 §4 说明），未收录句中单字词命中；`毫无疑问` 已作为固定短语规则收录（`zh_phrase_haowuyiwen`），不在本清单内。`此外` 等如需检测，应作为“连接词密度”格式由后续评估。
- 英文：`crucial`、`robust`、`valuable`、`key`、`interplay`、`garner`、`fostering`、`enhance`、`enduring`、`emphasizing`、`boasts`、`realm`、`landscape`（academic abstract noun）、`highlight` 等（S06/S34）。这些词在普通英语中很常见，做成词级单次命中误伤大；本轮保留了风险更低的 `delve`、`tapestry`、`underscore`、`pivotal`、`intricate`、`meticulous`、`showcase`、`vibrant`、`testament` 以及 `underscore the importance of`、`plays a pivotal role`、`in the realm of`、`navigate the landscape` 等固定搭配。

### 5.4 时效性与可靠性提醒（来源自身的反证）

- **破折号已不是稳定信号**：S10（Graphite 2026）明确说“GPT-6 Astra uses em dashes about one-eighth as often as human writers, Claude Opus 5 uses them at about the human rate, and Gemini 3.1 Pro has nearly stopped using them”；S04 报道 Claude 长破折号使用量暴跌 99%；S30 把 em-dash 链改为“model-dependent tell”；S09 也说模型在减少破折号。因此 `fmt_em_dash_overuse` 仅在 `note` 里保留为**弱线索**，不应当作“这是 AI 写的”的证据。
- **delve 等词在退潮**：S31 指出 “*delve* dropped off sharply in 2025”，Wikipedia S34 的 AI vocabulary 按模型时代（GPT-4 / GPT-4o / GPT-5）分层；本轮保留 `delve` 但 `note` 注明“2025 年后已减少，仅作线索”。
- **“不是……而是……”有正常人类用法**：S02、S03 既说它是 AI 写作标识，也承认它是人类常用、有力量的句式；S03 报道 Pangram 说 “Not just X, but Y” 在 AI 文本中约为人类三倍；S24 说它是“只摆姿势不给信息”的最强破绽之一。因此 `zh_regex_bushi_ershi` 的 `note` 明确要求按频率与是否“虚设靶子”复核，不是禁词。
- **词表随模型版本移动**：S34 按 GPT-4 / GPT-4o / GPT-5 分层，S30 是 2026 年更新清单，S10 说 65% tells 是模型家族独有。本目录的 `introduced_in` 统一为 `2026-12-19.1`，以后更新应递增版本并保留旧版来源；不要把本版当永久有效。
- **单源规则**：64 条规则只有 1 个来源（见 §4 表来源数=1），其中不少来自社区 skill 文档（如 S07、S13、S16–S18、S21–S23、S25–S28、S33 单独段落）。它们满足“有来源可追溯”，但证据强度弱于 66 条交叉来源规则；后续扩充时优先为单源条目补第二来源。

### 5.5 本轮未覆盖的内容

- 中文“三段式排比”的通用格式（如无“不是/而是/更是”“不仅/而且/更”标记的 `A，B，C` 三连）未做确定性检测；只做了来源点名的两种带标记句式（`zh_regex_bushi_ershi_gengshi`、`zh_regex_bujin_erqie_geng`）与英文 `format:list-of-three-en`。
- 中文弯引号、破折号之外的标点密度（冒号、分号、引号）、“满屏加粗”的阈值统计、`> 提示框`、分割线、表格塞信息等排版线索（S29 提及）只做了 Markdown 加粗/列表/标题/emoji 的可判定子集，没有做 Markdown 表格、分割线、引用块检测。
- “中文 AI 味”的学术/语料统计研究未能检索到可抓取的公开全文（只找到二手科普与社区清单）；S01/S10/S33/S34 是英文研究/数据，S36 是英文论文的中文报道。中文词表主要依赖社区来源与中文媒体转述，后续若有可抓取的中文语料论文应补入。
- G6 研究阶段未改 `server.js`、`db.js`、`public/app.js`、`ai/one-click-book/autopilot/engine.mjs`、`ai/writing/policy.mjs`；服务端接入与扫描行为由 G1 完成（离线验收见 `scripts/test-redline-scan.mjs`）。

## 6. 服务端扫描接入说明（供 G1，按 2026-12-19 契约 §6/§10）

1. **导入与导出**（`ai/editing/ai-flavor-redlines.mjs`）：
   - `AI_FLAVOR_REDLINE_VERSION = '2026-12-19.1'`；
   - `SOURCED_AI_FLAVOR_REDLINES`：数组，条目字段 `key / kind / pattern / note / exceptions / source_refs / introduced_in`，`kind ∈ {word, phrase, regex, format}`；
   - `AI_FLAVOR_CORPUS`：`{ version, retrieved_at, search, sources, redlines }`（与 JSON 同源）；
   - `matchAiFlavorRule(rule, text)`：参考实现，返回 `[{ index, sample, length }]`；`exceptions` 语义与 `server.js` 的 `scanAgainstRedlines` 对齐（word/phrase 命中位置附近与豁免词重叠即跳过；regex 命中串包含豁免词即跳过）。
2. **pattern 形式**：
   - `word` / `phrase`：字面字符串（`indexOf` 匹配；大小写敏感，中文无需 flags）；
   - `regex`：JavaScript 正则源串，按 `new RegExp(pattern, 'g')` 编译（无 flags 参数，英文大小写已在模式里用 `[Dd]` 等方式覆盖；**不要使用 `\p{…}` 等需要 `u` flag 的语法**）；长度均 ≤500，并通过 `checkRedlineRegexSafety` 结构安全静态检查（嵌套量词 / 重复选择分支 / 连续重叠量词 / 反向引用）；作者自定义正则扫描文本上限 4000 字符；
   - `format`：`format:<id>`，`id` 取自 `AI_FLAVOR_FORMATS` 的 8 个键：`markdown-bold`、`markdown-bullet-list`、`inline-header-list`、`title-case-heading`、`emoji-decorated-line`、`em-dash-overuse`、`ordinal-sequence-cn`、`list-of-three-en`。
3. **format 返回结构**：`runAiFlavorFormat(pattern, text)` → `[{ index, sample, length }]`：
   - `index` 为命中在**原文**中的起始位置（0 基，JS 字符串下标）；
   - `length` 为命中长度（`>=1`）；
   - `sample === text.slice(index, index + length)`；
   - 结果按 `index` 升序；未知 / 非法 pattern 或空文本返回 `[]`（不抛错）。
   注意：`format` 函数接收的是调用方传入的文本；若服务端 `skip_dialogue=true` 会先剥离引号内对话，应把剥离后的文本传给 `runAiFlavorFormat`（与现有 `clean` 变量一致）。`index` 是相对传入文本的位置，不是原始章节正文的位置——需要原文位置时传入未剥离文本或建立偏移映射。
4. **接入建议（G1 实施）**：
   - `VALID_REDLINE_KINDS` 增加 `'format'`（当前只有 word/phrase/regex）；`replaceRedlines` 校验 `format` pattern 形如 `format:<id>` 且 `id` 已实现（可 import `AI_FLAVOR_FORMATS` 或复用 `runAiFlavorFormat`）；
   - `scanAgainstRedlines` 在 `r.kind === 'regex'` 分支之前/之后增加 `r.kind === 'format'` 分支：调用 `runAiFlavorFormat(pattern, clean)`，命中数 `hits.length`，`sample` 取首条 `sample`；`exceptions` 对 format 不适用（当前所有 format 规则 `exceptions: []`）；
   - 种子/迁移：可由 `ai/editing/redline-catalog.mjs` 读取 `SOURCED_AI_FLAVOR_REDLINES`，在既有 `seedRedlinesIfEmpty` 之外用 `app_settings` 版本键（如 `redlines_sourced_version = '2026-12-19.1'`）做一次性追加，**不要覆盖作者已有红线**；`introduced_in` 用于把新增条目合并进旧库；
   - `renderStyleContract` 可把 `kind === 'format'` 渲染为 `[AI 味格式] <pattern>（<note>）`，或按 `id` 映射成中文名（如“长破折号 ≥3 次”“首先-其次-最后结构”“英文三项并列”）；UI 命中列表按契约 §7.8 支持显示来源信息（可用 `source_refs` 关联 `AI_FLAVOR_CORPUS.sources` 的 URL/标题，接口返回处由 G1 决定字段）；
   - 扫描顺序、计数去重、每篇 100 万字符上限沿用 `scanAgainstRedlines` 既有逻辑；如需同时显示位置，format 分支天然带 `index/length`，其他 kind 目前只返回 `count/sample`，是否扩展由 G1 决定。
5. **测试**：G5 可在 `scripts/test-canon-boundary.mjs` 中直接 import `SOURCED_AI_FLAVOR_REDLINES` / `runAiFlavorFormat` 验证新类型、误伤与迁移；本组离线测试独立运行：`node scripts/test-ai-flavor-redlines.mjs`（当前 40 项断言全过）。G6 未改服务端，因此未对 HTTP 扫描做集成验证。

## 7. 测试与维护

- 运行：`node scripts/test-ai-flavor-redlines.mjs`（零模型、零网络、离线；失败退出码非 0）。当前输出：`通过 40 / 失败 0`。
- 测试覆盖：
  - A：版本/导出一致性、来源字段完整性、来源数 ≥10、`page_fetched` 数量、关键词中英文、检索日期；
  - B：key 唯一、kind 合法、pattern/note、exceptions、`source_refs` 存在且 quote 非空、`introduced_in`、format pattern、regex 可编译且通过结构安全检查（嵌套量词 / 重复选择分支 / 连续重叠量词 / 反向引用）、负例映射覆盖全部 key；
  - C：**来源正例**——每条规则至少在一条被引用来源的 `quote` 或 `extra_quotes` 中命中；字面规则额外验证 pattern 字面出现在来源摘录；命中结构 `index/length/sample` 与原文切片一致；
  - D：**正常句负例**——全部 130 条规则各有 1 条正常句且 0 命中；
  - E：`exceptions` 豁免（“一丝不苟”不触发“一丝”）；
  - F：8 个 format 实现的存在性、未知 pattern、各格式正例/负例/边界（含破折号 2 vs 3、中文 `——` 计 1 次、`--` 与 `---` 区分、先其次后顺序与 200 字窗口、列表分块、Title Case 阈值）；
  - G：来源数、状态分布、独立 URL/域名、红线总数与 kind 分布、交叉/单源数。
- 新增条目流程（后续维护）：先补 `sources`（含 URL、状态、逐字摘录）→ 在 `redlines` 增加规则并填 `source_refs`，把 `introduced_in` 改成新版本号 → 同步更新本文件表格与测试负例映射 → 运行测试确认全过。
- **版本纪律**：修改任何既有规则或新增规则都应递增 `version`（当前 `2026-12-19.1`），并保留旧版来源；不得为让测试通过而删除、弱化来源摘录或负例（与项目 AGENTS.md 的“不得删除/弱化测试”一致）。
