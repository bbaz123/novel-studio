/**
 * ai/http/ai-transport.mjs —— AI 传输共享判据（NS-025 / NS-027）。
 *
 * 为什么抽出来：非流式与流式各自复制了一份"像不像 URL 问题"的正则，结果把
 * `Model not found`（业务错误）也当成路径不兼容，向备用 URL 再发一次请求。
 * 这里只放纯函数：错误分类（决定是否允许 URL 回退）与响应内容校验，
 * server.js 的 callAI / callAIStream 共用同一份判据，可离线单测。
 */

/** 提供商错误文本（优先结构化 error 对象）。 */
export function providerErrorText(data) {
  if (!data || typeof data !== 'object') return '';
  const err = data.error;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    return String(err.message || err.msg || err.detail || err.code || err.type || '');
  }
  if (typeof data.message === 'string') return data.message;
  if (typeof data.detail === 'string') return data.detail;
  return '';
}

/** HTTP 200 但带业务错误（error 字段或 ok:false）也不算成功。 */
export function hasProviderError(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (data.error !== undefined && data.error !== null && data.error !== false && data.error !== '') return true;
  if (data.ok === false) return true;
  return false;
}

const MODEL_ERROR_RE = /(model[_\s-]*(not[_\s-]*found|does[_\s-]*not[_\s-]*exist|not[_\s-]*exist)|no[_\s-]+such[_\s-]+model|unknown[_\s-]+model|模型不存在|不存在的模型|未找到模型)/i;
const AUTH_ERROR_RE = /(unauthori[sz]ed|invalid[_\s-]*api[_\s-]*key|incorrect[_\s-]*api[_\s-]*key|authentication|invalid[_\s-]*token|forbidden|permission[_\s-]*denied|access[_\s-]*denied)/i;
const RATE_LIMIT_RE = /(rate[_\s-]*limit|too[_\s-]+many[_\s-]+requests|quota[_\s-]*exceeded|insufficient[_\s-]*quota|请求过于频繁|限流|额度不足)/i;
const PATH_ERROR_RE = /(invalid[_\s-]*url|unknown[_\s-]+(url|path|endpoint|route)|unsupported[_\s-]+(url|path|endpoint|route)|no[_\s-]+such[_\s-]+(url|path|endpoint|route)|(url|path|endpoint|route)[_\s-]*not[_\s-]*found|cannot[_\s-]+post|method[_\s-]+not[_\s-]+allowed)/i;

/**
 * 分类提供商错误。只有明确的路径不兼容、且调用方确认尚未收到任何内容时才允许回退。
 * 模型不存在/认证失败/限流/请求错误/服务端错误一律不回退。
 *
 * @param {{status?:number, data?:object|null, message?:string, text?:string, fallbackEligible?:boolean}} input
 */
export function classifyProviderError({ status = 0, data = null, message = '', text = '', fallbackEligible = false } = {}) {
  const s = Number(status) || 0;
  const detail = String(providerErrorText(data) || message || text || '').trim().slice(0, 600);
  if (MODEL_ERROR_RE.test(detail)) {
    return { kind: 'model_not_found', code: 'AI_MODEL_NOT_FOUND', fallbackAllowed: false, detail: detail || '模型不存在' };
  }
  if (s === 401 || s === 403 || AUTH_ERROR_RE.test(detail)) {
    return { kind: 'auth_error', code: 'AI_AUTH_ERROR', fallbackAllowed: false, detail: detail || '提供商认证失败' };
  }
  if (s === 429 || RATE_LIMIT_RE.test(detail)) {
    return { kind: 'rate_limited', code: 'AI_RATE_LIMITED', fallbackAllowed: false, detail: detail || '请求过于频繁或额度不足' };
  }
  if (s === 404 || s === 405 || PATH_ERROR_RE.test(detail)) {
    return {
      kind: 'path_incompatible', code: 'AI_PATH_INCOMPATIBLE',
      fallbackAllowed: fallbackEligible === true,
      detail: detail || `接口路径不兼容（HTTP ${s}）`,
    };
  }
  if (s >= 400 && s < 500) {
    return { kind: 'invalid_request', code: 'AI_INVALID_REQUEST', fallbackAllowed: false, detail: detail || `请求被提供商拒绝（HTTP ${s}）` };
  }
  if (s >= 500) {
    return { kind: 'provider_error', code: 'AI_PROVIDER_ERROR', fallbackAllowed: false, detail: detail || `提供商服务错误（HTTP ${s}）` };
  }
  return { kind: 'provider_error', code: 'AI_PROVIDER_ERROR', fallbackAllowed: false, detail: detail || '提供商返回业务错误' };
}

/** 构造带机器可判 code/kind/status 的错误对象；fallbackAllowed 由分类器唯一决定。 */
export function makeProviderError(classified, { status = 502, url = '', extra = {} } = {}) {
  const detail = String((classified && classified.detail) || 'AI request failed');
  const err = new Error(`${detail}${url ? `（接口：${url}）` : ''}`);
  err.code = (classified && classified.code) || 'AI_PROVIDER_ERROR';
  err.kind = (classified && classified.kind) || 'provider_error';
  err.status = status;
  err.fallbackAllowed = !!(classified && classified.fallbackAllowed === true);
  Object.assign(err, extra);
  return err;
}

/**
 * 校验非流式 chat completion 响应，并取出本操作需要的正文。
 * HTML/非 JSON、带业务 error 的 JSON、缺 choices、空回答、finish_reason=length 的空消息
 * 都不能当成功（NS-025）。
 */
export function extractCompletionContent(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, kind: 'invalid_response', code: 'AI_INVALID_RESPONSE', detail: '提供商响应不是合法 JSON 对象' };
  }
  if (hasProviderError(data)) {
    const classified = classifyProviderError({ status: 200, data });
    return { ok: false, kind: classified.kind, code: classified.code, detail: classified.detail };
  }
  if (!Array.isArray(data.choices) || data.choices.length === 0) {
    return { ok: false, kind: 'invalid_response', code: 'AI_INVALID_RESPONSE', detail: '提供商响应缺少 choices' };
  }
  const choice = data.choices[0] || {};
  const finishReason = typeof choice.finish_reason === 'string' && choice.finish_reason ? choice.finish_reason : null;
  const content = choice && choice.message ? choice.message.content : undefined;
  if (typeof content !== 'string' || content.trim() === '') {
    if (finishReason === 'length') {
      return { ok: false, kind: 'empty_output', code: 'AI_EMPTY_OUTPUT', detail: '模型输出达到长度上限但没有返回正文（finish_reason=length）' };
    }
    if (finishReason === 'content_filter') {
      return { ok: false, kind: 'provider_blocked', code: 'AI_PROVIDER_BLOCKED', detail: '模型输出被提供商内容策略拦截（finish_reason=content_filter）' };
    }
    return {
      ok: false, kind: 'empty_response', code: 'AI_EMPTY_RESPONSE',
      detail: `模型返回了空回答${finishReason ? `（finish_reason=${finishReason}）` : ''}`,
    };
  }
  return { ok: true, content, finishReason };
}
