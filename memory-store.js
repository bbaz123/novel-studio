// 本地事务只做同步写。网络排在提交之后，同一作品串行追平，用令牌避免旧请求清掉新版本。
import { listWorkChapters } from './ai/one-click-book/autopilot/chapter-order.mjs';
import { captureRestoreGeneration, isRestoreGenerationCurrent } from './ai/story-state/temporal/restore-fence.mjs';
import { randomUUID } from 'node:crypto';

const HEADER = '# 长期记忆（故事摘要）';
const DIVIDER = '## 分段（按章窗口）';
const CAP = 40000;
const now = () => new Date().toISOString();
const escapeBody = text => String(text).replace(/^(\\*#{2,3} )/gm, '\\$1');
const unescapeBody = text => text.replace(/^\\(\\*#{2,3} )/gm, '$1');

export function serializeMemory({ summary, segments = [], unscoped_through = -1 }) {
  let text = HEADER + '\n\n' + escapeBody(summary || '（暂无）');
  if (segments.length) {
    text += '\n\n' + DIVIDER;
    if (unscoped_through >= 0) text += `\n<!-- unscoped-through=${unscoped_through} -->`;
  }
  for (const s of segments) {
    text += `\n\n### 第 ${s.from_chapter + 1}-${s.to_chapter + 1} 章\n${escapeBody(s.summary)}`;
  }
  return text;
}

export function parseMemory(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').replace(/^\uFEFF?# [^\n]*\n?/, '');
  const [head, ...tail] = text.split(/^## 分段[^\n]*$/m);
  const summary = unescapeBody(head.trim());
  const segments = [];
  const parts = tail.join('\n').split(/^###\s*第\s*(\d+)\s*[-–—]\s*(\d+)\s*章[^\n]*$/gm);
  for (let i = 1; i < parts.length; i += 3) {
    const from = Number(parts[i]) - 1, to = Number(parts[i+1]) - 1;
    const body = unescapeBody(parts[i+2].trim());
    if (from < 0 || to < from || from <= (segments.at(-1)?.to_chapter ?? -1) || !body) throw Error('分段格式错误');
    segments.push({ from_chapter: from, to_chapter: to, summary: body });
  }
  if (tail.length && !segments.length) throw Error('分段缺失');
  const marker = tail[0]?.match(/^\s*<!-- unscoped-through=(\d+) -->/);
  return { summary: summary === '（暂无）' ? '' : summary, segments,
    ...(marker ? { unscoped_through: Number(marker[1]) } : {}) };
}

export function buildMemoryWindows(chapters, through = chapters.length - 1) {
  const windows = [];
  for (let i = 0; i < chapters.length && i <= through; i++) {
    const id = Number(chapters[i].plotline_id) || null;
    let w = windows.at(-1);
    if (!w || w.plotline_id !== id || (!id && i - w.from_chapter >= 10)) {
      w = { plotline_id: id, from_chapter: i, to_chapter: i, source_chapter_ids: [] };
      windows.push(w);
    }
    w.to_chapter = i;
    w.source_chapter_ids.push(chapters[i].id);
  }
  return windows;
}

export function resolveTemporalBoundary(chapters, currentIndex = chapters.length) {
  const committed = new Set(), allowedStageIds = new Set();
  let writeBoundary = -1;
  for (const [i, c] of chapters.entries()) {
    if (i >= currentIndex) break;
    if (c.written ?? String(c.content || '').replace(/<[^>]*>|&nbsp;|\s/g, '')) {
      committed.add(String(c.id));
      writeBoundary = i;
      if (c.plotline_id) allowedStageIds.add(Number(c.plotline_id));
    }
  }
  const currentStage = Number(chapters[currentIndex]?.plotline_id) || null;
  if (currentStage) allowedStageIds.add(currentStage);
  return { writeBoundary, currentStage, allowedStageIds, committed, maxChapterIndex: writeBoundary };
}

export function createMemoryStore({ db, withTransaction, client, enabled, workDir, log = () => {}, timeoutMs = 1900 }) {
  const stmt = sql => db.prepare(sql);
  const key = id => 'ov_memory_pending:' + id;
  const setting = k => stmt('SELECT value FROM app_settings WHERE key=?').get(k)?.value || '';
  const put = (k,v) => stmt('INSERT INTO app_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k,v);
  const exists = id => stmt('SELECT ov_uri FROM works WHERE id=?').get(id);
  const chaptersOf = id => listWorkChapters(db,id);
  const inflight = new Map();
  const info = (id, kind, context, level = 'info') => log({ layer: 'sync', kind, level, message: kind, context: { work_id: id, ...context } });
  function local(id) {
    const row = stmt('SELECT id,summary FROM story_memories WHERE work_id=?').get(id);
    const segments = stmt('SELECT * FROM story_memory_segments WHERE work_id=? ORDER BY from_chapter,to_chapter').all(id)
      .map(s => ({ ...s, source_chapter_ids: JSON.parse(s.source_chapter_ids || '[]') }));
    return { unscoped_through:Number(setting('memory_unscoped:' + id) || -1), id: row?.id, summary: row?.summary || '', segments, pending: !!setting(key(id)), last_sync: setting('ov_memory_sync:' + id) };
  }

  function cache(id, summary, segments, chapters) {
    stmt(`INSERT INTO story_memories(work_id,summary,updated_at) VALUES(?,?,?)
      ON CONFLICT(work_id) DO UPDATE SET summary=excluded.summary,updated_at=excluded.updated_at`).run(id,summary,now());
    const old = stmt('SELECT id,from_chapter,to_chapter FROM story_memory_segments WHERE work_id=?').all(id);
    for (const s of old) if (!segments.some(t => t.from_chapter === s.from_chapter && t.to_chapter === s.to_chapter))
      stmt('DELETE FROM story_memory_segments WHERE id=?').run(s.id);
    const insert = stmt(`INSERT INTO story_memory_segments(work_id,from_chapter,to_chapter,summary,source_chapter_ids)
      VALUES(?,?,?,?,?) ON CONFLICT(work_id,from_chapter,to_chapter) DO UPDATE SET summary=excluded.summary,
      revision=revision+1,source_chapter_ids=excluded.source_chapter_ids,updated_at=excluded.updated_at
      WHERE summary<>excluded.summary OR source_chapter_ids<>excluded.source_chapter_ids`);
    for (const s of segments) {
      const ids = s.source_chapter_ids || chapters.slice(s.from_chapter,s.to_chapter+1).map(c => c.id);
      insert.run(id,s.from_chapter,s.to_chapter,s.summary,JSON.stringify(ids));
    }
  }

  function writeMemory(id, summary, opts = {}) {
    id = Number(id);
    const source = opts.source || 'manual';
    const result = withTransaction(() => {
      const prev = local(id);
      if (!opts.force && prev.summary === summary && summary && !opts.segments) return { unchanged: true, work_id: id, summary };
      const rows = chaptersOf(id);
      const through = resolveTemporalBoundary(rows).writeBoundary;
      const windows = buildMemoryWindows(rows, through);
      let segments = opts.segments;
      let unscoped = -1;
      if (!segments) {
        // 增量置顶时保留已结束窗口，避免把新章事实按比例倒灌到早期窗口。
        const delta = String(opts.delta || '').trim();
        const last = windows.at(-1);
        if (delta && last && prev.segments.length && prev.segments.at(-1).to_chapter <= through) {
          unscoped = prev.unscoped_through;
          segments = prev.segments.filter(s => s.to_chapter < last.from_chapter);
          const recent = prev.segments.slice(segments.length).map(s => s.summary);
          segments.push({ ...last, summary: [delta,...recent].join('\n') });
        } else {
          // 整篇摘要的均分不能证明各段单独的事实时间。回看时整批隐藏，直到覆盖章已写完。
          if (windows.length > 1 && summary) unscoped = through;
          const chars = Array.from(summary);
          const size = Math.ceil(chars.length / Math.max(1,windows.length));
          segments = windows.map((w,i) => ({ ...w, summary: chars.slice(i*size,(i+1)*size).join('').trim() })).filter(s => s.summary);
        }
      }
      put('memory_unscoped:' + id,String(unscoped));
      cache(id,summary,segments,rows);
      const v = stmt('INSERT INTO memory_versions(work_id,summary,source,note,created_at) VALUES(?,?,?,?,?)')
        .run(id,summary,source,opts.note || '',now());
      stmt('DELETE FROM memory_versions WHERE work_id=? AND id NOT IN (SELECT id FROM memory_versions WHERE work_id=? ORDER BY id DESC LIMIT 200)').run(id,id);
      put(key(id),randomUUID());
      return { ok:true, work_id:id, summary, version_id:Number(v.lastInsertRowid), source, storage:'local-pending' };
    });
    // 外层事务回滚后令牌不存在，不可发送未提交内容。
    if (enabled()) setImmediate(() => { if (setting(key(id))) reconcileMemory(id).catch(() => {}); });
    return result;
  }

  async function sync(id) {
    const generation = captureRestoreGeneration();
    if (!isRestoreGenerationCurrent(generation)) return 'degraded';
    const row = exists(id);
    if (!row || !enabled()) return 'degraded';
    const dir = workDir(id), uri = dir + '/long-memory.md';
    const valid = () => isRestoreGenerationCurrent(generation) && exists(id) && enabled() && workDir(id) === dir;
    let token = setting(key(id));
    if (!token) {
      const remote = await client.readContent(uri,{ timeoutMs });
      if (!valid() || setting(key(id))) return 'degraded';
      if (!remote.ok && remote.status !== 404) return 'degraded';
      if (remote.text?.length > CAP) throw Error('远端记忆超限');
      const parsed = parseMemory(remote.text);
      const current = local(id);
      if (parsed.summary || parsed.segments.length || (!current.summary && !current.segments.length)) {
        const changed = serializeMemory(current) !== serializeMemory(parsed);
        withTransaction(() => {
          if (changed) {
            cache(id,parsed.summary,parsed.segments,chaptersOf(id));
            put('memory_unscoped:' + id,String(parsed.unscoped_through ?? -1));
          }
          put('ov_memory_sync:' + id,now());
        });
        return changed ? 'pulled-ov' : 'noop';
      }
      token = randomUUID();
      put(key(id),token);
    }
    const text = serializeMemory(local(id));
    // 不写截断的主本。保留本地完整内容、版本和待同步标记。
    if (text.length > CAP) {
      info(id,'memory_store_oversize',{ chars:text.length },'warn');
      return 'degraded';
    }
    const result = await client.write(uri,text,{ wait:false, timeoutMs });
    if (!result.ok || !valid() || setting(key(id)) !== token) return 'degraded';
    withTransaction(() => {
      stmt('DELETE FROM app_settings WHERE key=? AND value=?').run(key(id),token);
      put('ov_memory_sync:' + id,now());
    });
    return 'pushed-local';
  }

  async function reconcileMemory(id) {
    id = Number(id);
    if (!inflight.has(id)) {
      const task = sync(id).catch(() => 'degraded').then(action => {
        info(id,'memory_store_reconcile',{ action });
        return { ok:action !== 'degraded', action };
      }).finally(() => inflight.delete(id));
      inflight.set(id,task);
    }
    return inflight.get(id);
  }
  async function readMemory(id) {
    const pending = !!setting(key(id));
    let timer;
    const result = await Promise.race([reconcileMemory(id),new Promise(resolve => {
      timer = setTimeout(() => resolve({ok:false}),Math.min(timeoutMs + 50,2000));
    })]).finally(() => clearTimeout(timer));
    const data = local(id);
    const status = { source:result.ok && !pending && !data.pending ? 'openviking' : 'local',
      degraded:!result.ok || data.pending, pending:data.pending, ov_available:result.ok, last_sync:data.last_sync };
    info(id,'memory_store_read',status);
    return { ...data,...status };
  }
  async function replayPendingMemories() {
    if (!enabled()) return;
    for (const {id} of stmt("SELECT id FROM works JOIN app_settings ON key='ov_memory_pending:'||works.id").all())
      if (setting(key(id))) await reconcileMemory(id);
  }
  return { writeMemory, readMemory, reconcileMemory, replayPendingMemories, local };
}
