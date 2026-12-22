/** Synthetic project for the receipt tests (PRD 7.1). No real calendar data. */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile, execFileSync, spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { prepareApproval, recordApproval } from './receipt-approve.js';
import { listReceipts, taskDir } from './receipt-store.js';

export const PACKAGE_DIR = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
export const CLI = path.join(PACKAGE_DIR, 'bin', 'harness.js');
export const OWNER_GUARD = { stdinTTY: true, agentEnvMarkers: [], agentAncestor: false };
export const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const accepted = (who) => ({ email: `${who}@example.test`, responseStatus: 'accepted' });
const EVENTS = [
  { id: 'weekly-sync_20261223', recurringEventId: 'weekly-sync', summary: 'Weekly product sync', start: '2026-12-23T10:00', status: 'cancelled', attendees: [accepted('owner'), accepted('guest-a')] },
  { id: 'weekly-sync_20261230', recurringEventId: 'weekly-sync', summary: 'Weekly product sync', start: '2026-12-30T10:00', status: 'confirmed', attendees: [accepted('owner'), accepted('guest-a')] },
  { id: 'vendor-review-1223', summary: 'Vendor review', start: '2026-12-23T14:00', status: 'confirmed', attendees: [accepted('owner'), accepted('guest-a'), { email: 'guest-b@example.test', responseStatus: 'declined' }] },
];

const KEEP = {
  correct: "e.status !== 'cancelled' && !e.attendees.some((a) => a.email === self && a.responseStatus === 'declined')",
  'keeps-cancelled': "!e.attendees.some((a) => a.email === self && a.responseStatus === 'declined')",
  'drops-series': "e.status !== 'cancelled' && !events.some((o) => o.status === 'cancelled' && o.recurringEventId && o.recurringEventId === e.recurringEventId)",
  'drops-on-any-decline': "e.status !== 'cancelled' && !e.attendees.some((a) => a.responseStatus === 'declined')",
};

export const briefSource = (variant) => `export function buildBrief(events, date, self) {
  return events.filter((e) => e.start.startsWith(date) && ${KEEP[variant]}).map((e) => e.summary);
}
`;

const CHECK_SOURCE = `import fs from 'fs';
import { buildBrief } from './brief.mjs';
const events = JSON.parse(fs.readFileSync('fixtures/events.json', 'utf8'));
const brief = (date) => buildBrief(events, date, 'owner@example.test');
const cases = {
  cancelled: () => !brief('2026-12-23').includes('Weekly product sync'),
  'next-week': () => brief('2026-12-30').includes('Weekly product sync'),
  'guest-decline': () => brief('2026-12-23').includes('Vendor review'),
};
process.exit(cases[process.argv[3]]() ? 0 : 1);
`;

const briefCheck = (id, name) => ({ id, argv: ['node', 'check-brief.mjs', '--case', name], timeoutSec: 60, required: true });
const PINS = ['check-brief.mjs', 'fixtures/events.json'];
export const SPECS = {
  'brief-cancellations': {
    schemaVersion: 1, taskId: 'brief-cancellations', title: 'Cancelled meetings leave the daily brief',
    checks: [briefCheck('cancelled-instance-removed', 'cancelled'), briefCheck('next-week-instance-kept', 'next-week')],
    pins: PINS,
  },
  'brief-declines': {
    schemaVersion: 1, taskId: 'brief-declines', checks: [briefCheck('guest-decline-kept', 'guest-decline')], pins: PINS,
  },
};

export const inline = (id, code, extra = {}) => ({ id, argv: ['node', '-e', code], timeoutSec: 60, ...extra });
export const specOf = (taskId, checks, extra = {}) => ({ schemaVersion: 1, taskId, checks, ...extra });

/** An environment without agent markers, so a test means the same in and out of an agent. */
export function cleanEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !/^(CLAUDE|CODEX|AI_AGENT|HH_|GIT_|NODE_TEST_CONTEXT|NODE_OPTIONS)/.test(k)));
  return { ...env, ...extra };
}

export class Project {
  constructor(dir) { this.dir = dir; }

  static create({ variant = 'correct', config = { receipts: { enabled: true } } } = {}) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hh-receipts-')));
    const project = new Project(path.join(root, 'project'));
    fs.mkdirSync(project.dir);
    project.git('init', '-q', '-b', 'main');
    project.write('.harness/config.json', JSON.stringify(config));
    project.write('fixtures/events.json', JSON.stringify(EVENTS, null, 2));
    project.write('brief.mjs', briefSource(variant));
    project.write('check-brief.mjs', CHECK_SOURCE);
    for (const spec of Object.values(SPECS)) project.writeSpec(spec);
    project.commit('fixture');
    return project;
  }

  /** A detached run may still be writing its last line, so the folder can refill while it is removed. */
  destroy() {
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.rmSync(path.dirname(this.dir), { recursive: true, force: true });
        return;
      } catch (err) {
        if (attempt === 20) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    }
  }

  git(...args) {
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
      { cwd: this.dir, encoding: 'utf8', env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  }

  commit(message) { this.git('add', '-A'); this.git('commit', '-q', '-m', message); }

  path(rel) { return path.join(this.dir, rel); }

  read(rel) { return fs.readFileSync(this.path(rel), 'utf8'); }

  write(rel, content) {
    fs.mkdirSync(path.dirname(this.path(rel)), { recursive: true });
    fs.writeFileSync(this.path(rel), content);
  }

  writeSpec(spec) { this.write(`.harness/tasks/${spec.taskId}.json`, JSON.stringify(spec, null, 2)); }

  /** Approve as the owner would, with the guard observations of a clean terminal. */
  approve(taskId) { return recordApproval(this.dir, taskId, prepareApproval(this.dir, taskId), OWNER_GUARD); }

  /** Write a spec, commit it and approve it. */
  addTask(spec) { this.writeSpec(spec); this.commit(`task ${spec.taskId}`); return this.approve(spec.taskId); }

  receiptsDir(taskId) { return taskDir(this.dir, taskId); }

  receipts(taskId) { return listReceipts(this.receiptsDir(taskId)).receipts; }

  cli(args, { env = {}, cwd = this.dir } = {}) {
    return new Promise((resolve) => {
      execFile(process.execPath, [CLI, ...args], { cwd, env: cleanEnv(env) }, (err, stdout, stderr) => {
        resolve({ code: err ? err.code : 0, stdout, stderr });
      });
    });
  }

  async verify(taskId, options) {
    const res = await this.cli(['verify', taskId], options);
    return { ...res, receipt: this.receipts(taskId).at(-1) };
  }

  async view(taskId) { return JSON.parse((await this.cli(['receipt', taskId, '--json'])).stdout); }

  startVerify(taskId) { return spawn(process.execPath, [CLI, 'verify', taskId], { cwd: this.dir, env: cleanEnv(), stdio: 'ignore' }); }

  installHook(template) {
    const source = fs.readFileSync(path.join(PACKAGE_DIR, 'templates', 'hooks', template), 'utf8');
    const file = path.join(this.dir, '.git', `hh-${template}`); // governed by the project's package.json, outside its revision
    fs.writeFileSync(file, source.replaceAll('{{HARNESS_PACKAGE_DIR}}', PACKAGE_DIR));
    return file;
  }

  /** Run a hook as Claude Code does: JSON on stdin, the project in the environment. */
  hook(template, input = {}, projectDir = this.dir) {
    const file = this.installHook(template);
    const startedAt = Date.now();
    return new Promise((resolve) => {
      const child = execFile(process.execPath, [file], { cwd: projectDir, env: cleanEnv({ CLAUDE_PROJECT_DIR: projectDir }) },
        (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr, ms: Date.now() - startedAt }));
      child.stdin.end(JSON.stringify({ session_id: 'sess-1', hook_event_name: 'x', ...input }));
    });
  }
}

export async function until(condition, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

export function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
