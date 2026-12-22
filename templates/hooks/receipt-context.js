#!/usr/bin/env node
/**
 * hh-receipt-context.js — UserPromptSubmit hook: show the agent receipt status.
 *
 * Prints one <task-receipts> block per branch that has approved tasks: status,
 * failing check ids and their approved argv. Never check output, and no
 * instruction. Prints nothing when receipts are off or no task is bound.
 *
 * It is separate from hh-assembler.js because a project with an assembler
 * delegate gets the delegate's stdout as-is.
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
        hook: 'UserPromptSubmit', handler: 'receipt-context.js', ...fields,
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
    const { receiptContext } = await import(path.join(packageDir(), 'src', 'lib', 'receipt-hooks.js'));
    fs.writeSync(1, receiptContext(PROJECT_DIR));
  } catch (err) {
    logEventLocal({ phase: 'error', error: err.message, fatal: false });
  }
})().catch(() => {}).finally(() => process.exit(0));
