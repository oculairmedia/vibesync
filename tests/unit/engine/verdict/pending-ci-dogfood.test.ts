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

it('an APPROVING reading with the pending-checks line is not passed through: it would keep the approval without a PR', () => {
  // check_ci from 'approve' keeps the approval when no PR checks can be read; from 'pending' fails closed. A reply that
  // ends BLOCKED must never reach the path that can complete without CI.
  const approving = { kind: 'check_ci', from: 'approve', reason: 'the final-step reply approves' } as const;
  expect(reconcileWithMarker(approving, 'required PR checks are queued').kind).toBe('unsettled');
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
