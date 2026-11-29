// Plumbing commit with compare-and-swap: build the tree on the parent the change was
// computed from, commit-tree, advance refs/heads/main only if that parent still
// holds. The per-store mutex serializes same-process writers; across processes a
// lost swap re-runs the whole read-modify step on the new head (onFreshHead), so a
// concurrent writer never causes a lost update.

import { randomUUID } from 'node:crypto';
import { rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { StoreError } from '../../contract/errors.js';
import type { WriteAuthor } from '../../contract/types.js';
import type { GitRunner } from './git-run.js';

const ZERO_OID = '0'.repeat(40);
// A write gives up after this long or this many tries; a busy branch then answers unavailable.
export const CAS_BUDGET_MS = 2000;
export const CAS_MAX_TRIES = 20;
// Pause before try n: half to all of min(10 * 2^n, 200) ms, so two processes never stay in lockstep.
const CAS_BACKOFF_MS = 10;
const CAS_MAX_PAUSE_MS = 200;
// A live update-ref holds the ref-lock for ms; older means a crashed writer.
const STALE_LOCK_MS = 10_000;

interface TreeChange {
  path: string;
  blobSha?: string;
  remove?: boolean;
}

// Remove a ref-lock stranded by an update-ref killed mid-write - without this,
// every future write to the one vault fails `cannot lock ref` until an operator
// intervenes. Never yanks a lock a live writer is briefly holding.
const clearStaleLock = async (gitDir: string): Promise<void> => {
  const lock = join(gitDir, 'refs', 'heads', 'main.lock');
  try {
    if (Date.now() - (await stat(lock)).mtimeMs > STALE_LOCK_MS) await rm(lock, { force: true });
  } catch {
    // no lock or already gone
  }
};

const buildTree = async (
  git: GitRunner,
  parent: string | null,
  change: TreeChange
): Promise<string> => {
  const indexFile = join(tmpdir(), `store-idx-${randomUUID()}`);
  try {
    if (parent) await git.run(['read-tree', parent], { indexFile });
    if (change.remove) {
      // mode 0 removes the entry; `--force-remove` would need a work tree.
      await git.run(['update-index', '--index-info'], {
        indexFile,
        input: `0 ${ZERO_OID}\t${change.path}\n`,
      });
    } else {
      await git.run(
        ['update-index', '--add', '--cacheinfo', `100644,${change.blobSha},${change.path}`],
        { indexFile }
      );
    }
    return (await git.run(['write-tree'], { indexFile })).trim();
  } finally {
    await rm(indexFile, { force: true });
  }
};

// The parent moved (or its lock was held) between the read and the swap.
class LostSwap extends Error {}

// git update-ref: "is at X but expected Y" and "Unable to create main.lock" both carry this text.
const isLostSwap = (err: unknown): boolean =>
  err instanceof Error && err.message.includes('cannot lock ref');

const swapFailed = async (git: GitRunner, gitDir: string, commit: string, err: unknown) => {
  if (!isLostSwap(err))
    throw new StoreError('unavailable', 'git store unavailable: update-ref', { cause: err });
  // The swap landed though git reported a failure: success, never applied twice.
  if ((await git.readVersion()) === commit) return commit;
  await clearStaleLock(gitDir);
  throw new LostSwap('refs/heads/main moved', { cause: err });
};

// One commit on top of the parent the change was computed from.
export const commitOn = async (
  git: GitRunner,
  gitDir: string,
  parent: string | null,
  change: TreeChange,
  message: string,
  ts: string,
  author?: { name: string; email: string }
): Promise<string> => {
  const tree = await buildTree(git, parent, change);
  const args = ['commit-tree', tree, '-m', message, ...(parent ? ['-p', parent] : [])];
  const commit = (await git.run(args, { date: ts, author })).trim();
  try {
    await git.run(['update-ref', 'refs/heads/main', commit, parent ?? ZERO_OID]);
    return commit;
  } catch (err) {
    return swapFailed(git, gitDir, commit, err);
  }
};

const pause = (attempt: number) =>
  sleep(Math.min(CAS_BACKOFF_MS * 2 ** attempt, CAS_MAX_PAUSE_MS) * (0.5 + Math.random() / 2));

// Runs a read-modify-commit step on the current head; a lost swap re-runs it on the new one.
export const onFreshHead = async <T>(
  git: GitRunner,
  step: (parent: string | null) => Promise<T>,
  beforeRetry: () => Promise<unknown> = async () => undefined
): Promise<T> => {
  const until = Date.now() + CAS_BUDGET_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      return await step(await git.readVersion());
    } catch (err) {
      if (!(err instanceof LostSwap)) throw err;
      if (attempt >= CAS_MAX_TRIES || Date.now() >= until)
        throw new StoreError('unavailable', 'git store busy: update-ref', { cause: err.cause });
      await pause(attempt);
      await beforeRetry();
    }
  }
};

// The client address is this store's ONE attribution encoding, and both directions
// live here so history can be read back as the write that made it.
const CLIENT_EMAIL_SUFFIX = '@clients.agentage.io';

// The git author identity for an attributed write: stable email-safe address
// from the authenticated client id (what the dashboard groups by).
export const gitAuthorOf = (author?: WriteAuthor): { name: string; email: string } | undefined =>
  author
    ? {
        name: author.name,
        email: `${author.id.replace(/[^a-zA-Z0-9._-]/g, '-')}${CLIENT_EMAIL_SUFFIX}`,
      }
    : undefined;

// The inverse. Anything else authored the commit - the system identity on an
// unattributed write, or a human's own identity on a pushed one - so it belongs to
// no client and reads back as undefined.
export const clientAuthorOf = (name: string, email: string): WriteAuthor | undefined =>
  email.endsWith(CLIENT_EMAIL_SUFFIX)
    ? { id: email.slice(0, -CLIENT_EMAIL_SUFFIX.length), name }
    : undefined;
