/**
 * 必需约束（mandatory）条目的**送达契约**。
 *
 * 为什么单独一个模块：`ai/context/assembler.mjs` 只负责"预算内怎么排布"，它按 cap 从**头部**
 * 截断每一层；历史上 `server.js` 的提示词还会各自 `slice(0, 26000)` 一次（2026-12-07 已移除；
 * 一键成书引擎仍保留该 slice，但必达区块单独放在它之前、不参与裁剪）。层内 cap 与收敛循环
 * 依然存在，所以同一条硬约束仍可能被悄悄切掉。旧处置是"记一条 trimmed 继续生成"，
 * 也就是**设定可以静默缺席**——这正是"写两章就跑偏"的入口。
 *
 * 本模块把 doc 里 §5 的分层原则落成可执行判据：
 *   · mandatory —— 作者确认的不可变规则、本章强制契约/禁止事项、必要的身份与生命状态。
 *     必须**整条**送达；装不下就停，并给出条目 ID，不允许"截半条"。
 *   · optional —— 其余资料，可省略，但省略要记录 id + 原因（由 assembler 的 manifest 负责）。
 *
 * 纪律：
 *   ① 只在**真实要发送的请求文本**上校验（不是 assembled，也不是数据库里有没有）；
 *   ② 每条必须完整出现在**同一个** message 里——拼接多条字符串求并集会把两个半条凑成一条；
 *   ③ 校验是纯函数、不碰数据库、不调用模型；超限返回 ID 列表而不是抛在深处。
 */

/** 单条 mandatory 的长度上限：超过就不是"一条规则"，应该拆成多条或先摘要。 */
export const MANDATORY_ITEM_MAX_CHARS = 600
/** mandatory 区块的总上限：超过说明作者把整部百科标成了硬约束，必须让作者决定。 */
export const MANDATORY_BLOCK_MAX_CHARS = 12000
/** 条目数上限（防止 300 条红线把所有预算吃光）。 */
export const MANDATORY_MAX_ITEMS = 40

const str = (v) => String(v ?? '')

/** 契约字段 → mandatory 条目的字段映射（顺序即权威顺序：目标 → 必须 → 禁止 → 连续性）。 */
const CONTRACT_FIELDS = [
  ['required_beats', 'required_beat', '必须写到'],
  ['forbidden_beats', 'forbidden_beat', '禁止出现'],
  ['required_events', 'required_event', '必须发生'],
  ['continuity_constraints', 'continuity', '不得违背'],
]

/**
 * 从**权威状态**构造 mandatory 条目。数据由调用方按来源给好，本函数不查库。
 *
 * @param {object} input
 * @param {object|null} input.contract 已归一化的章节契约（normalizeContract 的结果）
 * @param {string} [input.contractHash] 契约版本指纹（进条目 id 与审计，便于回答"按哪一版"）
 * @param {Array<{id:number|string,title:string,content:string}>} [input.worldEntries] 置顶世界观条目
 * @param {number} [input.chapterId]
 * @returns {{items:Array, oversized:Array, overflow:boolean}}
 */
export function buildMandatoryItems({ contract = null, contractHash = '', worldEntries = [], chapterId = 0 } = {}) {
  const items = []
  const oversized = []
  const emptyItems = []
  const push = (id, text, source, { blocking = false } = {}) => {
    const body = str(text).trim()
    if (!body) {
      // 空文本条目**不能静默丢弃**：`normalizeContract` 允许只有 entity_id/event_id 的条目，
      // 那种条目没有可核对的文字，既无法送达也无法校验。记下来交给调用方决定（引擎会阻断），
      // 否则作者写的 required_event 会一条都不生效，而且没有任何地方能看出来。
      emptyItems.push({ id, reason: 'EMPTY_TEXT', source, blocking })
      return
    }
    if (body.length > MANDATORY_ITEM_MAX_CHARS) {
      // 超长条目不能"截半条"当作强制约束送进去：那不是这条规则，而是它的开头。
      oversized.push({ id, chars: body.length, max: MANDATORY_ITEM_MAX_CHARS, source, blocking })
      return
    }
    items.push({ id, text: body, source, chapter_id: Number(chapterId) || 0 })
  }
  const c = contract && typeof contract === 'object' ? contract : {}
  for (const [field, kind, label] of CONTRACT_FIELDS) {
    const list = Array.isArray(c[field]) ? c[field] : []
    for (const [i, item] of list.entries()) {
      const text = str(item && (item.text ?? item)).trim()
      // 契约条目是作者为**这一章**定的硬约束：超长必须让作者拆开，而不是悄悄降级。
      push(`contract.${kind}.${i + 1}`, text, `${label}（契约 ${contractHash || 'current'}）`, { blocking: true })
    }
  }
  // 置顶世界观条目：是"作者确认的世界规则"，但**不是**"一定装得下"的保证。
  for (const entry of Array.isArray(worldEntries) ? worldEntries : []) {
    const id = `world.pinned.${entry?.id ?? '?'}`
    const title = str(entry?.title).trim()
    const content = str(entry?.content).trim()
    if (!title && !content) {
      // 标题与正文都空（粘贴失败留下的空条目被置顶）：`【】` 不携带任何可核对的信息，
      // 送进去只会占预算并让"必达 N 条"这个数字失真。记成空条目交出去，不 push。
      emptyItems.push({ id, reason: 'EMPTY_TEXT', source: 'world_entries.is_pinned', blocking: false })
      continue
    }
    const composed = content ? `【${title}】${content}` : `【${title}】`
    if (composed.length > MANDATORY_ITEM_MAX_CHARS) {
      // 长条目只把**标题+首句**列为强制（可逐字核对），并把"有更长的正文未强制"如实记下来，
      // 不假装整条送达——`is_pinned` 从来不等于"完整性保证"。
      // 这条**不阻断**：世界观条目本来就允许写长，缺的是"按条目拆分"，不是本章契约。
      //
      // 2026-12-08 修（P1-05）：原实现只把"第一个句末标点之前"当降级文本，失败就 `continue`。
      // 条目式设定（清单 / 设定表 / 粘贴的枚举）前 600 字里往往没有任何 。！？!?，
      // `split` 于是返回**整段** → 降级后仍超长 → 既不 push、也不进 empty_items、blocking 还是 false
      // → 作者钉死的规则在必达清单里彻底消失。这正是本模块要消灭的"硬约束静默缺席"。
      // 现在降级分两级，且**两级都失败也仍然送**：标题+首句（可逐字核对）→ 标题+硬截断（带省略号）。
      const head = content.split(/(?<=[。！？!?])/)[0] || ''
      const preferred = `【${title}】${head || content}`.trim()
      const truncated = preferred.length > MANDATORY_ITEM_MAX_CHARS
      const short = truncated ? `${preferred.slice(0, MANDATORY_ITEM_MAX_CHARS - 1)}…` : preferred
      oversized.push({
        id, chars: composed.length, max: MANDATORY_ITEM_MAX_CHARS, source: 'world_entries.is_pinned', blocking: false,
        // 如实记下"降级成了什么"：硬截断与"仅标题+首句"是两种不同的证据强度。
        fallback: truncated ? 'hard_truncate' : 'title_and_first_sentence',
        delivered_chars: short.length,
      })
      if (short) {
        items.push({
          id, text: short,
          source: `world_entries.is_pinned（${truncated ? '标题+硬截断' : '仅标题+首句'}）`,
          chapter_id: Number(chapterId) || 0,
        })
      }
      continue
    }
    push(id, composed, 'world_entries.is_pinned')
  }
  const overflowByCount = items.length > MANDATORY_MAX_ITEMS
  const kept = items.slice(0, MANDATORY_MAX_ITEMS)
  // 被上限挡掉的那几条**必须**随返回值交出去：调用方（引擎）据此在调用前停并点名，
  // 否则"前 40 条送达、后面静默消失"会和截断一样让硬约束悄悄缺席。
  const droppedByCount = items.slice(MANDATORY_MAX_ITEMS).map((i) => i.id)
  return { items: kept, oversized, empty_items: emptyItems, overflow: overflowByCount, dropped_by_count: droppedByCount }
}

/**
 * 渲染成一段可核对、可逐条送达的区块。id 必须出现在正文里：
 * 一旦被外层 `slice` 截掉，`verifyMandatoryDelivery` 就能指认是哪一条。
 * @param {Array<{id:string,text:string}>} items
 */
export function buildMandatoryBlock(items) {
  const list = Array.isArray(items) ? items : []
  if (!list.length) return { text: '', chars: 0, overflow: false, ids: [] }
  const lines = ['【必须遵守的事实与边界（逐条送达，缺一条就不许生成）】']
  for (const item of list) lines.push(`[${item.id}] ${item.text}`)
  const text = lines.join('\n')
  return {
    text, chars: text.length, overflow: text.length > MANDATORY_BLOCK_MAX_CHARS,
    ids: list.map((i) => i.id),
  }
}

/**
 * 把“必达装不下”的四种情况收敛成**一个判据**（M11 手工路径与 OCB 引擎共用）。
 *
 * 为什么必须有这一个函数：手工路径此前只把 `block.text` 塞进装配器，从不看 `overflow` /
 * `oversized` / `empty_items`，于是层 cap 一截，后面的条目就静默消失；OCB 引擎则各自判四条
 * （区块超限 / 条数超限 / 单条超长 / 空文本）。两处各写一遍，迟早会有一处漏掉新增条件。
 * 这里只回答“是否装不下 + 哪几条”，具体停在哪一步、用什么错误码由调用方决定。
 *
 * @param {{items?:Array, oversized?:Array, empty_items?:Array, overflow?:boolean, dropped_by_count?:Array}} built
 * @param {{overflow?:boolean, chars?:number}|null} block
 * @returns {{blocked:boolean, reasons:string[], ids:string[]}}
 */
export function mandatoryDeliveryProblems(built = {}, block = null) {
  const reasons = [];
  const ids = [];
  if (block && block.overflow === true) reasons.push('BLOCK_OVERFLOW');
  if (built && built.overflow === true) {
    reasons.push('ITEM_COUNT_OVERFLOW');
    for (const id of (Array.isArray(built.dropped_by_count) ? built.dropped_by_count : [])) ids.push(str(id));
  }
  for (const o of (Array.isArray(built?.oversized) ? built.oversized : [])) {
    if (o && o.blocking === true) { reasons.push('ITEM_TOO_LONG'); ids.push(str(o.id)); }
  }
  for (const o of (Array.isArray(built?.empty_items) ? built.empty_items : [])) {
    if (o && o.blocking === true) { reasons.push('ITEM_EMPTY'); ids.push(str(o.id)); }
  }
  return { blocked: reasons.length > 0, reasons: [...new Set(reasons)], ids: [...new Set(ids)] };
}

/**
 * 送达校验：每条必须完整出现在**同一个 message** 里。
 * @param {Array<{id:string,text:string}>} items
 * @param {string|string[]} messages 实际要发送的 message 内容数组（system/user 都要算）
 * @returns {{ok:boolean, delivered:string[], missing:Array<{id:string,reason:string}>, overflow:boolean}}
 */
export function verifyMandatoryDelivery(items, messages) {
  const list = Array.isArray(items) ? items : []
  const texts = (Array.isArray(messages) ? messages : [messages]).map(str)
  const delivered = []
  const missing = []
  for (const item of list) {
    const needle = str(item?.text || '').trim()
    if (!needle) { missing.push({ id: str(item?.id), reason: 'EMPTY_ITEM' }); continue }
    // 2026-12-08 修（P1-06）：针必须锚定区块里的条目标记 `[id] text`，不能只用裸 text。
    // 只用裸文本时，"这段字在请求里出现过"可以被**别的层**满足：置顶世界观条目由 world 层
    // （server.js 的 worldEntriesText → `【title】content`）与 story_state 层的契约条目
    // （renderContractSection → `· text`）逐字渲染了一遍。于是"必达区块整块被丢掉/被外层切片"
    // 仍然判 ok:true —— 这条校验失去全部鉴别力。区块的唯一渲染入口是 buildMandatoryBlock，
    // 它写的就是 `[id] text`，锚点取它即可，不需要第二份格式约定。
    const marker = `[${str(item?.id)}] ${needle}`
    const found = texts.some((t) => t.includes(marker))
    if (found) delivered.push(str(item.id))
    else missing.push({ id: str(item.id), reason: 'NOT_DELIVERED' })
  }
  const block = buildMandatoryBlock(list)
  return { ok: missing.length === 0 && !block.overflow, delivered, missing, overflow: block.overflow }
}

/**
 * 生成前的一站式判定：给引擎在**每次付费调用前**调用。
 * 返回 `{ok:false, reason, ids}` 时调用方必须停（保留草稿、不提交、不进入下一章）。
 *
 * ⚠ 与 `mandatoryDeliveryProblems` 的分工（2026-12-08 审查 P2-03 记录在案）：
 * 本函数只回答**送达**（区块超限 + 逐条是否真的进了请求），它拿不到 `oversized` /
 * `dropped_by_count` / `empty_items` 这些"**构建期**就装不下"的信息（那些在
 * `buildMandatoryItems` 的返回值里）。所以调用方必须**两个都调用**：
 * 构建期用 `mandatoryDeliveryProblems`，发送前用本函数。只调本函数会漏掉
 * ITEM_TOO_LONG / ITEM_EMPTY / ITEM_COUNT_OVERFLOW 三类阻断。
 * 不把两套判据合成一个函数：它们的输入不同（一个要 build 结果，一个要最终文本），
 * 强行合并会让"只有文本时"也得伪造一份 build 结果。
 * @param {{items:Array, messages:string[]}} input
 */
export function preflightMandatory({ items, messages } = {}) {
  const list = Array.isArray(items) ? items : []
  if (!list.length) return { ok: true, reason: null, ids: [] }
  const block = buildMandatoryBlock(list)
  if (block.overflow) {
    return { ok: false, reason: 'MANDATORY_OVERFLOW', ids: block.ids, chars: block.chars, max: MANDATORY_BLOCK_MAX_CHARS }
  }
  const v = verifyMandatoryDelivery(list, messages)
  if (!v.ok) return { ok: false, reason: v.overflow ? 'MANDATORY_OVERFLOW' : 'MANDATORY_NOT_DELIVERED', ids: v.missing.map((m) => m.id) }
  return { ok: true, reason: null, ids: list.map((i) => i.id) }
}
