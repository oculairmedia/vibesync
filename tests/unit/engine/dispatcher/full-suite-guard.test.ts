/**
 * vibesync-6zos.7 guard: the full-suite evidence check cannot be removed silently. Soak runs 2 and 4 failed because the
 * coder's "I ran the suite" was trusted; the engine now reads the report. This pins that the step path still calls the check
 * and that every shipped formula's coder step still asks for it.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadFormulasFromFile } from '../../../../src/engine/formula/index.js';

const stepTurn = readFileSync(resolve('src/engine/dispatcher/step-turn.ts'), 'utf8');

describe('full-suite evidence guard (vibesync-6zos.7)', () => {
  it('the step verdict path checks fresh full-suite evidence BEFORE reading CI/accepting completion, and fails closed', () => {
    // vibesync-9lzk.74.1: the gate runs before readStepBlocker (which can read CI). Zero CI reads on failure/timeout.
    const gateIdx = stepTurn.indexOf('if (stepSpec.requiresFullSuite)');
    const readBlockerIdx = stepTurn.indexOf('readStepBlocker(');
    expect(gateIdx, 'full-suite gate exists').toBeGreaterThan(-1);
    expect(readBlockerIdx, 'blocker/CI read exists').toBeGreaterThan(-1);
    expect(gateIdx, 'full-suite gate must run before CI/blocker read').toBeLessThan(readBlockerIdx);
    expect(stepTurn).toMatch(/if \(stepSpec\.requiresFullSuite\) \{[\s\S]*?fullSuiteShortfall\(/);
    // No fresh report (timeout/pre-suite local block) blocks without retry. A fresh report that evidences a real suite
    // failure blocks without retry (no second suite) — based on the report itself, so a failed-but-incomplete report
    // (e.g. missing files) also never triggers a retry/second suite. A fresh-but-incomplete report with no failure
    // keeps the bounded retry path.
    expect(stepTurn).toMatch(/unproven\.noRetry \? new StepBlockedError\(unproven\.reason\) : new FullSuiteUnprovenError\(unproven\.reason\)/);
    expect(stepTurn).toMatch(/const hasTestFailure = files\.some\(/);
    expect(stepTurn).toMatch(/const hasSuiteFailure = files\.some\(/);
    expect(stepTurn).toMatch(/const noRetry = hasTestFailure \|\| hasSuiteFailure \|\| \(report\.numFailedTests \?\? 0\) > 0 \|\| \(report\.numFailedTestSuites \?\? 0\) > 0 \|\| report\.success !== true/);
    // Missing success is treated as no-retry (not a clean pass / not retryable).
    expect(stepTurn).not.toMatch(/report\.success === false\s*;?\s*\n?\s*return \{ reason, noRetry \}/);
    // Read/parse errors and missing test files are genuine local diagnostics: no retry (would start another suite).
    expect(stepTurn).toMatch(/evidence could not be read[\s\S]*noRetry: true/);
    expect(stepTurn).toMatch(/no test files found[\s\S]*noRetry: true/);
    // Cancellation is rechecked after async evidence reads before verdict/CI.
    expect(stepTurn).toMatch(/cancelled before reading the suite report/);
    expect(stepTurn).toMatch(/cancelled before reading the suite verdict/);
    expect(stepTurn).toMatch(/signal: \{ origin: 'stopped' \}, error, failureClass: null/);
    // A short report is sent back to the coder, bounded, and the retry prompt carries the reason (both outside reviews).
    expect(stepTurn).toMatch(/failure\.error instanceof FullSuiteUnprovenError && state\.attempt < FULL_SUITE_ATTEMPTS/);
    expect(stepTurn).toMatch(/\}\) \+ fullSuiteRetryNote\(args\.step\) \+/);
  });

  it.each(['code-review', 'implement-fix', 'onboard-feature'])('the shipped %s formula requires the full suite of its coder step', (name) => {
    const [formula] = loadFormulasFromFile(resolve(`packs/gastown/formulas/${name}.toml`));
    const coder = formula!.steps.find((s) => s.role === 'coder');
    expect(coder, 'the formula has a coder step').toBeDefined();
    expect(coder!.requiresFullSuite).toBe(true);
  });

  it.each(['code-review', 'implement-fix', 'onboard-feature'])('the shipped %s formula requires fresh full-suite evidence of its tester step (config, not a name check)', (name) => {
    const [formula] = loadFormulasFromFile(resolve(`packs/gastown/formulas/${name}.toml`));
    const tester = formula!.steps.find((s) => s.role === 'tester');
    expect(tester, 'the formula has a tester step').toBeDefined();
    expect(tester!.requiresFullSuite).toBe(true);
  });
});
