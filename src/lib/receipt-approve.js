/**
 * receipt-approve.js — recording that the task owner approved a check set.
 *
 * The guards stop accidental and casual self-approval by an agent. They are a
 * deterrent, not a security boundary: an agent runs as the same OS user.
 */

import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { computeRevision } from './receipt-revision.js';
import { looksSecret, visible } from './receipt-redact.js';
import {
  APPROVAL_SCHEMA, DEFAULT_TIMEOUT_SEC, SCHEMA_VERSION, UsageError,
  observeCheckSet, requireSpec, resolveInside, specPath, taskDir, writeJsonAtomic,
} from './receipt-store.js';

/** Exact names, from probe P1. Not a CLAUDE_* prefix: people set some of those
 *  themselves, and a prefix match would lock them out of their own terminal. */
const AGENT_ENV = [
  'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_PID', 'AI_AGENT',
  'CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CODEX_CI',
];
const AGENT_NAME = /^(claude|codex)(\.exe|\.js)?$/i;
const AGENT_PACKAGE = /@anthropic-ai\/claude-code|@openai\/codex/;

export function isAgentProcess({ comm, args }) {
  if (AGENT_NAME.test(path.basename(comm))) return true;
  const [program = '', script = ''] = args.split(' ');
  if (AGENT_NAME.test(path.basename(program))) return true;
  const viaRuntime = /^(node|bun)$/.test(path.basename(program));
  return viaRuntime && (AGENT_NAME.test(path.basename(script)) || AGENT_PACKAGE.test(script));
}

function psColumn(column) {
  const res = spawnSync('ps', ['-axww', '-o', 'pid=', '-o', `${column}=`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (res.error || res.status !== 0) return null;
  return new Map(res.stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    return match ? [[Number(match[1]), match[2].trim()]] : [];
  }));
}

/** true / false, or null when the process table cannot be read (Codex's sandbox forbids ps). */
export function hasAgentAncestor(startPid = process.ppid) {
  const [parents, comms, argLines] = [psColumn('ppid'), psColumn('comm'), psColumn('args')];
  if (!parents || !comms || !argLines || !parents.has(startPid)) return null;
  const seen = new Set();
  for (let pid = startPid; pid > 1 && !seen.has(pid); pid = Number(parents.get(pid) ?? 0)) {
    seen.add(pid);
    if (isAgentProcess({ comm: comms.get(pid) ?? '', args: argLines.get(pid) ?? '' })) return true;
  }
  return false;
}

export function observeGuard() {
  return {
    stdinTTY: process.stdin.isTTY === true,
    agentEnvMarkers: AGENT_ENV.filter((name) => process.env[name]),
    agentAncestor: hasAgentAncestor(),
  };
}

export function guardRefusals(guard) {
  const refusals = [];
  if (!guard.stdinTTY) refusals.push('stdin is not a terminal');
  if (guard.agentEnvMarkers.length) refusals.push(`agent environment markers are set: ${guard.agentEnvMarkers.join(', ')}`);
  if (guard.agentAncestor === true) refusals.push('an agent client started this shell');
  if (guard.agentAncestor === null) refusals.push('the parent processes could not be read, so an agent cannot be ruled out');
  return refusals;
}

function secretProblems(spec) {
  return spec.checks.flatMap((check) => {
    const texts = [...check.argv, ...Object.values(check.env ?? {})];
    return texts.some(looksSecret) ? [`check ${check.id} has a secret in its argv or env; use passEnv instead`] : [];
  });
}

/** Files a check names that nobody pinned: editing one would change the check. */
export function unpinnedWarnings(projectDir, spec) {
  const root = resolveInside(projectDir, '.');
  const pinned = new Set((spec.pins ?? []).map((p) => resolveInside(projectDir, p)));
  return spec.checks.flatMap((check) => check.argv.flatMap((arg) => {
    const file = path.isAbsolute(arg) ? null : resolveInside(projectDir, path.join(check.cwd ?? '.', arg));
    return file && file !== root && !pinned.has(file)
      ? [`check ${check.id} uses ${arg}, which is not pinned: an edit to it will not need a new approval`] : [];
  }));
}

/** Everything the owner is about to approve. The hashes are taken here, before
 *  the prompt, so a file that changes while they read is not approved. */
export function prepareApproval(projectDir, taskId) {
  const spec = requireSpec(projectDir, taskId);
  const checkSet = observeCheckSet(projectDir, spec);
  const problems = [
    ...secretProblems(spec),
    ...checkSet.pins.filter((p) => !p.sha256).map((p) => `pin ${p.path} is not a file inside the project`),
  ];
  if (problems.length) throw new UsageError(`Cannot approve ${taskId}:\n  - ${problems.join('\n  - ')}`);
  return { spec, checkSet, revision: computeRevision(projectDir), warnings: unpinnedWarnings(projectDir, spec) };
}

export function recordApproval(projectDir, taskId, prepared, guard) {
  const refusals = guardRefusals(guard);
  if (refusals.length) throw new Error(`Approval refused: ${refusals.join('; ')}.`);
  const approval = {
    schema: APPROVAL_SCHEMA,
    schemaVersion: SCHEMA_VERSION,
    taskId,
    specPath: specPath(taskId),
    ...prepared.checkSet,
    branch: prepared.spec.branch ?? null,
    approvedBy: os.userInfo().username,
    approvedAt: new Date().toISOString(),
    guard,
    revisionAtApproval: { head: prepared.revision.head, dirty: prepared.revision.dirty },
  };
  writeJsonAtomic(path.join(taskDir(projectDir, taskId), 'approval.json'), approval);
  return approval;
}

function describeCheck(check) {
  const lines = [
    `  ${visible(check.id)}  (${check.required === false ? 'optional' : 'required'}, timeout ${check.timeoutSec ?? DEFAULT_TIMEOUT_SEC} s)`,
    `    argv        ${visible(JSON.stringify(check.argv))}`,
    `    cwd         ${visible(check.cwd ?? '.')}`,
    `    output      ${check.outputTail ? `keeps the last ${check.outputTail} bytes, redacted best-effort` : 'hash and length only'}`,
  ];
  if (check.env) lines.push(`    env         ${visible(JSON.stringify(check.env))}`);
  if (check.passEnv) lines.push(`    inherits    ${check.passEnv.join(', ')}`);
  return lines;
}

export function describeApproval(taskId, { spec, checkSet, warnings }) {
  return [
    `Task ${taskId}${spec.title ? `: ${visible(spec.title)}` : ''}`,
    `Branch ${spec.branch ? visible(spec.branch) : '(none: verified only by hand)'}`,
    `Checks (${spec.checks.length}):`,
    ...spec.checks.flatMap(describeCheck),
    `Pinned files (${checkSet.pins.length}):`,
    ...checkSet.pins.map((p) => `  ${p.sha256.slice(0, 12)}…  ${visible(p.path)}`),
    ...warnings.map((w) => `WARNING: ${visible(w)}`),
  ].join('\n');
}
