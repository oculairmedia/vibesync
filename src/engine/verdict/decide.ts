/**
 * The decision table (vibesync-9lzk.39). Jev supplies the judgments; this
 * code decides. Every combination of answers has an outcome, including the
 * band where the reply does not settle the question.
 */
import { NO_THRESHOLD, YES_THRESHOLD, type StepReplyQuestionId } from './questions.js';

export type StepReplyAnswers = Readonly<Record<StepReplyQuestionId, number>>;

export type StepVerdict =
  /** The reply approves the work (or reports every gate passed). */
  | { readonly kind: 'approve' }
  /** The reply asks for a change before the work ships. */
  | { readonly kind: 'changes_requested'; readonly reason: string }
  /** The reply withholds approval only because CI has not finished: not a block. */
  | { readonly kind: 'await_ci'; readonly reason: string }
  /** The reply does not settle whether a change is needed: fail closed. */
  | { readonly kind: 'unsettled'; readonly reason: string };

/**
 * vibesync-9lzk.46: on the final step, whether CI is green is read from the
 * PR's checks by the dispatcher, never from the reply's wording. The reply
 * either approves or talks about CI; the checks decide.
 */
export type FinalStepVerdict = StepVerdict | {
  readonly kind: 'check_ci';
  readonly reason: string;
  /**
   * `approve`: the reply approved; confirm the checks when a PR and a reader
   * exist, else keep the approval (formulas that deliver no PR). `pending`: the
   * reply waits on CI; without checks to read this fails closed.
   */
  readonly from: 'approve' | 'pending';
  /**
   * vibesync-9lzk.72: set only by the rule where the reply withholds approval SOLELY for pending CI and the judge
   * clearly reads no unverified local check. Only this reading may pass a pending-checks BLOCKED line through
   * reconcileWithMarker; an uncertain reading, or one that approves and merely mentions CI, may not.
   */
  readonly waitsOnlyOnCi?: true;
};

function read(p: number): 'yes' | 'no' | 'unsettled' {
  if (p > YES_THRESHOLD) return 'yes';
  if (p < NO_THRESHOLD) return 'no';
  return 'unsettled';
}

export function decideStepVerdict(answers: StepReplyAnswers, summary: string, options: { readonly finalStep: boolean }): FinalStepVerdict {
  // A check only the role could run did not run to a result: nothing else can
  // vouch for it, so the final step fails closed (vibesync-t6d3). This rule
  // comes FIRST: a reply can report an unfinished local suite and pending CI
  // together (soak run 2), and green checks must not pass it.
  if (options.finalStep && read(answers.reports_unverified_local_check) === 'yes') {
    return { kind: 'unsettled', reason: `the final-step reply reports a required local check was not verified (reports_unverified_local_check=${answers.reports_unverified_local_check.toFixed(2)}): ${summary}` };
  }
  // vibesync-9lzk.46: a final step whose only concern is CI (still running, or
  // a check it cannot see finish) is settled from the PR's real checks, before
  // any rule that would read "pending" as a pass or a failure.
  if (options.finalStep && read(answers.blocks_only_on_pending_ci) === 'yes') {
    return {
      kind: 'check_ci',
      from: 'pending',
      reason: `the final-step reply waits on CI (blocks_only_on_pending_ci=${answers.blocks_only_on_pending_ci.toFixed(2)})`,
      ...(read(answers.reports_unverified_local_check) === 'no' ? { waitsOnlyOnCi: true as const } : {}),
    };
  }
  // vibesync-9lzk.46 follow-up: an APPROVING final reply that mentions CI at
  // all (the waits-on-CI reading is not a clear no) is settled from the checks
  // too, e.g. "PASS; integration-bd is still running, not waited on".
  if (options.finalStep && read(answers.asks_change) === 'no' && read(answers.blocks_only_on_pending_ci) !== 'no') {
    return { kind: 'check_ci', from: 'pending', reason: `the final-step reply approves and mentions CI (blocks_only_on_pending_ci=${answers.blocks_only_on_pending_ci.toFixed(2)})` };
  }
  const asks = read(answers.asks_change);
  if (asks === 'unsettled') {
    return { kind: 'unsettled', reason: `the reply does not settle whether a change is needed (asks_change=${answers.asks_change.toFixed(2)}): ${summary}` };
  }
  if (asks === 'no') return options.finalStep ? { kind: 'check_ci', from: 'approve', reason: 'the final-step reply approves; confirm the PR checks before completing' } : { kind: 'approve' };
  if (read(answers.blocks_only_on_pending_ci) === 'yes') {
    return { kind: 'await_ci', reason: `approval withheld only for pending CI (blocks_only_on_pending_ci=${answers.blocks_only_on_pending_ci.toFixed(2)})` };
  }
  return { kind: 'changes_requested', reason: summary };
}

/**
 * Reconcile the model's reading with the reply's own marker line, when it has
 * one. They agree, or the outcome is unsettled: the marker is a second
 * signal, never an override in either direction.
 */
export function reconcileWithMarker<V extends FinalStepVerdict>(verdict: V, markerReason: string | null): V | StepVerdict {
  if (markerReason === null) return verdict;
  // A clear wait-only-on-CI reading agrees with a pending-checks marker; it is not approval (vibesync-9lzk.72).
  if (verdict.kind === 'check_ci' && verdict.waitsOnlyOnCi === true && /^required PR checks are (?:still )?(?:queued|pending)\.?$/i.test(markerReason.trim())) return verdict;
  if (verdict.kind === 'changes_requested' || verdict.kind === 'await_ci' || verdict.kind === 'unsettled') return verdict;
  return { kind: 'unsettled', reason: `the reply ends with the BLOCKED line ("${markerReason}") but reads as an approval` };
}
