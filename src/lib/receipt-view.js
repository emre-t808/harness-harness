/**
 * receipt-view.js — what the stored receipts say about the task now.
 * Read-only: it never runs a check and never rewrites a receipt.
 */

import { repoRoot, tryRevision } from './receipt-revision.js';
import { isSameTarget, preconditionReasons } from './receipt-verify.js';
import { visible } from './receipt-redact.js';
import {
  isInFlight, listReceipts, loadApproval, observeCheckSet, requireSpec, taskDir,
} from './receipt-store.js';

const STALE_TEXT = {
  revision: 'the worktree changed since it ran',
  'check-set': 'the task spec changed',
  pin: 'a pinned file changed',
  approval: 'the approval changed',
};

function staleReasons(receipt, { revision, observed, approval }) {
  const { checkSet } = receipt;
  const pinsNow = new Map(observed.pins.map((p) => [p.path, p.sha256]));
  const reasons = [];
  if (revision.fingerprint === null || receipt.revision.fingerprint !== revision.fingerprint) reasons.push('revision');
  if (checkSet.specHash !== observed.specHash) reasons.push('check-set');
  if ((checkSet.approval?.approvalHash ?? null) !== (approval?.approvalHash ?? null)) reasons.push('approval');
  if (checkSet.pins.some((p) => pinsNow.has(p.path) && pinsNow.get(p.path) !== p.sha256)) reasons.push('pin');
  return reasons;
}

const lastOf = (receipts, status) => receipts.filter((r) => r.status === status).at(-1);

/** PRD 6.5, in order. */
function decide(receipts, now) {
  const newest = receipts.at(-1);
  if (now.revision.fingerprint === null) return { effectiveStatus: 'unverified', reasons: ['revision-unknown'], receipt: newest ?? null };
  if (!newest) return { effectiveStatus: 'unverified', reasons: now.unapproved.length ? now.unapproved : ['no-receipt'], receipt: null };
  if (isInFlight(newest)) return { effectiveStatus: 'unverified', reasons: ['in-progress'], receipt: newest };
  const current = receipts.filter((r) => r.run.state === 'finished' && isSameTarget(r, now));
  const deciding = lastOf(current, 'failed') ?? lastOf(current, 'verified') ?? current.at(-1);
  if (deciding) return { effectiveStatus: deciding.status, reasons: deciding.reasons, receipt: deciding };
  if (newest.run.state === 'running') return { effectiveStatus: 'unverified', reasons: ['interrupted'], receipt: newest };
  return { effectiveStatus: 'unverified', reasons: ['stale'], receipt: newest };
}

export function viewTask(projectDir, taskId, revision = tryRevision(projectDir)) {
  const spec = requireSpec(projectDir, taskId);
  const dir = taskDir(projectDir, taskId);
  const [observed, approval] = [observeCheckSet(projectDir, spec), loadApproval(dir)];
  const now = { revision, observed, approval, unapproved: preconditionReasons(approval, observed) };
  const { receipts: stored, unreadable } = listReceipts(dir);
  // A run on another worktree's code says nothing yet about this one.
  const here = repoRoot(projectDir);
  const receipts = stored.filter((r) => r.run.state === 'finished' || r.run.worktree === here);
  const verdict = decide(receipts, now);
  if (verdict.effectiveStatus === 'verified' && unreadable.length) {
    // The unreadable one may be a failure on this very revision.
    Object.assign(verdict, { effectiveStatus: 'unverified', reasons: ['receipt-unreadable'] });
  }
  const stale = verdict.receipt ? staleReasons(verdict.receipt, now) : [];
  const current = verdict.receipt?.run.state === 'finished' && stale.length === 0;
  return { taskId, ...verdict, current, staleReasons: stale, unreadable, needsApproval: now.unapproved.length > 0 };
}

// --- Text ------------------------------------------------------------------

const seconds = (ms) => `${(ms / 1000).toFixed(2)} s`;
const short = (hash) => `${hash.replace('sha256:', '').slice(0, 6)}…`;

function revisionText({ head, dirty, fingerprint }) {
  if (!head) return 'an unknown revision';
  return `${head.slice(0, 7)}${dirty ? ' + uncommitted changes' : ''} (fingerprint ${short(fingerprint)})`;
}

export function checkLines(receipt) {
  return receipt.checks.map((c) => {
    const exit = c.exitCode === null ? (c.signal ?? c.error ?? '') : `exit ${c.exitCode}`;
    const time = c.durationMs === null ? '' : seconds(c.durationMs);
    const note = !c.required && c.status !== 'passed' ? '   WARNING: optional check did not pass' : '';
    return `    ${c.status.padEnd(12)} ${c.id}   ${c.required ? 'required' : 'optional'}   ${exit}   ${time}${note}`.trimEnd();
  });
}

function statusLine({ effectiveStatus, reasons, current }) {
  if (effectiveStatus !== 'unverified') return `${effectiveStatus.toUpperCase()}${current ? ' (current)' : ''}`;
  return `UNVERIFIED${reasons.length ? ` (${visible(reasons.join(', '))})` : ''}`;
}

function detailLines(receipt) {
  const { run, checkSet } = receipt;
  const took = run.finishedAt ? `, ${seconds(Date.parse(run.finishedAt) - Date.parse(run.startedAt))}` : '';
  const pins = `${checkSet.pins.length} pin${checkSet.pins.length === 1 ? '' : 's'}`;
  const approval = checkSet.approval
    ? `approved by ${checkSet.approval.approvedBy} ${checkSet.approval.approvedAt} (set ${short(checkSet.checkSetHash)}, ${pins})`
    : 'not approved';
  return [
    `  Receipt   ${receipt.receiptId}   ${run.startedAt}${took}`,
    `  Revision  ${revisionText(receipt.revision)}`,
    `  Checks    ${approval}`,
    ...checkLines(receipt),
    ...(run.sessionLinks.length ? [`  Session   ${run.sessionLinks.join(', ')}`] : []),
  ];
}

/** What the owner can do next. Running unapproved checks is refused, so `verify` cannot help there. */
function nextStep({ taskId, needsApproval, current }) {
  if (needsApproval) return [`  To approve these checks, in your own terminal: harness-harness task approve ${taskId}`];
  return current ? [] : [`  To check this revision: harness-harness verify ${taskId}`];
}

export function formatView(view) {
  const { taskId, receipt, reasons, staleReasons: stale, unreadable } = view;
  const lines = [`Task ${taskId}: ${statusLine(view)}`];
  if (receipt && reasons[0] === 'stale') {
    const why = stale.map((r) => STALE_TEXT[r]).join('; ');
    lines.push(`  Newest receipt ${receipt.receiptId} was ${receipt.status.toUpperCase()}, now stale: ${why}.`);
  } else if (receipt) lines.push(...detailLines(receipt));
  lines.push(...nextStep(view));
  if (unreadable.length) lines.push(`  WARNING: ${unreadable.length} receipt file(s) could not be read: ${unreadable.join(', ')}`);
  return lines.join('\n');
}

/** The result of a run, led by the task's status now: a pass does not clear an
 *  earlier failure on the same revision (D8), and the code may have moved on. */
export function formatRun(receipt, view) {
  const overruled = receipt.status === 'verified' && view.effectiveStatus !== 'verified';
  const { status, reasons } = overruled ? { status: view.effectiveStatus, reasons: view.reasons } : receipt;
  const verdict = status === 'unverified' ? `UNVERIFIED (${reasons.join(', ')})` : status.toUpperCase();
  const note = status === 'failed'
    ? '  This run passed, but an earlier run on this exact revision failed.'
    : '  This run passed, but it does not settle the task as it is now.';
  return [
    `Task ${receipt.taskId}: ${verdict} on ${revisionText(receipt.revision)}`,
    ...(overruled ? [note] : []),
    ...checkLines(receipt),
    ...(view.needsApproval ? nextStep(view) : []),
  ].join('\n');
}

// --- Agent context (D7) ----------------------------------------------------

const escapeTag = (text) => visible(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const shellWord = (arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);
const escapeText = (text) => visible(text).replace(/</g, '\\u003c');

/** One line for the agent: status, failing check ids and their approved argv. Never output. */
export function contextLine(view) {
  const { taskId, receipt, effectiveStatus, reasons } = view;
  if (reasons[0] === 'in-progress') return `${taskId}: UNVERIFIED (running since ${receipt.run.startedAt})`;
  if (reasons[0] === 'stale') return `${taskId}: UNVERIFIED (stale: ${view.staleReasons.join(', ')}; last result ${receipt.status})`;
  if (!receipt) return `${taskId}: UNVERIFIED (${escapeText(reasons.join(', '))})`;
  const { head, dirty, fingerprint } = receipt.revision;
  const revision = head ? `${head.slice(0, 7)}${dirty ? `+${short(fingerprint)}` : ''}` : 'unknown revision';
  if (effectiveStatus === 'verified') return `${taskId}: VERIFIED on ${revision} (current)`;
  // Without an approved argv the check id itself is unapproved text.
  const open = receipt.checks.filter((c) => c.required && c.status !== 'passed' && c.argv);
  const failing = open.map((c) => `${c.id} [${c.status}], reproduce: ${escapeText(c.argv.map(shellWord).join(' '))}`);
  const cause = effectiveStatus === 'failed' ? '' : ` (${escapeText(reasons.filter((r) => !r.includes(': ')).join(', ')) || 'incomplete'})`;
  return `${taskId}: ${effectiveStatus.toUpperCase()}${cause} on ${revision}${view.current ? ' (current)' : ''}.${failing.length ? ` ${failing.join('; ')}` : ''}`;
}

export function contextBlock(branch, lines) {
  return [`<task-receipts branch="${escapeTag(branch)}">`, ...lines, '</task-receipts>'].join('\n');
}
