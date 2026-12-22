/**
 * receipt-verify.js — run the approved checks on the current revision and
 * write a receipt. Report-only: the caller's exit code never reflects the result.
 */

import fs from 'fs';
import { repoRoot, tryRevision, writeStamp } from './receipt-revision.js';
import { runCheck } from './receipt-check.js';
import { withFileLockAsync } from './file-lock.js';
import {
  DEFAULT_TIMEOUT_SEC, RECEIPT_SCHEMA, SCHEMA_VERSION, isInFlight, listReceipts, loadApproval,
  newReceiptId, observeCheckSet, receiptFile, requireSpec, specPath, supersedeFile, taskDir, writeJsonAtomic,
} from './receipt-store.js';

const SUPERSEDE_POLL_MS = 200;
const PREDECESSOR_WAIT_MS = 10_000;
/** Outcomes that say nothing lasting about a revision, so the trigger tries again. */
const RETRYABLE = ['interrupted', 'superseded', 'revision-changed'];

const isRequired = (check) => check.required !== false;

/** Why the checks on disk are not the approved ones; empty when they are. */
export function preconditionReasons(approval, observed) {
  if (!approval) return ['not-approved'];
  const reasons = approval.specHash === observed.specHash ? [] : ['check-set-changed'];
  const now = new Map(observed.pins.map((p) => [p.path, p.sha256]));
  for (const pin of approval.pins) {
    if (!now.has(pin.path)) continue; // the spec dropped it: check-set-changed already says so
    if (now.get(pin.path) === null) reasons.push(`pin-missing:${pin.path}`);
    else if (now.get(pin.path) !== pin.sha256) reasons.push(`pin-changed:${pin.path}`);
  }
  return reasons;
}

/** Until a check runs. The argv is shown only when the owner approved it. */
function pendingCheck(check, approved) {
  return {
    id: check.id, required: isRequired(check), argv: approved ? check.argv : null, status: 'not-run',
    exitCode: null, signal: null, timedOut: false, durationMs: null, stdout: null, stderr: null, outputTail: null,
  };
}

function newReceipt(task, options, reasons) {
  const { spec, observed, approval, revision } = task;
  const approvalSummary = approval && {
    approvedBy: approval.approvedBy, approvedAt: approval.approvedAt, approvalHash: approval.approvalHash,
  };
  return {
    schema: RECEIPT_SCHEMA,
    schemaVersion: SCHEMA_VERSION,
    receiptId: newReceiptId(),
    taskId: spec.taskId,
    status: 'unverified',
    reasons,
    checkSet: { specPath: specPath(spec.taskId), ...observed, approval: approvalSummary },
    revision: {
      vcs: 'git', ...revision, fingerprintAtEnd: null, excludes: 'gitignored files and harness bookkeeping',
    },
    run: {
      state: 'running',
      trigger: options.trigger ?? 'manual',
      worktree: task.worktree,
      pid: process.pid,
      maxSec: spec.checks.reduce((sum, c) => sum + (c.timeoutSec ?? DEFAULT_TIMEOUT_SEC), 0),
      startedAt: new Date().toISOString(),
      finishedAt: null,
      harnessVersion: options.harnessVersion ?? null,
      node: process.version,
      platform: process.platform,
      sessionLinks: options.sessionLinks ?? [],
    },
    checks: spec.checks.map((check) => pendingCheck(check, reasons.length === 0)),
  };
}

function readTask(projectDir, taskId) {
  const spec = requireSpec(projectDir, taskId);
  const dir = taskDir(projectDir, taskId);
  return {
    dir,
    spec,
    observed: observeCheckSet(projectDir, spec),
    approval: loadApproval(dir),
    revision: tryRevision(projectDir),
    worktree: repoRoot(projectDir),
  };
}

/** Same code, same checks, same approval. An unknown revision matches nothing. */
export function isSameTarget(receipt, { revision, observed, approval }) {
  return revision.fingerprint !== null
    && receipt.revision.fingerprint === revision.fingerprint
    && receipt.checkSet.checkSetHash === observed.checkSetHash
    && (receipt.checkSet.approval?.approvalHash ?? null) === (approval?.approvalHash ?? null);
}

/**
 * Decide and reserve in one step, under the task's lock, so two turns that end
 * together start one run. Returns null when the trigger has nothing to do.
 */
function reserveRun(projectDir, taskId, options) {
  const task = readTask(projectDir, taskId);
  const { receipts } = listReceipts(task.dir);
  const running = receipts.filter((r) => isInFlight(r));
  // The same task may be running on other code in another worktree: leave that run alone.
  const older = running.filter((r) => r.run.worktree === task.worktree);
  if (options.trigger === 'stop') {
    const settled = receipts.some((r) => r.run.state === 'finished' && isSameTarget(r, task)
      && !r.reasons.some((reason) => RETRYABLE.includes(reason)));
    if (settled || running.some((r) => isSameTarget(r, task))) return null;
    for (const r of older) fs.writeFileSync(supersedeFile(task.dir, r.receiptId), '');
  }
  const reasons = task.revision.fingerprint === null
    ? ['revision-unknown'] : preconditionReasons(task.approval, task.observed);
  const receipt = newReceipt(task, options, reasons);
  writeJsonAtomic(receiptFile(task.dir, receipt.receiptId), receipt);
  return { ...task, receipt, predecessors: options.trigger === 'stop' ? older : [] };
}

/** One stop request per run: a signal, or a supersede file left by a newer run. */
function listenForStop(file) {
  const stop = { reason: null, onStop: null };
  const request = (reason) => {
    if (stop.reason) return;
    stop.reason = reason;
    stop.onStop?.();
  };
  const onSignal = () => request('interrupted');
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const s of signals) process.on(s, onSignal);
  const poll = setInterval(() => { if (fs.existsSync(file)) request('superseded'); }, SUPERSEDE_POLL_MS);
  const dispose = () => {
    clearInterval(poll);
    for (const s of signals) process.off(s, onSignal);
    fs.rmSync(file, { force: true });
  };
  return { stop, dispose };
}

/** Two runs of one check set at once could disturb each other. */
async function waitForPredecessors(dir, predecessors, stop) {
  const ids = new Set(predecessors.map((r) => r.receiptId));
  const deadline = Date.now() + PREDECESSOR_WAIT_MS;
  const busy = () => listReceipts(dir).receipts.some((r) => ids.has(r.receiptId) && isInFlight(r));
  while (ids.size && !stop.reason && Date.now() < deadline && busy()) {
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
}

function tryStamp(projectDir, pins) {
  try { return writeStamp(projectDir, pins); } catch { return null; }
}

async function runChecks(projectDir, { spec, observed, receipt }, stop) {
  // Taken before the first fingerprint and after every later one, so a write in between shows.
  const stamp = tryStamp(projectDir, spec.pins);
  const unchanged = () => {
    receipt.revision.fingerprintAtEnd = tryRevision(projectDir).fingerprint;
    return receipt.revision.fingerprintAtEnd === receipt.revision.fingerprint
      && observeCheckSet(projectDir, spec).checkSetHash === observed.checkSetHash
      && stamp !== null && tryStamp(projectDir, spec.pins) === stamp;
  };
  if (!unchanged()) return 'revision-changed'; // edited while waiting for the previous run
  for (const [i, check] of spec.checks.entries()) {
    if (stop.reason) return stop.reason;
    Object.assign(receipt.checks[i], await runCheck(check, { projectDir, taskId: spec.taskId, stop }));
    if (!unchanged()) {
      if (['passed', 'failed'].includes(receipt.checks[i].status)) receipt.checks[i].status = 'inconclusive';
      return stop.reason ?? 'revision-changed'; // the edit that supersedes a run also changes the revision
    }
  }
  return null;
}

/** Status precedence (PRD 6.4): a demonstrated failure beats missing evidence. */
export function concludeReceipt(checks, endedBy) {
  const missing = checks.filter((c) => c.required && c.status !== 'passed');
  const reasons = [...(endedBy ? [endedBy] : []), ...missing.map((c) => `${c.id}: ${c.status}`)];
  if (missing.some((c) => c.status === 'failed')) return { status: 'failed', reasons };
  if (missing.length === 0 && endedBy !== 'revision-changed') return { status: 'verified', reasons: [] };
  return { status: 'unverified', reasons };
}

export async function verifyTask(projectDir, taskId, options = {}) {
  requireSpec(projectDir, taskId); // before anything is created for a mistyped id
  const dir = taskDir(projectDir, taskId);
  fs.mkdirSync(dir, { recursive: true });
  const reserved = await withFileLockAsync(`${dir}/reserve`, async () => reserveRun(projectDir, taskId, options));
  if (!reserved) return null;
  const { receipt } = reserved;
  if (receipt.reasons.length === 0) {
    const { stop, dispose } = listenForStop(supersedeFile(dir, receipt.receiptId));
    try {
      await waitForPredecessors(dir, reserved.predecessors, stop);
      const endedBy = stop.reason ?? await runChecks(projectDir, reserved, stop) ?? stop.reason;
      Object.assign(receipt, concludeReceipt(receipt.checks, endedBy));
    } finally {
      dispose();
    }
  }
  receipt.run.state = 'finished';
  receipt.run.finishedAt = new Date().toISOString();
  writeJsonAtomic(receiptFile(dir, receipt.receiptId), receipt);
  return receipt;
}
