/**
 * receipt-revision.js — the identity of the code under test.
 *
 * A revision is computed here, never supplied by a caller: HEAD plus a hash of
 * every non-ignored path that differs from it. Only read-only git commands run;
 * nothing writes to the index or the object store.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { hashCanonical } from './session-summary.js';

/** The harness's own bookkeeping, relative to the project. The Stop hooks write
 *  here on every turn, so counting it would make every receipt stale (D9). */
const BOOKKEEPING = ['.claude/traces/', '.harness/memory/', '.harness/sessions/', '.harness/local/'];
const MAX_GITLINK_DEPTH = 2;
const READ_CHUNK = 1024 * 1024;

export class RevisionUnknownError extends Error {}

function gitEnv() {
  // An inherited GIT_DIR or GIT_INDEX_FILE would point us at another repository.
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
}

export function git(cwd, args) {
  const res = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, env: gitEnv(), encoding: 'utf8', maxBuffer: 512 * 1024 * 1024,
  });
  if (res.error || res.status !== 0) {
    const cause = res.error?.message || res.stderr.trim().split('\n')[0];
    throw new RevisionUnknownError(`git ${args[0]} failed in ${cwd}: ${cause}`);
  }
  return res.stdout;
}

export function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(READ_CHUNK);
    for (let n = fs.readSync(fd, buf); n > 0; n = fs.readSync(fd, buf)) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** What is at this path now: file content and mode, link target, or nested repo. */
function contentId(absolute, depth) {
  const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
  if (!stat) return 'deleted';
  if (stat.isSymbolicLink()) return `link:${hashCanonical(fs.readlinkSync(absolute))}`;
  if (stat.isDirectory()) return nestedRevision(absolute, depth);
  if (!stat.isFile()) return 'special';
  return `${stat.mode & 0o100 ? 'exec' : 'file'}:${sha256File(absolute)}`;
}

function nestedRevision(dir, depth) {
  if (!fs.existsSync(path.join(dir, '.git'))) return 'directory';
  if (depth >= MAX_GITLINK_DEPTH) {
    throw new RevisionUnknownError(`nested repository deeper than ${MAX_GITLINK_DEPTH} levels: ${dir}`);
  }
  const { head, fingerprint } = fingerprintTree(dir, [], depth + 1);
  return { head, fingerprint };
}

function changedPaths(root) {
  const out = git(root, [
    'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=none',
  ]);
  return out.split('\0').filter(Boolean).map((entry) => [entry.slice(3), entry.slice(0, 2)]);
}

/** `git status` stays silent about paths marked assume-unchanged or
 *  skip-worktree, so an edit there would leave a receipt looking current. */
function hiddenPaths(root) {
  return git(root, ['ls-files', '-v', '-z']).split('\0')
    .filter((entry) => /^[a-zS] /.test(entry))
    .map((entry) => [entry.slice(2), 'hidden']);
}

function fingerprintTree(root, excluded, depth) {
  const head = git(root, ['rev-parse', '--verify', 'HEAD']).trim();
  const counts = ([p]) => !excluded.some((prefix) => p.startsWith(prefix));
  const describe = ([p, code]) => [p, code, contentId(path.join(root, p), depth)];
  const changed = changedPaths(root).filter(counts).map(describe);
  const hidden = hiddenPaths(root).filter(counts).map(describe);
  const changes = [...changed, ...hidden].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { head, dirty: changed.length > 0, fingerprint: `sha256:${hashCanonical({ head, changes })}` };
}

export function repoRoot(projectDir) {
  return fs.realpathSync(git(projectDir, ['rev-parse', '--show-toplevel']).replace(/\n$/, ''));
}

/** The project's path inside its repository ('' when it is the root). */
export function projectPrefix(projectDir) {
  return path.relative(repoRoot(projectDir), fs.realpathSync(projectDir));
}

/** The .git folder shared by a clone and all its worktrees. */
export function gitCommonDir(projectDir) {
  return path.resolve(projectDir, git(projectDir, ['rev-parse', '--git-common-dir']).replace(/\n$/, ''));
}

export function computeRevision(projectDir) {
  const prefix = projectPrefix(projectDir);
  const excluded = BOOKKEEPING.map((p) => (prefix ? `${prefix}/${p}` : p));
  return fingerprintTree(repoRoot(projectDir), excluded, 0);
}

/** Every worktree of the clone that has a branch checked out. Git allows a
 *  branch in one worktree at a time; a detached HEAD has none and is left out. */
export function branchWorktrees(projectDir) {
  const blocks = git(projectDir, ['worktree', 'list', '--porcelain']).split('\n\n');
  return blocks.flatMap((block) => {
    const root = /^worktree (.+)$/m.exec(block)?.[1];
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    return root && branch && fs.existsSync(root) ? [{ root, branch }] : [];
  });
}
