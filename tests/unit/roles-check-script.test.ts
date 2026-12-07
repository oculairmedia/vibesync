import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { pushRoleAgent } from '../../scripts/roles/push-role-agent';
import { check } from '../../scripts/roles/check-role-agents';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'roles-check-')); roots.push(root);
  const pack = join(root, 'pack'); const agentsDir = join(root, 'agents'); const registryDb = join(root, 'registry.db');
  mkdirSync(join(pack, 'roles'), { recursive: true }); mkdirSync(join(pack, '.letta/agents'), { recursive: true }); mkdirSync(agentsDir);
  const db = new Database(registryDb);
  db.exec('CREATE TABLE project_role_agents (project_identifier TEXT, role_name TEXT, agent_id TEXT)');
  for (const role of ['one', 'two']) {
    writeFileSync(join(pack, 'roles', `${role}.toml`), `[role]\nname = "${role}"\n`);
    writeFileSync(join(pack, '.letta/agents', `${role}.md`), `---\n${role}\n---\nOriginal sentence.\n`);
    db.prepare('INSERT INTO project_role_agents VALUES (?, ?, ?)').run('project', role, `agent-${role}`);
    writeFileSync(join(agentsDir, `${Buffer.from(`agent-${role}`).toString('base64')}.json`), JSON.stringify({ system: `---\n${role}\n---\nOriginal sentence.\n` }));
  }
  db.close();
  const options = { project: 'project', pack, agentsDir, registryDb };
  const run = () => { const lines: string[] = []; return { status: check(options, (line) => lines.push(line)), text: lines.join('\n') }; };
  return { options, run };
}
describe('role persona check', () => {
  it('uses the Bun SQLite driver for the CLI', () => {
    const { options } = fixture();
    const args = ['scripts/roles/check-role-agents.ts', '--project', options.project, '--pack', options.pack, '--agents-dir', options.agentsDir, '--registry-db', options.registryDb];
    const synced = spawnSync('bun', args, { encoding: 'utf8' });
    expect(synced.status, synced.stderr).toBe(0);
    const personaSentinel = 'PERSONA_SENTINEL_CLI_DO_NOT_LEAK';
    const storedSentinel = 'STORED_SENTINEL_CLI_DO_NOT_LEAK';
    writeFileSync(join(options.pack, '.letta/agents/one.md'), `---\none\n---\n${personaSentinel}\n`);
    writeFileSync(join(options.agentsDir, `${Buffer.from('agent-one').toString('base64')}.json`), JSON.stringify({ system: `---\none\n---\n${storedSentinel}\n` }));
    const drift = spawnSync('bun', args, { encoding: 'utf8' });
    expect(drift.status, drift.stderr).toBe(1);
    expect(drift.stdout).toContain('one agent-one: differs at line 4');
    expect(drift.stdout).not.toContain(personaSentinel);
    expect(drift.stdout).not.toContain(storedSentinel);
  });
  it('passes when all registered role personas match', () => { const { run } = fixture(); expect(run()).toMatchObject({ status: 0, text: expect.stringContaining('two agent-two: in sync') }); });
  it('reports role, id, and first differing line without persona contents', () => {
    const { options, run } = fixture();
    const personaSentinel = 'PERSONA_SENTINEL_DIRECT_DO_NOT_LEAK';
    const storedSentinel = 'STORED_SENTINEL_DIRECT_DO_NOT_LEAK';
    writeFileSync(join(options.pack, '.letta/agents/two.md'), `---\ntwo\n---\n${personaSentinel}\n`);
    writeFileSync(join(options.agentsDir, `${Buffer.from('agent-two').toString('base64')}.json`), JSON.stringify({ system: `---\ntwo\n---\n${storedSentinel}\n` }));
    const result = run();
    expect(result.status).toBe(1);
    expect(result.text).toContain('two agent-two: differs at line 4');
    expect(result.text).not.toContain(personaSentinel);
    expect(result.text).not.toContain(storedSentinel);
  });
  it('fails closed when a registration is missing', () => {
    const { options, run } = fixture(); const db = new Database(options.registryDb); db.prepare('DELETE FROM project_role_agents WHERE role_name = ?').run('one'); db.close();
    expect(run()).toMatchObject({ status: 2, text: expect.stringContaining('no agent for role one') });
  });
  it('fails closed when a store file cannot be read', () => {
    const { options, run } = fixture(); rmSync(join(options.agentsDir, `${Buffer.from('agent-one').toString('base64')}.json`));
    expect(run()).toMatchObject({ status: 2, text: expect.stringContaining('one: Error:') });
  });
  it('pushes the entire persona and rejects a mismatched read-back', async () => {
    const { options } = fixture();
    const update = vi.fn(async () => {});
    writeFileSync(join(options.agentsDir, `${Buffer.from('agent-one').toString('base64')}.json`), JSON.stringify({ system: 'stale' }));
    await expect(pushRoleAgent('one', options, update)).rejects.toThrow('read-back differs');
    expect(update).toHaveBeenCalledWith('agent-one', '---\none\n---\nOriginal sentence.\n');
  });
  it('fails closed when the registry is missing', () => { const { options, run } = fixture(); rmSync(options.registryDb); expect(run().status).toBe(2); });
});
