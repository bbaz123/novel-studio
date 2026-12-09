import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyRequestDelivery } from './request-budget.mjs';

const input = () => ({
  payload: { max_tokens: 600, messages: [{ role: 'system', content: '规则：死者不得复活。' }, { role: 'user', content: '写第三章。' }] },
  mandatoryItems: [{ id: 'no-resurrection', text: '死者不得复活。' }],
  countInputTokens: async () => ({ quality: 'exact', tokens: 30, counterId: 'fixture-counter-v1' }),
  contextWindowTokens: 1000, reservedOutputTokens: 600, safetyMarginTokens: 100,
});
test('final payload has a delivery hash and full mandatory item coverage', async () => {
  const result = await verifyRequestDelivery(input());
  assert.equal(result.status, 'pass');
  assert.match(result.requestHash, /^[a-f0-9]{64}$/);
});
test('dropping a mandatory item blocks before a model call', async () => {
  const args = input();
  args.payload.messages[0].content = '规则：死者不得';
  assert.equal((await verifyRequestDelivery(args)).reason, 'MANDATORY_NOT_DELIVERED');
});
test('model window reserves output and protocol margin', async () => {
  const args = input();
  args.contextWindowTokens = 700;
  assert.equal((await verifyRequestDelivery(args)).reason, 'MODEL_WINDOW_OVERFLOW');
});
test('a heuristic or absent token counter is explicitly unknown', async () => {
  const args = input();
  delete args.countInputTokens;
  assert.equal((await verifyRequestDelivery(args)).status, 'unknown');
  args.countInputTokens = async () => ({ quality: 'estimate', tokens: 10, counterId: 'chars-div-2' });
  assert.equal((await verifyRequestDelivery(args)).reason, 'UNCERTIFIED_TOKEN_ESTIMATE');
});
test('the returned wire body stays identical after adapter or caller mutation', async () => {
  const args = input();
  args.countInputTokens = async payload => {
    payload.messages[0].content = 'changed by counter';
    args.payload.messages[0].content = 'changed by caller';
    args.mandatoryItems[0].text = 'changed after delivery validation';
    return { quality: 'exact', tokens: 30, counterId: 'fixture-counter-v1' };
  };
  const result = await verifyRequestDelivery(args);
  assert.match(result.serializedBody, /死者不得复活/);
  assert.equal(result.status, 'pass');
});
test('output reservation must cover the actual provider request field', async () => {
  const args = input();
  args.payload.max_tokens = 10000;
  assert.equal((await verifyRequestDelivery(args)).reason, 'OUTPUT_RESERVATION_TOO_SMALL');
});
