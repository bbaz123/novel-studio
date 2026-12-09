import { createHash } from 'node:crypto';

const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');

// This example uses the repository's direct-channel max_tokens wire shape.
// A Harness or other provider adapter must read its own actual output budget.
// countInputTokens is supplied by a verified provider/model adapter. It must
// include system/user messages, tool schemas and protocol framing. No universal
// char-to-token ratio is presented as an exact counter.
export async function verifyRequestDelivery({ payload, mandatoryItems, countInputTokens,
  contextWindowTokens, reservedOutputTokens, safetyMarginTokens = 256 }) {
  if (!Array.isArray(payload?.messages) || payload.messages.length === 0
    || payload.messages.some(m => !['system', 'user', 'assistant', 'tool'].includes(m.role)
      || typeof m.content !== 'string')) throw new Error('INVALID_MESSAGES');
  if (!Array.isArray(mandatoryItems) || !mandatoryItems.length
    || mandatoryItems.some(item => !item || typeof item.id !== 'string' || !item.id
      || typeof item.text !== 'string' || !item.text.trim())
    || new Set(mandatoryItems.map(item => item.id)).size !== mandatoryItems.length) {
    throw new Error('INVALID_MANDATORY_ITEMS');
  }
  for (const value of [contextWindowTokens, reservedOutputTokens, safetyMarginTokens]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('INVALID_TOKEN_LIMIT');
  }
  // Freeze the wire representation before calling any asynchronous adapter.
  // The HTTP adapter must send result.serializedBody verbatim after a pass.
  const body = JSON.stringify(payload);
  const wirePayload = JSON.parse(body);
  const frozenRequired = mandatoryItems.map(item => ({ id: item.id, text: item.text }));
  if (!Number.isSafeInteger(wirePayload.max_tokens) || wirePayload.max_tokens <= 0) {
    return { status: 'unknown', reason: 'OUTPUT_BUDGET_UNAVAILABLE' };
  }
  if (reservedOutputTokens < wirePayload.max_tokens) {
    return { status: 'blocked', reason: 'OUTPUT_RESERVATION_TOO_SMALL' };
  }
  // Each item must be wholly present in one actual message. Joining message
  // strings could accidentally manufacture a match across boundaries.
  const missing = frozenRequired.filter(item => !wirePayload.messages.some(m => m.content.includes(item.text)));
  if (missing.length) return { status: 'blocked', reason: 'MANDATORY_NOT_DELIVERED', ids: missing.map(x => x.id) };
  if (typeof countInputTokens !== 'function') return { status: 'unknown', reason: 'TOKEN_COUNTER_UNAVAILABLE' };
  const counted = await countInputTokens(JSON.parse(body));
  if (counted?.quality !== 'exact' || !Number.isSafeInteger(counted.tokens) || counted.tokens < 0
    || typeof counted.counterId !== 'string' || !counted.counterId) {
    return { status: 'unknown', reason: 'UNCERTIFIED_TOKEN_ESTIMATE' };
  }
  if (counted.tokens + reservedOutputTokens + safetyMarginTokens > contextWindowTokens) {
    return { status: 'blocked', reason: 'MODEL_WINDOW_OVERFLOW', inputTokens: counted.tokens };
  }
  return { status: 'pass', serializedBody: body, requestHash: sha256(body), inputTokens: counted.tokens,
    reservedOutputTokens, safetyMarginTokens, counterId: counted.counterId,
    mandatory: frozenRequired.map(item => ({ id: item.id, textHash: sha256(item.text) })) };
}
