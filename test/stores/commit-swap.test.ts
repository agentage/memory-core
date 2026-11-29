import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { StoreError } from '../../src/index.js';
import { commitOn } from '../../src/stores/bare-git/commit.js';
import { createGitRunner, type GitRunner } from '../../src/stores/bare-git/git-run.js';
import { runGit } from './external-git.js';

const seeded = async () => {
  const repo = join(await mkdtemp(join(tmpdir(), 'commit-swap-')), 'vault.git');
  const git = createGitRunner(repo);
  await git.ensureRepo();
  const blob = (await git.run(['hash-object', '-w', '--stdin'], { input: 'x' })).trim();
  const parent = await commitOn(git, repo, null, { path: 'a.md', blobSha: blob }, 'seed', '');
  return { repo, git, blob, parent };
};

// update-ref runs for real (or not at all), then answers with the given failure.
const failingSwap = (git: GitRunner, message: string, runIt: boolean): GitRunner => ({
  ...git,
  run: async (args, opts) => {
    if (args[0] !== 'update-ref') return git.run(args, opts);
    if (runIt) await git.run(args, opts);
    throw new Error(`Command failed: git update-ref\n${message}`);
  },
});

describe('commitOn: a failed swap', () => {
  it('that landed anyway answers its commit and is never applied twice', async () => {
    const { repo, git, blob, parent } = await seeded();
    const lying = failingSwap(git, "fatal: cannot lock ref 'refs/heads/main'", true);
    const rev = await commitOn(lying, repo, parent, { path: 'b.md', blobSha: blob }, 'b', '');
    expect(await git.readVersion()).toBe(rev);
    expect((await runGit(repo, ['rev-list', '--count', 'main'])).trim()).toBe('2');
  });

  it('that is not a lost swap passes through at once as unavailable, with its cause', async () => {
    const { repo, git, blob, parent } = await seeded();
    const full = failingSwap(git, 'fatal: No space left on device', false);
    const err = await commitOn(full, repo, parent, { path: 'b.md', blobSha: blob }, 'b', '').catch(
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(StoreError);
    expect(err).toMatchObject({ code: 'unavailable' });
    expect(String((err as Error).cause)).toContain('No space left on device');
    expect(await git.readVersion()).toBe(parent);
  });
});
