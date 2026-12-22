/**
 * receipt-view.js — what the stored receipts say about the task now.
 * Read-only: it never runs a check and never rewrites a receipt.
 */

import { computeRevision } from './receipt-revision.js';
import { isSameTarget } from './receipt-verify.js';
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
  if (receipt.revision.fingerprint !== revision.fingerprint) reasons.push('revision');
  if (checkSet.specHash !== observed.specHash) reasons.push('check-set');
  if ((checkSet.approval?.approvalHash ?? null) !== (approval?.approvalHash ?? null)) reasons.push('approval');
  if (checkSet.pins.some((p) => pinsNow.has(p.path) && pinsNow.get(p.path) !== p.sha256)) reasons.push('pin');
  return reasons;
}

const lastOf = (receipts, status) => receipts.filter((r) => r.status === status).at(-1);

/** PRD 6.5, in order. */
function decide(receipts, now) {
  const newest = receipts.at(-1);
  if (!newest) return { effectiveStatus: 'unverified', reasons: ['no-receipt'], receipt: null };
  if (isInFlight(newest)) return { effectiveStatus: 'unverified', reasons: ['in-progress'], receipt: newest };
  const current = receipts.filter((r) => r.run.state === 'finished' && isSameTarget(r, now));
  const deciding = lastOf(current, 'failed') ?? lastOf(current, 'verified') ?? current.at(-1);
  if (deciding) return { effectiveStatus: deciding.status, reasons: deciding.reasons, receipt: deciding };
  if (newest.run.state === 'running') return { effectiveStatus: 'unverified', reasons: ['interrupted'], receipt: newest };
  return { effectiveStatus: 'unverified', reasons: ['stale'], receipt: newest };
}

export function viewTask(projectDir, taskId, revision = computeRevision(projectDir)) {
  const spec = requireSpec(projectDir, taskId);
  const dir = taskDir(projectDir, taskId);
  const now = { revision, observed: observeCheckSet(projectDir, spec), approval: loadApproval(dir) };
  const { receipts, unreadable } = listReceipts(dir);
  const verdict = decide(receipts, now);
  const stale = verdict.receipt ? staleReasons(verdict.receipt, now) : [];
  const current = verdict.receipt?.run.state === 'finished' && stale.length === 0;
  return { taskId, ...verdict, current, staleReasons: stale, unreadable };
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
  return `UNVERIFIED${reasons.length ? ` (${reasons.join(', ')})` : ''}`;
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

export function formatView(view) {
  const { taskId, receipt, reasons, staleReasons: stale, unreadable } = view;
  const lines = [`Task ${taskId}: ${statusLine(view)}`];
  if (receipt && reasons[0] === 'stale') {
    const why = stale.map((r) => STALE_TEXT[r]).join('; ');
    lines.push(`  Newest receipt ${receipt.receiptId} was ${receipt.status.toUpperCase()}, now stale: ${why}.`);
  } else if (receipt) lines.push(...detailLines(receipt));
  if (!view.current) lines.push(`  To check this revision: harness-harness verify ${taskId}`);
  if (unreadable.length) lines.push(`  WARNING: ${unreadable.length} receipt file(s) could not be read: ${unreadable.join(', ')}`);
  return lines.join('\n');
}

export function formatRun(receipt) {
  const verdict = receipt.status === 'unverified' ? `UNVERIFIED (${receipt.reasons.join(', ')})` : receipt.status.toUpperCase();
  return [`Task ${receipt.taskId}: ${verdict} on ${revisionText(receipt.revision)}`, ...checkLines(receipt)].join('\n');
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
  if (!receipt) return `${taskId}: UNVERIFIED (${reasons.join(', ')})`;
  const { head, dirty, fingerprint } = receipt.revision;
  const revision = head ? `${head.slice(0, 7)}${dirty ? `+${short(fingerprint)}` : ''}` : 'unknown revision';
  if (effectiveStatus === 'verified') return `${taskId}: VERIFIED on ${revision} (current)`;
  const open = receipt.checks.filter((c) => c.required && c.status !== 'passed');
  const failing = open.map((c) => `${c.id} [${c.status}]${c.argv ? `, reproduce: ${escapeText(c.argv.map(shellWord).join(' '))}` : ''}`);
  const cause = effectiveStatus === 'failed' ? '' : ` (${escapeText(reasons.filter((r) => !r.includes(': ')).join(', ')) || 'incomplete'})`;
  return `${taskId}: ${effectiveStatus.toUpperCase()}${cause} on ${revision}${view.current ? ' (current)' : ''}. ${failing.join('; ')}`;
}

export function contextBlock(branch, lines) {
  return [`<task-receipts branch="${escapeTag(branch)}">`, ...lines, '</task-receipts>'].join('\n');
}
