/**
 * vibesync-6zos.7, through the real dispatcher: a step with `requiresFullSuite` must prove a full-suite run with the report,
 * not its reply. Soak run 4: the coder ran only the files it touched and a change it made broke 9 tests in a file it never ran.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { FormulaDispatchError } from '../../../../src/engine/dispatcher/index.js';
import type { VitestReport } from '../../../../src/engine/dispatcher/full-suite-evidence.js';
import { EventBus } from '../../../../src/engine/events/index.js';
import type { Formula } from '../../../../src/engine/formula/index.js';
import { MoleculeWalker } from '../../../../src/engine/molecule/index.js';
import type { Pack } from '../../../../src/engine/packs/index.js';
import type { SessionEvent } from '../../../../src/engine/runtime/index.js';
import { newFakeProvider } from '../../../_fixtures/fake-provider.js';
import { newDriven } from '../../../_fixtures/step-driver.js';
import { InMemoryDoltClient } from '../../../_fixtures/in-memory-dolt-client.js';
import type { StepReplyJudge } from '../../../../src/engine/verdict/index.js';

const BEAD = 'vibesync-x.1';
const FILES = ['tests/unit/a.test.ts', 'tests/unit/config.test.ts', 'tests/integration/opt-in.test.ts'];

async function* reply(text: string): AsyncIterable<SessionEvent> {
  const ts = new Date().toISOString();
  yield { kind: 'started', ts };
  yield { kind: 'message-delta', ts, text };
  yield { kind: 'turn-done', ts };
}

function pack(): Pack {
  const root = mkdtempSync(join(tmpdir(), 'vibesync-full-suite-'));
  mkdirSync(join(root, 'prompts'));
  writeFileSync(join(root, 'prompts', 'p.md'), 'Do ${input}');
  return { manifest: { name: 'p', version: '1' }, root, scope: 'project', roles: [{ name: 'coder', memoryBlocks: [] }, { name: 'tester', memoryBlocks: [] }], formulas: [] };
}

const coderOnly = (requiresFullSuite: boolean): Formula => ({
  name: 'code', description: 'd', whenToUse: '',
  steps: [{ name: 'coder', role: 'coder', promptTemplate: 'prompts/p.md', ...(requiresFullSuite ? { requiresFullSuite: true } : {}) }],
});

const entry = (file: string, tests: Array<{ status: string; fullName?: string }>) => ({ name: `/work/${file}`, status: 'passed', assertionResults: tests });
/** A report written "now": during the step. */
const reportOf = (files: Array<ReturnType<typeof entry>>, failed = 0): (() => VitestReport) => () => ({ startTime: Date.now(), success: failed === 0, numFailedTests: failed, testResults: files });

function harness(report: () => VitestReport | null, requiresFullSuite = true, opts: { readThrows?: boolean; pollMs?: number; maxWaitMs?: number } = {}) {
  const store = new InMemoryDoltClient();
  const provider = newFakeProvider({ kind: 'fake', script: () => reply('Done. Ran the tests, all green. STEP OUTCOME: DONE') });
  const reads: string[] = [];
  const bus = new EventBus({ noPersist: true });
  const events: string[] = [];
  bus.subscribe((e) => events.push(e.kind));
  const dispatcher = newDriven(store, {
    idPrefix: 'mol', provider, walker: new MoleculeWalker(store), eventBus: bus,
    ...(opts.pollMs !== undefined ? { fullSuitePollMs: opts.pollMs } : {}),
    ...(opts.maxWaitMs !== undefined ? { fullSuiteMaxWaitMs: opts.maxWaitMs } : {}),
    fullSuiteEvidence: {
      // The coder writes its report DURING its turn; read it lazily so its startTime falls inside the step.
      async readReport(bead) { reads.push(bead); if (opts.readThrows) throw new Error('EACCES: permission denied'); return report(); },
      async listTestFiles() { return FILES; },
    },
  });
  const run = (where: { bead?: boolean; workdir?: boolean } = { bead: true, workdir: true }) => dispatcher.run({
    formula: coderOnly(requiresFullSuite), pack: pack(), input: 'go',
    ...(where.bead ? { motivatingBeadId: BEAD } : {}), ...(where.workdir ? { workdir: '/work' } : {}),
  });
  return { store, run, reads, events };
}

async function stepTrace(store: InMemoryDoltClient, err: unknown, stepName?: string): Promise<string> {
  const id = (err as FormulaDispatchError).moleculeId;
  const names = stepName ? [stepName] : ['coder', 'tester', 'reviewer'];
  for (const name of names) {
    const step = await store.getBead(`${id}-${name}`);
    const trace = (step?.metadata?.['exec'] as Record<string, unknown> | undefined)?.['error_trace'];
    if (typeof trace === 'string' && trace) return trace;
  }
  return '';
}

describe('requires_full_suite steps (vibesync-6zos.7)', () => {
  it('a coder that ran only named files (soak run 4) fails with "full suite not run", whatever its reply says', async () => {
    const h = harness(reportOf([entry('tests/unit/a.test.ts', [{ status: 'passed' }])]));
    const thrown = await h.run().catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    expect(await stepTrace(h.store, thrown)).toMatch(/full suite not run: 2 of 3 test files are not in the report/);
    expect(h.reads, 'sent back to the coder once, then escalated').toEqual([BEAD, BEAD]);
  });

  it("a report showing a failure fails the step with that failure's file and test name", async () => {
    const h = harness(reportOf([
      entry('tests/unit/a.test.ts', [{ status: 'passed' }]),
      entry('tests/unit/config.test.ts', [{ status: 'failed', fullName: 'config schema requires the new field' }]),
      entry('tests/integration/opt-in.test.ts', [{ status: 'skipped' }]),
    ], 1));
    const thrown = await h.run().catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    expect(await stepTrace(h.store, thrown)).toContain('tests/unit/config.test.ts: config schema requires the new field');
  });

  it('a complete, passing report lets the step proceed', async () => {
    const h = harness(reportOf([
      entry('tests/unit/a.test.ts', [{ status: 'passed' }]),
      entry('tests/unit/config.test.ts', [{ status: 'passed' }]),
      entry('tests/integration/opt-in.test.ts', [{ status: 'skipped' }]),
    ]));
    await expect(h.run()).resolves.toMatchObject({ outputs: { coder: expect.any(String) } });
  });

  it('a report from before the step (a previous run) does not count', async () => {
    // vibesync-9lzk.74.1: a stale coder report is never counted. The engine waits boundedly for a fresh report (the
    // suite may still be running) then blocks with diagnostics and zero CI reads. Premise changed: immediate rejection
    // -> bounded wait then timeout; the "older than the step" diagnostic is preserved.
    const stale = () => ({ ...reportOf([
      entry('tests/unit/a.test.ts', [{ status: 'passed' }]),
      entry('tests/unit/config.test.ts', [{ status: 'passed' }]),
      entry('tests/integration/opt-in.test.ts', [{ status: 'skipped' }]),
    ])(), startTime: Date.now() - 3_600_000 });
    const h = harness(stale, true, { pollMs: 10, maxWaitMs: 60 });
    const thrown = await h.run().catch((e: unknown) => e);
    const trace = await stepTrace(h.store, thrown);
    expect(trace).toMatch(/older than the step/);
    expect(trace).toMatch(/no CI was read/);
  });

  it('no report at all fails closed', async () => {
    // vibesync-9lzk.74.1: a missing report now waits boundedly (the suite may still be running) then blocks with
    // diagnostics and zero CI reads. Premise changed: immediate "no report" -> bounded wait then timeout; still fails closed.
    const h = harness(() => null, true, { pollMs: 10, maxWaitMs: 60 });
    const thrown = await h.run().catch((e: unknown) => e);
    const trace = await stepTrace(h.store, thrown);
    expect(trace).toMatch(/no fresh test report was written within/);
    expect(trace).toMatch(/no CI was read/);
  });

  it('a step without the setting is not checked', async () => {
    const h = harness(() => null, false);
    await expect(h.run()).resolves.toBeDefined();
    expect(h.reads).toEqual([]);
  });

  it('a run with no work bead and no workdir (POST /formulas/:name/run) is not checked, and says so in an event', async () => {
    const h = harness(() => null);
    await expect(h.run({})).resolves.toBeDefined();
    expect(h.reads, 'no report is read: there is nothing to prove against').toEqual([]);
    expect(h.events).toContain('dispatcher/full-suite.not_checked');
  });

  it('a run with a work bead but no workdir is broken wiring: it fails closed', async () => {
    const h = harness(() => null);
    const thrown = await h.run({ bead: true }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    expect(await stepTrace(h.store, thrown)).toMatch(/work bead but no workdir/);
  });

  it('an evidence read that throws fails the step closed, naming the error (no retry/second suite)', async () => {
    const h = harness(() => null, true, { readThrows: true });
    const thrown = await h.run().catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    expect(await stepTrace(h.store, thrown)).toMatch(/evidence could not be read \(EACCES: permission denied\)/);
    // Read/parse errors are genuine local diagnostics: do not dispatch another agent / start another suite.
    // (harness() exposes no provider; assert via read count: one evidence check only.)
    expect(h.reads).toEqual([BEAD]);
  });

  it('missing test files under workdir fails closed with no retry (no second suite)', async () => {
    const store = new InMemoryDoltClient();
    const provider = newFakeProvider({ kind: 'fake', script: () => reply('Done. STEP OUTCOME: DONE') });
    let reportReads = 0;
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      fullSuiteEvidence: { async readReport() { reportReads += 1; return reportOf([entry('tests/unit/a.test.ts', [{ status: 'passed' }])])(); }, async listTestFiles() { return []; } },
    });
    const thrown = await dispatcher.run({ formula: coderOnly(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    expect(await stepTrace(store, thrown)).toMatch(/no test files found/);
    expect(provider.recorder.prompts.length, 'one agent dispatch only (no retry/second suite)').toBe(1);
    expect(reportReads, 'report not polled/read after missing-files diagnostic').toBe(0);
  });

  it('a coder whose report falls short is sent back to run again, told why, and the run completes once it proves the suite (both outside reviews)', async () => {
    // The bead: the work goes back to the coder; not a reviewer block, no review round, no escalation to the PM.
    const store = new InMemoryDoltClient();
    const provider = newFakeProvider({ kind: 'fake', script: () => reply('Done. STEP OUTCOME: DONE') });
    // The text each coder turn was SENT (the session's prompt input), as the recipient gets it.
    const sent = () => provider.recorder.prompts.map((p) => (Array.isArray(p.content) ? p.content : [p.content]).map((c) => (typeof c === 'string' ? c : (c as { text?: string }).text ?? '')).join(''));
    let reads = 0;
    const complete = reportOf([
      entry('tests/unit/a.test.ts', [{ status: 'passed' }]),
      entry('tests/unit/config.test.ts', [{ status: 'passed' }]),
      entry('tests/integration/opt-in.test.ts', [{ status: 'skipped' }]),
    ]);
    const partial = reportOf([entry('tests/unit/a.test.ts', [{ status: 'passed' }])]);
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      fullSuiteEvidence: { async readReport() { reads += 1; return reads === 1 ? partial() : complete(); }, async listTestFiles() { return FILES; } },
    });
    const result = await dispatcher.run({ formula: coderOnly(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' });
    expect(result).toMatchObject({ outputs: { coder: expect.any(String) } });
    expect(sent(), 'the coder ran a second time').toHaveLength(2);
    expect(sent()[0], 'the first try has no note').not.toMatch(/SENT YOUR PREVIOUS ATTEMPT BACK/);
    expect(sent()[1], 'and was told what was missing').toMatch(/SENT YOUR PREVIOUS ATTEMPT BACK: .*full suite not run: 2 of 3 test files are not in the report/);
  });

  it('a coder that never proves the suite is not sent back forever: the run fails after the bounded retries', async () => {
    const h = harness(reportOf([entry('tests/unit/a.test.ts', [{ status: 'passed' }])]));
    const thrown = await h.run().catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    expect(h.reads.length, 'a bounded number of tries, more than one').toBeGreaterThan(1);
    expect(h.reads.length).toBeLessThanOrEqual(3);
  });
});


describe('tester handoff requires fresh local evidence before CI (vibesync-9lzk.74.1)', () => {
  const cleanJudge: StepReplyJudge = {
    async judge() {
      return { answers: { asks_change: 0.02, blocks_only_on_pending_ci: 0.01, reports_all_gates_passed: 0.97, reports_unverified_local_check: 0.03 }, model: 'fake', inputTokens: 1 };
    },
  };

  const testerFormula = (requiresFullSuite: boolean): Formula => ({
    name: 'verify', description: 'd', whenToUse: '',
    steps: [{ name: 'tester', role: 'tester', promptTemplate: 'prompts/p.md', ...(requiresFullSuite ? { requiresFullSuite: true } : {}) }],
  });

  const freshPass = () => ({ ...reportOf([
    entry('tests/unit/a.test.ts', [{ status: 'passed' }]),
    entry('tests/unit/config.test.ts', [{ status: 'passed' }]),
    entry('tests/integration/opt-in.test.ts', [{ status: 'skipped' }]),
  ])(), __fresh: true as const });

  it('waits for a delayed fresh report and reads CI only after completion; one suite polled', async () => {
    let calls = 0;
    let ciCallsAtFreshReturn = -1;
    const store = new InMemoryDoltClient();
    const bus = new EventBus({ noPersist: true });
    const provider = newFakeProvider({
      kind: 'fake',
      script: () => reply('Local gates passed.\nPR: https://github.com/oculairmedia/vibesync/pull/99\nSTEP OUTCOME: DONE'),
    });
    let ciCalls = 0;
    let freshReturned = false;
    let listCalls = 0;
    const reader = { async read() { ciCalls += 1; return { 'test (20.x)': 'pass' }; } };
    const projectBindings = (() => ({
      workBeads: null, deliveryVerifier: null, shippedWorkProbe: null,
      prChecks: { names: ['test (20.x)'], reader, pollMs: 10, maxWaitMs: 50 },
      repository: async () => 'oculairmedia/vibesync',
    })) as unknown as import('../../../../src/engine/dispatcher/project-binding-types.js').ProjectBindingResolver;
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider, walker: new MoleculeWalker(store), eventBus: bus,
      stepJudge: cleanJudge, projectBindings,
      fullSuitePollMs: 10, fullSuiteMaxWaitMs: 5_000,
      fullSuiteEvidence: {
        async readReport() {
          calls += 1;
          if (calls < 3) {
            // suite still running: no fresh report yet (stale coder report would also be < stepStartedAt; null models in-flight here)
            expect(ciCalls, 'CI must not be read while waiting for local evidence').toBe(0);
            return null;
          }
          freshReturned = true;
          ciCallsAtFreshReturn = ciCalls;
          return freshPass();
        },
        async listTestFiles() { listCalls += 1; return FILES; },
      },
    });
    await expect(dispatcher.run({ formula: testerFormula(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' })).resolves.toBeDefined();
    expect(freshReturned).toBe(true);
    expect(ciCallsAtFreshReturn, 'CI was not read before the fresh report was returned').toBe(0);
    expect(ciCalls, 'CI read once after local evidence proved green').toBe(1);
    expect(listCalls, 'test files listed once (one suite evidence check)').toBe(1);
    expect(calls, 'polled the same report until fresh (no second suite)').toBeGreaterThanOrEqual(3);
  });

  it('rejects a stale coder report (never counted) with zero CI reads', async () => {
    const staleCoder = () => ({ ...freshPass(), startTime: Date.now() - 3_600_000, __fresh: undefined });
    let ciCalls = 0;
    const store = new InMemoryDoltClient();
    const provider = newFakeProvider({ kind: 'fake', script: () => reply('PR: https://github.com/oculairmedia/vibesync/pull/99\nSTEP OUTCOME: DONE') });
    const reader = { async read() { ciCalls += 1; return { 'test (20.x)': 'pass' }; } };
    const projectBindings = (() => ({
      workBeads: null, deliveryVerifier: null, shippedWorkProbe: null,
      prChecks: { names: ['test (20.x)'], reader, pollMs: 10, maxWaitMs: 50 },
      repository: async () => 'oculairmedia/vibesync',
    })) as unknown as import('../../../../src/engine/dispatcher/project-binding-types.js').ProjectBindingResolver;
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      stepJudge: cleanJudge, projectBindings,
      fullSuitePollMs: 10, fullSuiteMaxWaitMs: 80,
      fullSuiteEvidence: { async readReport() { return staleCoder(); }, async listTestFiles() { return FILES; } },
    });
    const thrown = await dispatcher.run({ formula: testerFormula(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    expect(await stepTrace(store, thrown)).toMatch(/older than the step/);
    expect(await stepTrace(store, thrown)).toMatch(/no CI was read/);
    expect(ciCalls, 'CI must not be read when only a stale coder report exists').toBe(0);
  });

  it('blocks on a failed fresh report with diagnostics and zero CI reads', async () => {
    let ciCalls = 0;
    const store = new InMemoryDoltClient();
    const provider = newFakeProvider({ kind: 'fake', script: () => reply('PR: https://github.com/oculairmedia/vibesync/pull/99\nSTEP OUTCOME: DONE') });
    const reader = { async read() { ciCalls += 1; return { 'test (20.x)': 'pass' }; } };
    const projectBindings = (() => ({
      workBeads: null, deliveryVerifier: null, shippedWorkProbe: null,
      prChecks: { names: ['test (20.x)'], reader, pollMs: 10, maxWaitMs: 50 },
      repository: async () => 'oculairmedia/vibesync',
    })) as unknown as import('../../../../src/engine/dispatcher/project-binding-types.js').ProjectBindingResolver;
    const failed = () => reportOf([
      entry('tests/unit/a.test.ts', [{ status: 'passed' }]),
      entry('tests/unit/config.test.ts', [{ status: 'failed', fullName: 'config schema requires the new field' }]),
      entry('tests/integration/opt-in.test.ts', [{ status: 'skipped' }]),
    ], 1)();
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      stepJudge: cleanJudge, projectBindings,
      fullSuitePollMs: 10, fullSuiteMaxWaitMs: 5_000,
      fullSuiteEvidence: { async readReport() { return failed(); }, async listTestFiles() { return FILES; } },
    });
    const thrown = await dispatcher.run({ formula: testerFormula(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    expect(await stepTrace(store, thrown)).toContain('tests/unit/config.test.ts: config schema requires the new field');
    expect(ciCalls, 'CI must not be read when local suite failed').toBe(0);
    expect(provider.recorder.prompts.length, 'one agent dispatch only (real failure must not trigger a retry/suite re-run)').toBe(1);
  });

  it('blocks (no retry, no CI) on a fresh failed report that is also incomplete (missing files)', async () => {
    let ciCalls = 0;
    const store = new InMemoryDoltClient();
    const provider = newFakeProvider({ kind: 'fake', script: () => reply('PR: https://github.com/oculairmedia/vibesync/pull/99\nSTEP OUTCOME: DONE') });
    const reader = { async read() { ciCalls += 1; return { 'test (20.x)': 'pass' }; } };
    const projectBindings = (() => ({
      workBeads: null, deliveryVerifier: null, shippedWorkProbe: null,
      prChecks: { names: ['test (20.x)'], reader, pollMs: 10, maxWaitMs: 50 },
      repository: async () => 'oculairmedia/vibesync',
    })) as unknown as import('../../../../src/engine/dispatcher/project-binding-types.js').ProjectBindingResolver;
    // Fresh report shows a real failure BUT is missing test files (incomplete). Must NOT retry/start a second suite.
    const failedAndIncomplete = () => reportOf([
      entry('tests/unit/a.test.ts', [{ status: 'failed', fullName: 'a breaks' }]),
    ], 1)();
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      stepJudge: cleanJudge, projectBindings,
      fullSuitePollMs: 10, fullSuiteMaxWaitMs: 5_000,
      fullSuiteEvidence: { async readReport() { return failedAndIncomplete(); }, async listTestFiles() { return FILES; } },
    });
    const thrown = await dispatcher.run({ formula: testerFormula(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    const trace = await stepTrace(store, thrown);
    // Diagnostic may name the failure or the incompleteness; the critical property is: no retry, no CI.
    expect(trace).toMatch(/(has failures|failing test|not in the report|did not load|full suite not)/);
    expect(ciCalls, 'CI must not be read when local suite failed').toBe(0);
    expect(provider.recorder.prompts.length, 'one agent dispatch only (failed report must not trigger a retry/second suite even if incomplete)').toBe(1);
  });

  it('blocks (no retry, no CI) on an aggregate-only failure (totals fail but no per-test failure entry)', async () => {
    let ciCalls = 0;
    const store = new InMemoryDoltClient();
    const provider = newFakeProvider({ kind: 'fake', script: () => reply('PR: https://github.com/oculairmedia/vibesync/pull/99\nSTEP OUTCOME: DONE') });
    const reader = { async read() { ciCalls += 1; return { 'test (20.x)': 'pass' }; } };
    const projectBindings = (() => ({
      workBeads: null, deliveryVerifier: null, shippedWorkProbe: null,
      prChecks: { names: ['test (20.x)'], reader, pollMs: 10, maxWaitMs: 50 },
      repository: async () => 'oculairmedia/vibesync',
    })) as unknown as import('../../../../src/engine/dispatcher/project-binding-types.js').ProjectBindingResolver;
    // Aggregate-only: totals say failed, but no assertion is marked failed and no suite marked failed.
    const aggregateOnly = () => ({ ...reportOf([
      entry('tests/unit/a.test.ts', [{ status: 'passed' }]),
      entry('tests/unit/config.test.ts', [{ status: 'passed' }]),
      entry('tests/integration/opt-in.test.ts', [{ status: 'skipped' }]),
    ])(), success: false, numFailedTests: 1, numFailedTestSuites: 0 });
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      stepJudge: cleanJudge, projectBindings,
      fullSuitePollMs: 10, fullSuiteMaxWaitMs: 5_000,
      fullSuiteEvidence: { async readReport() { return aggregateOnly(); }, async listTestFiles() { return FILES; } },
    });
    const thrown = await dispatcher.run({ formula: testerFormula(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    expect(await stepTrace(store, thrown)).toMatch(/failing/);
    expect(ciCalls, 'CI must not be read when aggregate totals indicate failure').toBe(0);
    expect(provider.recorder.prompts.length, 'one agent dispatch only (no retry/second suite)').toBe(1);
  });

  it('blocks (no retry, no CI) on a fresh report missing success===true (not a passing verdict)', async () => {
    let ciCalls = 0;
    const store = new InMemoryDoltClient();
    const provider = newFakeProvider({ kind: 'fake', script: () => reply('PR: https://github.com/oculairmedia/vibesync/pull/99\nSTEP OUTCOME: DONE') });
    const reader = { async read() { ciCalls += 1; return { 'test (20.x)': 'pass' }; } };
    const projectBindings = (() => ({
      workBeads: null, deliveryVerifier: null, shippedWorkProbe: null,
      prChecks: { names: ['test (20.x)'], reader, pollMs: 10, maxWaitMs: 50 },
      repository: async () => 'oculairmedia/vibesync',
    })) as unknown as import('../../../../src/engine/dispatcher/project-binding-types.js').ProjectBindingResolver;
    const noSuccess = () => {
      const r = reportOf([
        entry('tests/unit/a.test.ts', [{ status: 'passed' }]),
        entry('tests/unit/config.test.ts', [{ status: 'passed' }]),
        entry('tests/integration/opt-in.test.ts', [{ status: 'skipped' }]),
      ])();
      delete (r as { success?: boolean }).success;
      return r;
    };
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      stepJudge: cleanJudge, projectBindings,
      fullSuitePollMs: 10, fullSuiteMaxWaitMs: 5_000,
      fullSuiteEvidence: { async readReport() { return noSuccess(); }, async listTestFiles() { return FILES; } },
    });
    const thrown = await dispatcher.run({ formula: testerFormula(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    expect(await stepTrace(store, thrown)).toMatch(/success is not true/);
    expect(ciCalls, 'CI must not be read when report lacks success===true').toBe(0);
    expect(provider.recorder.prompts.length, 'one agent dispatch only (no retry/second suite)').toBe(1);
  });

  it('times out when no fresh report appears, with diagnostics and zero CI reads', async () => {
    let ciCalls = 0;
    let reads = 0;
    const store = new InMemoryDoltClient();
    const provider = newFakeProvider({ kind: 'fake', script: () => reply('PR: https://github.com/oculairmedia/vibesync/pull/99\nSTEP OUTCOME: DONE') });
    const reader = { async read() { ciCalls += 1; return { 'test (20.x)': 'pass' }; } };
    const projectBindings = (() => ({
      workBeads: null, deliveryVerifier: null, shippedWorkProbe: null,
      prChecks: { names: ['test (20.x)'], reader, pollMs: 10, maxWaitMs: 50 },
      repository: async () => 'oculairmedia/vibesync',
    })) as unknown as import('../../../../src/engine/dispatcher/project-binding-types.js').ProjectBindingResolver;
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      stepJudge: cleanJudge, projectBindings,
      fullSuitePollMs: 10, fullSuiteMaxWaitMs: 60,
      fullSuiteEvidence: { async readReport() { reads += 1; return null; }, async listTestFiles() { return FILES; } },
    });
    const thrown = await dispatcher.run({ formula: testerFormula(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    expect(await stepTrace(store, thrown)).toMatch(/no fresh test report was written within/);
    expect(await stepTrace(store, thrown)).toMatch(/no CI was read/);
    expect(ciCalls, 'CI must not be read on timeout').toBe(0);
    expect(reads, 'polled the same report (one suite), not a second suite').toBeGreaterThan(1);
    // vibesync-9lzk.74.1 review: timeout/no-fresh-report must block, not retry (a retry would dispatch another agent told to run the suite).
    expect(provider.recorder.prompts.length, 'one agent dispatch only (no retry on timeout)').toBe(1);
  });

  it('fails fast (no wait, no retry, no CI) when the reply is a pre-suite local block and no fresh report exists', async () => {
    let ciCalls = 0;
    let reads = 0;
    const store = new InMemoryDoltClient();
    const provider = newFakeProvider({
      kind: 'fake',
      script: () => reply('Lint failed before the suite.\nSTEP OUTCOME: BLOCKED - lint failed (tsc exit 2)'),
    });
    const reader = { async read() { ciCalls += 1; return { 'test (20.x)': 'pass' }; } };
    const projectBindings = (() => ({
      workBeads: null, deliveryVerifier: null, shippedWorkProbe: null,
      prChecks: { names: ['test (20.x)'], reader, pollMs: 10, maxWaitMs: 50 },
      repository: async () => 'oculairmedia/vibesync',
    })) as unknown as import('../../../../src/engine/dispatcher/project-binding-types.js').ProjectBindingResolver;
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      stepJudge: cleanJudge, projectBindings,
      fullSuitePollMs: 10, fullSuiteMaxWaitMs: 5_000,
      fullSuiteEvidence: { async readReport() { reads += 1; return null; }, async listTestFiles() { return FILES; } },
    });
    const thrown = await dispatcher.run({ formula: testerFormula(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    const trace = await stepTrace(store, thrown);
    expect(trace).toMatch(/no fresh test report/);
    expect(trace).toMatch(/local block before the suite/);
    expect(trace).toMatch(/no CI was read/);
    expect(ciCalls, 'CI must not be read').toBe(0);
    expect(reads, 'no bounded wait when agent already reported a pre-suite local block').toBe(1);
    expect(provider.recorder.prompts.length, 'one agent dispatch only (no retry)').toBe(1);
  });

  it('after fresh green local evidence, reads CI and preserves existing pending-CI gate', async () => {
    let ciCalls = 0;
    const store = new InMemoryDoltClient();
    const provider = newFakeProvider({ kind: 'fake', script: () => reply('PR: https://github.com/oculairmedia/vibesync/pull/99\nSTEP OUTCOME: DONE') });
    const reader = { async read() { ciCalls += 1; return { 'test (20.x)': 'pending' }; } };
    const projectBindings = (() => ({
      workBeads: null, deliveryVerifier: null, shippedWorkProbe: null,
      prChecks: { names: ['test (20.x)'], reader, pollMs: 10, maxWaitMs: 30 },
      repository: async () => 'oculairmedia/vibesync',
    })) as unknown as import('../../../../src/engine/dispatcher/project-binding-types.js').ProjectBindingResolver;
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      stepJudge: cleanJudge, projectBindings,
      fullSuitePollMs: 10, fullSuiteMaxWaitMs: 5_000,
      fullSuiteEvidence: { async readReport() { return freshPass(); }, async listTestFiles() { return FILES; } },
    });
    const thrown = await dispatcher.run({ formula: testerFormula(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    const trace = await stepTrace(store, thrown);
    // Local evidence was green, so CI was consulted; pending CI is preserved as the blocker (existing gate).
    expect(ciCalls, 'CI read after green local evidence').toBeGreaterThan(0);
    expect(trace).toMatch(/still pending|pending/i);
    expect(trace).not.toMatch(/full suite not/i);
  });

  it('holds the session for a delayed report, takes one bounded final-verdict follow-up on the same handle, and judges only the final reply (vibesync-9lzk.74.1)', async () => {
    let ciCalls = 0;
    let reads = 0;
    const store = new InMemoryDoltClient();

    // Fake provider: interim progress on first observe, final verdict on second observe (same handle).
    let observeCount = 0;
    const recorder = { starts: [] as unknown[], prompts: [] as { handle: unknown; content: unknown }[], stops: [] as unknown[], nudges: [] as unknown[] };
    const provider = {
      kind: 'fake',
      recorder,
      async start(_spec: unknown) { const h = { id: `fake:tester-${recorder.starts.length + 1}`, providerKind: 'fake' }; recorder.starts.push(_spec); return h; },
      async stop(h: unknown) { recorder.stops.push(h); },
      async prompt(h: unknown, content: unknown) { recorder.prompts.push({ handle: h, content }); return { taskId: `fake:task-${recorder.prompts.length}` }; },
      async nudge(h: unknown) { recorder.nudges.push(h); },
      observe() {
        observeCount += 1;
        const n = observeCount;
        return (async function* () {
          const ts = new Date().toISOString();
          yield { kind: 'started', ts } as SessionEvent;
          if (n === 1) {
            yield { kind: 'message-delta', ts, text: 'Full suite is running (one run only). No final verdict yet' } as SessionEvent;
          } else {
            yield { kind: 'message-delta', ts, text: 'Read the existing report: success true, 0 failed tests, 0 failed suites. No remaining local failures.\nPR: https://github.com/oculairmedia/vibesync/pull/99\nSTEP OUTCOME: DONE' } as SessionEvent;
          }
          yield { kind: 'turn-done', ts } as SessionEvent;
        })();
      },
    };

    // Real-shaped judge scores: the interim progress text would be judged as pending/unverified; the final verdict is clean.
    const judgedReplies: string[] = [];
    const judge: StepReplyJudge = {
      async judge({ reply }) {
        judgedReplies.push(reply);
        if (reply.includes('No final verdict yet')) {
          return { answers: { asks_change: 0.33, blocks_only_on_pending_ci: 0.97, reports_all_gates_passed: 0.01, reports_unverified_local_check: 0.84 }, model: 'fake', inputTokens: 1 };
        }
        return { answers: { asks_change: 0.02, blocks_only_on_pending_ci: 0.01, reports_all_gates_passed: 0.97, reports_unverified_local_check: 0.03 }, model: 'fake', inputTokens: 1 };
      },
    };

    let freshReturned = false;
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider: provider as unknown as ReturnType<typeof newFakeProvider>, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      stepJudge: judge,
      projectBindings: (() => ({
        workBeads: null, deliveryVerifier: null, shippedWorkProbe: null,
        prChecks: { names: ['test (20.x)'], reader: { async read() { ciCalls += 1; return { 'test (20.x)': 'pass' }; } }, pollMs: 10, maxWaitMs: 50 },
        repository: async () => 'oculairmedia/vibesync',
      })) as unknown as import('../../../../src/engine/dispatcher/project-binding-types.js').ProjectBindingResolver,
      fullSuitePollMs: 10, fullSuiteMaxWaitMs: 5_000,
      fullSuiteEvidence: {
        async readReport() {
          reads += 1;
          if (reads < 3) return null; // suite still running: no fresh report yet
          freshReturned = true;
          return freshPass();
        },
        async listTestFiles() { return FILES; },
      },
    });

    const result = await dispatcher.run({ formula: testerFormula(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' });

    // One provider start, two prompts on the SAME handle, one stop after follow-up.
    expect(recorder.starts.length, 'one provider start (same session retained)').toBe(1);
    expect(recorder.prompts.length, 'two prompts on same handle (initial + one final-verdict follow-up)').toBe(2);
    expect((recorder.prompts[0].handle as { id: string }).id).toBe((recorder.prompts[1].handle as { id: string }).id);
    expect(recorder.stops.length).toBe(1);
    expect((recorder.stops[0] as { id: string }).id).toBe((recorder.prompts[0].handle as { id: string }).id);

    // Follow-up asked for a final verdict from the existing report and forbade rerunning the suite.
    const followUpText = (recorder.prompts[1].content as Array<{ text?: string }>).map((c) => c.text ?? '').join(' ');
    expect(followUpText.toLowerCase()).toMatch(/existing report|already/);
    expect(followUpText.toLowerCase()).toMatch(/do not (re-?run|run).*(suite|tests)|never (re-?run|run)/);
    expect(followUpText.toLowerCase()).toMatch(/final verdict/);

    // Fresh report was obtained (delayed) and only one suite/report path was polled.
    expect(freshReturned).toBe(true);
    expect(reads).toBeGreaterThanOrEqual(3);

    // Only the final verdict was judged/persisted; the interim progress text was never judged and never finished as output.
    expect(judgedReplies.length).toBe(1);
    expect(judgedReplies[0]).toContain('STEP OUTCOME: DONE');
    expect(judgedReplies[0]).not.toContain('No final verdict yet');
    expect(result.outputs['tester']).toContain('STEP OUTCOME: DONE');
    expect(result.outputs['tester']).not.toContain('No final verdict yet');

    // CI was actually read after green local evidence.
    expect(ciCalls).toBeGreaterThan(0);
  });

  it('blocks (no retry, no CI) when the follow-up reply is still interim progress (one follow-up only)', async () => {
    let ciCalls = 0;
    let reads = 0;
    const store = new InMemoryDoltClient();
    const recorder = { starts: [] as unknown[], prompts: [] as { handle: unknown; content: unknown }[], stops: [] as unknown[], nudges: [] as unknown[] };
    const provider = {
      kind: 'fake', recorder,
      async start(_spec: unknown) { const h = { id: `fake:tester-${recorder.starts.length + 1}`, providerKind: 'fake' }; recorder.starts.push(_spec); return h; },
      async stop(h: unknown) { recorder.stops.push(h); },
      async prompt(h: unknown, content: unknown) { recorder.prompts.push({ handle: h, content }); return { taskId: `fake:task-${recorder.prompts.length}` }; },
      async nudge(h: unknown) { recorder.nudges.push(h); },
      observe() {
        return (async function* () {
          const ts = new Date().toISOString();
          yield { kind: 'started', ts } as SessionEvent;
          // Both first and follow-up replies are interim progress.
          yield { kind: 'message-delta', ts, text: 'Full suite is running (one run only). No final verdict yet' } as SessionEvent;
          yield { kind: 'turn-done', ts } as SessionEvent;
        })();
      },
    };
    const judgedReplies: string[] = [];
    const judge: StepReplyJudge = {
      async judge({ reply }) { judgedReplies.push(reply); return { answers: { asks_change: 0.33, blocks_only_on_pending_ci: 0.97, reports_all_gates_passed: 0.01, reports_unverified_local_check: 0.84 }, model: 'fake', inputTokens: 1 }; },
    };
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider: provider as unknown as ReturnType<typeof newFakeProvider>, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      stepJudge: judge,
      projectBindings: (() => ({ workBeads: null, deliveryVerifier: null, shippedWorkProbe: null, prChecks: { names: ['test (20.x)'], reader: { async read() { ciCalls += 1; return { 'test (20.x)': 'pass' }; } }, pollMs: 10, maxWaitMs: 50 }, repository: async () => 'oculairmedia/vibesync' })) as unknown as import('../../../../src/engine/dispatcher/project-binding-types.js').ProjectBindingResolver,
      fullSuitePollMs: 10, fullSuiteMaxWaitMs: 5_000,
      fullSuiteEvidence: { async readReport() { reads += 1; return reads < 3 ? null : freshPass(); }, async listTestFiles() { return FILES; } },
    });
    const thrown = await dispatcher.run({ formula: testerFormula(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    expect(recorder.prompts.length, 'one follow-up only (2 prompts total)').toBe(2);
    expect(judgedReplies.length, 'interim progress never judged').toBe(0);
    expect(ciCalls, 'no CI on second interim').toBe(0);
    const trace = await stepTrace(store, thrown);
    expect(trace).toMatch(/interim progress again|no CI was read/);
  });

  it('treats an explicit in-flight-only BLOCKED marker as interim progress (same handle, one follow-up, no pre-suite block) (vibesync-9lzk.74.1)', async () => {
    let ciCalls = 0;
    let reads = 0;
    const store = new InMemoryDoltClient();
    // Exact reported shape: real coder text ending with STEP OUTCOME: BLOCKED but the only reason is suite still running.
    const inFlightBlocked = 'Full suite (bash_440, single run) is still running in this step and has not exited; cannot report its JSON success/failed counts yet without starting a second run.\nSTEP OUTCOME: BLOCKED - full suite (bash_440, single run) is still running in this step and has not exited; cannot report its JSON success/failed counts yet without starting a second run.';

    let observeCount = 0;
    const recorder = { starts: [] as unknown[], prompts: [] as { handle: unknown; content: unknown }[], stops: [] as unknown[], nudges: [] as unknown[] };
    const provider = {
      kind: 'fake', recorder,
      async start(_spec: unknown) { const h = { id: `fake:tester-${recorder.starts.length + 1}`, providerKind: 'fake' }; recorder.starts.push(_spec); return h; },
      async stop(h: unknown) { recorder.stops.push(h); },
      async prompt(h: unknown, content: unknown) { recorder.prompts.push({ handle: h, content }); return { taskId: `fake:task-${recorder.prompts.length}` }; },
      async nudge(h: unknown) { recorder.nudges.push(h); },
      observe() {
        observeCount += 1;
        const n = observeCount;
        return (async function* () {
          const ts = new Date().toISOString();
          yield { kind: 'started', ts } as SessionEvent;
          if (n === 1) {
            yield { kind: 'message-delta', ts, text: inFlightBlocked } as SessionEvent;
          } else {
            yield { kind: 'message-delta', ts, text: 'Read the existing report: success true, 0 failed tests, 0 failed suites. No remaining local failures.\nPR: https://github.com/oculairmedia/vibesync/pull/99\nSTEP OUTCOME: DONE' } as SessionEvent;
          }
          yield { kind: 'turn-done', ts } as SessionEvent;
        })();
      },
    };

    const judgedReplies: string[] = [];
    const judge: StepReplyJudge = {
      async judge({ reply }) {
        judgedReplies.push(reply);
        // If the in-flight blocked text were (wrongly) judged, it would score as pending/unverified like the old interim case.
        if (reply.includes('still running in this step')) {
          return { answers: { asks_change: 0.33, blocks_only_on_pending_ci: 0.97, reports_all_gates_passed: 0.01, reports_unverified_local_check: 0.84 }, model: 'fake', inputTokens: 1 };
        }
        return { answers: { asks_change: 0.02, blocks_only_on_pending_ci: 0.01, reports_all_gates_passed: 0.97, reports_unverified_local_check: 0.03 }, model: 'fake', inputTokens: 1 };
      },
    };

    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider: provider as unknown as ReturnType<typeof newFakeProvider>, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      stepJudge: judge,
      projectBindings: (() => ({ workBeads: null, deliveryVerifier: null, shippedWorkProbe: null, prChecks: { names: ['test (20.x)'], reader: { async read() { ciCalls += 1; return { 'test (20.x)': 'pass' }; } }, pollMs: 10, maxWaitMs: 50 }, repository: async () => 'oculairmedia/vibesync' })) as unknown as import('../../../../src/engine/dispatcher/project-binding-types.js').ProjectBindingResolver,
      fullSuitePollMs: 10, fullSuiteMaxWaitMs: 5_000,
      fullSuiteEvidence: {
        async readReport() { reads += 1; return reads < 3 ? null : freshPass(); },
        async listTestFiles() { return FILES; },
      },
    });

    const result = await dispatcher.run({ formula: testerFormula(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' });

    expect(recorder.starts.length, 'one provider start (same session retained)').toBe(1);
    expect(recorder.prompts.length, 'two prompts on same handle (initial + one final-verdict follow-up)').toBe(2);
    expect((recorder.prompts[0].handle as { id: string }).id).toBe((recorder.prompts[1].handle as { id: string }).id);
    const followUpText = (recorder.prompts[1].content as Array<{ text?: string }>).map((c) => c.text ?? '').join(' ');
    expect(followUpText.toLowerCase()).toMatch(/do not (re-?run|run).*(suite|tests)|never (re-?run|run)/);
    expect(judgedReplies.length).toBe(1);
    expect(judgedReplies[0]).toContain('STEP OUTCOME: DONE');
    expect(judgedReplies[0]).not.toContain('still running in this step');
    expect(result.outputs['tester']).toContain('STEP OUTCOME: DONE');
    expect(ciCalls, 'CI read after green local evidence').toBeGreaterThan(0);
  });

  it('does NOT treat an in-flight marker with a real lint failure as interim progress (mixed blocker blocks, no follow-up, no CI) (vibesync-9lzk.74.1)', async () => {
    let ciCalls = 0;
    let reads = 0;
    const store = new InMemoryDoltClient();
    const mixed = 'Lint failed: 2 errors in src/foo.ts. Also full suite is still running and has not exited; cannot report its JSON success/failed counts yet.\nSTEP OUTCOME: BLOCKED - lint failed (2 errors) and full suite still running, cannot report counts yet.';
    const recorder = { starts: [] as unknown[], prompts: [] as { handle: unknown; content: unknown }[], stops: [] as unknown[], nudges: [] as unknown[] };
    const provider = {
      kind: 'fake', recorder,
      async start(_spec: unknown) { const h = { id: `fake:tester-${recorder.starts.length + 1}`, providerKind: 'fake' }; recorder.starts.push(_spec); return h; },
      async stop(h: unknown) { recorder.stops.push(h); },
      async prompt(h: unknown, content: unknown) { recorder.prompts.push({ handle: h, content }); return { taskId: `fake:task-${recorder.prompts.length}` }; },
      async nudge(h: unknown) { recorder.nudges.push(h); },
      observe() {
        return (async function* () {
          const ts = new Date().toISOString();
          yield { kind: 'started', ts } as SessionEvent;
          yield { kind: 'message-delta', ts, text: mixed } as SessionEvent;
          yield { kind: 'turn-done', ts } as SessionEvent;
        })();
      },
    };
    const judgedReplies: string[] = [];
    const judge: StepReplyJudge = {
      async judge({ reply }) { judgedReplies.push(reply); return { answers: { asks_change: 0.9, blocks_only_on_pending_ci: 0.01, reports_all_gates_passed: 0.01, reports_unverified_local_check: 0.1 }, model: 'fake', inputTokens: 1 }; },
    };
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider: provider as unknown as ReturnType<typeof newFakeProvider>, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      stepJudge: judge,
      projectBindings: (() => ({ workBeads: null, deliveryVerifier: null, shippedWorkProbe: null, prChecks: { names: ['test (20.x)'], reader: { async read() { ciCalls += 1; return { 'test (20.x)': 'pass' }; } }, pollMs: 10, maxWaitMs: 50 }, repository: async () => 'oculairmedia/vibesync' })) as unknown as import('../../../../src/engine/dispatcher/project-binding-types.js').ProjectBindingResolver,
      fullSuitePollMs: 10, fullSuiteMaxWaitMs: 5_000,
      fullSuiteEvidence: { async readReport() { reads += 1; return null; }, async listTestFiles() { return FILES; } },
    });
    const thrown = await dispatcher.run({ formula: testerFormula(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    expect(recorder.prompts.length, 'no follow-up on genuine/mixed blocker').toBe(1);
    expect(judgedReplies.length, 'mixed blocker judged as its own verdict path, not interim').toBe(0); // blocked by verdict path before judge
    expect(ciCalls, 'no CI on mixed local failure').toBe(0);
    expect(reads, 'no bounded wait when agent reported a real local failure').toBe(1);
    const trace = await stepTrace(store, thrown);
    expect(trace.toLowerCase()).toMatch(/lint|block/);
  });

  it('times out waiting for a fresh report after in-flight marker (no CI, no extra suite, bounded) (vibesync-9lzk.74.1)', async () => {
    let ciCalls = 0;
    let reads = 0;
    const store = new InMemoryDoltClient();
    const inFlightBlocked = 'Full suite is still running and has not exited; cannot report its JSON success/failed counts yet.\nSTEP OUTCOME: BLOCKED - full suite still running, cannot report counts yet.';
    const recorder = { starts: [] as unknown[], prompts: [] as { handle: unknown; content: unknown }[], stops: [] as unknown[], nudges: [] as unknown[] };
    const provider = {
      kind: 'fake', recorder,
      async start(_spec: unknown) { const h = { id: `fake:tester-${recorder.starts.length + 1}`, providerKind: 'fake' }; recorder.starts.push(_spec); return h; },
      async stop(h: unknown) { recorder.stops.push(h); },
      async prompt(h: unknown, content: unknown) { recorder.prompts.push({ handle: h, content }); return { taskId: `fake:task-${recorder.prompts.length}` }; },
      async nudge(h: unknown) { recorder.nudges.push(h); },
      observe() {
        return (async function* () {
          const ts = new Date().toISOString();
          yield { kind: 'started', ts } as SessionEvent;
          yield { kind: 'message-delta', ts, text: inFlightBlocked } as SessionEvent;
          yield { kind: 'turn-done', ts } as SessionEvent;
        })();
      },
    };
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider: provider as unknown as ReturnType<typeof newFakeProvider>, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      stepJudge: cleanJudge,
      projectBindings: (() => ({ workBeads: null, deliveryVerifier: null, shippedWorkProbe: null, prChecks: { names: ['test (20.x)'], reader: { async read() { ciCalls += 1; return { 'test (20.x)': 'pass' }; } }, pollMs: 10, maxWaitMs: 50 }, repository: async () => 'oculairmedia/vibesync' })) as unknown as import('../../../../src/engine/dispatcher/project-binding-types.js').ProjectBindingResolver,
      fullSuitePollMs: 10, fullSuiteMaxWaitMs: 60,
      fullSuiteEvidence: { async readReport() { reads += 1; return null; }, async listTestFiles() { return FILES; } },
    });
    const thrown = await dispatcher.run({ formula: testerFormula(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    expect(recorder.starts.length, 'no extra suite / no redispatch').toBe(1);
    expect(recorder.prompts.length, 'no follow-up when report never became fresh').toBe(1);
    expect(ciCalls, 'no CI on timeout').toBe(0);
    expect(reads, 'polled until bounded timeout').toBeGreaterThan(1);
    const trace = await stepTrace(store, thrown);
    expect(trace).toMatch(/no fresh test report|no fresh report/i);
    expect(trace).toMatch(/no CI was read/);
  });

  it('repeated in-flight marker on follow-up blocks with one follow-up only (no CI) (vibesync-9lzk.74.1)', async () => {
    let ciCalls = 0;
    let reads = 0;
    const store = new InMemoryDoltClient();
    const inFlightBlocked = 'Suite still running, has not exited; cannot report counts yet.\nSTEP OUTCOME: BLOCKED - full suite still running, cannot report counts yet.';
    const recorder = { starts: [] as unknown[], prompts: [] as { handle: unknown; content: unknown }[], stops: [] as unknown[], nudges: [] as unknown[] };
    const provider = {
      kind: 'fake', recorder,
      async start(_spec: unknown) { const h = { id: `fake:tester-${recorder.starts.length + 1}`, providerKind: 'fake' }; recorder.starts.push(_spec); return h; },
      async stop(h: unknown) { recorder.stops.push(h); },
      async prompt(h: unknown, content: unknown) { recorder.prompts.push({ handle: h, content }); return { taskId: `fake:task-${recorder.prompts.length}` }; },
      async nudge(h: unknown) { recorder.nudges.push(h); },
      observe() {
        return (async function* () {
          const ts = new Date().toISOString();
          yield { kind: 'started', ts } as SessionEvent;
          yield { kind: 'message-delta', ts, text: inFlightBlocked } as SessionEvent; // same on both observes
          yield { kind: 'turn-done', ts } as SessionEvent;
        })();
      },
    };
    const judgedReplies: string[] = [];
    const judge: StepReplyJudge = {
      async judge({ reply }) { judgedReplies.push(reply); return { answers: { asks_change: 0.33, blocks_only_on_pending_ci: 0.97, reports_all_gates_passed: 0.01, reports_unverified_local_check: 0.84 }, model: 'fake', inputTokens: 1 }; },
    };
    const dispatcher = newDriven(store, {
      idPrefix: 'mol', provider: provider as unknown as ReturnType<typeof newFakeProvider>, walker: new MoleculeWalker(store), eventBus: new EventBus({ noPersist: true }),
      stepJudge: judge,
      projectBindings: (() => ({ workBeads: null, deliveryVerifier: null, shippedWorkProbe: null, prChecks: { names: ['test (20.x)'], reader: { async read() { ciCalls += 1; return { 'test (20.x)': 'pass' }; } }, pollMs: 10, maxWaitMs: 50 }, repository: async () => 'oculairmedia/vibesync' })) as unknown as import('../../../../src/engine/dispatcher/project-binding-types.js').ProjectBindingResolver,
      fullSuitePollMs: 10, fullSuiteMaxWaitMs: 5_000,
      fullSuiteEvidence: { async readReport() { reads += 1; return reads < 3 ? null : freshPass(); }, async listTestFiles() { return FILES; } },
    });
    const thrown = await dispatcher.run({ formula: testerFormula(true), pack: pack(), input: 'go', motivatingBeadId: BEAD, workdir: '/work' }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(FormulaDispatchError);
    expect(recorder.prompts.length, 'one follow-up only (2 prompts total)').toBe(2);
    expect(judgedReplies.length, 'interim never judged').toBe(0);
    expect(ciCalls, 'no CI on repeated interim').toBe(0);
    const trace = await stepTrace(store, thrown);
    expect(trace).toMatch(/interim progress again|no CI was read/);
  });
});
