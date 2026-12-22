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
import { branchWorktrees, computeRevision, projectPrefix } from './receipt-revision.js';
import { isSafeSessionId, resolveStorageKey } from './session-summary.js';
import { contextBlock, contextLine, viewTask } from './receipt-view.js';
import { loadApproval, receiptsEnabled, receiptsRoot } from './receipt-store.js';

const CLI = fileURLToPath(new URL('../../bin/harness.js', import.meta.url));

/** [{ branch, projectDir, taskIds }] for every branch that has approved tasks and a worktree. */
export function boundTasks(projectDir) {
  if (!receiptsEnabled(projectDir)) return [];
  const root = receiptsRoot(projectDir);
  if (!fs.existsSync(root)) return [];
  const byBranch = new Map();
  for (const taskId of fs.readdirSync(root).filter(isSafeSessionId).sort()) {
    const branch = loadApproval(path.join(root, taskId))?.branch;
    if (branch) byBranch.set(branch, [...(byBranch.get(branch) ?? []), taskId]);
  }
  if (byBranch.size === 0) return [];
  const prefix = projectPrefix(projectDir);
  return branchWorktrees(projectDir)
    .filter(({ branch }) => byBranch.has(branch))
    .map(({ branch, root: tree }) => ({ branch, projectDir: path.join(tree, prefix), taskIds: byBranch.get(branch) }));
}

/** Start one detached `verify` per bound task and return. The run decides for
 *  itself, under a lock, whether there is anything to do (D6). */
export function startBoundRuns(projectDir, { client, sessionId }) {
  const session = isSafeSessionId(sessionId) ? ['--session', resolveStorageKey(client, sessionId)] : [];
  const started = [];
  for (const bound of boundTasks(projectDir)) {
    for (const taskId of bound.taskIds) {
      const args = [CLI, 'verify', taskId, '--project', bound.projectDir, '--trigger', 'stop', '--log-project', projectDir, ...session];
      const child = spawn(process.execPath, args, { cwd: bound.projectDir, detached: true, stdio: 'ignore' });
      child.on('error', () => { /* no receipt appears, and the task stays unverified */ });
      child.unref();
      started.push(taskId);
    }
  }
  return started;
}

/** The <task-receipts> text for the next prompt, or '' when there is nothing to say. */
export function receiptContext(projectDir) {
  return boundTasks(projectDir).map(({ branch, projectDir: tree, taskIds }) => {
    const revision = computeRevision(tree);
    const lines = taskIds.map((taskId) => {
      try {
        return contextLine(viewTask(tree, taskId, revision));
      } catch (err) {
        const reason = err.message.startsWith('Unknown task') ? 'spec-missing' : 'spec-or-receipt-unreadable';
        return `${taskId}: UNVERIFIED (${reason})`;
      }
    });
    return `${contextBlock(branch, lines)}\n`;
  }).join('');
}
