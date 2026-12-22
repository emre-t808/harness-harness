#!/usr/bin/env node
/**
 * hh-verify-trigger.js — Stop hook: start verification of approved tasks.
 *
 * Starts a detached `verify` for every approved task whose branch is checked
 * out in a worktree of this clone, then returns. It never waits for a check,
 * never blocks the turn, prints nothing and always exits 0.
 *
 * It does not exit on stop_hook_active: a turn continued after another Stop
 * hook's bounce is verified too, and `verify` skips a revision already covered.
 *
 * Dynamic imports only: this file may land in a CommonJS project.
 */

(async () => {
  const fs = (await import('fs')).default;
  const path = (await import('path')).default;
  const { execFileSync } = await import('child_process');

  const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const HARNESS_PACKAGE_DIR = '{{HARNESS_PACKAGE_DIR}}';
  const EVENTS_LOG = path.join(PROJECT_DIR, '.harness', 'local', 'events.ndjson');

  function logEventLocal(fields) {
    try {
      const record = {
        ts: new Date().toISOString(),
        event_id: 'evt_' + Math.random().toString(16).slice(2, 18).padEnd(16, '0'),
        hook: 'Stop', handler: 'verify-trigger.js', ...fields,
      };
      fs.mkdirSync(path.dirname(EVENTS_LOG), { recursive: true });
      fs.appendFileSync(EVENTS_LOG, JSON.stringify(record) + '\n');
    } catch { /* event log failure must not crash the hook */ }
  }

  /** A package nested in the project as a gitlink is empty in a linked worktree;
   *  the main checkout of the clone has it. */
  function packageDir() {
    const rel = path.relative(PROJECT_DIR, HARNESS_PACKAGE_DIR);
    if (rel.startsWith('..') || fs.existsSync(path.join(HARNESS_PACKAGE_DIR, 'src'))) return HARNESS_PACKAGE_DIR;
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: PROJECT_DIR, encoding: 'utf8' }).trim();
    return path.join(path.dirname(path.resolve(PROJECT_DIR, common)), rel);
  }

  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
    const { startBoundRuns } = await import(path.join(packageDir(), 'src', 'lib', 'receipt-hooks.js'));
    const started = startBoundRuns(PROJECT_DIR, { client: 'claude', sessionId: input.session_id });
    if (started.length) logEventLocal({ phase: 'end', session_id: input.session_id, outputs: { started } });
  } catch (err) {
    logEventLocal({ phase: 'error', error: err.message, fatal: false });
  }
})().catch(() => {}).finally(() => process.exit(0));
