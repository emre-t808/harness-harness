/**
 * receipt-hooks.js — what the two receipt hooks do.
 *
 * A task runs where its branch is checked out. Sessions often start in the main
 * checkout while the work is in a worktree, so every worktree of the clone is
 * matched, not only the one the hook runs in. The branch comes from the approval
 * record: editing or deleting the spec cannot detach a task from its branch.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { branchWorktrees, projectPrefix, tryRevision } from './receipt-revision.js';
import { isSafeSessionId, resolveStorageKey } from './session-summary.js';
import { contextBlock, contextLine, viewTask } from './receipt-view.js';
import { loadApproval, receiptsEnabled, receiptsRoot } from './receipt-store.js';

const CLI = fileURLToPath(new URL('../../bin/harness.js', import.meta.url));

/** Approved tasks per branch, and tasks whose approval exists but cannot be read. */
function approvedTasks(root) {
  const byBranch = new Map();
  const broken = [];
  const names = fs.existsSync(root) ? fs.readdirSync(root).filter(isSafeSessionId).sort() : [];
  for (const taskId of names) {
    const dir = path.join(root, taskId);
    const approval = loadApproval(dir);
    if (approval?.branch) byBranch.set(approval.branch, [...(byBranch.get(approval.branch) ?? []), taskId]);
    else if (!approval && fs.existsSync(path.join(dir, 'approval.json'))) broken.push(taskId);
  }
  return { byBranch, broken };
}

/** `bound`: one entry per branch that has approved tasks and a worktree. */
export function boundTasks(projectDir) {
  if (!receiptsEnabled(projectDir)) return { bound: [], broken: [] };
  const { byBranch, broken } = approvedTasks(receiptsRoot(projectDir));
  if (byBranch.size === 0) return { bound: [], broken };
  const prefix = projectPrefix(projectDir);
  const bound = branchWorktrees(projectDir)
    .filter(({ branch }) => byBranch.has(branch))
    .map(({ branch, root }) => ({ branch, projectDir: path.join(root, prefix), taskIds: byBranch.get(branch) }));
  return { bound, broken };
}

/** Start one detached `verify` per bound task and return. The run decides for
 *  itself, under a lock, whether there is anything to do (D6). */
export function startBoundRuns(projectDir, { client, sessionId }) {
  const session = isSafeSessionId(sessionId) ? ['--session', resolveStorageKey(client, sessionId)] : [];
  const started = [];
  for (const { projectDir: tree, taskIds } of boundTasks(projectDir).bound) {
    if (!fs.existsSync(tree)) continue; // spawn reports a missing cwd as a missing program
    for (const taskId of taskIds) {
      const args = [CLI, 'verify', taskId, '--project', tree, '--trigger', 'stop', '--log-project', projectDir, ...session];
      const child = spawn(process.execPath, args, { cwd: tree, detached: true, stdio: 'ignore' });
      child.on('error', () => { /* no receipt appears, and the task stays unverified */ });
      child.unref();
      started.push(taskId);
    }
  }
  return started;
}

function taskLine(tree, taskId, revision) {
  try {
    return contextLine(viewTask(tree, taskId, revision));
  } catch (err) {
    const missing = err.message.startsWith('Unknown task');
    return `${taskId}: UNVERIFIED (${missing ? 'spec-missing' : 'spec-unreadable'})`;
  }
}

function branchBlock({ branch, projectDir, taskIds }) {
  try {
    const revision = tryRevision(projectDir);
    return contextBlock(branch, taskIds.map((taskId) => taskLine(projectDir, taskId, revision)));
  } catch {
    return contextBlock(branch, taskIds.map((taskId) => `${taskId}: UNVERIFIED (worktree-unreadable)`));
  }
}

/** The <task-receipts> text for the next prompt, or '' when there is nothing to
 *  say. One broken task or worktree never hides the others. */
export function receiptContext(projectDir) {
  const { bound, broken } = boundTasks(projectDir);
  const blocks = bound.map(branchBlock);
  if (broken.length) blocks.push(contextBlock('unknown', broken.map((id) => `${id}: UNVERIFIED (approval-unreadable)`)));
  return blocks.map((block) => `${block}\n`).join('');
}
