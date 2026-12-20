#!/usr/bin/env node
/**
 * 叙事核心模块（ai/narrative/**）的离线断言（G4，2026-12-19 契约 §5）。
 *
 * 为什么零模型、零依赖也要单列一套：
 *   1. 这些块是直接拼进生成/审稿 prompt 的规则文本，判据漂移（比如又写回「每章至少一次闲笔」）
 *      不会报错，只会悄悄把模型带偏——必须用字面断言把关键约束钉住。
 *   2. 支线调度与伏笔筛选是确定性算法，边界（空数据、无当前章、后续章目标外泄、上限）必须可复现；
 *      一组断言跑下来几毫秒，不进 CI 的模型计费面。
 *
 * 用法：node scripts/test-narrative-core.mjs
 */
import assert from 'node:assert/strict'
import {
  TONE_KEYS,
  normalizeTone,
  defaultToneFor,
  resolveTone,
  resolveGenreKey,
  inferWorldMode,
  buildRhythmBlock,
} from '../ai/narrative/rhythm.mjs'
import { dueSubplots, buildThreadBlock, MAX_DUE_SUBPLOTS } from '../ai/narrative/threads.mjs'
import {
  MAX_NEW_FORESHADOWS,
  buildForeshadowGuide,
  buildForeshadowBlock,
  selectForeshadowCandidates,
  foreshadowKey,
} from '../ai/narrative/foreshadow.mjs'
import { buildNarrativeBlocks } from '../ai/narrative/index.mjs'
import { resolveGenreKey as contractResolveGenreKey, resolveWorkContract } from '../ai/genre/contract.mjs'

let passed = 0
let failed = 0
const failures = []
const queue = []
const test = (name, fn) => queue.push({ name, fn })

const ALL_TONE_KEYS = ['humor', 'meme', 'teasing', 'slack']
const LIGHT_TONE = { humor: 'light', meme: 'light', teasing: 'light', slack: 'light' }

// ── 手感（tone）────────────────────────────────────────────────────────────────

test('NC-01 TONE_KEYS 与 normalizeTone 的基础契约', () => {
  assert.deepEqual(TONE_KEYS, ALL_TONE_KEYS)
  assert.deepEqual(normalizeTone(), LIGHT_TONE)
  assert.deepEqual(normalizeTone(null), LIGHT_TONE)
  assert.deepEqual(normalizeTone({}), LIGHT_TONE)
  assert.deepEqual(normalizeTone('{}'), LIGHT_TONE)
  assert.deepEqual(normalizeTone('not-json'), LIGHT_TONE)
  // 合法值（含 high）保留；忽略大小写与首尾空白
  assert.deepEqual(normalizeTone({ humor: 'off', meme: 'HIGH', teasing: ' medium ', slack: 'off' }), {
    humor: 'off', meme: 'high', teasing: 'medium', slack: 'off',
  })
  // 非法值回 light
  assert.deepEqual(normalizeTone({ meme: 'mega' }), LIGHT_TONE)
  assert.deepEqual(normalizeTone({ humor: 'off', meme: 'mega' }), {
    humor: 'off', meme: 'light', teasing: 'light', slack: 'light',
  })
  // 始终恰好四键；不修改入参、不共享引用
  const raw = { humor: 'off', extra: 'x' }
  const a = normalizeTone(raw)
  const b = normalizeTone(raw)
  assert.deepEqual(Object.keys(a).sort(), ALL_TONE_KEYS.slice().sort())
  assert.notEqual(a, b)
  a.meme = 'high'
  assert.equal(b.meme, 'light')
  assert.deepEqual(raw, { humor: 'off', extra: 'x' })
})

test('NC-02 defaultToneFor 的题材差异与 realistic 口径', () => {
  for (const genre of ['romance', 'urban', 'comedy', 'xuanhuan', 'general', '']) {
    assert.deepEqual(defaultToneFor({ genre }), LIGHT_TONE, `genre=${genre}`)
    assert.deepEqual(defaultToneFor({ genre, worldMode: 'realistic' }), LIGHT_TONE, `realistic genre=${genre}`)
  }
  for (const genre of ['mystery', 'history']) {
    assert.deepEqual(defaultToneFor({ genre }), { humor: 'light', meme: 'off', teasing: 'light', slack: 'light' }, `genre=${genre}`)
  }
  // 中文题材文本也能映射到 canonical key
  assert.equal(resolveGenreKey('悬疑推理'), 'mystery')
  assert.equal(resolveGenreKey('历史'), 'history')
  assert.equal(resolveGenreKey('都市言情'), 'romance')
  assert.equal(resolveGenreKey('玄幻'), 'xuanhuan')
  assert.equal(resolveGenreKey('喜剧'), 'comedy')
  assert.equal(defaultToneFor({ genre: '悬疑' }).meme, 'off')
  assert.equal(defaultToneFor({ genre: '历史' }).meme, 'off')
  // realistic 下 meme 默认仍是 light（由时代/题材文本约束，不靠关掉手感）
  assert.equal(defaultToneFor({ genre: 'urban', worldMode: 'realistic' }).meme, 'light')
  // 每次返回新对象
  const first = defaultToneFor({ genre: 'romance' })
  first.meme = 'off'
  assert.equal(defaultToneFor({ genre: 'romance' }).meme, 'light')
})

test('NC-03 resolveTone：显式 tone 只覆盖写了的键，非法值仍回 light', () => {
  // 悬疑默认 meme=off；只改 humor 不得把 meme 补成 light
  const mystery = resolveTone({ genre: 'mystery', tone: { humor: 'medium' } })
  assert.deepEqual(mystery, { humor: 'medium', meme: 'off', teasing: 'light', slack: 'light' })
  // JSON 字符串形态（DB 的 tone_json）
  assert.equal(resolveTone({ genre: '悬疑', tone: '{"meme":"medium"}' }).meme, 'medium')
  // 空对象 → 题材默认
  assert.deepEqual(resolveTone({ genre: 'mystery', tone: {} }), defaultToneFor({ genre: 'mystery' }))
  // 非法显式值 → light（契约）
  assert.equal(resolveTone({ genre: 'romance', tone: { meme: 'weird' } }).meme, 'light')
  assert.equal(resolveTone({ genre: 'mystery', tone: { meme: 'weird' } }).meme, 'light')
})

test('NC-04 buildRhythmBlock：网文手感与全部硬约束都写进文本', () => {
  const block = buildRhythmBlock()
  assert.equal(typeof block, 'string')
  for (const needle of [
    '网文', '剧情不生硬', '阅读节奏', '有功能', '日常过场', '闲笔', '生活细节', '斗嘴', '轻梗', '情绪缓冲',
    '细节拖拉', '支线小事件', '不设字数/次数配额', '复述前文', '重复盘算', '说明式注水', '角色口吻',
    '不解释笑话', '不 OOC', '腹黑', '对话与后果', '主推进', '变化', '章末钩子', '主线和支线可以交织',
    '支线触点', '修稿/审稿', '低价值冗余', '0–2', '有证据', '可回收', '不强制每章埋', '不强制每章碰支线',
  ]) {
    assert.ok(block.includes(needle), `rhythm 块缺少关键约束：${needle}`)
  }
})

test('NC-05 buildRhythmBlock：不设配额、不强制每章凑闲笔/梗（各强度一致）', () => {
  const variants = []
  for (const key of ALL_TONE_KEYS) {
    for (const level of ['off', 'light', 'medium', 'high']) {
      const block = buildRhythmBlock({ tone: { [key]: level } })
      assert.ok(block.includes('不设字数/次数配额'), `${key}=${level} 丢了不设配额`)
      assert.ok(block.includes('不强制每章碰支线'), `${key}=${level} 丢了不强制碰支线`)
      assert.ok(block.includes('不强制每章埋'), `${key}=${level} 丢了不强制埋`)
      // 不允许出现「每章至少/必须几次」这类配额措辞（「不要求每章必须有多少」这类否定句不算）
      assert.ok(!/每章至少/.test(block), `${key}=${level} 出现每章至少`)
      assert.ok(!/必须(玩梗|玩|写梗|有梗|斗嘴|闲笔)[0-9一二三四五六七八九十]/.test(block), `${key}=${level} 出现强制次数`)
      variants.push(block)
    }
  }
  // 16 种强度变体不全都相同（强度必须真的影响文本）
  assert.ok(new Set(variants).size >= 4)
})

test('NC-06 buildRhythmBlock：玩梗/腹黑强度与边界随 tone 变化', () => {
  const off = buildRhythmBlock({ genre: 'mystery' })
  assert.ok(off.includes('玩梗强度 off'))
  assert.ok(off.includes('不主动使用网络梗'))
  assert.ok(off.includes('不解释笑话'))
  assert.ok(off.includes('腹黑一律靠对话与后果体现'))
  assert.ok(!off.includes('玩梗强度 light'))

  const light = buildRhythmBlock({ genre: 'urban' })
  assert.ok(light.includes('玩梗强度 light'))
  assert.ok(light.includes('搞笑强度 light'))
  assert.ok(light.includes('打趣/腹黑强度 light'))

  const high = buildRhythmBlock({ genre: 'urban', tone: { humor: 'medium', meme: 'high', teasing: 'high', slack: 'off' } })
  assert.ok(high.includes('玩梗强度 high'))
  assert.ok(high.includes('允许高频玩梗'))
  assert.ok(high.includes('搞笑强度 medium'))
  assert.ok(high.includes('打趣/腹黑强度 high'))
  assert.ok(high.includes('松弛闲笔强度 off'))
  assert.ok(high.includes('不主动加闲笔'))
  assert.ok(high.includes('不解释笑话'))
  assert.ok(high.includes('不 OOC'))
})

test('NC-07 buildRhythmBlock：题材与世界模式感知（现实禁超自然 / 高幻想允许力量体系 / 时代约束）', () => {
  const realistic = buildRhythmBlock({ genre: '都市', worldMode: 'realistic' })
  assert.ok(realistic.includes('禁止引入超自然'))
  assert.ok(realistic.includes('现实日常禁止超自然诱导'))
  assert.ok(realistic.includes('系统'))
  assert.ok(!realistic.includes('允许完整的力量体系'))

  const highFantasy = buildRhythmBlock({ genre: 'xuanhuan', worldMode: 'high_fantasy' })
  assert.ok(highFantasy.includes('力量体系'))
  assert.ok(highFantasy.includes('允许完整的力量体系'))
  assert.ok(!highFantasy.includes('禁止引入超自然'))

  const lowFantasy = buildRhythmBlock({ genre: 'urban', worldMode: 'low_fantasy' })
  assert.ok(lowFantasy.includes('低幻想'))
  assert.ok(lowFantasy.includes('不扩大力量体系'))

  // xuanhuan 未给 worldMode 时推断为高幻想
  assert.equal(inferWorldMode('xuanhuan', ''), 'high_fantasy')
  // R4-03：异能按题材契约统一归低幻想（contract.mjs 用同一套 clues.mjs 线索）；都市异能不再被判成高幻想
  assert.equal(inferWorldMode('都市异能', ''), 'low_fantasy')
  assert.equal(resolveGenreKey('都市异能'), 'urban')
  assert.equal(inferWorldMode('古代异能', ''), 'low_fantasy')
  assert.equal(resolveGenreKey('古代异能'), 'history')
  // R4-03：裸「未来」不再把「近未来悬疑 / 未来悬疑 / 近未来都市」翻成高幻想/玄幻（与契约块 realistic 一致），
  // 只有精确题材别名「未来」与科创/星际/末世等复合线索才算高幻想。
  assert.equal(inferWorldMode('近未来悬疑', ''), 'realistic')
  assert.equal(resolveGenreKey('近未来悬疑'), 'mystery')
  assert.equal(inferWorldMode('未来悬疑', ''), 'realistic')
  assert.equal(resolveGenreKey('未来悬疑'), 'mystery')
  assert.equal(inferWorldMode('近未来都市', ''), 'realistic')
  assert.equal(resolveGenreKey('近未来都市'), 'urban')
  assert.equal(inferWorldMode('都市', ''), 'realistic')
  const inferred = buildRhythmBlock({ genre: 'xuanhuan' })
  assert.ok(inferred.includes('高幻想'))
  assert.ok(inferred.includes('力量体系'))

  // 古代/正剧不硬塞现代网络梗；穿越/现代设定允许适度使用
  const ancient = buildRhythmBlock({ genre: 'history' })
  assert.ok(ancient.includes('古代'))
  assert.ok(ancient.includes('不得硬塞现代网络梗'))
  assert.ok(ancient.includes('穿越'))
  const transmigrate = buildRhythmBlock({ genre: '穿越古代' })
  assert.ok(transmigrate.includes('现代或穿越'))
  assert.ok(transmigrate.includes('允许适量使用当代网络梗'))
  assert.ok(!transmigrate.includes('不得硬塞现代网络梗'))
  const modern = buildRhythmBlock({ genre: '都市' })
  assert.ok(modern.includes('允许适量使用当代网络梗'))
  const neutral = buildRhythmBlock({})
  assert.ok(neutral.includes('没有明确时代线索'))
  // CR-21：赛博/机甲/异能/星际等 high_fantasy 不等于「古代」，不得被反向要求“不得硬塞现代网络梗”。
  for (const g of ['赛博朋克', '机甲', '异能', '星际']) {
    const b = buildRhythmBlock({ genre: g })
    assert.ok(!b.includes('不得硬塞现代网络梗'), `${g} 不应被判为古代语境`)
    assert.ok(b.includes('允许适量使用当代网络梗'), `${g} 应按现代/未来语境处理`)
  }
  // 同时出现「古代」与「异能」时仍按古代处理（避免修 CR-21 时把带古代标记的作品误判成现代）。
  assert.ok(buildRhythmBlock({ genre: '古代异能' }).includes('不得硬塞现代网络梗'))

  // NR-16：科幻/星际/未来/太空/末世/废土/cyberpunk（含英文）→ high_fantasy + xuanhuan，不再“世界模式未指定”
  // R4-03：精确题材别名「未来」仍归 xuanhuan/high_fantasy（只有自由文本组合里的裸「未来」不再误判）。
  for (const g of ['科幻', '星际', '未来', '太空', '末世', '废土', 'cyberpunk', 'sci-fi', 'science fiction', 'futuristic']) {
    assert.equal(inferWorldMode(g, ''), 'high_fantasy', `${g} 应推断为 high_fantasy`)
    assert.equal(resolveGenreKey(g), 'xuanhuan', `${g} 应归 xuanhuan`)
    assert.ok(buildRhythmBlock({ genre: g }).includes('高幻想'), `${g} 节奏块应显示高幻想`)
  }

  // 题材手感随题材变化
  assert.ok(buildRhythmBlock({ genre: 'romance' }).includes('情感拉扯'))
  assert.ok(buildRhythmBlock({ genre: 'mystery' }).includes('信息差'))
  assert.ok(buildRhythmBlock({ genre: 'xuanhuan' }).includes('资源与代价'))
})

test('NC-08 buildRhythmBlock：contractText 透传、无副作用、输出确定', () => {
  const plain = buildRhythmBlock({ genre: 'urban' })
  assert.ok(!plain.includes('【题材契约'))
  const withContract = buildRhythmBlock({ genre: 'urban', contractText: '题材：都市｜禁止：异能、修仙' })
  assert.ok(withContract.includes('【题材契约（只读，优先于本块）】'))
  assert.ok(withContract.includes('禁止：异能、修仙'))
  const args = { genre: '悬疑', worldMode: 'realistic', tone: { meme: 'off' }, contractText: '契约正文' }
  const snapshot = JSON.stringify(args)
  assert.equal(buildRhythmBlock(args), buildRhythmBlock(args))
  assert.equal(JSON.stringify(args), snapshot)
})

// ── 支线调度 ─────────────────────────────────────────────────────────────────

const PLOTLINES = [
  { id: 1, title: '主线·成长', kind: 'main', summary: '主角一路成长', position: 0 },
  { id: 2, title: '支线·旧案', kind: 'side', summary: '多年前的一桩旧案，牵涉主角父亲', position: 1 },
  { id: 3, title: '支线·师门', kind: 'side', summary: '师门旧怨浮出水面', position: 2 },
  { id: 4, title: '支线·新邻居', kind: 'sub', summary: '刚搬来的邻居身上有秘密', position: 3 },
  { id: 5, title: '支线·还债', kind: 'side', summary: '主角欠下的一笔人情债', position: 4 },
]
const CHAPTERS = [
  { id: 101, position: 1, plotline_id: 2, title: '第一章', content: '正文内容' },
  { id: 102, position: 2, plotline_id: 5, title: '第二章', content: '正文内容' },
  { id: 103, position: 3, plotline_id: 3, title: '第三章', content: '正文内容' },
  { id: 104, position: 4, plotline_id: 1, title: '第四章', content: '' },
]

test('NC-09 dueSubplots：久未触达优先、主线不参与、默认最多 2 条', () => {
  const top = dueSubplots({ plotlines: PLOTLINES, chapters: CHAPTERS, currentChapterId: 104, planChapters: [] })
  assert.equal(MAX_DUE_SUBPLOTS, 2)
  assert.equal(top.length, 2)
  // 从未触达(4) > 第1章触达(3) > 第2章触达(2) > 第3章触达(1)
  assert.deepEqual(top.map((e) => e.id), [4, 2])
  assert.equal(top[0].lastTouchedChapterIndex, null)
  assert.equal(top[0].staleness, 4)
  assert.equal(top[1].lastTouchedChapterIndex, 1)
  assert.equal(top[1].staleness, 3)
  // 主线不出现
  assert.ok(!top.some((e) => e.id === 1))
  // 取全部看完整排序
  const all = dueSubplots({ plotlines: PLOTLINES, chapters: CHAPTERS, currentChapterId: 104, limit: Infinity })
  assert.deepEqual(all.map((e) => e.id), [4, 2, 5, 3])
  // 摘要被控制在 120 字以内
  const longSummary = '很长'.repeat(100)
  const withLong = dueSubplots({
    plotlines: [{ id: 9, title: '长摘要', kind: 'side', summary: longSummary, position: 0 }],
    chapters: [{ id: 1, position: 1, content: '' }],
    currentChapterId: 1,
  })
  assert.equal(withLong.length, 1)
  assert.ok(withLong[0].summary.length <= 120)
  assert.ok(withLong[0].summary.endsWith('…'))
})

test('NC-10 lastTouchedByPlotline 覆盖推断（Map / 对象 / 对象值）', () => {
  // 没有正文：只能靠覆盖值；X 触达第 2 章、Y 触达第 4 章 → X 更停滞，排前面
  const chapters = [
    { id: 11, position: 1, content: '' },
    { id: 12, position: 2, content: '' },
    { id: 13, position: 3, content: '' },
    { id: 14, position: 4, content: '' },
    { id: 15, position: 5, content: '' },
  ]
  const plotlines = [
    { id: 2, title: 'X', kind: 'side', summary: 'x线', position: 0 },
    { id: 3, title: 'Y', kind: 'side', summary: 'y线', position: 1 },
  ]
  const viaMap = dueSubplots({
    plotlines, chapters, currentChapterId: 15,
    lastTouchedByPlotline: new Map([[2, 2], [3, 4]]),
  })
  assert.deepEqual(viaMap.map((e) => e.id), [2, 3])
  assert.equal(viaMap[0].lastTouchedChapterIndex, 2)
  assert.equal(viaMap[1].lastTouchedChapterIndex, 4)
  // 普通对象 + 章节 id 值
  const viaObj = dueSubplots({
    plotlines, chapters, currentChapterId: 15,
    lastTouchedByPlotline: { 2: 11, 3: 13 },
  })
  assert.deepEqual(viaObj.map((e) => e.id), [2, 3])
  assert.equal(viaObj[0].lastTouchedChapterIndex, 1)
  assert.equal(viaObj[1].lastTouchedChapterIndex, 3)
  // 对象值 {chapter_id}
  const viaDetail = dueSubplots({
    plotlines, chapters, currentChapterId: 15,
    lastTouchedByPlotline: { 2: { chapter_id: 13 }, 3: { chapter_id: 11 } },
  })
  assert.deepEqual(viaDetail.map((e) => e.id), [3, 2])
  assert.equal(viaDetail[0].lastTouchedChapterId, 11)
})

test('NC-11 支线调度边界：空数据 / 无当前章 / 无支线都不抛错', () => {
  assert.equal(typeof buildThreadBlock(), 'string')
  assert.ok(buildThreadBlock().includes('不强制每章碰支线'))
  const empty = buildThreadBlock({
    plotlines: null, chapters: null, planChapters: null, currentChapterId: null,
    openForeshadows: null, lastTouchedByPlotline: null,
  })
  assert.equal(typeof empty, 'string')
  assert.ok(empty.includes('暂无登记的支线'))
  assert.ok(empty.includes('当前没有未闭合伏笔'))
  assert.ok(empty.includes('不设字数/次数配额'))
  assert.ok(empty.includes('禁止提前写后续章目标'))
  assert.deepEqual(dueSubplots(), [])
  assert.deepEqual(dueSubplots(null), [])
  assert.deepEqual(dueSubplots({ plotlines: [{ id: 1, title: '仅主线', kind: 'main', summary: 's' }], chapters: [], currentChapterId: 0 }), [])
  // 无当前章（currentChapterId 不在 chapters 里）：仍可给出候选、不抛错
  const noCurrent = buildThreadBlock({
    plotlines: [{ id: 2, title: '支线A', kind: 'side', summary: '摘要A' }],
    chapters: [{ id: 101, position: 1, plotline_id: 2, content: '正文' }],
    currentChapterId: 9999,
  })
  assert.ok(noCurrent.includes('《支线A》'))
  assert.ok(noCurrent.includes('最近触达：第 1 章'))
  // 空开伏笔与有伏笔的条数提示
  const withOpen = buildThreadBlock({ openForeshadows: [{ id: 1, summary: 'a' }, { id: 2, summary: 'b' }] })
  assert.ok(withOpen.includes('未闭合伏笔 2 条'))
})

test('NC-12 buildThreadBlock：当前章所属线 + 计划目标（仅当前章），后续章目标不泄露', () => {
  const block = buildThreadBlock({
    plotlines: [
      { id: 1, title: '主线·旧宅', kind: 'main', summary: '回到老宅' },
      { id: 2, title: '支线·铜锁', kind: 'side', summary: '铜锁里的秘密' },
    ],
    chapters: [
      { id: 11, position: 1, plotline_id: 1, content: '正文' },
      { id: 12, position: 2, plotline_id: 2, content: '' },
    ],
    currentChapterId: 12,
    planChapters: [
      { index: 2, chapter_id: 12, plotline_id: 2, goal: '本章目标：揭开铜锁的一角' },
      { index: 3, chapter_id: 13, plotline_id: 2, goal: '未来机密目标：铜锁背后是女主的身世' },
    ],
    openForeshadows: [{ id: 3, summary: '铜锁划痕' }],
  })
  assert.ok(block.includes('当前章所属线（第 2 章）'))
  assert.ok(block.includes('《支线·铜锁》（支线）'))
  assert.ok(block.includes('本章目标：揭开铜锁的一角'))
  assert.ok(block.includes('未闭合伏笔 1 条'))
  // 后续章目标绝不出现
  assert.ok(!block.includes('未来机密目标'))
  assert.ok(!block.includes('女主的身世'))
  // 当前章所属的支线不再重复出现在「可触达支线」列表；且不得误报「暂无登记的支线」（P3-12）
  assert.ok(!block.includes('1. 《支线·铜锁》'))
  assert.ok(block.includes('其余已登记的支线已在本章所属线中列出'))
  assert.ok(!block.includes('暂无登记的支线'))
  // 计划章号只露章号
  const dueJson = JSON.stringify(dueSubplots({
    plotlines: [
      { id: 1, title: '主线', kind: 'main', summary: 'M' },
      { id: 2, title: '支线', kind: 'side', summary: 'S' },
    ],
    chapters: [
      { id: 11, position: 1, plotline_id: 1, content: '正文' },
      { id: 12, position: 2, plotline_id: 1, content: '' },
    ],
    currentChapterId: 12,
    planChapters: [{ index: 4, chapter_id: 13, plotline_id: 2, goal: '未来机密目标' }],
    limit: Infinity,
  }))
  assert.ok(dueJson.includes('"plannedChapterIndex":4'))
  assert.ok(!dueJson.includes('未来机密目标'))
})

test('NC-13 buildThreadBlock：可触达列表按停滞排序、带摘要/最近触达/计划章号', () => {
  const block = buildThreadBlock({
    plotlines: PLOTLINES,
    chapters: CHAPTERS,
    currentChapterId: 104,
    planChapters: [
      { index: 4, chapter_id: 104, plotline_id: 1, goal: '当前章的计划目标' },
      { index: 6, chapter_id: 106, plotline_id: 3, goal: '绝不能提前写出的未来目标' },
      { index: 3, chapter_id: 103, plotline_id: 3, goal: '已过期的第三章目标' },
    ],
  })
  assert.ok(block.includes('可触达支线（按久未触达/停滞优先，最多 2 条'))
  assert.ok(block.includes('1. 《支线·新邻居》'))
  assert.ok(block.includes('2. 《支线·旧案》'))
  assert.ok(block.includes('最近触达：第 1 章'))
  assert.ok(block.includes('从未触及'))
  assert.ok(!block.includes('《支线·师门》'))
  assert.ok(block.includes('当前章的计划目标'))
  assert.ok(!block.includes('绝不能提前写出的未来目标'))
  assert.ok(!block.includes('已过期的第三章目标'))
  // 第 3 条（师门）在完整调度里有计划章号 6（未来章只露号），且其目标为空
  const all = dueSubplots({
    plotlines: PLOTLINES, chapters: CHAPTERS, currentChapterId: 104,
    planChapters: [
      { index: 6, chapter_id: 106, plotline_id: 3, goal: '绝不能提前写出的未来目标' },
      { index: 3, chapter_id: 103, plotline_id: 3, goal: '已过期的第三章目标' },
    ],
    limit: Infinity,
  })
  const shimen = all.find((e) => e.id === 3)
  assert.equal(shimen.plannedChapterIndex, 6)
  assert.equal(shimen.plannedChapterGoal, '')
  assert.ok(!JSON.stringify(all).includes('绝不能提前写出的未来目标'))
  assert.ok(!JSON.stringify(all).includes('已过期的第三章目标'))
  // 当前章属于支线时：所属线展示该支线，且它不再出现在可触达列表
  const sideCurrent = buildThreadBlock({
    plotlines: [
      { id: 1, title: '主线', kind: 'main', summary: 'M' },
      { id: 2, title: '支线当前', kind: 'side', summary: 'S' },
      { id: 3, title: '支线候选', kind: 'side', summary: 'T' },
    ],
    chapters: [
      { id: 11, position: 1, plotline_id: 3, content: '正文' },
      { id: 12, position: 2, plotline_id: 2, content: '' },
    ],
    currentChapterId: 12,
  })
  assert.ok(sideCurrent.includes('《支线当前》（支线）'))
  assert.ok(sideCurrent.includes('1. 《支线候选》'))
  assert.ok(!sideCurrent.includes('2. 《支线当前》'))
})

// ── 伏笔 ─────────────────────────────────────────────────────────────────────

test('NC-14 MAX_NEW_FORESHADOWS 与 selectForeshadowCandidates 过滤/去重/上限', () => {
  assert.equal(MAX_NEW_FORESHADOWS, 2)
  const changes = [
    { op: 'add', target: 'foreshadow', data: { summary: '老宅门后的铜锁' } },
    { op: 'add', target: 'foreshadow', data: { summary: '老宅门后的铜锁！' } }, // 归一化后重复
    { op: 'add', target: 'character', data: { name: '新角色' } }, // 非伏笔
    { op: 'resolve', target: 'foreshadow', id: 3, data: { summary: '已回收的旧伏笔' } }, // 不是新埋
    { op: 'update', target: 'foreshadow', id: 4, data: { summary: '更新伏笔' } },
    { op: 'add', target: 'foreshadow', data: {} }, // 无摘要
    { target: 'foreshadow', name: '无名信纸' }, // 缺省 op 视为 add，name 兜底
    { op: 'add', target: 'foreshadow', data: { summary: '第三条新伏笔' } }, // 超上限被截掉
  ]
  const picked = selectForeshadowCandidates(changes)
  assert.equal(picked.length, 2)
  assert.ok(picked[0] === changes[0])
  assert.ok(picked[1] === changes[6])
  // 不得修改入参
  assert.equal(changes.length, 8)
  // 与已存在伏笔去重（字符串或对象）
  const pickedExisting = selectForeshadowCandidates(
    [{ op: 'add', target: 'foreshadow', data: { summary: '老宅门后的铜锁' } }, { op: 'add', target: 'foreshadow', data: { summary: '银镯子' } }],
    [{ id: 1, summary: '老宅门后的铜锁。' }],
  )
  assert.equal(pickedExisting.length, 1)
  assert.equal(pickedExisting[0].data.summary, '银镯子')
  // 容错
  assert.deepEqual(selectForeshadowCandidates(null), [])
  assert.deepEqual(selectForeshadowCandidates(undefined, 'not-array'), [])
  assert.notEqual(foreshadowKey('铜锁！'), '')
  assert.equal(foreshadowKey(' 铜锁！ '), foreshadowKey('铜锁'))
})

test('NC-15 buildForeshadowGuide：0–2 条、不强制、证据/回收与题材/手感', () => {
  const guide = buildForeshadowGuide({ genre: 'mystery', tone: { meme: 'off' } })
  for (const needle of ['0–2 条', '上限 2 条', '不强制每章埋', '有证据', '可回收', '不声张', '不解释', '修稿/审稿', 'op=resolve', 'target=foreshadow', '不强制']) {
    assert.ok(guide.includes(needle), `伏笔指南缺少：${needle}`)
  }
  assert.ok(guide.includes('玩梗=off'))
  assert.ok(guide.includes('悬疑：线索要公平可推'))
  assert.ok(guide.includes('当前没有未闭合伏笔'))
  // 题材差异
  assert.ok(buildForeshadowGuide({ genre: 'romance' }).includes('关系里没说出的话'))
  assert.ok(buildForeshadowGuide({ genre: 'xuanhuan' }).includes('力量体系内的合理解法'))
  // 未闭合伏笔列表：带 id 与章号；没给章号就不乱编
  const listed = buildForeshadowGuide({
    genre: 'urban',
    openForeshadows: [
      { id: 9, summary: '铜锁上的划痕', chapter_index: 3 },
      { id: 10, summary: '一张旧照片' },
    ],
  })
  assert.ok(listed.includes('#9 铜锁上的划痕（第 3 章埋下）'))
  assert.ok(listed.includes('#10 一张旧照片'))
  assert.ok(!listed.includes('第 undefined 章'))
  // maxNew 边界与钳制
  assert.ok(buildForeshadowGuide({ genre: 'urban', maxNew: 1 }).includes('0–1 条'))
  assert.ok(buildForeshadowGuide({ genre: 'urban', maxNew: 0 }).includes('本章不新增伏笔'))
  assert.ok(buildForeshadowGuide({ genre: 'urban', maxNew: 99 }).includes('0–2 条'))
  // buildForeshadowBlock 与 guide 同义
  assert.equal(buildForeshadowBlock({ genre: ' romance ', tone: { meme: 'light' } }), buildForeshadowGuide({ genre: ' romance ', tone: { meme: 'light' } }))
  assert.equal(typeof buildForeshadowGuide(), 'string')
})

// ── 统一入口 ─────────────────────────────────────────────────────────────────

test('NC-16 buildNarrativeBlocks：返回 {rhythm, threads, foreshadow}，旧 work 行兼容', () => {
  const r = buildNarrativeBlocks({})
  assert.deepEqual(Object.keys(r).sort(), ['foreshadow', 'rhythm', 'threads'])
  for (const key of ['rhythm', 'threads', 'foreshadow']) {
    assert.equal(typeof r[key], 'string')
    assert.ok(r[key].length > 0)
  }
  // 不传/空对象/null 都不抛错
  assert.equal(typeof buildNarrativeBlocks(null).rhythm, 'string')
  // 旧 works 行（没有 genre/world_mode/tone_json 列）→ 默认值
  const legacyWork = { id: 1, title: '旧作品', default_chapter_words: 2000 }
  const legacy = buildNarrativeBlocks({ work: legacyWork })
  assert.ok(legacy.rhythm.includes('题材：通用'))
  assert.ok(legacy.rhythm.includes('世界模式：未指定'))
  assert.ok(legacy.rhythm.includes('搞笑=light'))
  assert.ok(legacy.threads.includes('不强制每章碰支线'))
  assert.ok(legacy.foreshadow.includes('0–2 条'))
  // 确定性
  assert.deepEqual(buildNarrativeBlocks({ work: legacyWork }), legacy)
})

test('NC-17 buildNarrativeBlocks：读取 works 新列（genre / world_mode / tone_json）', () => {
  const mystery = buildNarrativeBlocks({ work: { id: 2, genre: '悬疑', world_mode: 'realistic', tone_json: '{}' } })
  assert.ok(mystery.rhythm.includes('题材：悬疑'))
  assert.ok(mystery.rhythm.includes('玩梗强度 off'))
  assert.ok(mystery.rhythm.includes('禁止引入超自然'))
  // tone_json 覆盖部分键；没写的键沿用题材默认（meme 仍是 off）
  const partial = buildNarrativeBlocks({ work: { id: 2, genre: 'mystery', world_mode: 'realistic', tone_json: '{"humor":"medium"}' } })
  assert.ok(partial.rhythm.includes('搞笑强度 medium'))
  assert.ok(partial.rhythm.includes('玩梗强度 off'))
  // 显式 tone 对象
  const objTone = buildNarrativeBlocks({ work: { id: 3, genre: 'comedy', world_mode: 'realistic', tone: { meme: 'high', teasing: 'off' } } })
  assert.ok(objTone.rhythm.includes('玩梗强度 high'))
  assert.ok(objTone.rhythm.includes('打趣/腹黑强度 off'))
  // 非法 tone_json 文本 → 回落到题材默认，不抛错
  const badTone = buildNarrativeBlocks({ work: { id: 4, genre: 'history', tone_json: '{oops' } })
  assert.ok(badTone.rhythm.includes('玩梗强度 off'))
  // 旧字段/契约对象兜底：work 没有 genre 时读 work.genre_contract
  const viaContract = buildNarrativeBlocks({
    work: { id: 5, genre_contract: { genre: '玄幻', world_mode: 'high_fantasy', tone: { meme: 'light' } } },
  })
  assert.ok(viaContract.rhythm.includes('题材：玄幻'))
  assert.ok(viaContract.rhythm.includes('允许完整的力量体系'))
})

test('NC-18 buildNarrativeBlocks：openForeshadows 章号按章节顺序补全，contractText 透传，且不改入参', () => {
  const input = {
    work: { id: 7, genre: '都市', world_mode: 'realistic', tone_json: '{"slack":"medium"}' },
    plotlines: [
      { id: 1, title: '主线', kind: 'main', summary: '主线摘要', position: 0 },
      { id: 2, title: '支线·旧案', kind: 'side', summary: '旧案摘要', position: 1 },
    ],
    chapters: [
      { id: 101, position: 1, plotline_id: 1, title: '一', content: '正文' },
      { id: 102, position: 2, plotline_id: 2, title: '二', content: '正文' },
      { id: 103, position: 3, plotline_id: 1, title: '三', content: '' },
    ],
    currentChapterId: 103,
    planChapters: [
      { index: 3, chapter_id: 103, plotline_id: 1, goal: '本章目标' },
      { index: 5, chapter_id: 105, plotline_id: 2, goal: '秘密后续目标' },
    ],
    openForeshadows: [{ id: 5, summary: '旧钥匙', chapter_id: 102 }],
    lastTouchedByPlotline: null,
    contractText: '【题材契约】禁止：异能、系统',
  }
  const snapshot = JSON.parse(JSON.stringify(input))
  const r = buildNarrativeBlocks(input)
  // openForeshadows.chapter_id=102 是章节行 id，展示时必须换成章号「第 2 章」
  assert.ok(r.foreshadow.includes('#5 旧钥匙（第 2 章埋下）'))
  assert.ok(!r.foreshadow.includes('第 102 章'))
  // contractText 进入 rhythm
  assert.ok(r.rhythm.includes('【题材契约】禁止：异能、系统'))
  assert.ok(r.rhythm.includes('松弛闲笔强度 medium'))
  // 支线摘要与最近触达章
  assert.ok(r.threads.includes('《支线·旧案》'))
  assert.ok(r.threads.includes('最近触达：第 2 章'))
  // 后续章目标不泄露
  assert.ok(!JSON.stringify(r).includes('秘密后续目标'))
  // 不修改入参
  assert.deepEqual(input, snapshot)
})

test('NC-20 NR-07 契约块不再自动从 genre_contract.block 附进 rhythm（只认显式 contractText）', () => {
  const contract = { genre: 'urban', world_mode: 'realistic', tone: { humor: 'light' }, block: '【题材契约测试块】禁止：异能、修仙、魔法' }
  const auto = buildNarrativeBlocks({ work: { id: 1, genre: '都市', world_mode: 'realistic', genre_contract: contract } })
  assert.ok(!auto.rhythm.includes('【题材契约测试块】'), 'genre_contract.block 不得自动附进 rhythm')
  const explicit = buildNarrativeBlocks({
    work: { id: 1, genre: '都市', world_mode: 'realistic', genre_contract: contract },
    contractText: '【题材契约测试块】禁止：异能、修仙、魔法',
  })
  assert.ok(explicit.rhythm.includes('【题材契约测试块】'), '显式 contractText 仍应透传到 rhythm')
  assert.equal(explicit.rhythm.split('【题材契约测试块】').length - 1, 1)
})

test('NC-19 三块文本合并后覆盖 G1/G3 prompt 需要的关键约束，且无 undefined/NaN 污染', () => {
  const r = buildNarrativeBlocks({
    work: { id: 1, genre: '都市言情', world_mode: 'realistic', tone_json: '{}' },
    plotlines: PLOTLINES,
    chapters: CHAPTERS,
    currentChapterId: 104,
    planChapters: [{ index: 4, chapter_id: 104, plotline_id: 1, goal: '本章目标' }],
    openForeshadows: [{ id: 1, summary: '旧钥匙', chapter_id: 103 }],
  })
  const combined = [r.rhythm, r.threads, r.foreshadow].join('\n')
  for (const needle of [
    '不设字数/次数配额', '不解释笑话', '不 OOC', '腹黑', '网络梗', '穿越', '章末钩子', '主推进',
    '支线触点', '闲笔', '修稿/审稿', '不强制每章碰支线', '不强制每章埋', '0–2', '有证据', '可回收',
    '禁止提前写后续章目标', '当前未闭合伏笔',
  ]) {
    assert.ok(combined.includes(needle), `合并块缺少：${needle}`)
  }
  assert.ok(!combined.includes('undefined'))
  assert.ok(!combined.includes('NaN'))
  assert.ok(!combined.includes('[object Object]'))
})

// ── 第五轮审查 R5-03：题材分类单一共享实现 ──────────────────────────────────

test('NC-21 R5-03 题材分类/别名表收敛：rhythm 复用 contract.resolveGenreKey，自定义题材 key/worldMode/tone 一致', () => {
  // 同一函数引用：两模块不再各自维护一份正则别名表（否则「近未来悬疑/魔法」的 key 会再次漂移）
  assert.equal(resolveGenreKey, contractResolveGenreKey)
  const LIGHT = { humor: 'light', meme: 'light', teasing: 'light', slack: 'light' }
  const OFF = { humor: 'light', meme: 'off', teasing: 'light', slack: 'light' }
  const expected = {
    近未来悬疑: { key: 'mystery', mode: 'realistic', tone: OFF },
    古代异能: { key: 'history', mode: 'low_fantasy', tone: OFF },
    都市异能: { key: 'urban', mode: 'low_fantasy', tone: LIGHT },
    魔法: { key: 'xuanhuan', mode: 'high_fantasy', tone: LIGHT },
    都市爱情: { key: 'romance', mode: 'realistic', tone: LIGHT },
  }
  for (const [genre, want] of Object.entries(expected)) {
    const contract = resolveWorkContract({ genre, description: '' })
    assert.equal(resolveGenreKey(genre), want.key, `${genre} rhythm key`)
    assert.equal(contract.genre_id, want.key, `${genre} contract genre_id`)
    assert.equal(inferWorldMode(genre, ''), want.mode, `${genre} rhythm worldMode`)
    assert.equal(contract.world_mode, want.mode, `${genre} contract world_mode`)
    assert.deepEqual(defaultToneFor({ genre }), want.tone, `${genre} rhythm tone`)
    assert.deepEqual(contract.tone, want.tone, `${genre} contract tone`)
    // 契约块与节奏块文本也反映同一世界模式
    assert.ok(buildRhythmBlock({ genre }).includes(
      want.mode === 'realistic' ? '世界模式：现实' : want.mode === 'low_fantasy' ? '世界模式：低幻想' : '世界模式：高幻想',
    ), `${genre} rhythm 块世界模式`)
    assert.ok(contract.block.includes(
      want.mode === 'realistic' ? '世界模式：现实' : want.mode === 'low_fantasy' ? '世界模式：低幻想' : '世界模式：高幻想',
    ), `${genre} 契约块世界模式`)
  }
  // 原型安全：危险键不撞 Object.prototype，也不被英文/正则别名误收
  for (const dangerous of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.equal(resolveGenreKey(dangerous), 'general', `${dangerous} → general`)
    assert.equal(resolveWorkContract({ genre: dangerous, world_mode: 'realistic' }).genre_id, 'general', `${dangerous} contract → general`)
  }
})

// ── 汇总 ────────────────────────────────────────────────────────────────────
for (const { name, fn } of queue) {
  try {
    fn()
    passed += 1
  } catch (e) {
    failed += 1
    failures.push({ name, error: String(e?.message || e) })
    process.stderr.write(`FAIL ${name}\n  ${String(e?.message || e)}\n`)
  }
}
process.stdout.write(`\n叙事核心模块离线断言：passed=${passed} failed=${failed}\n`)
for (const item of failures) process.stdout.write(`  ✗ ${item.name}\n`)
process.exit(failed === 0 ? 0 : 1)
