/**
 * ai/http/agent-channel.mjs —— 插件/模型通道的三态身份分类（NS-012，纯函数）。
 *
 * 旧实现把"没有模型身份"和"声明了模型身份但认证失败"压成一个布尔值：插件带着
 * `X-Novel-Agent` 但宿主能力令牌无效/过期时，isAgentRequest 返回 false，请求就被当成
 * 普通作者请求放行。三态把认证失败变成独立的 invalid 分支，由入口直接拒绝。
 */
import { timingSafeEqual } from 'node:crypto';

export const AGENT_HEADER = 'x-novel-agent';
export const AGENT_CAPABILITY_HEADER = 'x-novel-agent-token';

/**
 * @param {{headers?:object}} req
 * @param {{capabilityToken?:string, allowLegacy?:boolean}} opts
 * @returns {{ok:boolean, channel:'author'|'agent'|'invalid', status?:number, code?:string, message?:string, legacy?:boolean}}
 */
export function classifyAgentChannel(req, { capabilityToken = '', allowLegacy = false } = {}) {
  const headers = (req && req.headers) || {};
  const hasTokenHeader = Object.prototype.hasOwnProperty.call(headers, AGENT_CAPABILITY_HEADER);
  const hasAgentHeader = Object.prototype.hasOwnProperty.call(headers, AGENT_HEADER);
  if (hasTokenHeader) {
    const presented = String(headers[AGENT_CAPABILITY_HEADER] || '').trim();
    const a = Buffer.from(presented, 'utf8');
    const b = Buffer.from(String(capabilityToken || ''), 'utf8');
    const matched = a.length > 0 && b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
    if (matched) return { ok: true, channel: 'agent' };
    return {
      ok: false, channel: 'invalid', status: 403, code: 'AGENT_CAPABILITY_INVALID',
      message: '插件身份校验失败：宿主能力令牌无效或已过期',
    };
  }
  if (hasAgentHeader) {
    const flag = String(headers[AGENT_HEADER] || '').trim();
    // 旧夹具开关只承认固定 `X-Novel-Agent: 1`，且只在显式开启时生效；默认关闭时它是无效声明。
    if (allowLegacy === true && flag === '1') return { ok: true, channel: 'agent', legacy: true };
    return {
      ok: false, channel: 'invalid', status: 403, code: 'AGENT_CAPABILITY_REQUIRED',
      message: '插件请求声明了模型身份但缺少有效的宿主能力令牌',
    };
  }
  return { ok: true, channel: 'author' };
}
