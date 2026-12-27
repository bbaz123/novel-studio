/**
 * 剧情线 / 人物弧路由（M13 试点拆分）。
 *
 * 为什么单独一个模块：本轮新增的这组端点已经攒到 300 多行，继续埋在 server.js 的
 * handleAPI 里只会让路由顺序越来越难看清。试点只搬**本轮新增**的六个端点，旧端点一律不动
 * （一次搬太多，回滚面就不可控）。
 *
 * 契约（调用方只做「一次委派」）：
 *   const routes = createPlotlineRoutes(deps);
 *   if (await routes.handle({ req, res, method, segments, query })) return;
 *
 *   · `handle` 返回 true = 这个请求已处理（响应已发出）；false = 不归本模块管，调用方继续走旧链。
 *   · 模块内不 import server.js、不持有任何可变全局状态；SQL 全部经注入的 `prepare`。
 *   · body 由模块**懒读**（`ctx.body` 可预先给好，省略时用注入的 `readBody(req)`）。
 *     为什么不在调用方统一预读：原实现在 `isAgentRequest` 之后才读 body，提前读会改变
 *     「agent 请求 + 坏 JSON」时的状态码（403 vs 400）——顺序必须逐字节保持。
 *
 * @param {object} deps 注入原语（清单外但必要：readBody / touchWork / plainText）
 * @returns {{handle: (ctx: object) => Promise<boolean>}}
 */
export function createPlotlineRoutes(deps = {}) {
  const {
    prepare, sendJSON, sendError, parsePositiveInt, isAgentRequest,
    withTransaction, getContinuityThresholds, resolvePlotlineStallThreshold,
    computePlotlineHealth,
    // 清单外必要原语：缺一个就无法与原内联实现行为等价。
    readBody,       // 懒读请求体（保持 403 先于 body 解析的顺序）
    touchWork,      // 写后作废上下文缓存（原实现直接调用 server.js 的 touchWork）
    plainText,      // 「该章已有正文」判定（与 server.js 的 text-utils 同源）
    // M12：摘要 vs 已确认状态对比（server.js 按现有引用方式从 StoryState.Temporal 注入）
    resolveContextCursor,
    plotlineStatesOf,
  } = deps;
  for (const [name, fn] of Object.entries({ prepare, sendJSON, sendError, parsePositiveInt, isAgentRequest, withTransaction, getContinuityThresholds, resolvePlotlineStallThreshold, computePlotlineHealth, readBody, touchWork, plainText, resolveContextCursor, plotlineStatesOf })) {
    if (typeof fn !== 'function') throw new Error(`createPlotlineRoutes 缺少依赖函数：${name}`);
  }

  /** 与 server.js 的同名纯函数同一契约：undefined/null → fallback，其余 String().trim()。 */
  const asString = (v, fallback = '') => (v === undefined || v === null ? fallback : String(v).trim());
  const PLOTLINE_EVENT_ROLES = ['start', 'beat', 'turn', 'resolve'];
  // 本模块认领的路径段（segments[2]）。只认这些；别的 sub 一律返回 false 交回旧链。
  const OWNED_SUBS = new Set(['plotline_event', 'plotline_events', 'plotline_health', 'character_arc', 'character_arcs']);

  async function handle(ctx = {}) {
    try {
      return await handleInner(ctx);
    } catch (e) {
      const code = String(e?.code || '');
      const status = code === 'PAYLOAD_TOO_LARGE' ? 413 : (code === 'INVALID_JSON' || code === 'INVALID_BODY_TYPE' ? 400 : 0);
      if (status && ctx?.res && !ctx.res.headersSent) {
        sendError(ctx.res, status, e.message || '请求体不合法', { code });
        return true;
      }
      throw e;
    }
  }

  async function handleInner(ctx = {}) {
    const { req, res, method, segments = [], query = {}, body } = ctx;
    if (!Array.isArray(segments) || segments[1] !== 'novel') return false;
    const sub = segments[2];
    if (!OWNED_SUBS.has(sub)) return false;
    // P3-10（2026-12-09）：请求体为 JSON `null` / 数组 / 标量时不能让它冒泡成 500。
    // `readBody` 对 `null` 会原样返回，随后 `payload.work_id` 抛 TypeError → 500（非法输入应 4xx）。
    // 单点归一化成"空对象"，5 个端点都走这里，不需要各处自己判。
    const readJson = async () => {
      const v = body !== undefined ? body : await readBody(req);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    };

    // ── 剧情线关联回填（M2b/M3 配套，作者侧；幂等）────────────────────────────
    // 只补 beat（旧数据里没有 start/resolve 信息），所以「有事件但没有登记 resolve」的线
    // 回填后会全部进「未登记收束」——这是判据语义，不是回填 bug。
    if (sub === 'plotline_events' && segments[3] === 'backfill' && method === 'POST') {
      if (isAgentRequest(req)) {
        sendError(res, 403, '剧情线事件回填是作者侧动作：不接受 X-Novel-Agent（模型不能自行批量挂关联）');
        return true;
      }
      const payload = await readJson();
      const workId = parsePositiveInt(payload.work_id);
      if (workId === null) { sendError(res, 400, '缺少 work_id（正整数）'); return true; }
      if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) { sendError(res, 404, `作品不存在（work_id=${workId}）`); return true; }
      const dryRun = payload.dry_run === true;
      // 候选 = 事件归属章节所属的剧情线；章节没有 plotline_id 的事件不是候选（不给它猜一条线）。
      const candidates = prepare(`
        SELECT e.id AS event_id, c.plotline_id AS plotline_id
        FROM story_events e
        JOIN chapters c ON c.id = e.chapter_id
        WHERE e.work_id = ? AND e.chapter_id IS NOT NULL AND c.plotline_id IS NOT NULL
        ORDER BY c.plotline_id ASC, e.id ASC
      `).all(workId);
      // 已存在判定只看 (work_id, plotline_id, event_id, role='beat')：别的角色位不挡回填。
      const existing = new Set(prepare(`
        SELECT plotline_id, event_id FROM plotline_events
        WHERE work_id = ? AND role = 'beat'
      `).all(workId).map((r) => `${Number(r.plotline_id)}:${Number(r.event_id)}`));
      const candidatesCount = candidates.length;
      const wouldInsert = candidates.filter((c) => !existing.has(`${Number(c.plotline_id)}:${Number(c.event_id)}`)).length;
      if (dryRun) {
        sendJSON(res, 200, {
          ok: true, work_id: workId, dry_run: true,
          candidates: candidatesCount, inserted: 0, skipped: candidatesCount - wouldInsert,
        });
        return true;
      }
      // 位置按剧情线各自递增：MAX(position)+1 起步，本批内逐条 +1（不依赖 id 顺序）。
      const nextPositions = new Map();
      const nextPositionOf = (plotlineId) => {
        if (!nextPositions.has(plotlineId)) {
          const row = prepare('SELECT COALESCE(MAX(position) + 1, 0) AS next FROM plotline_events WHERE work_id = ? AND plotline_id = ?').get(workId, plotlineId);
          nextPositions.set(plotlineId, Number(row && row.next) || 0);
        }
        const pos = nextPositions.get(plotlineId);
        nextPositions.set(plotlineId, pos + 1);
        return pos;
      };
      let current = null; // 失败时回写"卡在哪一条"（整批回滚后响应里要能点名）
      try {
        const out = withTransaction(() => {
          let inserted = 0;
          let skipped = 0;
          for (const cand of candidates) {
            const plotlineId = Number(cand.plotline_id);
            const eventId = Number(cand.event_id);
            const key = `${plotlineId}:${eventId}`;
            if (existing.has(key)) { skipped += 1; continue; }
            current = { event_id: eventId, plotline_id: plotlineId };
            prepare("INSERT INTO plotline_events (work_id, plotline_id, event_id, role, position) VALUES (?, ?, ?, 'beat', ?)")
              .run(workId, plotlineId, eventId, nextPositionOf(plotlineId));
            existing.add(key);
            inserted += 1;
            current = null;
          }
          return { inserted, skipped };
        });
        touchWork(workId);
        sendJSON(res, 200, { ok: true, work_id: workId, dry_run: false, candidates: candidatesCount, ...out });
        return true;
      } catch (e) {
        sendError(res, 500, `回填失败（整批已回滚，正文与关联都没变）：事件 ${current ? current.event_id : '?'} → 剧情线 ${current ? current.plotline_id : '?'}：${e.message}`, {
          code: 'PLOTLINE_BACKFILL_FAILED',
          failed: current,
        });
        return true;
      }
    }

    // ── M2b：剧情线—事件关联（作者侧编排；模型通道一律 403）────────────────────
    // 关联行只描述「这个事件在这条线上处于什么位置」，不是新的事实；整组（含 GET）都拒模型通道。
    if (sub === 'plotline_event' || sub === 'plotline_events') {
      if (isAgentRequest(req)) {
        sendError(res, 403, '剧情线事件关联是作者侧编排：不接受 X-Novel-Agent（模型不能自行读取或改写剧情线-事件关联）');
        return true;
      }
      // 归属校验：作品 / 剧情线 / 事件三者必须同属一个作品，且都真的存在。
      // 404 = 该行不存在；400 = 存在但属于别的作品（响应里写清原因与真实归属）。
      const ownershipOf = (payload) => {
        const workId = parsePositiveInt(payload.work_id);
        if (workId === null) return { ok: false, status: 400, message: '缺少 work_id（正整数）' };
        if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return { ok: false, status: 404, message: `作品不存在（work_id=${workId}）` };
        const plotlineId = parsePositiveInt(payload.plotline_id);
        if (plotlineId === null) return { ok: false, status: 400, message: '缺少 plotline_id（正整数）' };
        const plotline = prepare('SELECT id, work_id, title FROM plotlines WHERE id = ?').get(plotlineId);
        if (!plotline) return { ok: false, status: 404, message: `剧情线不存在（plotline_id=${plotlineId}）` };
        if (Number(plotline.work_id) !== workId) return { ok: false, status: 400, message: `剧情线 ${plotlineId} 不属于作品 ${workId}（它属于作品 ${plotline.work_id}）` };
        const eventId = parsePositiveInt(payload.event_id);
        if (eventId === null) return { ok: false, status: 400, message: '缺少 event_id（正整数）' };
        const event = prepare('SELECT id, work_id, kind, summary FROM story_events WHERE id = ?').get(eventId);
        if (!event) return { ok: false, status: 404, message: `事件不存在（event_id=${eventId}）` };
        if (Number(event.work_id) !== workId) return { ok: false, status: 400, message: `事件 ${eventId} 不属于作品 ${workId}（它属于作品 ${event.work_id}）` };
        return { ok: true, workId, plotlineId, eventId, plotline, event };
      };

      if (sub === 'plotline_events' && method === 'GET') {
        const workId = parsePositiveInt(query.work_id);
        if (workId === null) { sendError(res, 400, '缺少 work_id（正整数）'); return true; }
        if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) { sendError(res, 404, `作品不存在（work_id=${workId}）`); return true; }
        const where = ['pe.work_id = ?'];
        const args = [workId];
        let plotlineId = null;
        if (query.plotline_id !== undefined && query.plotline_id !== '') {
          plotlineId = parsePositiveInt(query.plotline_id);
          if (plotlineId === null) { sendError(res, 400, 'plotline_id 必须是正整数'); return true; }
          const plotline = prepare('SELECT id, work_id FROM plotlines WHERE id = ?').get(plotlineId);
          if (!plotline) { sendError(res, 404, `剧情线不存在（plotline_id=${plotlineId}）`); return true; }
          if (Number(plotline.work_id) !== workId) { sendError(res, 400, `剧情线 ${plotlineId} 不属于作品 ${workId}`); return true; }
          where.push('pe.plotline_id = ?');
          args.push(plotlineId);
        }
        const rows = prepare(`
          SELECT pe.id, pe.work_id, pe.plotline_id, pe.event_id, pe.role, pe.position, pe.created_at,
                 e.kind AS event_kind, e.summary AS event_summary, e.chapter_id AS event_chapter_id
          FROM plotline_events pe JOIN story_events e ON e.id = pe.event_id
          WHERE ${where.join(' AND ')}
          ORDER BY pe.plotline_id ASC, pe.position ASC, pe.event_id ASC, pe.role ASC
        `).all(...args);
        sendJSON(res, 200, {
          ok: true, work_id: workId, plotline_id: plotlineId,
          // 关联 + 事件摘要一次给出：界面不必再按 event_id 逐个回查（也避免 N 次请求）。
          associations: rows.map((r) => ({
            id: r.id, work_id: r.work_id, plotline_id: r.plotline_id, event_id: r.event_id,
            role: r.role, position: r.position, created_at: r.created_at,
            event: { id: r.event_id, kind: r.event_kind, summary: r.event_summary, chapter_id: r.event_chapter_id },
          })),
        });
        return true;
      }

      if (sub === 'plotline_event' && method === 'POST') {
        const payload = await readJson();
        const own = ownershipOf(payload);
        if (!own.ok) { sendError(res, own.status, own.message); return true; }
        const role = asString(payload.role, '');
        if (!PLOTLINE_EVENT_ROLES.includes(role)) {
          sendError(res, 400, `role 必须是 ${PLOTLINE_EVENT_ROLES.join(' / ')} 之一（收到 ${role || '空'}）`);
          return true;
        }
        // position 缺省 = 排到这条线的末尾（MAX+1），而不是永远落 0。
        let position;
        if (payload.position !== undefined && payload.position !== null && payload.position !== '') {
          position = Number(payload.position);
          if (!Number.isInteger(position) || position < 0) { sendError(res, 400, 'position 必须是非负整数'); return true; }
        } else {
          position = Number(prepare('SELECT COALESCE(MAX(position) + 1, 0) AS next FROM plotline_events WHERE work_id = ? AND plotline_id = ?').get(own.workId, own.plotlineId).next) || 0;
        }
        // 幂等挂载：同一 (work, plotline, event, role) 重复提交只更新位置（与 DDL 的 UNIQUE 对齐）。
        prepare(`
          INSERT INTO plotline_events (work_id, plotline_id, event_id, role, position)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(work_id, plotline_id, event_id, role) DO UPDATE SET position = excluded.position
        `).run(own.workId, own.plotlineId, own.eventId, role, position);
        const row = prepare('SELECT * FROM plotline_events WHERE work_id = ? AND plotline_id = ? AND event_id = ? AND role = ?')
          .get(own.workId, own.plotlineId, own.eventId, role);
        // 关联直接决定 outline 层的文本 → 必须作废上下文缓存（与 plotline_characters 同口径）。
        touchWork(own.workId);
        sendJSON(res, 200, {
          ok: true,
          association: { ...row, event: { id: own.eventId, kind: own.event.kind, summary: own.event.summary } },
        });
        return true;
      }

      if (sub === 'plotline_event' && method === 'DELETE') {
        const payload = await readJson();
        const own = ownershipOf(payload);
        if (!own.ok) { sendError(res, own.status, own.message); return true; }
        // role 缺省 = 摘除该事件在这条线上的全部角色位；给了就只摘那一个。
        const role = payload.role === undefined || payload.role === null || payload.role === '' ? '' : asString(payload.role, '');
        if (role && !PLOTLINE_EVENT_ROLES.includes(role)) {
          sendError(res, 400, `role 必须是 ${PLOTLINE_EVENT_ROLES.join(' / ')} 之一（收到 ${role}）；省略 role 表示摘除该事件的全部角色位`);
          return true;
        }
        const info = role
          ? prepare('DELETE FROM plotline_events WHERE work_id = ? AND plotline_id = ? AND event_id = ? AND role = ?').run(own.workId, own.plotlineId, own.eventId, role)
          : prepare('DELETE FROM plotline_events WHERE work_id = ? AND plotline_id = ? AND event_id = ?').run(own.workId, own.plotlineId, own.eventId);
        const deleted = Number(info.changes) || 0;
        touchWork(own.workId);
        sendJSON(res, 200, { ok: true, deleted, work_id: own.workId, plotline_id: own.plotlineId, event_id: own.eventId, role: role || null });
        return true;
      }

      sendError(res, 405, '剧情线事件关联只支持：GET /api/novel/plotline_events?work_id=&plotline_id=、POST/DELETE /api/novel/plotline_event');
      return true;
    }

    // ── M3：剧情线健康视图（作者侧只读）────────────────────────────────────────
    // 判据本体在 ai/continuity-guard.mjs 的 computePlotlineHealth（纯函数，可离线单测）：
    //   stalled    = 关联事件最后落在第几章 vs 当前最新章（阈值与连续性预检同源；零点空线也算）；
    //   interwoven = 同一事件被 ≥2 条剧情线共用；unclosed = 有事件但一条 resolve 都没有。
    // 只读：不写库、不改上下文、不触发缓存失效；没有剧情线/事件时返回空数组而不是报错。
    if (sub === 'plotline_health') {
      // 原实现只处理 GET：其它方法继续走旧链（最终 404），不能在这里改成 405。
      if (method !== 'GET') return false;
      if (isAgentRequest(req)) {
        sendError(res, 403, '剧情线体检是作者侧只读视图：不接受 X-Novel-Agent（模型不能自行读取剧情线编排）');
        return true;
      }
      const workId = parsePositiveInt(query.work_id);
      if (workId === null) { sendError(res, 400, '缺少 work_id（正整数）'); return true; }
      if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) { sendError(res, 404, `作品不存在（work_id=${workId}）`); return true; }
      // 阈值：与连续性预检读同一个设置键；归一走 continuity-guard 的**单点函数**，不在这里再写一份。
      const thresholdOfStall = resolvePlotlineStallThreshold(getContinuityThresholds(workId).plotlineStallChapters);
      const plotlines = prepare('SELECT id, title, kind, summary FROM plotlines WHERE work_id = ? ORDER BY position ASC, id ASC').all(workId);
      // M12：比较用的是「最新章节」的时态状态（章索引同时给 stalled 用，口径仍为 position）。
      const latestChapter = prepare('SELECT id, position FROM chapters WHERE work_id = ? ORDER BY position DESC, id DESC LIMIT 1').get(workId);
      // 章索引口径 = chapters.position（0 基；与 character_arcs.chapter_index、预检的 currentPosition 一致）。
      const latestIndex = latestChapter ? Number(latestChapter.position) : null;
      // 章节位置取自事件自己归属的章节；没有章节（旧事件 / 章已删）的事件无法定位，不参与"停了多少章"。
      const assoc = prepare(`
        SELECT pe.plotline_id, pe.event_id, pe.role, e.summary, c.position AS chapter_index
        FROM plotline_events pe
        JOIN story_events e ON e.id = pe.event_id
        LEFT JOIN chapters c ON c.id = e.chapter_id AND c.work_id = e.work_id
        WHERE pe.work_id = ?
        ORDER BY pe.plotline_id ASC, pe.position ASC, pe.event_id ASC, pe.role ASC
      `).all(workId);
      const { stalled, interwoven, unclosed } = computePlotlineHealth({
        plotlines,
        associations: assoc,
        latestIndex,
        stallThreshold: thresholdOfStall,
      });
      // ── M12：作者摘要 vs 已确认状态（只读；不给未启用/游标不可用的作品编造结论）──
      // 判据与上下文侧同口径：**两侧都非空且不相等**才算不一致（一侧没写就无从谈起），各截 120 字。
      // 游标不可用 / 降级时不猜：divergence 留空并在 divergence_note 里写明原因。
      let divergence = [];
      let divergenceNote = '';
      try {
        const cursor = resolveContextCursor({
          workId,
          chapterId: latestChapter ? Number(latestChapter.id) : null,
          mode: 'full',
          boundary: 'after',
        });
        if (!cursor || cursor.enabled === false) {
          divergenceNote = `时态游标不可用（${(cursor && cursor.reason) || '该作品未开启时态故事状态引擎'}）`;
        } else if (cursor.ok === false || cursor.degraded === true) {
          divergenceNote = `时态游标不可用（${cursor.reason || '游标降级'}）`;
        } else {
          const states = plotlineStatesOf(cursor);
          for (const p of plotlines) {
            // 时态状态里的剧情线 entity_id 既有标题也有数字 id 的历史写法（与上下文侧同一回退）。
            const st = states.get(String(p.title)) || states.get(String(p.id)) || null;
            const authorSummary = String(p.summary || '').trim();
            const stateSummary = st ? String(st.summary || '').trim() : '';
            if (!authorSummary || !stateSummary || authorSummary === stateSummary) continue;
            divergence.push({
              plotline_id: Number(p.id),
              title: String(p.title || ''),
              author_summary: authorSummary.slice(0, 120),
              state_summary: stateSummary.slice(0, 120),
            });
          }
        }
      } catch (e) {
        divergence = [];
        divergenceNote = `时态游标不可用（${(e && e.message) || e}）`;
      }
      sendJSON(res, 200, {
        work_id: workId,
        thresholds: { stall_chapters: thresholdOfStall },
        stalled, interwoven, unclosed,
        divergence,
        divergence_note: divergenceNote,
      });
      return true;
    }

    // ── M4：人物弧里程碑（作者侧；读 / 纯插入 / 删除）──────────────────────────
    // 三个端点都拒绝模型通道：`phase='achieved'` 是作者对既成事实的判定，模型不能自己登记。
    if (sub === 'character_arcs' || sub === 'character_arc') {
      if (isAgentRequest(req)) {
        sendError(res, 403, '人物弧里程碑是作者侧数据：不接受 X-Novel-Agent（模型不能自行登记/删除/读取弧里程碑）');
        return true;
      }
      // 作品校验（三个端点共用）：缺参 400，不存在 404。
      const arcWorkOf = (payload) => {
        const workId = parsePositiveInt(payload.work_id);
        if (workId === null) return { ok: false, status: 400, message: '缺少 work_id（正整数）' };
        if (!prepare('SELECT id FROM works WHERE id = ?').get(workId)) return { ok: false, status: 404, message: `作品不存在（work_id=${workId}）` };
        return { ok: true, workId };
      };

      if (sub === 'character_arcs' && method === 'GET') {
        const work = arcWorkOf(query);
        if (!work.ok) { sendError(res, work.status, work.message); return true; }
        let characterId = null;
        if (query.character_id !== undefined && query.character_id !== '') {
          characterId = parsePositiveInt(query.character_id);
          if (characterId === null) { sendError(res, 400, 'character_id 必须是正整数'); return true; }
          const character = prepare('SELECT id, work_id FROM characters WHERE id = ?').get(characterId);
          if (!character) { sendError(res, 404, `角色不存在（character_id=${characterId}）`); return true; }
          if (Number(character.work_id) !== work.workId) { sendError(res, 400, `角色 ${characterId} 不属于作品 ${work.workId}（它属于作品 ${character.work_id}）`); return true; }
        }
        // character_name / chapter_title 一并回传：界面不必再为每条弧逐个回查（N+1）。
        const rows = prepare(`
          SELECT a.*, c.name AS character_name, ch.title AS chapter_title
          FROM character_arcs a
          LEFT JOIN characters c ON c.id = a.character_id
          LEFT JOIN chapters ch ON ch.id = a.chapter_id
          WHERE a.work_id = ?${characterId === null ? '' : ' AND a.character_id = ?'}
          ORDER BY a.chapter_index ASC, a.id ASC
        `).all(...(characterId === null ? [work.workId] : [work.workId, characterId]));
        sendJSON(res, 200, { work_id: work.workId, character_id: characterId, arcs: rows });
        return true;
      }

      if (sub === 'character_arc' && method === 'POST') {
        const payload = await readJson();
        const work = arcWorkOf(payload);
        if (!work.ok) { sendError(res, work.status, work.message); return true; }
        const workId = work.workId;
        const characterId = parsePositiveInt(payload.character_id);
        if (characterId === null) { sendError(res, 400, '缺少 character_id（正整数）'); return true; }
        const character = prepare('SELECT id, work_id, name FROM characters WHERE id = ?').get(characterId);
        if (!character) { sendError(res, 404, `角色不存在（character_id=${characterId}）`); return true; }
        if (Number(character.work_id) !== workId) { sendError(res, 400, `角色 ${characterId} 不属于作品 ${workId}（它属于作品 ${character.work_id}）`); return true; }
        const milestone = asString(payload.milestone, '');
        if (!milestone) { sendError(res, 400, '缺少 milestone'); return true; }
        // phase 缺省按 planned（与 DDL 默认一致）：写"已达成"必须显式声明。
        const phase = payload.phase === undefined || payload.phase === null || payload.phase === '' ? 'planned' : asString(payload.phase, '');
        if (phase !== 'planned' && phase !== 'achieved') { sendError(res, 400, `phase 必须是 planned 或 achieved（收到 ${phase || '空'}）`); return true; }
        const chapterRaw = payload.chapter_id;
        const hasChapterInput = !(chapterRaw === undefined || chapterRaw === null || chapterRaw === '');
        const chapterId = hasChapterInput ? parsePositiveInt(chapterRaw) : null;
        if (hasChapterInput && chapterId === null) { sendError(res, 400, 'chapter_id 必须是正整数'); return true; }
        let chapter = null;
        if (chapterId !== null) {
          chapter = prepare('SELECT id, work_id, position, content FROM chapters WHERE id = ?').get(chapterId);
          if (!chapter) { sendError(res, 404, `章节不存在（chapter_id=${chapterId}）`); return true; }
          if (Number(chapter.work_id) !== workId) { sendError(res, 400, `章节 ${chapterId} 不属于作品 ${workId}（它属于作品 ${chapter.work_id}）`); return true; }
        }
        if (phase === 'achieved') {
          if (chapterId === null) { sendError(res, 400, 'achieved 必须带 chapter_id：已达成要落在具体一章上'); return true; }
          // 未写的章不能算已达成：正文为空（含只剩 HTML 标签）时拒绝。
          if (!plainText(chapter.content || '').trim()) { sendError(res, 400, `章节 ${chapterId} 还没有正文，未写的章不能算已达成`); return true; }
        }
        const evidenceRaw = payload.evidence_event_id;
        const hasEvidenceInput = !(evidenceRaw === undefined || evidenceRaw === null || evidenceRaw === '');
        const evidenceEventId = hasEvidenceInput ? parsePositiveInt(evidenceRaw) : null;
        if (hasEvidenceInput && evidenceEventId === null) { sendError(res, 400, 'evidence_event_id 必须是正整数'); return true; }
        if (evidenceEventId !== null) {
          const event = prepare('SELECT id, work_id FROM story_events WHERE id = ?').get(evidenceEventId);
          if (!event) { sendError(res, 404, `事件不存在（evidence_event_id=${evidenceEventId}）`); return true; }
          if (Number(event.work_id) !== workId) { sendError(res, 400, `事件 ${evidenceEventId} 不属于作品 ${workId}（它属于作品 ${event.work_id}）`); return true; }
        }
        // chapter_index 一律由服务端从 chapters.position 派生（客户端传值不读）；无章节 = -1。
        const chapterIndex = chapter ? Number(chapter.position) : -1;
        const note = asString(payload.note, '');
        const info = prepare(`
          INSERT INTO character_arcs (work_id, character_id, milestone, phase, chapter_id, chapter_index, evidence_event_id, note)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(workId, characterId, milestone, phase, chapterId, chapterIndex, evidenceEventId, note);
        const row = prepare(`
          SELECT a.*, c.name AS character_name, ch.title AS chapter_title
          FROM character_arcs a
          LEFT JOIN characters c ON c.id = a.character_id
          LEFT JOIN chapters ch ON ch.id = a.chapter_id
          WHERE a.id = ?
        `).get(Number(info.lastInsertRowid));
        // 上下文注入读这张表 → 必须作废装配缓存（与 plotline_events 同口径：无记忆库渲染器，只 touchWork）。
        touchWork(workId);
        sendJSON(res, 201, { ok: true, arc: row });
        return true;
      }

      if (sub === 'character_arc' && method === 'DELETE') {
        const payload = await readJson();
        const work = arcWorkOf(payload);
        if (!work.ok) { sendError(res, work.status, work.message); return true; }
        const id = parsePositiveInt(payload.id);
        if (id === null) { sendError(res, 400, '缺少 id（正整数）'); return true; }
        const arc = prepare('SELECT id, work_id FROM character_arcs WHERE id = ?').get(id);
        if (!arc) { sendError(res, 404, `人物弧不存在（id=${id}）`); return true; }
        if (Number(arc.work_id) !== work.workId) { sendError(res, 400, `人物弧 ${id} 不属于作品 ${work.workId}（它属于作品 ${arc.work_id}）`); return true; }
        const info = prepare('DELETE FROM character_arcs WHERE id = ? AND work_id = ?').run(id, work.workId);
        const deleted = Number(info.changes) || 0;
        touchWork(work.workId);
        sendJSON(res, 200, { ok: true, deleted, work_id: work.workId, id });
        return true;
      }

      sendError(res, 405, '人物弧只支持：GET /api/novel/character_arcs?work_id=&character_id=、POST/DELETE /api/novel/character_arc');
      return true;
    }

    return false;
  }

  return { handle };
}
