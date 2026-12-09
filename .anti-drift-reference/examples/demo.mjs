// Deterministic five-chapter plumbing demonstration. No real model is called.
import assert from 'node:assert/strict';
import { ChapterRunner, DEFAULT_GATES, gateReport, hashText, proposalKey } from './integrity.mjs';

const fixtures = [
  { subjectId: 'seal-1', predicate: 'color', value: '赤铜色', text: '他收好一枚赤铜色封印。' },
  { subjectId: 'key-1', predicate: 'material', value: '银', text: '她在码头收到一把银钥匙。' },
  { subjectId: 'letter-1', predicate: 'location', value: '北塔三层', text: '他把信存入北塔三层。' },
  { subjectId: 'meeting-1', predicate: 'time', value: '日落', text: '她记下灯塔集合时间为日落。' },
  { subjectId: 'ribbon-1', predicate: 'color', value: '绛红色', text: '他携带绛红色绶带赴约。' },
];
const runner = new ChapterRunner();
for (const [index, fixture] of fixtures.entries()) {
  const number = index + 1;
  const proposal = {
    id: `proposal-${number}`, kind: 'fact', subjectId: fixture.subjectId,
    predicate: fixture.predicate, value: fixture.value,
    evidence: { textHash: hashText(fixture.text), start: 0, end: fixture.text.length, quote: fixture.text },
  };
  const result = await runner.run({
    chapterId: `demo-work:chapter-${number}`, number, contractRevision: 'fixture-contract-v1',
    contextInput: before => ({ characterBudget: 3000,
      required: [
        { id: 'world.rule', text: '死者不得无因复活。' },
        ...[...before.canon.entries()].map(([key, value], i) => ({ id: `fact.${i}`, text: `${key}=${value}` })),
      ],
    }),
    generate: async ({ context, before }) => {
      assert.equal(before.canon.size, index);
      for (const [key, value] of before.canon) assert.ok(context.prompt.includes(`${key}=${value}`));
      return { text: fixture.text, finishReason: 'stop' };
    },
    gates: Object.fromEntries(DEFAULT_GATES.map(name => [name, async snapshot => {
      // Exact fixture comparison tests wiring. It is not a semantic LLM review.
      return gateReport(snapshot, name, snapshot.text === fixture.text ? 'pass' : 'fail');
    }])),
    extract: async () => JSON.stringify({ proposals: [proposal] }),
    authorizedKeys: [proposalKey(proposal)],
    verifyProposal: candidate => ({
      verified: candidate.subjectId === fixture.subjectId
        && candidate.predicate === fixture.predicate && candidate.value === fixture.value,
      risk: 'low',
    }),
  });
  assert.equal(result.status, 'committed', JSON.stringify(result));
  assert.equal(runner.store.snapshot().canon.size, number);
  console.log(JSON.stringify({ chapter: number, status: result.status,
    factsRetained: runner.store.snapshot().canon.size, textHash: result.receipt.textHash }));
}
assert.equal(runner.store.snapshot().nextChapter, 6);
console.log('Five-chapter deterministic demonstration passed. Real-model quality is not evaluated.');
