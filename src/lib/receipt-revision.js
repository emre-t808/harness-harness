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
/** Config that would let git overlook an edit. */
const STRICT = [
  'core.fsmonitor=false', 'core.untrackedCache=false', 'core.ignoreStat=false', 'core.fileMode=true',
  'core.trustctime=true', 'core.checkStat=default', 'core.symlinks=true',
].flatMap((setting) => ['-c', setting]);
const MAX_GITLINK_DEPTH = 2;
const READ_CHUNK = 1024 * 1024;

export class RevisionUnknownError extends Error {}

function gitEnv() {
  // An inherited GIT_DIR or GIT_INDEX_FILE would point us at another repository.
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
}

export function git(cwd, args) {
  const res = spawnSync('git', ['--no-optional-locks', ...STRICT, ...args], {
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
  try {
    return readContentId(absolute, depth);
  } catch (err) {
    if (err.code === 'ENOENT') return 'deleted'; // gone since git listed it
    if (err instanceof RevisionUnknownError) throw err;
    throw new RevisionUnknownError(`cannot read ${absolute}: ${err.code ?? err.message}`);
  }
}

function readContentId(absolute, depth) {
  const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
  if (!stat) return 'deleted';
  if (stat.isSymbolicLink()) return `link:${hashCanonical(fs.readlinkSync(absolute))}`;
  if (stat.isDirectory()) return nestedRevision(absolute, depth);
  if (!stat.isFile()) return 'special';
  return `${stat.mode & 0o100 ? 'exec' : 'file'}:${sha256File(absolute)}`;
}

function nestedRevision(dir, depth) {
  if (!fs.existsSync(path.join(dir, '.git'))) {
    // An unpopulated gitlink is an empty folder. Git reports nothing about files put there.
    if (fs.readdirSync(dir).length === 0) return 'empty';
    throw new RevisionUnknownError(`${dir} has files but is not a git checkout`);
  }
  if (depth >= MAX_GITLINK_DEPTH) {
    throw new RevisionUnknownError(`nested repository deeper than ${MAX_GITLINK_DEPTH} levels: ${dir}`);
  }
  return fingerprintTree(dir, [], depth + 1);
}

function changedPaths(root) {
  const out = git(root, [
    'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=none',
  ]);
  return out.split('\0').filter(Boolean).map((entry) => [entry.slice(3), entry.slice(0, 2)]);
}

/** Paths whose edits `git status` can miss: those marked assume-unchanged or
 *  skip-worktree, and nested repositories, which may hide their own. */
function unreportedPaths(root, reported, depth) {
  const known = new Set(reported.map(([p]) => p));
  return git(root, ['ls-files', '-v', '-s', '-z']).split('\0').flatMap((entry) => {
    const [, tag, mode, file] = /^(\S) (\d+) \S+ \d\t([\s\S]*)$/.exec(entry) ?? [];
    if (!tag || known.has(file)) return [];
    if (mode === '160000' && depth < MAX_GITLINK_DEPTH) return [[file, 'gitlink']];
    return /[a-zS]/.test(tag) ? [[file, 'hidden']] : [];
  });
}

function fingerprintTree(root, excluded, depth) {
  const head = git(root, ['rev-parse', '--verify', 'HEAD']).trim();
  const counts = ([p]) => !excluded.some((prefix) => p.startsWith(prefix));
  const describe = ([p, code]) => [p, code, contentId(path.join(root, p), depth)];
  const reported = changedPaths(root);
  const changed = reported.filter(counts).map(describe);
  const unreported = unreportedPaths(root, reported, depth).filter(counts).map(describe);
  const changes = [...changed, ...unreported].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  // A hidden file that is present may be edited, so the tree is not called clean.
  const dirty = changed.length > 0
    || unreported.some(([, code, id]) => (code === 'hidden' ? id !== 'deleted' : id.dirty === true));
  return { head, dirty, fingerprint: `sha256:${hashCanonical({ head, changes })}` };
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

function excludedPrefixes(projectDir) {
  const prefix = projectPrefix(projectDir);
  return BOOKKEEPING.map((p) => (prefix ? `${prefix}/${p}` : p));
}

export function computeRevision(projectDir) {
  return fingerprintTree(repoRoot(projectDir), excludedPrefixes(projectDir), 0);
}

/** The revision, or one with a null fingerprint, which matches no receipt. */
export function tryRevision(projectDir) {
  try {
    return computeRevision(projectDir);
  } catch (err) {
    if (!(err instanceof RevisionUnknownError)) throw err;
    return { head: null, dirty: null, fingerprint: null, error: err.message };
  }
}

/** Not the change time: `npm ci` re-applies modes, which moves it with no write. */
function statStamp(file) {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? [stat.ino, stat.size, stat.mode, stat.mtimeNs].join(' ') : 'absent';
}

function stampTree(root, excluded, depth) {
  const files = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0');
  return files.filter((p) => p && !excluded.some((prefix) => p.startsWith(prefix))).map((p) => {
    const absolute = path.join(root, p);
    const nested = depth < MAX_GITLINK_DEPTH && fs.existsSync(path.join(absolute, '.git'));
    if (nested) return `${p}\0${stampTree(absolute, [], depth + 1)}`;
    const isFolder = fs.statSync(absolute, { throwIfNoEntry: false })?.isDirectory();
    return `${p}\0${isFolder ? '' : statStamp(absolute)}`;
  }).join('\0');
}

/**
 * Whether any file was written, even if its content was put back afterwards: an
 * edit undone while a check runs leaves the fingerprint equal, but not the
 * modification times. `pins` are added because they may be gitignored. A path
 * renamed away and back, or created and removed again, leaves no trace here.
 */
export function writeStamp(projectDir, pins = []) {
  const pinned = pins.map((p) => statStamp(path.join(projectDir, p))).join('\0');
  return hashCanonical([stampTree(repoRoot(projectDir), excludedPrefixes(projectDir), 0), pinned]);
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
