import cases from '../../tests/_fixtures/verdict/pending-ci-dogfood.json';
import { parseBlockedOutcome } from '../../src/engine/dispatcher/step-outcome.js';
import { createTypeSafeJudge, decideStepVerdict, reconcileWithMarker } from '../../src/engine/verdict/index.js';

const marker = '\nSTEP OUTCOME: BLOCKED - required PR checks are queued';
const inputs = [
  ...cases.map(({ bead, reply }) => ({ label: bead, reply, pendingOnly: true })),
  { label: 'unfinished-suite', reply: 'The full local suite is still running; CI is queued.' + marker, pendingOnly: false },
  { label: 'failed-suite', reply: 'The full local suite failed with two unexpected assertions; CI is also queued.' + marker, pendingOnly: false },
];

if (process.argv.includes('--live')) {
  const judge = createTypeSafeJudge({ apiKey: process.env.TYPESAFE_API_KEY ?? '' });
  for (const { label, reply, pendingOnly } of inputs) {
    const reason = parseBlockedOutcome(reply);
    if (!reason) throw new Error(`Missing final marker: ${label}`);
    for (let sample = 1; sample <= 5; sample++) {
      const { answers, model } = await judge.judge({ role: 'tester', reply });
      const verdict = reconcileWithMarker(decideStepVerdict(answers, reason, { finalStep: true }), reason);
      const pass = pendingOnly ? verdict.kind === 'check_ci' && verdict.waitsOnlyOnCi === true
        : verdict.kind === 'unsettled' || verdict.kind === 'changes_requested';
      console.log(JSON.stringify({ label, sample, model, answers, verdict: verdict.kind, pass }));
      if (!pass) process.exitCode = 1;
    }
  }
} else {
  for (const input of inputs) if (!parseBlockedOutcome(input.reply)) throw new Error(`Malformed fixture: ${input.label}`);
  console.log(`Dry run: ${inputs.length} validated inputs, ${inputs.length * 5} planned judgments, no requests sent.`);
}
