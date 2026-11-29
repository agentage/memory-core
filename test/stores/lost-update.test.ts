import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StoreEvent } from '../../src/contract/vault-store.js';
import { createBareGitStore, StoreError } from '../../src/index.js';
import { runGit } from './external-git.js';

const N = 8;
const repoDir = async () => join(await mkdtemp(join(tmpdir(), 'lost-update-')), 'vault.git');

// Two instances on one bare repo stand for two processes: each has its own mutex.
const twoStores = async () => {
  const repo = await repoDir();
  const a = createBareGitStore(repo);
  await a.write({ path: 'log.md', body: 'start' });
  return { repo, a, b: createBareGitStore(repo) };
};

const lines = (prefix: string) => Array.from({ length: N }, (_, i) => `${prefix}-${i}`);
const count = (text: string, line: string) => text.split('\n').filter((l) => l === line).length;

describe('bare-git-store: two processes on one note', () => {
  it('concurrent appends keep every line exactly once, one linear commit each', async () => {
    const { repo, a, b } = await twoStores();
    await Promise.all([
      ...lines('a').map((body) => a.edit({ path: 'log.md', mode: 'append', body })),
      ...lines('b').map((body) => b.edit({ path: 'log.md', mode: 'append', body })),
    ]);
    const body = (await createBareGitStore(repo).read('log.md'))!.body;
    for (const line of [...lines('a'), ...lines('b')]) expect(count(body, line)).toBe(1);
    const parents = (await runGit(repo, ['rev-list', '--parents', 'main'])).trim().split('\n');
    expect(parents).toHaveLength(1 + 2 * N);
    expect(parents.filter((row) => row.split(' ').length > 2)).toEqual([]);
  });

  it('concurrent writes to different notes all land', async () => {
    const { repo, a, b } = await twoStores();
    await Promise.all([
      ...lines('a').map((name) => a.write({ path: `${name}.md`, body: name })),
      ...lines('b').map((name) => b.write({ path: `${name}.md`, body: name })),
    ]);
    const fresh = createBareGitStore(repo);
    for (const name of [...lines('a'), ...lines('b')])
      expect((await fresh.read(`${name}.md`))?.body).toBe(name);
  });

  it('a str_replace whose old text another process removed fails as not found', async () => {
    const { repo, a, b } = await twoStores();
    const results = await Promise.allSettled(
      Array.from({ length: N }, (_, i) =>
        (i % 2 ? a : b).edit({
          path: 'log.md',
          mode: 'str_replace',
          old_str: 'start',
          new_str: `s${i}`,
        })
      )
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results.filter((x) => x.status === 'rejected'))
      expect(String((r as PromiseRejectedResult).reason)).toMatch(/did not appear verbatim/);
    expect((await createBareGitStore(repo).read('log.md'))!.body).toMatch(/^s\d$/);
  });

  it('a lost swap reports the other writer as an external change, then lands on it', async () => {
    const { repo } = await twoStores();
    const first = (await runGit(repo, ['rev-parse', 'main'])).trim();
    const other = (await createBareGitStore(repo).write({ path: 'other.md', body: 'o' })).rev;
    await runGit(repo, ['update-ref', 'refs/heads/main', first]);
    let moved = false;
    // The other process commits after this one read main and before it swaps.
    const racing = (args: string[]) => {
      if (args[0] !== 'update-ref' || moved) return;
      moved = true;
      execFileSync('git', ['update-ref', 'refs/heads/main', other], {
        env: { ...process.env, GIT_DIR: repo },
      });
    };
    const c = createBareGitStore(repo, { onSpawn: racing });
    const events: StoreEvent[] = [];
    c.subscribe((e) => void events.push(e));
    await c.read('log.md');
    const { rev } = await c.write({ path: 'mine.md', body: 'm' });
    expect(events.map((e) => [e.type, e.paths])).toEqual([
      ['external', ['other.md']],
      ['write', ['mine.md']],
    ]);
    expect((await runGit(repo, ['rev-parse', `${rev}^`])).trim()).toBe(other);
  });

  it('a branch lock that never frees ends as unavailable, with the git text as the cause', async () => {
    const { repo, a } = await twoStores();
    await writeFile(join(repo, 'refs', 'heads', 'main.lock'), '');
    const err = await a.write({ path: 'late.md', body: 'x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect(err).toMatchObject({ code: 'unavailable' });
    expect(String((err as Error).cause)).toContain('cannot lock ref');
  }, 10_000);
});
