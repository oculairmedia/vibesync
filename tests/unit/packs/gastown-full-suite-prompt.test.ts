/**
 * vibesync soak run 2 (2026-11-18): the coder's role prompt said "You do not run the full test suite to verify - that's Tester's
 * job" while the engine (vibesync-6zos.7) fails a coder step that does not prove a full-suite run. The Terra coder obeyed its prompt,
 * the engine sent it back, and it answered "Full-suite execution is reserved for the tester by governing instructions": a blocked
 * step, so the run ended. A role prompt must never contradict a gate the engine enforces on that role's step.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadFormulasFromFile } from '../../../src/engine/formula/index.js';

const packRoot = join(process.cwd(), 'packs/gastown');
const formulaFiles = readdirSync(join(packRoot, 'formulas')).filter((f) => f.endsWith('.toml'));
const rolePrompt = (role: string): string => readFileSync(join(packRoot, 'prompts', `${role}-system.md`), 'utf8');
/** The role's persona file: the live role agent was created from it and carries it as its own system text, ahead of any step prompt. */
const personaFile = (role: string): string => readFileSync(join(packRoot, '.letta/agents', `${role}.md`), 'utf8');

/** Sentences that hand the full suite to someone else, in the spellings the prompts have used. */
const HANDS_OFF = /(?:do(?:es)? not|never|don't)\s+run\s+the\s+full\s+(?:test\s+)?suite|full\s+(?:test\s+)?suite[^.\n]{0,80}(?:is|are)\s+(?:the\s+)?tester'?s?\s+(?:job|to)|that'?s\s+tester'?s\s+job|reserved\s+for\s+the\s+tester|full\s+gate\)?\.\s*$|(?:do(?:es)?\s+not|never|don't)\s+run\s+the\s+full\s+gate/im;

describe('a role prompt does not contradict a gate the engine enforces on its step (vibesync soak run 2)', () => {
  const required = formulaFiles.flatMap((file) =>
    loadFormulasFromFile(join(packRoot, 'formulas', file)).flatMap((formula) =>
      formula.steps.filter((s) => s.requiresFullSuite).map((s) => ({ formula: formula.name, role: s.role }))));

  it('there are shipped steps that require the full suite (so the check below is not vacuous)', () => {
    expect(required.length).toBeGreaterThanOrEqual(3);
  });

  it.each(required)('the $role prompt of $formula does not hand the full suite to someone else', ({ role }) => {
    expect(rolePrompt(role)).not.toMatch(HANDS_OFF);
  });

  it.each([...new Set(required.map((r) => r.role))])('the %s persona file does not hand the full suite to someone else either (the live agent carries it as its identity)', (role) => {
    expect(personaFile(role)).not.toMatch(HANDS_OFF);
  });

  // The step prompt AND the persona file (the live agent's own system text) must each say it: the persona is read on every turn,
  // before any step prompt, so a persona that drops a part of the rule leaves the coder with half of it.
  const sources = [...new Set(required.map((r) => r.role))].flatMap((role) => [
    { role, kind: 'step prompt', text: () => rolePrompt(role) },
    { role, kind: 'persona file', text: () => personaFile(role) },
  ]);
  it.each(sources)('the $role $kind tells the role to run the full suite itself, one run at a time, to wait for it to exit, and names the report the engine reads', ({ text }) => {
    const prompt = text();
    expect(prompt).toMatch(/full (?:test )?suite/i);
    expect(prompt).toContain('/tmp/vitest-');
    expect(prompt).toMatch(/one run at a time/i);
    expect(prompt).toMatch(/until it exits/i);
  });

  // Operational safeguards the two outside reviews asked for. Lexical regression checks, not behavioural proof: behaviour is
  // proved by a live dispatch (the next trial run).
  const SAFEGUARDS: Array<[string, RegExp]> = [
    ['one run at a time, never overlapping', /ONE RUN AT A TIME\. Never start a second run, and never launch a replacement, while one is alive/],
    ['wait on the SAME run when the tool returns early', /(?:may )?return(?:s)? before a long command has exited[\s\S]{0,200}still running[\s\S]{0,120}wait on that same run/i],
    ['no backgrounding', /\bnohup\b/i],
    ['rerun after the last change, including a commit hook', /hook/i],
    ['a stopping rule that reports the exact diagnostics', /exact (?:diagnostics|output|failure)/i],
    ['a filtered run is not the report', /Read its numbers when it exits:[^\n]*A filtered run \(a file, or `-t`\) is a debugging aid, never the report/],
    ['count nonzero exits with all tests passing as failure', /treat a run that exits non-zero with every test passing \(vitest "unhandled errors"\) as a failure too/],
  ];
  // Coder-only: the coder may update an existing test whose premise the bead removed (and must disclose it). The tester
  // must NOT modify/rewrite tests to make them pass (vibesync-9lzk.74.1): it reports failures with diagnostics instead.
  const CODER_ONLY_SAFEGUARDS: Array<[string, RegExp]> = [
    ['update an existing test whose premise the change invalidates', /If an existing test fails because of the change and was built on the behaviour the bead removes, update that test in the same PR: change its setup or harness only/],
    ['preserve assertions except when the bead changes asserted behaviour', /do not remove, weaken or reorder an assertion unless the bead itself changes the asserted behaviour/],
    ['disclose each changed test and its reason in the PR body', /list each changed test in the PR body with one line saying why its premise no longer holds/],
  ];
  it('premise safeguards cannot be satisfied by unrelated prose', () => {
    expect('Tests pass. Unhandled errors are logged.').not.toMatch(SAFEGUARDS[SAFEGUARDS.length - 1]![1]);
    for (const [, re] of CODER_ONLY_SAFEGUARDS) {
      expect('Tests pass. Update the PR body. Do not remove files.').not.toMatch(re);
    }
  });
  const safeguardCases = sources.flatMap((src) => SAFEGUARDS.map(([what, re]) => ({ ...src, what, re })));
  it.each(safeguardCases)('the $role $kind carries the safeguard: $what', ({ text, re }) => {
    expect(text()).toMatch(re);
  });
  const coderOnlyCases = sources.filter((src) => src.role === 'coder').flatMap((src) => CODER_ONLY_SAFEGUARDS.map(([what, re]) => ({ ...src, what, re })));
  it.each(coderOnlyCases)('the coder $kind carries the safeguard: $what', ({ text, re }) => {
    expect(text()).toMatch(re);
  });
  it('the tester sources do not tell the tester to update tests to make them pass (engine-enforced handoff; vibesync-9lzk.74.1)', () => {
    for (const role of ['tester'] as const) {
      for (const { kind, text } of sources.filter((s) => s.role === role)) {
        const t = text();
        for (const [what, re] of CODER_ONLY_SAFEGUARDS) expect(t, `${role} ${kind} must not carry coder-only safeguard: ${what}`).not.toMatch(re);
      }
    }
  });
  it('no coder source offers the suite as optional or in the background', () => {
    for (const { text } of sources) expect(text()).not.toMatch(/optionally|or in the background|or background|\bmay run the full/i);
  });

  // vibesync-9lzk.74.1: the "sends the work back if it is missing, old or incomplete" promise was misleading. Dispatcher
  // truth (step-turn.ts fullSuiteShortfall): waits boundedly for a fresh report written during this step (same suite, no
  // second run); missing/stale after the bound blocks without retry; a pre-suite local block with no fresh report stops
  // immediately without retry and no CI read; only a fresh but incomplete report with success===true and no recorded
  // failures keeps the bounded retry path. Evidence read/parse errors are non-retryable diagnostics; missing evidence-reader
  // configuration or work-bead/workdir wiring is retryable (noRetry false) — do not lump them together.
  const EVIDENCE_SEMANTICS: Array<[string, RegExp]> = [
    ['waits boundedly for a fresh report from the same suite (no second suite)', /waits? boundedly[^\n]{0,160}fresh[^\n]{0,80}report[^\n]{0,160}(?:same|no (?:second|another) (?:suite|run))/i],
    ['missing/stale evidence after the wait blocks without retry', /(?:missing|stale|old)[^\n]{0,120}(?:after[^\n]{0,60}wait|within[^\n]{0,40}bound|no fresh report)[^\n]{0,160}blocks? without retry|(?:missing|stale|old)[^\n]{0,160}without retry/i],
    ['pre-suite local block stops immediately without retry and no CI read', /pre-suite[^\n]{0,100}(?:local )?block[^\n]{0,160}(?:stops? immediately|immediately)[^\n]{0,160}without retry[^\n]{0,120}(?:no CI|CI (?:was )?not read)/i],
    ['only fresh incomplete report with success true and no failures retains bounded retry', /only[^\n]{0,140}fresh[^\n]{0,120}incomplete[^\n]{0,180}success\s*===?\s*true[^\n]{0,140}no (?:recorded )?(?:failures|failed tests|failed suites)[^\n]{0,140}(?:retries?|retry|bounded retry)/i],
    ['read/parse errors non-retryable; missing reader/wiring retryable', /read\/parse errors? (?:are )?non-retryable[^\n]{0,220}missing[^\n]{0,180}(?:evidence[- ]?reader|reader|configuration)[^\n]{0,180}(?:work-?bead|workdir|wiring)[^\n]{0,120}retryable/i],
  ];
  const MISLEADING_RETRY_PROMISE = /sends the work back if it is missing, old or incomplete/i;
  const MISCLASSIFIED_NON_RETRYABLE = /evidence-read errors? or missing wiring are non-retryable/i;
  const testerSources = sources.filter((s) => s.role === 'tester');
  it('covers both tester sources for the evidence-retry regression (not vacuous)', () => {
    expect(testerSources.map((s) => s.kind).sort()).toEqual(['persona file', 'step prompt']);
  });
  it.each(testerSources.flatMap((src) => EVIDENCE_SEMANTICS.map(([what, re]) => ({ ...src, what, re }))))(
    'the tester $kind states the evidence handoff accurately: $what (vibesync-9lzk.74.1)',
    ({ text, re }) => {
      expect(text()).toMatch(re);
    },
  );
  it.each(testerSources)(
    'the tester $kind does not promise a retry for missing/stale/incomplete evidence as one lump (vibesync-9lzk.74.1)',
    ({ text }) => {
      expect(text()).not.toMatch(MISLEADING_RETRY_PROMISE);
    },
  );

  it.each(testerSources)(
    'the tester $kind does not misclassify missing reader/wiring as non-retryable (vibesync-9lzk.74.1)',
    ({ text }) => {
      expect(text()).not.toMatch(MISCLASSIFIED_NON_RETRYABLE);
    },
  );

  it('the formula steps that tell their role to run the suite also require it (the engine check must not be dropped by someone who thinks the coder does it now)', () => {
    for (const role of new Set(required.map((r) => r.role))) {
      const prompt = rolePrompt(role);
      if (!prompt.includes('/tmp/vitest-')) continue;
      const steps = formulaFiles.flatMap((file) => loadFormulasFromFile(join(packRoot, 'formulas', file)).flatMap((f) => f.steps.filter((x) => x.role === role)));
      expect(steps.every((x) => x.requiresFullSuite === true), `every ${role} step must set requires_full_suite`).toBe(true);
    }
  });

  it('the detector catches the sentences that cost run 2 (so the test cannot pass on a changed spelling)', () => {
    expect('- You do not run the full test suite to verify — that\'s Tester\'s job.').toMatch(HANDS_OFF);
    expect('The full test suite and the task\'s other gates are the tester\'s job, not yours.').toMatch(HANDS_OFF);
    expect('Full-suite execution is reserved for the tester.').toMatch(HANDS_OFF);
    expect("Does not decide WHAT to build (that's Mayor's job), does not run the full gate (Tester's job).").toMatch(HANDS_OFF);
    expect('- I do not run the full test suite — that\'s the tester\'s job. I run a fast local check, not the full gate.').toMatch(HANDS_OFF);
    expect('Run the full suite once, in the foreground.').not.toMatch(HANDS_OFF);
  });
});
