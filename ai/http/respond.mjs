/**
 * ai/http/respond.mjs —— R05（F12-A）：HTTP 响应与请求体读取。
 *
 * ── 为什么抽这一域 ─────────────────────────────────────────────────────────
 * `server.js` 一万多行，一次性拆完风险极高。按方案 §7 的原则，一轮只处理**一个低耦合域**，
 * 先锁契约、再挪代码、最后证明行为等价。
 *
 * 这一域（响应封装 + 请求体读取）满足三个条件：
 *   ① **只依赖 `node:` 内建**，不碰数据库、不碰创作内核；
 *   ② 调用面很宽（`sendJSON` 218 处、`readBody` 93 处）—— 正因为宽，才更该有单一所有者；
 *   ③ 语义完全由 HTTP 规范与本项目既有约定决定，抽取时**不需要改一行业务逻辑**。
 *
 * ── 契约（抽取前后逐字一致，这是"行为等价"的判据）──────────────────────────
 *   · `sendJSON(res, status, data)`：`application/json; charset=utf-8` + `no-store`，
 *     **不带** `Access-Control-Allow-Origin` —— 本地工坊存着 API Key 与作品数据，
 *     任何跨源页面都不该能读到。
 *   · `sendError(res, status, message, extra)`：除人话之外必须回**机器可判的 code**
 *     （如 `EMPTY_OVERWRITE_BLOCKED`），客户端据此显示"怎么补救"，而不是正则匹配中文。
 *   · `readBody(req)`：按**字节**累计（不是逐块拼字符串），超限抛 `PAYLOAD_TOO_LARGE`，
 *     JSON 畸形抛 `INVALID_JSON`；先把剩余请求体丢弃干净再拒，保证 413 能回到客户端。
 *   · `readBodyOrError(req, res)`：把**真实原因**回给调用方（413 / 400 分得清），
 *     返回 `{ ok:false }` 表示"已回响应，调用方直接 return"。
 *
 * 本模块**不持有任何状态**：没有缓存、没有全局句柄，因此可以安全地被多处 import。
 */

/** 请求体上限：36MB。容纳 24MiB 归档 base64 后的请求体；写请求另有本机 Origin 校验兜底。 */
export const MAX_BODY_BYTES = 36_000_000;

/** 丢弃请求体的字节上限：对方只声明不发时，不能无限读下去。 */
export const MAX_DRAIN_BYTES = 96_000_000; // 超限请求最多再丢弃 96MB，避免被超大请求拖住连接

/**
 * 丢弃请求体的**空闲**上限：对端连续这么久一个字节都没再发，才判"在拖住连接"。
 *
 * ⚠️ 为什么不是固定 5s 的总时限（2026-12-07 实测）：旧实现从开始丢弃起算固定 5s，
 * 一到点就回 413 并关闭连接；此时客户端可能**还在上传**，它的挂起写与连接拆除相撞，
 * 有概率先读到 `ECONNRESET` 而不是 413（B14b 在慢速上传下的间歇失败就是这么来的）。
 * 改为"每收到数据就重置"：仍在出数据的客户端会被读干净后再拒，413 才真能回到客户端；
 * 真正卡住的客户端仍然只等 5s。
 */
export const DRAIN_IDLE_MS = 5000;

/** 丢弃请求体的绝对上限：即使对端一直慢慢发，也不能无限期占着连接。 */
export const DRAIN_MAX_MS = 60_000;

/**
 * 回一个 JSON 响应。
 *
 * 刻意**不加** `Access-Control-Allow-Origin: *`：这是本地工坊，响应里可能有作品正文与
 * 配置信息，任何浏览器页面跨源读取都该被浏览器 CORS 拦下。同源 UI 与服务端工具不受影响。
 */
export function sendJSON(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * 回一个错误响应。
 * @param extra 附加的机器可判字段（如 `{ code: 'EMPTY_OVERWRITE_BLOCKED' }`）；纯附加，老调用方不受影响
 */
export function sendError(res, status, message, extra = null) {
  sendJSON(res, status, {
    error: message || 'Internal error',
    ...(extra && typeof extra === 'object' ? extra : {}),
  });
}

/**
 * 把请求体读干净后丢弃（用于"体积超限"时必须先读完再拒，否则 413 发不回去）。
 * 三重上限：字节数 + 空闲时间 + 绝对时间。空闲计时器每次收到数据都会重置——
 * 仍然在出数据的客户端要被读干净，否则 413 与连接关闭会撞上它的挂起写，客户端只看到连接重置。
 *
 * @returns {Promise<boolean>} true = 已经读到 `end`（请求体完整消费，连接可以安全复用）；
 *   false = 因预算/空闲/绝对时限/连接错误提前放弃（此时响应必须显式关闭连接）。
 */
export function drainRequestBody(req, { budget = MAX_DRAIN_BYTES, idleMs = DRAIN_IDLE_MS, maxMs = DRAIN_MAX_MS } = {}) {
  return new Promise((resolve) => {
    let drained = 0;
    let done = false;
    let idleTimer = null;
    let hardTimer = null;
    const onEnd = () => finish(true);
    const onError = () => finish(false);
    const finish = (complete) => {
      if (done) return;
      done = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      if (idleTimer) clearTimeout(idleTimer);
      if (hardTimer) clearTimeout(hardTimer);
      resolve(complete === true);
    };
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(false), idleMs);
      // 这枚计时器只用于"放弃一个卡住的请求"，不参与进程是否该活着。
      if (typeof idleTimer.unref === 'function') idleTimer.unref();
    };
    const onData = (chunk) => {
      drained += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
      if (drained >= budget) { finish(false); return; }
      armIdle();
    };
    hardTimer = setTimeout(() => finish(false), maxMs);
    if (typeof hardTimer.unref === 'function') hardTimer.unref();
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    armIdle();
    req.resume();
  });
}

/**
 * 读并解析 JSON 请求体。
 *
 * 两个刻意的实现细节（都是踩过坑才有的）：
 *   · **按字节累计**而不是逐块拼字符串 —— 既让上限严格按字节生效，也避免跨 TCP 分块边界的
 *     多字节 UTF-8 字符被逐块解码成乱码；
 *   · 超限时**先丢弃剩余请求体**再 reject，否则连接里的未读数据会让 413 响应发不出去。
 *     `drain` 可覆盖丢弃阶段的上限（默认见 `DRAIN_IDLE_MS` / `DRAIN_MAX_MS`），供单元测试
 *     在毫秒级验证"读不尽时必须关连接"这一分支。
 *
 * @throws `Error` with `code = 'PAYLOAD_TOO_LARGE' | 'INVALID_JSON'`
 */
export async function readBody(req, { maxBytes = MAX_BODY_BYTES, drain = undefined } = {}) {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > maxBytes) {
    const drained = await drainRequestBody(req, drain);
    const err = new Error(`请求体过大（声明 ${declared} 字节 > 上限 ${maxBytes} 字节）`);
    err.code = 'PAYLOAD_TOO_LARGE';
    // 已经读到 end 时请求体是完整消费的，连接处于干净状态：响应层**不必**强制关闭连接。
    // 强制关闭会在客户端仍有挂起写时表现为连接重置，把"明确的 413"变成"网络错误"。
    err.body_fully_drained = drained === true;
    throw err;
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let received = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      received += buf.length;
      if (received > maxBytes) {
        settled = true;
        drainRequestBody(req, drain).then((drained) => {
          const err = new Error(`请求体过大（已接收 ${received} 字节 > 上限 ${maxBytes} 字节）`);
          err.code = 'PAYLOAD_TOO_LARGE';
          err.body_fully_drained = drained === true;
          reject(err);
        });
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const data = chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
        const parsed = data ? JSON.parse(data) : {};
        // 本服务的写入口全部是对象型请求；顶层 null/数组/标量会让后续 `body.xxx` 抛内部异常，
        // 必须在解析层统一按 400 拒绝（NS-024），而不是泄漏成 500/502。
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const e = new Error('请求体必须是 JSON 对象');
          e.code = 'INVALID_BODY_TYPE';
          reject(e);
          return;
        }
        resolve(parsed);
      } catch (e) {
        if (e && (e.code === 'INVALID_BODY_TYPE')) { reject(e); return; }
        const err = new Error('Invalid JSON');
        err.code = 'INVALID_JSON';
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * `readBody` 的安全包装：失败时把**真实原因**回给调用方。
 *
 * 为什么必须有它：曾经有路由写成 `readBody(req).catch(() => ({}))`，于是
 * "JSON 畸形"（INVALID_JSON）被报成"缺少 dir 字段"、"体积超限"（413）被降级成 400 ——
 * 报错与真实原因无关，排查方向整个跑偏。
 *
 * @returns `{ ok:true, body }` 或 `{ ok:false }`（后者表示已回响应，调用方直接 return）
 */
export async function readBodyOrError(req, res, { maxBytes = MAX_BODY_BYTES, drain = undefined } = {}) {
  try {
    return { ok: true, body: await readBody(req, { maxBytes, drain }) };
  } catch (e) {
    const code = e && e.code;
    const tooLarge = code === 'PAYLOAD_TOO_LARGE';
    // 只有在请求体**没有**被完整消费时才必须关闭连接（否则残留字节会让 413 发不回去）。
    // 已经读到 end 的越限请求是干净的 HTTP 请求：保持连接可用，客户端一定先读完 413 再结束。
    if (tooLarge && e.body_fully_drained !== true) res.setHeader('Connection', 'close');
    const message = tooLarge
      ? ((e && e.message) || '请求体过大')
      : code === 'INVALID_JSON'
        ? '请求体不是合法 JSON'
        : code === 'INVALID_BODY_TYPE'
          ? '请求体必须是 JSON 对象'
          : ((e && e.message) || '请求体读取失败');
    sendError(res, tooLarge ? 413 : 400, message, code ? { code } : null);
    return { ok: false };
  }
}
