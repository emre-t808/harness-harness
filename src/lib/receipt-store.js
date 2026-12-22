/**
 * receipt-store.js — task specs, approvals and receipts on disk.
 *
 * The spec is in the checkout (.harness/tasks/<id>.json). The approval and the
 * receipts live in the clone's shared git directory, outside every checkout, so
 * an untrusted checkout cannot bring its own approval.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { hashCanonical, isSafeSessionId as isSafeId } from './session-summary.js';
import { gitCommonDir, sha256File } from './receipt-revision.js';

export const RECEIPT_SCHEMA = 'harness-harness/task-receipt';
export const APPROVAL_SCHEMA = 'harness-harness/task-approval';
export const SCHEMA_VERSION = 1;
export const DEFAULT_TIMEOUT_SEC = 120;
const MAX_TIMEOUT_SEC = 1800;
const MAX_OUTPUT_TAIL = 4096;
const SPEC_FIELDS = ['schemaVersion', 'taskId', 'title', 'checks', 'pins', 'branch'];
const CHECK_FIELDS = ['id', 'argv', 'cwd', 'timeoutSec', 'required', 'env', 'passEnv', 'outputTail'];
const RECEIPT_FILE = /^\d{8}T\d{6}Z-[0-9a-f]{8}\.json$/;

/** A mistake in how a command was called or a spec was written (exit 2). */
export class UsageError extends Error {}

export function receiptsEnabled(projectDir) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(projectDir, '.harness', 'config.json'), 'utf8'));
    return cfg?.receipts?.enabled === true;
  } catch {
    return false;
  }
}

// --- Task spec -------------------------------------------------------------

const isText = (v) => typeof v === 'string' && v.length > 0 && !v.includes('\0');
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isRelativeInside = (p) => isText(p) && !path.isAbsolute(p) && !path.normalize(p).split(path.sep).includes('..');
const isEnvName = (v) => typeof v === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v);

function checkProblems(check, index) {
  if (!isObject(check)) return [`checks[${index}] must be an object`];
  const at = `checks[${index}]`;
  const rules = [
    [Object.keys(check).every((k) => CHECK_FIELDS.includes(k)), `has an unknown field (allowed: ${CHECK_FIELDS.join(', ')})`],
    [isSafeId(check.id), 'needs a safe "id"'],
    [Array.isArray(check.argv) && check.argv.length > 0 && isText(check.argv[0])
      && check.argv.every((a) => typeof a === 'string' && !a.includes('\0')), '"argv" must be a non-empty array of strings'],
    [check.cwd === undefined || isRelativeInside(check.cwd), '"cwd" must be a relative path inside the project'],
    [check.timeoutSec === undefined || (Number.isInteger(check.timeoutSec) && check.timeoutSec >= 1
      && check.timeoutSec <= MAX_TIMEOUT_SEC), `"timeoutSec" must be a whole number from 1 to ${MAX_TIMEOUT_SEC}`],
    [check.required === undefined || typeof check.required === 'boolean', '"required" must be true or false'],
    [check.env === undefined || (isObject(check.env) && Object.entries(check.env)
      .every(([k, v]) => isEnvName(k) && typeof v === 'string' && !v.includes('\0'))), '"env" must map names to strings'],
    [check.passEnv === undefined || (Array.isArray(check.passEnv) && check.passEnv.every(isEnvName)), '"passEnv" must list variable names'],
    [check.outputTail === undefined || (Number.isInteger(check.outputTail) && check.outputTail >= 0
      && check.outputTail <= MAX_OUTPUT_TAIL), `"outputTail" must be 0 to ${MAX_OUTPUT_TAIL} bytes`],
  ];
  return rules.filter(([ok]) => !ok).map(([, problem]) => `${at} ${problem}`);
}

export function specProblems(spec, taskId) {
  if (!isObject(spec)) return ['the spec must be a JSON object'];
  const checks = Array.isArray(spec.checks) ? spec.checks : [];
  const pins = spec.pins ?? [];
  const rules = [
    [Object.keys(spec).every((k) => SPEC_FIELDS.includes(k)), `unknown field (allowed: ${SPEC_FIELDS.join(', ')})`],
    [spec.schemaVersion === SCHEMA_VERSION, `"schemaVersion" must be ${SCHEMA_VERSION}`],
    [spec.taskId === taskId, `"taskId" must equal the file name, ${taskId}`],
    [spec.title === undefined || typeof spec.title === 'string', '"title" must be a string'],
    [spec.branch === undefined || isText(spec.branch), '"branch" must be a branch name'],
    [checks.length > 0, '"checks" must be a non-empty array'],
    [checks.some((c) => isObject(c) && c.required !== false), 'at least one check must be required'],
    [new Set(checks.map((c) => c?.id)).size === checks.length, 'check ids must be unique'],
    [Array.isArray(pins) && pins.every(isRelativeInside) && new Set(pins).size === pins.length,
      '"pins" must list unique relative paths inside the project'],
  ];
  return [...rules.filter(([ok]) => !ok).map(([, problem]) => problem), ...checks.flatMap(checkProblems)];
}

export const specPath = (taskId) => path.posix.join('.harness', 'tasks', `${taskId}.json`);

export function assertTaskId(taskId) {
  if (!isSafeId(taskId)) throw new UsageError(`Invalid task id ${JSON.stringify(taskId ?? null)}.`);
}

/** The spec, null when the file is absent. Throws UsageError when malformed. */
export function loadSpec(projectDir, taskId) {
  assertTaskId(taskId);
  let raw;
  try {
    raw = fs.readFileSync(path.join(projectDir, specPath(taskId)), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let spec;
  try {
    spec = JSON.parse(raw);
  } catch (err) {
    throw new UsageError(`${specPath(taskId)} is not valid JSON: ${err.message}`);
  }
  const problems = specProblems(spec, taskId);
  if (problems.length) throw new UsageError(`${specPath(taskId)} is malformed:\n  - ${problems.join('\n  - ')}`);
  return spec;
}

export function requireSpec(projectDir, taskId) {
  const spec = loadSpec(projectDir, taskId);
  if (!spec) throw new UsageError(`Unknown task ${taskId}: ${specPath(taskId)} does not exist.`);
  return spec;
}

/** realpath of a project-relative path, or null when it is missing or leaves the project. */
export function resolveInside(projectDir, relative) {
  try {
    const root = fs.realpathSync(projectDir);
    const target = fs.realpathSync(path.join(root, relative));
    return target === root || target.startsWith(root + path.sep) ? target : null;
  } catch {
    return null;
  }
}

function hashPin(projectDir, pin) {
  const file = resolveInside(projectDir, pin);
  return file && fs.statSync(file).isFile() ? sha256File(file) : null;
}

/** The check set as it is on disk now. A missing pin has a null hash. */
export function observeCheckSet(projectDir, spec) {
  const specHash = `sha256:${hashCanonical(spec)}`;
  const pins = (spec.pins ?? []).map((p) => ({ path: p, sha256: hashPin(projectDir, p) }));
  return { specHash, pins, checkSetHash: `sha256:${hashCanonical({ specHash, pins })}` };
}

// --- Approvals and receipts ------------------------------------------------

export const receiptsRoot = (projectDir) => path.join(gitCommonDir(projectDir), 'harness-receipts');
export const taskDir = (projectDir, taskId) => path.join(receiptsRoot(projectDir), taskId);

export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function readRecord(file, schema) {
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (record?.schema !== schema) throw new Error(`unknown schema ${JSON.stringify(record?.schema)}`);
  if (!(record.schemaVersion <= SCHEMA_VERSION)) throw new Error(`unsupported schemaVersion ${record.schemaVersion}`);
  return record;
}

/** Null when there is none, and also when it cannot be read: no proof of approval is no approval. */
export function loadApproval(dir) {
  try {
    const approval = readRecord(path.join(dir, 'approval.json'), APPROVAL_SCHEMA);
    if (!Array.isArray(approval.pins) || typeof approval.specHash !== 'string') return null;
    return { ...approval, approvalHash: `sha256:${hashCanonical(approval)}` };
  } catch {
    return null;
  }
}

function readReceipt(file) {
  const receipt = readRecord(file, RECEIPT_SCHEMA);
  const complete = ['running', 'finished'].includes(receipt.run?.state)
    && Number.isFinite(Date.parse(receipt.run.startedAt)) && isObject(receipt.revision)
    && Array.isArray(receipt.checkSet?.pins) && Array.isArray(receipt.checks) && Array.isArray(receipt.reasons);
  if (!complete) throw new Error('incomplete receipt');
  return receipt;
}

/** Receipts oldest first, plus the names of files that could not be read. */
export function listReceipts(dir) {
  const receipts = [];
  const unreadable = [];
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => RECEIPT_FILE.test(n)) : [];
  for (const name of names) {
    try { receipts.push(readReceipt(path.join(dir, name))); } catch { unreadable.push(name); }
  }
  receipts.sort((a, b) => a.run.startedAt.localeCompare(b.run.startedAt) || a.receiptId.localeCompare(b.receiptId));
  return { receipts, unreadable };
}

export function newReceiptId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${stamp}-${crypto.randomBytes(4).toString('hex')}`;
}

export const receiptFile = (dir, receiptId) => path.join(dir, `${receiptId}.json`);
export const supersedeFile = (dir, receiptId) => path.join(dir, `${receiptId}.supersede`);

/** Is this run still going? A dead PID, or an age past its own time budget
 *  (which also covers a reused PID), means it was killed. */
export function isInFlight(receipt, now = Date.now()) {
  if (receipt.run.state !== 'running') return false;
  const budgetSec = receipt.run.maxSec + 60 + 10 * receipt.checks.length; // stopping and fingerprinting take time too
  if (now - Date.parse(receipt.run.startedAt) > budgetSec * 1000) return false;
  try {
    process.kill(receipt.run.pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}
