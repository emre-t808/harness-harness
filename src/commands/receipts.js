/**
 * task approve / verify / receipt — task verification receipts.
 *
 *   harness-harness task approve <taskId>            the owner, in their own terminal
 *   harness-harness verify <taskId> [--session <client>--<id>]
 *   harness-harness receipt <taskId> [--json]
 *
 * Exit codes: 0 when a receipt was written or shown, whatever its status;
 * 1 when an approval is refused or declined; 2 for usage errors.
 */

import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { logEvent } from '../lib/event-log.js';
import { resolvePaths } from '../lib/paths.js';
import { KNOWN_CLIENTS, isSafeSessionId, resolveStorageKey } from '../lib/session-summary.js';
import { RevisionUnknownError } from '../lib/receipt-revision.js';
import { describeApproval, guardRefusals, observeGuard, prepareApproval, recordApproval } from '../lib/receipt-approve.js';
import { UsageError, assertTaskId, receiptFile, receiptsEnabled, taskDir } from '../lib/receipt-store.js';
import { visible } from '../lib/receipt-redact.js';
import { verifyTask } from '../lib/receipt-verify.js';
import { formatRun, formatView, viewTask } from '../lib/receipt-view.js';

const VALUE_FLAGS = ['--session', '--project', '--trigger', '--log-project'];

function parse(args, allowed) {
  const options = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    if (!args[i].startsWith('--')) positional.push(args[i]);
    else if (!allowed.includes(args[i])) throw new UsageError(`Unknown option ${args[i]}.`);
    else if (!VALUE_FLAGS.includes(args[i])) options[args[i].slice(2)] = true;
    else if (args[i + 1] === undefined) throw new UsageError(`${args[i]} needs a value.`);
    else options[args[i].slice(2)] = args[i += 1];
  }
  return { options, positional };
}

function sessionLinks(explicit) {
  if (explicit !== undefined) {
    const client = KNOWN_CLIENTS.find((c) => explicit.startsWith(`${c}--`));
    const id = client && explicit.slice(client.length + 2);
    if (!isSafeSessionId(id)) throw new UsageError('--session must look like claude--<id> or codex--<id>.');
    return [explicit];
  }
  const fromEnv = [['claude', process.env.CLAUDE_CODE_SESSION_ID], ['codex', process.env.CODEX_THREAD_ID]];
  return fromEnv.filter(([, id]) => isSafeSessionId(id)).map(([client, id]) => resolveStorageKey(client, id));
}

/** A detached run can outlive its worktree. Writing the log would bring the removed folder back. */
function logTo(projectDir, fields) {
  const { eventsLogFile } = resolvePaths(projectDir);
  if (fs.existsSync(path.join(projectDir, '.harness'))) logEvent(eventsLogFile, fields);
}

/** One line per linked session, under the raw id the shell hooks use, for `explain`. */
function logRun(projectDir, receipt, view) {
  const outputs = { taskId: receipt.taskId, status: view.effectiveStatus, runStatus: receipt.status, receiptId: receipt.receiptId };
  const links = receipt.run.sessionLinks.length ? receipt.run.sessionLinks : [null];
  for (const link of links) {
    const session = link ? { session_id: link.slice(link.indexOf('--') + 2) } : {};
    logTo(projectDir, { hook: 'Verify', handler: 'verify', phase: 'end', ...session, outputs });
  }
}

function harnessVersion() {
  return JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
}

/** The receipt is written by now, so a spec that a check deleted is a status, not an error. */
function viewAfterRun(projectDir, taskId) {
  try {
    return viewTask(projectDir, taskId);
  } catch {
    return { effectiveStatus: 'unverified', reasons: ['spec-unreadable'] };
  }
}

async function verify(projectDir, args) {
  const { options, positional: [taskId, ...extra] } = parse(args, VALUE_FLAGS);
  if (extra.length) throw new UsageError('verify takes one task id.');
  assertTaskId(taskId);
  const logProject = options['log-project'] ?? projectDir;
  const receipt = await verifyTask(projectDir, taskId, {
    trigger: options.trigger === 'stop' ? 'stop' : 'manual',
    sessionLinks: sessionLinks(options.session),
    harnessVersion: harnessVersion(),
  });
  if (!receipt) return console.log(`Task ${taskId}: this revision already has a receipt or a run in progress.`);
  const view = viewAfterRun(projectDir, taskId);
  logRun(logProject, receipt, view);
  console.log(formatRun(receipt, view));
  if (!fs.existsSync(projectDir)) return; // removed during the run; the receipt is in the clone's git folder
  const file = receiptFile(taskDir(projectDir, taskId), receipt.receiptId);
  console.log(`  Receipt written: ${path.relative(fs.realpathSync(projectDir), fs.realpathSync(file))}`);
}

function receipt(projectDir, args) {
  const { options, positional: [taskId, ...extra] } = parse(args, ['--json', '--project']);
  if (extra.length) throw new UsageError('receipt takes one task id.');
  const view = viewTask(projectDir, taskId);
  if (!options.json) return console.log(formatView(view));
  const { effectiveStatus, reasons, current, staleReasons, receipt: stored, unreadable } = view;
  return console.log(JSON.stringify({
    schema: 'harness-harness/receipt-view', schemaVersion: 1, taskId, effectiveStatus, reasons, current, staleReasons,
    receipt: stored, unreadable,
  }, null, 2));
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.on('close', () => resolve(''));
    rl.question(question, (answer) => { resolve(answer.trim()); rl.close(); });
  });
}

async function task(projectDir, args) {
  const { positional: [action, taskId, ...extra] } = parse(args, ['--project']);
  if (action !== 'approve' || extra.length) throw new UsageError('Usage: harness-harness task approve <taskId>');
  const prepared = prepareApproval(projectDir, taskId);
  const guard = observeGuard();
  const refusals = guardRefusals(guard);
  if (refusals.length) {
    throw new Error(`Approval refused: ${refusals.join('; ')}.\nThe task owner approves checks, in their own terminal.`);
  }
  console.log(describeApproval(taskId, prepared));
  if (await ask(`\nType the task id to approve exactly these checks: `) !== taskId) {
    throw new Error('Not approved: the task id did not match.');
  }
  const approval = recordApproval(projectDir, taskId, prepared, guard);
  console.log(`Approved ${taskId} (set ${approval.checkSetHash.slice(7, 13)}…).`);
}

const COMMANDS = { task, verify, receipt };

/** A run started by the Stop hook has no terminal, so its failure goes to the event log. */
function logHookFailure(hookProject, args, err) {
  logTo(hookProject, {
    hook: 'Verify', handler: 'verify', phase: 'error', step: args[0], error: err.message, fatal: false,
  });
}

export async function runReceiptCommand(command, projectDir, args) {
  // Set by the Stop hook: the project that enabled receipts. The worktree under
  // test may be on a branch whose config is older than that.
  const at = args.indexOf('--log-project');
  const hookProject = at >= 0 ? args[at + 1] : undefined;
  try {
    if (!receiptsEnabled(hookProject ?? projectDir)) {
      throw new UsageError('receipts are off (set receipts.enabled in .harness/config.json)');
    }
    await COMMANDS[command](projectDir, args);
  } catch (err) {
    const unknownRevision = err instanceof RevisionUnknownError;
    const message = err.message.split('\n').map(visible).join('\n');
    console.error(unknownRevision ? `revision-unknown: ${message}` : message);
    if (hookProject) logHookFailure(hookProject, args, err);
    process.exitCode = err instanceof UsageError || unknownRevision ? 2 : 1;
  }
}
