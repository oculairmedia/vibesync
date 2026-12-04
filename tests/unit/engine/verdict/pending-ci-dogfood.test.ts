/**
 * vibesync-9lzk.72: four tester replies from the 2026-11-18 dogfood queue that passed every local gate and blocked
 * only because the PR's required checks were still queued. Each failed its run: the BLOCKED marker the tester prompt
 * requires turned the pending-CI verdict into `unsettled`, so the engine never read the checks.
 *
 * The scores are recorded judgments, not live calls: five fresh judgments per reply on 2026-12-04 with the revised
 * `blocks_only_on_pending_ci` criteria (median in `answers`, all five in `samples`). A fixture of recorded scores tests
 * the decision table, not the judge: the live check is scripts/ci/calibrate-pending-ci.ts --live.
 */
import { expect, it } from 'vitest';
import { parseBlockedOutcome } from '../../../../src/engine/dispatcher/step-outcome.js';
import { decideStepVerdict, reconcileWithMarker, type StepReplyAnswers } from '../../../../src/engine/verdict/decide.js';
import cases from '../../../_fixtures/verdict/pending-ci-dogfood.json';

const routes = (answers: StepReplyAnswers, reply: string) => {
  const marker = parseBlockedOutcome(reply);
  expect(marker, 'every recorded reply ends with the BLOCKED line').toBeTruthy();
  return reconcileWithMarker(decideStepVerdict(answers, marker!, { finalStep: true }), marker);
};

it('the fixture holds the four recorded replies, each with five live samples', () => {
  expect(cases.map((c) => c.bead).sort()).toEqual(['6zos.8', '9lzk.63', '9lzk.67', '9lzk.68']);
  for (const c of cases) expect(c.samples, c.bead).toHaveLength(5);
});

it.each(cases)('the pending-only tester reply from $bead is sent to the PR checks on every sample', ({ reply, samples }) => {
  for (const sample of samples) expect(routes(sample, reply)).toMatchObject({ kind: 'check_ci', from: 'pending' });
});

it('a BLOCKED line naming a local failure still fails closed, even when the judge reads pending CI', () => {
  const { answers } = cases[0]!;
  const verdict = decideStepVerdict(answers, 'lint failed locally', { finalStep: true });
  expect(reconcileWithMarker(verdict, 'lint failed locally').kind).toBe('unsettled');
});

it('an unfinished local gate still fails closed, even with the pending-CI marker', () => {
  const { answers } = cases[0]!;
  const unfinished = decideStepVerdict({ ...answers, reports_unverified_local_check: 0.99 }, 'r', { finalStep: true });
  expect(reconcileWithMarker(unfinished, 'required PR checks are queued').kind).toBe('unsettled');
});

const reason = 'required PR checks are queued';
const routeAnswers = (a: StepReplyAnswers) => reconcileWithMarker(decideStepVerdict(a, reason, { finalStep: true }), reason);

// Outside reviews of 5095176 (GPT and DeepSeek, 2026-12-04): each of these reached check_ci/pending and passed the
// marker, so green CI could approve it. Each must fail closed.
it.each([
  ['GPT-1/DS-1: local check still running, judge uncertain (0.5)', { asks_change: 0.95, blocks_only_on_pending_ci: 0.96, reports_all_gates_passed: 0.05, reports_unverified_local_check: 0.5 }],
  ['DS-1: local gate unfinished, pending-only 0.90, local 0.50', { asks_change: 0.95, blocks_only_on_pending_ci: 0.9, reports_all_gates_passed: 0.1, reports_unverified_local_check: 0.5 }],
  ['GPT-2: local failure read as no change, pending-only uncertain', { asks_change: 0.2, blocks_only_on_pending_ci: 0.5, reports_all_gates_passed: 0.02, reports_unverified_local_check: 0.02 }],
  ['DS-2: approves and merely mentions CI (rule 3, from pending)', { asks_change: 0.1, blocks_only_on_pending_ci: 0.5, reports_all_gates_passed: 0.5, reports_unverified_local_check: 0.1 }],
] as const)('%s: a BLOCKED pending-checks line stays blocked', (_name, answers) => {
  expect(routeAnswers(answers).kind).toBe('unsettled');
});

it('an approval-side check_ci with the pending-checks line is not passed through (it can complete without CI)', () => {
  const approving = decideStepVerdict({ asks_change: 0.02, blocks_only_on_pending_ci: 0.05, reports_all_gates_passed: 0.9, reports_unverified_local_check: 0.02 }, reason, { finalStep: true });
  expect(approving).toMatchObject({ kind: 'check_ci', from: 'approve' });
  expect(reconcileWithMarker(approving, reason).kind).toBe('unsettled');
});

it('only the exact pending-checks reason passes: a reason that merely mentions CI does not', () => {
  const { answers } = cases[0]!;
  const verdict = decideStepVerdict(answers, 'r', { finalStep: true });
  for (const reason of ['required PR checks are queued', 'required PR checks are still queued', 'required PR checks are pending', 'Required PR checks are queued.']) {
    expect(reconcileWithMarker(verdict, reason).kind, reason).toBe('check_ci');
  }
  for (const reason of ['required PR checks failed', 'required PR checks are queued and lint failed', 'checks queued', 'tests failed; required PR checks are queued']) {
    expect(reconcileWithMarker(verdict, reason).kind, reason).toBe('unsettled');
  }
});
