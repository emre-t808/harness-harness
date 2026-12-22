/** receipt-check.js — run one approved check in its own process group. */

import crypto from 'crypto';
import fs from 'fs';
import { spawn } from 'child_process';
import { redact } from './receipt-redact.js';
import { DEFAULT_TIMEOUT_SEC, resolveInside } from './receipt-store.js';

const INHERITED_ENV = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR'];
const KILL_GRACE_MS = 5000;
const DRAIN_MS = 1000;
/** Extra bytes kept ahead of the tail, so a secret cut by the edge is still recognised. */
const REDACTION_MARGIN = 16 * 1024;

function pickEnv(names) {
  return Object.fromEntries(names.filter((n) => process.env[n] !== undefined).map((n) => [n, process.env[n]]));
}

function killGroup(pid, signal) {
  try { process.kill(-pid, signal); } catch { /* the group is already gone */ }
}

function meter() {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  return {
    add(chunk) { hash.update(chunk); bytes += chunk.length; },
    result: () => ({ sha256: hash.digest('hex'), bytes }),
  };
}

function captureOutput(child, check) {
  const streams = { stdout: meter(), stderr: meter() };
  const limit = check.outputTail ? check.outputTail + REDACTION_MARGIN : 0;
  let kept = Buffer.alloc(0);
  let total = 0;
  for (const name of ['stdout', 'stderr']) {
    child[name].on('data', (chunk) => {
      streams[name].add(chunk);
      total += chunk.length;
      if (limit) kept = Buffer.concat([kept, chunk]).subarray(-limit);
    });
  }
  const tail = () => {
    if (!limit) return null;
    const clean = redact(kept.toString('utf8'), Object.values(pickEnv(check.passEnv ?? [])), { cutStart: total > limit });
    return { text: Buffer.from(clean).subarray(-check.outputTail).toString('utf8'), redaction: 'best-effort' };
  };
  return () => ({ stdout: streams.stdout.result(), stderr: streams.stderr.result(), outputTail: tail() });
}

/** Resolves once the leader has exited, the rest of its group is dead and the pipes are drained. */
function waitForExit(child) {
  return new Promise((resolve) => {
    let ended = null;
    child.on('error', (err) => resolve({ spawnError: err.code ?? err.message }));
    child.on('exit', (exitCode, signal) => {
      ended = { exitCode, signal };
      killGroup(child.pid, 'SIGKILL');
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, DRAIN_MS).unref();
    });
    child.on('close', () => { if (ended) resolve(ended); });
  });
}

function statusOf(outcome, timedOut, stopReason) {
  if (outcome.spawnError) return 'error';
  if (timedOut) return 'timed-out';
  if (stopReason) return stopReason;
  if (outcome.signal) return 'inconclusive';
  return outcome.exitCode === 0 ? 'passed' : 'failed';
}

/**
 * @param {object} check approved check from the spec
 * @param {{projectDir: string, taskId: string, stop: {reason: string|null, onStop: Function|null}}} ctx
 */
export async function runCheck(check, { projectDir, taskId, stop }) {
  const startedAt = Date.now();
  const cwd = resolveInside(projectDir, check.cwd ?? '.');
  if (!cwd) return { status: 'error', error: 'cwd is missing or outside the project', durationMs: 0 };
  if (!fs.statSync(cwd).isDirectory()) return { status: 'error', error: 'cwd is not a folder', durationMs: 0 };
  const env = { ...pickEnv([...INHERITED_ENV, ...(check.passEnv ?? [])]), ...check.env, HH_VERIFY_TASK_ID: taskId };
  let child;
  try {
    child = spawn(check.argv[0], check.argv.slice(1), {
      cwd, env, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) { // some failures to start are thrown, not emitted (ENOTDIR, E2BIG)
    return { status: 'error', error: err.code ?? err.message, durationMs: Date.now() - startedAt };
  }
  const output = captureOutput(child, check);

  let timedOut = false;
  let stopped = null;
  let killTimer;
  const end = () => {
    if (!child.pid || killTimer) return;
    killGroup(child.pid, 'SIGTERM');
    killTimer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), KILL_GRACE_MS);
  };
  const timeout = setTimeout(() => { timedOut = true; end(); }, (check.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000);
  stop.onStop = () => { if (!timedOut) stopped = stop.reason; end(); };

  const outcome = await waitForExit(child);
  clearTimeout(timeout);
  clearTimeout(killTimer);
  stop.onStop = null;
  return {
    status: statusOf(outcome, timedOut, stopped),
    exitCode: outcome.exitCode ?? null,
    signal: outcome.signal ?? null,
    timedOut,
    durationMs: Date.now() - startedAt,
    ...(outcome.spawnError ? { error: outcome.spawnError } : {}),
    ...output(),
  };
}
