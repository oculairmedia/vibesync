import type { MoleculeWalker, StepSpec } from '../molecule/index.js';
import { parseBlockedOutcome, STEP_OUTCOME_INSTRUCTIONS } from './step-outcome.js';
import { PROJECT_MEMORY_READ_FAILED_EVENT, renderProjectMemory, type ProjectMemorySource } from './project-memory.js';
import { renderContext, renderTemplate } from './render.js';
import {
  classifyFailure,
  decideRetry,
  readFailureClass,
  readRetryState,
  readReviewRound,
  resolveRetryPolicy,
  type RetryDecision,
  type ResolvedRetryPolicy,
  type RetryState,
} from '../retry/index.js';
import {
  AttemptFailure,
  FormulaDispatchError,
  FormulaEscalationError,
  StepBlockedError,
  type StepAttemptOutput,
  type StepFailureContext,
  type StepRunArgs,
  type StepRunContext,
  type StepRunFailure,
} from './types.js';
import { StepAttemptRunner } from './step-attempt.js';
import { StepVerdictReader } from './step-verdict.js';
import { fullSuiteShortfall as computeFullSuiteShortfall, type VitestReport } from './full-suite-evidence.js';
import { GitTurnLimitPreserver, NO_UNCOMMITTED_WORK, WIP_NOT_CHECKED, turnLimitRecord, type TurnLimitPreserver, type TurnLimitRecordStore } from './turn-limit.js';
import { readStepName, sleep, softFailMarker, stringifyError } from './util.js';

export interface StepTurnDeps {
  readonly walker: MoleculeWalker;
  readonly emit: (kind: string, moleculeId: string | undefined, taskId: string | undefined, payload: Readonly<Record<string, unknown>>) => void;
  readonly stepAttempt: StepAttemptRunner;
  readonly stepVerdict: StepVerdictReader;
  readonly projectMemory: ProjectMemorySource | null;
  readonly turnLimitPreserver?: TurnLimitPreserver;
  /** The tracker a run's work bead lives in (its project's bd, or the engine's store). */
  readonly turnLimitRecordStore: (projectIdentifier: string | undefined) => Pick<TurnLimitRecordStore, 'addCommentToBead'>;
  /**
   * vibesync-6zos.7: reads a step's full-suite evidence (the vitest report for the work bead, and the test files in the
   * workdir). Absent: a step that requires the full suite cannot prove it, so it fails closed.
   */
  readonly fullSuiteEvidence?: FullSuiteEvidenceSource;
  /** vibesync-9lzk.74.1: how often to poll for a fresh suite report (ms). */
  readonly fullSuitePollMs?: number;
  /** vibesync-9lzk.74.1: max wait for a fresh suite report before blocking (ms). */
  readonly fullSuiteMaxWaitMs?: number;
}

/** Where a step's full-suite evidence comes from (vibesync-6zos.7). */
export interface FullSuiteEvidenceSource {
  /** The parsed report for this work bead, or null when there is none or it cannot be parsed. */
  readReport(workBeadId: string): Promise<VitestReport | null>;
  /** Every test file under the workdir, relative to it. */
  listTestFiles(workdir: string): Promise<readonly string[]>;
}

/**
 * The step needs nothing more from this turn: its result was written, a review
 * loop reopened the round, or the run was cancelled and the turn writes nothing.
 */
const SETTLED = 'settled';

/** vibesync-6zos.7: how many tries a step gets to prove the full suite before the run escalates. */
export const FULL_SUITE_ATTEMPTS = 2;

/** vibesync-9lzk.74.1: how long the engine waits for a fresh full-suite report before blocking. */
export const FULL_SUITE_POLL_MS = 2_000;
export const FULL_SUITE_MAX_WAIT_MS = 10 * 60_000;

/** The step did not prove a full-suite run. A StepBlockedError, so once its tries are used up the run escalates. */
export class FullSuiteUnprovenError extends StepBlockedError {}

export type FullSuiteShortfallResult = { reason: string; noRetry: boolean };

/** vibesync-9lzk.74.1: the agent's first reply says the suite is still running / no final verdict yet. */
function isInterimSuiteProgress(text: string): boolean {
  const blocker = parseBlockedOutcome(text);
  const t = text.toLowerCase();
  const mentionsRunning = /suite\s+(is\s+)?(still\s+)?running|still\s+running|running\s+\(one run only\)|no final verdict yet|suite[^\n]{0,80}in progress|\bhas not exited\b|cannot report\b[^\n]{0,80}\bcounts?\b[^\n]{0,40}\byet\b/.test(t);
  const claimsDone = /step outcome\s*:\s*done\b|all gates passed|full suite[^\n]{0,60}passed/.test(t);
  if (!mentionsRunning || claimsDone) return false;
  if (blocker === null) return true;
  // Explicit in-flight-only BLOCKED marker (vibesync-9lzk.74.1): the agent used the blocked
  // outcome line but the only reason is "suite still running / cannot report counts yet".
  // Treat as interim progress so we wait for the same fresh report and take one bounded
  // same-handle follow-up. Do NOT treat as interim when there is any actual failure signal
  // (lint/typecheck failure, failed tests, nonzero exit) — mixed or genuine blockers must block.
  // "failed counts" (in-flight reporting) must NOT count as an actual failure.
  // Real failures: "N failed tests", "tests failed", "lint failed", "typecheck failed/errors",
  // "failed suite/test/file", "exit code 1", "FAIL" marker, "failed to <compile/...>".
  // Note: avoid matching "failed counts/results/numbers" (in-flight phrasing).
  const hasActualFailure = /\blint\b[^\n]*\b(fail\w*|errors?)\b|\btype-?check\b[^\n]*\b(fail\w*|errors?)\b|\b[1-9]\d*\s+(tests?|suites?|files?)\s+failed\b|\b[1-9]\d*\s+failed\b|\btests?\s+failed\b|\bfailed\s+(suite|test|file)s?\b|\bexit code [1-9]\b|\bfailed to\s+(compile|build|load|run|start|parse|type-?check|lint)\b|\bFAIL\b/.test(text);
  return !hasActualFailure;
}

/** Bounded follow-up prompt: read the existing fresh report; never rerun the suite. */
function finalVerdictFollowUpPrompt(workBeadId: string | undefined): string {
  const report = workBeadId ? `/tmp/vitest-${workBeadId}.json` : 'the suite JSON report you wrote';
  return [
    `The full-suite JSON report is now fresh (${report}).`,
    'Read that existing report now. Do not run the suite again and do not start any tests.',
    'Report: whether the report shows success true with 0 failed tests and 0 failed suites, any remaining local failures (name them), and your final verdict.',
    'End with exactly one final line: STEP OUTCOME: DONE or STEP OUTCOME: BLOCKED - <one-line reason>.',
  ].join(' ');
}


/** The note a retried step gets when its previous try was sent back for missing full-suite evidence. */
// No attempt check: every path that puts a step back to attempt 1 (a new review round, a success) clears error_trace, so a
// first try never carries an old reason (a mutation dropping an `attempt <= 1` check changed no outcome; vibesync-6zos.7).
function fullSuiteRetryNote(step: { readonly metadata?: Readonly<Record<string, unknown>> } | undefined): string {
  const exec = step?.metadata?.['exec'];
  const trace = exec && typeof exec === 'object' ? (exec as Record<string, unknown>)['error_trace'] : undefined;
  if (typeof trace !== 'string' || !/full suite|suite did not load/.test(trace)) return '';
  return `\n\nTHE ENGINE SENT YOUR PREVIOUS ATTEMPT BACK: ${trace}\nRun the FULL test suite from the workdir and write its JSON report to the path your instructions name; the engine reads that report, not your reply.\n`;
}

/** A report written during (or after) this step attempt started. Stale/missing means the suite is still running or was never run. */
function isFreshReport(report: VitestReport | null, stepStartedAt: Date): report is VitestReport {
  return report !== null && typeof report.startTime === 'number' && report.startTime >= stepStartedAt.getTime();
}

export class StepTurnRunner {
  constructor(private readonly deps: StepTurnDeps) {}

  async runStep(args: StepRunArgs): Promise<void> {
    const context = this.prepareStepRun(args);
    const { stepName, stepSpec } = context;
    // ONE try per call (vibesync-ynmp). Where the step is in its retry policy is
    // read from the BEAD, never from this process: a failed try reopens the step
    // with new counters and the bead graph offers it again, so a restart between
    // tries resumes at the right attempt.
    const policy = resolveRetryPolicy(stepSpec);
    const state = readRetryState(args.step.metadata);
    const attemptStartedAt = new Date();
    await this.deps.walker.recordStepAttempt(args.step.id, state.attempt);
    const rendered = await this.renderStepPrompt(args, stepSpec, stepName, state.attempt);
    // The render can wait on project memory. A run cancelled meanwhile starts no turn: no session, and the step
    // is not marked running again under a run that is closing (review on PR #188).
    if (args.cancelled()) return;

    const turn = await this.runStepTurn(context, rendered, state, attemptStartedAt);
    // One writer per step (specs/MoleculeLifecycle.tla, CancelMode =
    // "single_writer"; vibesync-6zos.3). Once its run is cancelled this turn
    // writes NOTHING: no result, no failure, no retry, no review loop-back.
    // cancel() waits for the turn to return and then records the step as
    // cancelled itself. Asked here, so a cancelled run's reply is not judged at
    // all (a judge call, and up to minutes waiting on CI); and asked again in
    // the same tick as each write below, because the run can be cancelled while
    // the reply is being judged.
    if (args.cancelled()) return;
    // The attempt never ran (bd refused the start, or the run was cancelled): there is no reply. Write nothing; the
    // step is closed by whoever closed it, and settlement reads the root (third outside review of PR #188).
    if (turn.output?.notStarted) {
      // This run was not cancelled (asked just above). bd refused the start because the step is not open: read which.
      // CLOSED: someone closed it under this run, which then ends through its root (settlement), never as completed.
      // IN_PROGRESS: another dispatcher claimed it and owns that work; this run stops and writes nothing (CodeRabbit).
      // A failed read must not fail the run: that would close the root and sweep a step another dispatcher may hold. An
      // unknown status goes the way that writes nothing (outside review of PR #188, Fable).
      const now = await this.deps.walker.readStep(args.step.id).catch(() => null);
      if (args.cancelled()) return;
      if (now?.status === 'closed') args.closedUnder?.();
      else args.claimedElsewhere?.();
      return;
    }
    let failure = turn.failure;

    if (turn.output !== null) {
      // vibesync-9lzk.74.1: use precomputed full-suite result from the interim-progress follow-up path.
      // undefined => compute now (normal); null/object => already decided (null = fresh passing evidence).
      const precomputed = turn.fullSuite === 'defer' ? undefined : turn.fullSuite;
      const judged = await this.judgeStepTurn(context, turn.output, attemptStartedAt, state.attempt, precomputed);
      if (judged === SETTLED) return;
      failure = judged;
    }
    if (failure === null) {
      // Unreachable: the turn either threw (failure set in catch) or completed
      // (success returned above, or a declared failure_class set it).
      throw new Error(`step ${args.step.id}: attempt ended with neither an output nor a failure`);
    }

    if (args.cancelled()) return;
    await this.settleStepFailure(context, policy, state, failure);
  }

  private async runStepTurn(
    context: StepRunContext,
    rendered: string,
    state: RetryState,
    attemptStartedAt: Date,
  ): Promise<{ readonly output: Awaited<ReturnType<StepAttemptRunner['runStepAttempt']>> | null; readonly failure: StepRunFailure | null; readonly fullSuite?: FullSuiteShortfallResult | null | 'defer' }> {
    const { args, stepName, stepSpec, roleConfig } = context;
    // vibesync-9lzk.74.1: for a full-suite-gated step, keep the session alive through evidence verification.
    // If the first reply is interim progress about a still-running suite, wait for the SAME fresh passing report,
    // then ask once on the SAME handle for a final verdict. The final reply is the only one judged/persisted.
    let fullSuite: FullSuiteShortfallResult | null | 'defer' = 'defer';
    const followUp = stepSpec.requiresFullSuite
      ? async ({ output, cancelled }: { readonly output: StepAttemptOutput; readonly handle: unknown; readonly cancelled?: () => boolean }) => {
          if (cancelled?.() || args.cancelled()) return null;
          if (!isInterimSuiteProgress(output.text)) {
            return null; // normal path: handleStepVerdict will evaluate evidence.
          }
          // isInterimSuiteProgress is true here: either no blocker, or an in-flight-only marker.
          // Do NOT pass the in-flight marker as a "pre-suite local block" — that would skip the
          // bounded wait. Genuine/mixed blockers never reach this branch (isInterimSuiteProgress=false).
          const blocker = parseBlockedOutcome(output.text);
          const localBlocked = (blocker !== null && isInterimSuiteProgress(output.text)) ? null : blocker;
          const waited = await this.awaitFreshPassingFullSuite(args, attemptStartedAt, localBlocked);
          fullSuite = waited.shortfall;
          if (waited.shortfall !== null) return null; // timeout/cancel/failing/incomplete/missing: let verdict path block/retry.
          return finalVerdictFollowUpPrompt(args.input.motivatingBeadId);
        }
      : undefined;
    // Only the AGENT TURN is retryable; bead persistence after it stays outside this try.
    try {
      const output = await this.deps.stepAttempt.runStepAttempt({
        stepId: args.step.id,
        stepName,
        role: stepSpec.role,
        roleConfig,
        moleculeId: args.moleculeId,
        formulaName: args.input.formula.name,
        ...(args.input.motivatingBeadId ? { motivatingBeadId: args.input.motivatingBeadId } : {}),
        rendered,
        attempt: state.attempt,
        infraRetries: state.infraRetries,
        reviewRound: readReviewRound(args.step.metadata),
        provider: args.provider,
        ...(args.input.projectIdentifier ? { projectIdentifier: args.input.projectIdentifier } : {}),
        ...((stepSpec.turnTimeoutMs ?? args.input.stepTimeoutMs) !== undefined
          ? { turnTimeoutMs: stepSpec.turnTimeoutMs ?? args.input.stepTimeoutMs }
          : {}),
        ...(args.workdir !== undefined ? { workdir: args.workdir } : {}),
        cancelled: args.cancelled,
        ...(args.cancelSignal ? { cancelSignal: args.cancelSignal } : {}),
        ...(followUp ? { followUp } : {}),
      });
      // Non-interim (or no-requiresFullSuite) path: verdict will compute evidence.
      if (fullSuite === 'defer' && !stepSpec.requiresFullSuite) fullSuite = null;
      // vibesync-9lzk.74.1: one follow-up only. If the follow-up reply is still interim progress, block (no CI, no retry).
      if (fullSuite !== 'defer' && fullSuite === null && isInterimSuiteProgress(output.text)) {
        return { output, failure: null, fullSuite: { reason: 'full suite not proven: agent returned interim progress again after final-verdict follow-up; no CI was read', noRetry: true } };
      }
      return { output, failure: null, fullSuite };
    } catch (error) {
      const bead = await this.deps.walker.readStep(args.step.id).catch(() => null);
      return {
        output: null,
        failure: {
          signal: error instanceof AttemptFailure ? error.signal : { origin: 'call' },
          error,
          failureClass: bead ? readFailureClass(bead.metadata) : null,
          ...(error instanceof AttemptFailure && error.code ? { code: error.code } : {}),
        },
        fullSuite,
      };
    }
  }

  private prepareStepRun(args: StepRunArgs): StepRunContext {
    const stepName = readStepName(args.step);
    const stepSpec = args.input.formula.steps.find((candidate) => candidate.name === stepName);
    if (!stepSpec) {
      throw new FormulaDispatchError(`FormulaDispatcher: no formula step for molecule bead ${args.step.id}`, args.moleculeId);
    }
    const roleConfig = args.rolesByName.get(stepSpec.role);
    if (!roleConfig) {
      throw new FormulaDispatchError(`FormulaDispatcher: pack ${args.input.pack.manifest.name} has no role "${stepSpec.role}"`, args.moleculeId);
    }
    if (!stepSpec.promptTemplate) {
      throw new FormulaDispatchError(`FormulaDispatcher: step "${stepName}" has no promptTemplate`, args.moleculeId);
    }
    return { args, stepSpec, stepName, roleConfig };
  }

  private async renderStepPrompt(
    args: StepRunArgs,
    stepSpec: StepSpec,
    stepName: string,
    attempt: number,
  ): Promise<string> {
    const template = stepSpec.promptTemplate;
    if (!template) throw new Error(`step "${stepName}" has no promptTemplate`);
    return renderTemplate({
      packRoot: args.input.pack.root,
      template,
      context: {
        ...renderContext(args.input.input, args.outputs, args.input.formula.steps),
        step_id: args.step.id,
        attempt,
      },
    }) + fullSuiteRetryNote(args.step) + (this.deps.projectMemory ? renderProjectMemory(await this.readProjectMemory(args.input.projectIdentifier, { moleculeId: args.moleculeId, stepId: args.step.id, stepName })) : '') + STEP_OUTCOME_INSTRUCTIONS;
  }

  /**
   * Memory improves a step and must never stop one. A read failure runs the
   * step without memory and is reported, so broken memory is visible rather
   * than silently missing from every prompt.
   */
  private async readProjectMemory(
    projectIdentifier: string | undefined,
    context: { readonly moleculeId: string; readonly stepId: string; readonly stepName: string },
  ): Promise<ReadonlyMap<string, string>> {
    try {
      return await this.deps.projectMemory!.read(projectIdentifier);
    } catch (error) {
      this.deps.emit(PROJECT_MEMORY_READ_FAILED_EVENT, context.moleculeId, context.stepId, {
        projectIdentifier: projectIdentifier ?? null,
        stepName: context.stepName,
        error: stringifyError(error),
      });
      return new Map();
    }
  }


  private async judgeStepTurn(
    context: StepRunContext,
    output: StepAttemptOutput,
    attemptStartedAt: Date,
    attempt: number,
    precomputedFullSuite?: FullSuiteShortfallResult | null,
  ): Promise<typeof SETTLED | StepRunFailure> {
    const verdict = await this.handleStepVerdict(context, output, attemptStartedAt, precomputedFullSuite);
    if (verdict === 'looped' || verdict === 'cancelled') return SETTLED;
    if (verdict !== null) return verdict;
    if (context.args.cancelled()) return SETTLED;
    await this.finishStepTurn(context, output, attempt);
    return SETTLED;
  }

  private async handleStepVerdict(
    context: StepRunContext,
    output: StepAttemptOutput,
    attemptStartedAt: Date,
    precomputedFullSuite?: FullSuiteShortfallResult | null,
  ): Promise<'looped' | 'cancelled' | StepRunFailure | null> {
    const { args, stepSpec, stepName } = context;
    // vibesync-9lzk.74.1: for a step that requires full-suite evidence, confirm fresh local evidence BEFORE reading CI
    // or accepting completion. A missing/stale/failed/timed-out report blocks here with zero CI reads. Waiting is
    // bounded and polls the same report (no second suite, no wake). Never count a coder's report: freshness is relative
    // to this step's own attempt start.
    if (stepSpec.requiresFullSuite) {
      const unproven = precomputedFullSuite !== undefined
        ? precomputedFullSuite
        : await this.fullSuiteShortfall(args, attemptStartedAt, parseBlockedOutcome(output.text));
      if (unproven !== null) {
        // No fresh report (timeout, cancelled while waiting, or pre-suite local block): block without retry — a retry
        // would dispatch another agent told to run the suite. Fresh-but-incomplete/failing report keeps the retry path.
        const error = unproven.noRetry ? new StepBlockedError(unproven.reason) : new FullSuiteUnprovenError(unproven.reason);
        return { signal: { origin: 'stopped' }, error, failureClass: null };
      }
    }
    const bead = await this.deps.walker.readStep(args.step.id);
    const declared = bead ? readFailureClass(bead.metadata) : null;
    const blocker = await this.deps.stepVerdict.readStepBlocker({ ...args, stepSpec, stepName, output: output.text, outputs: args.outputs });
    const overstepped = blocker === null && declared === null && stepSpec.planOnly
      ? await this.deps.stepVerdict.planOnlyViolation(args.input.motivatingBeadId, attemptStartedAt, planOnlyContext(args))
      : null;
    const overstepFailure = this.overstepVerdict(overstepped);
    if (overstepFailure !== null) return overstepFailure;
    const blockerVerdict = await this.blockerVerdict(context, blocker, output.text);
    if (blockerVerdict !== null) return blockerVerdict;
    const declaredFailure = this.declaredFailureVerdict(declared);
    if (declaredFailure !== null) return declaredFailure;
    return null;
  }

  /**
   * vibesync-9lzk.74.1: wait for a fresh report from the SAME suite run, then require it to be passing+complete.
   * Returns {shortfall:null} only for a fresh, complete, passing report. Never starts another suite.
   * A missing/stale report waits until deadline (or cancel / pre-suite local block) and then returns a no-retry shortfall.
   */
  private async awaitFreshPassingFullSuite(args: StepRunArgs, attemptStartedAt: Date, localBlocked: string | null): Promise<{ shortfall: FullSuiteShortfallResult | null }> {
    const source = this.deps.fullSuiteEvidence;
    const workBeadId = args.input.motivatingBeadId;
    if (!source) return { shortfall: { reason: 'full suite not proven: no evidence reader is configured', noRetry: false } };
    if (!workBeadId && !args.workdir) {
      this.deps.emit('dispatcher/full-suite.not_checked', args.moleculeId, args.step.id, { reason: 'no work bead and no workdir' });
      return { shortfall: null };
    }
    if (!workBeadId || !args.workdir) return { shortfall: { reason: 'full suite not proven: the step has a work bead but no workdir (or a workdir but no work bead) to check', noRetry: false } };
    const pollMs = this.deps.fullSuitePollMs ?? FULL_SUITE_POLL_MS;
    const maxWaitMs = this.deps.fullSuiteMaxWaitMs ?? FULL_SUITE_MAX_WAIT_MS;
    const deadline = Date.now() + maxWaitMs;
    try {
      const testFiles = await source.listTestFiles(args.workdir);
      if (args.cancelled()) return { shortfall: { reason: 'full suite not proven: cancelled before reading the suite report', noRetry: true } };
      if (testFiles.length === 0) return { shortfall: { reason: `full suite not proven: no test files found under ${args.workdir}`, noRetry: true } };
      let report = await source.readReport(workBeadId);
      while (!isFreshReport(report, attemptStartedAt)) {
        if (localBlocked !== null) {
          return {
            shortfall: {
              reason: report === null
                ? `full suite not proven: no fresh test report for this step (the agent reported a local block before the suite: ${localBlocked}); no CI was read`
                : `full suite not proven: the test report is older than the step (the agent reported a local block before a fresh suite: ${localBlocked}); no CI was read`,
              noRetry: true,
            },
          };
        }
        if (args.cancelled()) return { shortfall: { reason: 'full suite not proven: cancelled while waiting for the suite report', noRetry: true } };
        if (Date.now() >= deadline) {
          return {
            shortfall: {
              reason: report === null
                ? `full suite not proven: no fresh test report was written within ${maxWaitMs}ms (suite still running or never started); no CI was read`
                : `full suite not proven: the test report is older than the step and no fresh report appeared within ${maxWaitMs}ms; no CI was read`,
              noRetry: true,
            },
          };
        }
        await sleep(pollMs);
        if (args.cancelled()) return { shortfall: { reason: 'full suite not proven: cancelled while waiting for the suite report', noRetry: true } };
        report = await source.readReport(workBeadId);
      }
      if (args.cancelled()) return { shortfall: { reason: 'full suite not proven: cancelled before reading the suite verdict', noRetry: true } };
      const reason = computeFullSuiteShortfall({ report, stepStartedAt: attemptStartedAt, testFiles, workdir: args.workdir });
      if (reason === null) return { shortfall: null };
      const files = report.testResults ?? [];
      const hasTestFailure = files.some((f) => (f.assertionResults ?? []).some((a) => a.status === 'failed'));
      const hasSuiteFailure = files.some((f) => f.status === 'failed' && !(f.assertionResults ?? []).some((a) => a.status === 'failed'));
      const noRetry = hasTestFailure || hasSuiteFailure || (report.numFailedTests ?? 0) > 0 || (report.numFailedTestSuites ?? 0) > 0 || report.success !== true;
      return { shortfall: { reason, noRetry } };
    } catch (error) {
      return { shortfall: { reason: `full suite not proven: the evidence could not be read (${stringifyError(error)})`, noRetry: true } };
    }
  }

  /** Why this step has not proven a full-suite run, or null when it has (vibesync-6zos.7). Fails closed. */
  private async fullSuiteShortfall(args: StepRunArgs, attemptStartedAt: Date, localBlocked: string | null = null): Promise<FullSuiteShortfallResult | null> {
    return (await this.awaitFreshPassingFullSuite(args, attemptStartedAt, localBlocked)).shortfall;
  }

  private overstepVerdict(overstepped: string | null): StepRunFailure | null {
    return overstepped === null
      ? null
      : { signal: { origin: 'stopped' }, error: new StepBlockedError(overstepped), failureClass: null };
  }

  private async blockerVerdict(
    context: StepRunContext,
    blocker: string | null,
    output: string,
  ): Promise<'looped' | 'cancelled' | StepRunFailure | null> {
    if (blocker === null) return null;
    const { args, stepSpec, stepName } = context;
    // A loop-back reopens OTHER steps of the run.
    if (args.cancelled()) return 'cancelled';
    const looped = stepSpec.loopsBackTo
      ? await this.deps.stepVerdict.loopBack({ ...args, stepSpec, stepName, blocker, output })
      : 'no-loop';
    if (looped === 'reopened') return 'looped';
    return {
      signal: { origin: 'stopped' },
      error: new StepBlockedError(looped === 'exhausted' ? `${blocker} (review loop exhausted after ${stepSpec.maxRounds ?? 3} rounds; escalated)` : blocker),
      failureClass: null,
    };
  }

  private declaredFailureVerdict(declared: string | null): StepRunFailure | null {
    return declared === null
      ? null
      : {
        signal: { origin: 'event', code: 'failure_class', producedOutput: true },
        error: new Error(`step declared failure_class=${declared}`),
        failureClass: declared,
      };
  }

  private async finishStepTurn(
    context: StepRunContext,
    output: StepAttemptOutput,
    attempt: number,
  ): Promise<'finished'> {
    const { args, stepSpec, stepName } = context;
    args.outputs[stepName] = output.text;
    await this.deps.walker.finishStep(args.step.id, { output: output.text, eventCount: output.eventCount, attempts: attempt });
    this.deps.emit('dispatcher/step.finished', args.moleculeId, args.step.id, {
      stepName,
      role: stepSpec.role,
      stepId: args.step.id,
      outputLength: output.text.length,
      attempts: attempt,
    });
    return 'finished';
  }

  private async settleStepFailure(
    context: StepRunContext,
    policy: ResolvedRetryPolicy,
    state: RetryState,
    failure: StepRunFailure,
  ): Promise<void> {
    if (failure.code === 'turn_timeout') await this.escalateTurnLimit(context, state, failure);
    // vibesync-6zos.7: a step that did not prove the full suite goes back to the coder (its own step, not a review round),
    // told what was missing, for up to FULL_SUITE_ATTEMPTS tries whatever the formula's retry policy says; after that the
    // run escalates with the reason (finishStepFailure: it is a StepBlockedError).
    if (failure.error instanceof FullSuiteUnprovenError && state.attempt < FULL_SUITE_ATTEMPTS) {
      await this.retryStepFailure(
        { stepRun: context, policy, state, failure, kind: 'agent', reason: stringifyError(failure.error) },
        { action: 'retry', next: { attempt: state.attempt + 1, infraRetries: state.infraRetries }, backoffMs: 0 },
      );
      return;
    }
    // A failure_class means the agent ran and declared it; cancel/stop still wins.
    const classified = classifyFailure(failure.signal);
    const kind = failure.failureClass !== null && classified !== 'terminal' ? 'agent' : classified;
    const decision = decideRetry({ policy, state, kind });
    const failureContext: StepFailureContext = {
      stepRun: context,
      policy,
      state,
      failure,
      kind,
      reason: stringifyError(failure.error),
    };
    if (decision.action === 'retry') {
      await this.retryStepFailure(failureContext, decision);
      return;
    }
    await this.finishStepFailure(failureContext, decision);
  }

  /**
   * vibesync-9lzk.57: a step that ends on its turn limit is never retried. Its
   * uncommitted work goes to a WIP branch (the checkout is not moved), the
   * complete record is posted on the work bead, and the run escalates.
   */
  private async escalateTurnLimit(context: StepRunContext, state: RetryState, failure: StepRunFailure): Promise<never> {
    const { args } = context;
    const workBeadId = args.input.motivatingBeadId;
    const work = workBeadId && args.workdir
      ? await (this.deps.turnLimitPreserver ?? new GitTurnLimitPreserver())
        .preserve({ workdir: args.workdir, workBeadId, moleculeId: args.moleculeId })
        .catch((error: unknown) => `WIP preservation failed: ${stringifyError(error)}`)
      : WIP_NOT_CHECKED;
    const recorded = workBeadId && work !== NO_UNCOMMITTED_WORK && work !== WIP_NOT_CHECKED
      ? await this.postTurnLimitRecord(args.input.projectIdentifier, workBeadId, turnLimitRecord(work, args.moleculeId))
      : '';
    const reported = `${work}${recorded}`;
    await this.recordTurnLimitFailure(context, state, failure, reported);
    throw new FormulaEscalationError(`FormulaDispatcher: step "${context.stepName}" escalated after turn limit: ${reported}`, args.moleculeId, { cause: failure.error });
  }

  /** Post the WIP record on the work bead. A failure is reported, never thrown: the escalation must still happen. */
  private async postTurnLimitRecord(projectIdentifier: string | undefined, workBeadId: string, record: string): Promise<string> {
    try {
      await this.deps.turnLimitRecordStore(projectIdentifier).addCommentToBead(workBeadId, record);
      return '';
    } catch (error) {
      return `; posting the WIP record on ${workBeadId} failed: ${stringifyError(error)}`;
    }
  }

  private async recordTurnLimitFailure(
    context: StepRunContext,
    state: RetryState,
    failure: StepRunFailure,
    work: string,
  ): Promise<void> {
    const reason = `turn limit reached; ${work}`;
    const trace = reason;
    const { args, stepSpec, stepName } = context;
    // Preserving the work can take seconds; the run may have been cancelled meanwhile.
    if (args.cancelled()) return;
    await this.deps.walker.failStep(args.step.id, trace, 'not_retryable');
    this.deps.emit('dispatcher/step.failed', args.moleculeId, args.step.id, {
      stepName, role: stepSpec.role, stepId: args.step.id, error: trace, attempts: state.attempt,
      retryOutcome: 'not_retryable', failureCode: failure.code,
    });
  }

  private async finishStepFailure(
    failureContext: StepFailureContext,
    decision: Exclude<RetryDecision, { readonly action: 'retry' }>,
  ): Promise<void> {
    const { stepRun: context, state, failure } = failureContext;
    const { args, stepSpec, stepName } = context;
    const { trace, outcomeLabel } = this.stepFailureTrace(failureContext, decision);
    await this.deps.walker.failStep(args.step.id, trace, outcomeLabel);
    this.deps.emit('dispatcher/step.failed', args.moleculeId, args.step.id, {
      stepName, role: stepSpec.role, stepId: args.step.id, error: trace, attempts: state.attempt,
      retryOutcome: outcomeLabel,
      ...(decision.action === 'soft_fail' ? { softFail: true } : {}),
      ...(failure.failureClass ? { failureClass: failure.failureClass } : {}),
    });
    if (decision.action === 'soft_fail') {
      args.outputs[stepName] = softFailMarker(stepName, trace);
      return;
    }
    if (failure.error instanceof StepBlockedError) {
      throw new FormulaEscalationError(`FormulaDispatcher: step "${stepName}" escalated: ${failure.error.reason}`, args.moleculeId, { cause: failure.error });
    }
    throw new FormulaDispatchError(`FormulaDispatcher: step "${stepName}" failed`, args.moleculeId, { cause: failure.error });
  }

  private async retryStepFailure(
    failureContext: StepFailureContext,
    decision: Extract<RetryDecision, { readonly action: 'retry' }>,
  ): Promise<void> {
    const { stepRun: context, policy, state, failure, kind, reason } = failureContext;
    const { args, stepSpec, stepName } = context;
    await this.deps.walker.reopenStepForRetry(args.step.id, {
      attempt: decision.next.attempt,
      infraRetries: decision.next.infraRetries,
      failureClass: failure.failureClass,
      errorTrace: reason,
    });
    this.deps.emit('dispatcher/step.retry', args.moleculeId, args.step.id, {
      stepName, role: stepSpec.role, stepId: args.step.id, attempt: state.attempt,
      nextAttempt: decision.next.attempt, maxAttempts: policy.maxAttempts, failureKind: kind,
      infraRetries: decision.next.infraRetries, backoffMs: decision.backoffMs, reason,
      ...(failure.failureClass ? { failureClass: failure.failureClass } : {}),
    });
    await sleep(decision.backoffMs);
  }

  private stepFailureTrace(
    failureContext: StepFailureContext,
    decision: Exclude<RetryDecision, { readonly action: 'retry' }>,
  ): { readonly trace: string; readonly outcomeLabel: string } {
    const { policy, state, failure, reason } = failureContext;
    const classSuffix = failure.failureClass ? ` (failure_class=${failure.failureClass})` : '';
    const trace = decision.outcome === 'exhausted'
      ? `retry exhausted after ${state.attempt} of ${policy.maxAttempts} attempts${classSuffix}: ${reason}`
      : decision.outcome === 'infra_exhausted'
        ? `infra failure persisted after ${state.infraRetries} retries: ${reason}`
        : reason;
    return { trace, outcomeLabel: decision.action === 'soft_fail' ? 'soft_failed' : decision.outcome };
  }

}

/** What the plan-only guard needs to know about the run: where its events go and whose repository to probe. */
function planOnlyContext(args: StepRunArgs): { readonly moleculeId: string; readonly stepId: string; readonly projectIdentifier?: string } {
  const projectIdentifier = args.input.projectIdentifier;
  return { moleculeId: args.moleculeId, stepId: args.step.id, ...(projectIdentifier ? { projectIdentifier } : {}) };
}
