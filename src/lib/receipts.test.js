/**
 * Task verification receipts: the acceptance matrix A1–A18 (PRD 7.2), and the
 * properties that keep a receipt from ever claiming more than was checked.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { CLI, OWNER_GUARD, Project, SPECS, briefSource, cleanEnv, inline, isAlive, sleep, specOf, until } from './receipts.fixture.js';
import { guardRefusals, isAgentProcess, prepareApproval, recordApproval, describeApproval } from './receipt-approve.js';
import { computeRevision } from './receipt-revision.js';
import { looksSecret, redact, visible } from './receipt-redact.js';
import { listReceipts, specProblems, writeJsonAtomic } from './receipt-store.js';
import { concludeReceipt } from './receipt-verify.js';
import { runDailyCheckIfDue } from './daily-check.js';
import { createEvidenceStore, saveEvidenceState } from './evidence-state.js';
import { resolvePaths } from './paths.js';
import { buildSessionSummary } from './session-summary.js';

const TASK = 'brief-cancellations';
const statuses = (receipt) => receipt.checks.map((c) => c.status);

/** Each case gets its own project, so the cases can run side by side. */
function scenario(name, options, body) {
  it(name, async (t) => {
    const project = Project.create(options);
    try { await body(project, t); } finally { project.destroy(); }
  });
}

describe('acceptance: pass and fail', { concurrency: 4 }, () => {
  scenario('A1 verifies a correct, clean tree', {}, async (p) => {
    p.approve(TASK);
    const { code, receipt } = await p.verify(TASK);
    assert.equal(code, 0);
    assert.equal(receipt.status, 'verified');
    assert.deepEqual(statuses(receipt), ['passed', 'passed']);
    assert.equal(receipt.revision.dirty, false);
    const view = await p.view(TASK);
    assert.deepEqual([view.effectiveStatus, view.current], ['verified', true]);
  });

  scenario('A2 verifies a dirty tree under its own fingerprint', { variant: 'keeps-cancelled' }, async (p) => {
    p.approve(TASK);
    const clean = computeRevision(p.dir);
    p.write('brief.mjs', briefSource('correct'));
    const { receipt } = await p.verify(TASK);
    assert.equal(receipt.status, 'verified');
    assert.equal(receipt.revision.dirty, true);
    assert.equal(receipt.revision.head, clean.head);
    assert.notEqual(receipt.revision.fingerprint, clean.fingerprint);
  });

  scenario('A3 reports a real failure, with exit code 0', { variant: 'keeps-cancelled' }, async (p) => {
    p.approve(TASK);
    const { code, receipt, stdout } = await p.verify(TASK);
    assert.equal(code, 0, 'report-only: a failed task is not a failed command');
    assert.equal(receipt.status, 'failed');
    assert.deepEqual(statuses(receipt), ['failed', 'passed']);
    assert.equal(receipt.checks[0].exitCode, 1);
    assert.match(stdout, /FAILED/);
  });

  scenario('A4 reports a failure in the other direction', { variant: 'drops-series' }, async (p) => {
    p.approve(TASK);
    const { receipt } = await p.verify(TASK);
    assert.equal(receipt.status, 'failed');
    assert.deepEqual(statuses(receipt), ['passed', 'failed']);
  });

  scenario('A10 a demonstrated failure beats a timeout', { variant: 'keeps-cancelled' }, async (p) => {
    p.addTask(specOf('slow', [SPECS[TASK].checks[0], inline('hangs', 'setTimeout(() => {}, 30000)', { timeoutSec: 1 })], { pins: SPECS[TASK].pins }));
    const { receipt } = await p.verify('slow');
    assert.equal(receipt.status, 'failed');
    assert.deepEqual(statuses(receipt), ['failed', 'timed-out']);
  });

  scenario('a flaky check stays failed on the same revision (D8)', {}, async (p) => {
    const outside = path.join(path.dirname(p.dir), 'ran-once');
    p.addTask(specOf('flaky', [inline('flaky', `const fs = require('fs'); const f = ${JSON.stringify(outside)}; if (!fs.existsSync(f)) { fs.writeFileSync(f, ''); process.exit(1); }`)]));
    assert.equal((await p.verify('flaky')).receipt.status, 'failed');
    assert.equal((await p.verify('flaky')).receipt.status, 'verified');
    assert.equal((await p.view('flaky')).effectiveStatus, 'failed');
    p.write('unrelated.txt', 'new revision');
    await p.verify('flaky');
    assert.equal((await p.view('flaky')).effectiveStatus, 'verified');
  });

  scenario('an optional check warns but does not decide', {}, async (p) => {
    p.addTask(specOf('opt', [inline('must', ''), inline('nice', 'process.exit(1)', { required: false })]));
    const { receipt, stdout } = await p.verify('opt');
    assert.equal(receipt.status, 'verified');
    assert.match(stdout, /WARNING: optional check/);
  });

  scenario('a check that cannot start is an error, not a failure', {}, async (p) => {
    p.addTask(specOf('missing', [{ id: 'gone', argv: ['no-such-program-7431'] }]));
    const { receipt } = await p.verify('missing');
    assert.equal(receipt.status, 'unverified');
    assert.equal(receipt.checks[0].status, 'error');
  });
});

describe('acceptance: no evidence, interruption and staleness', { concurrency: 4 }, () => {
  scenario('A5 text that claims success is never read', {}, async (p) => {
    p.approve(TASK);
    p.write('.claude/traces/2026-12-22/claude--s.jsonl', '{"tool":"Bash","outcome":"pass","response_snippet":"all checks pass"}\n');
    p.write('.claude/traces/2026-12-22/claude--s-summary.md', 'Final message: all checks pass');
    const log = path.join(path.dirname(p.dir), 'opened.log');
    const spy = path.join(path.dirname(p.dir), 'spy.mjs');
    fs.writeFileSync(spy, `import fs from 'fs'; import { syncBuiltinESMExports } from 'module';
const append = fs.appendFileSync.bind(fs);
for (const name of ['openSync', 'readFileSync', 'readdirSync', 'createReadStream', 'open', 'readFile']) {
  const real = fs[name];
  fs[name] = (file, ...rest) => { append(${JSON.stringify(log)}, String(file) + '\\n'); return real(file, ...rest); };
}
syncBuiltinESMExports();`);
    const env = { NODE_OPTIONS: `--import=${spy}` };
    const viewed = await p.cli(['receipt', TASK, '--json'], { env });
    assert.deepEqual(JSON.parse(viewed.stdout).reasons, ['no-receipt']);
    assert.equal(JSON.parse(viewed.stdout).effectiveStatus, 'unverified');
    await p.cli(['verify', TASK], { env });
    const opened = fs.readFileSync(log, 'utf8');
    assert.match(opened, /brief-cancellations\.json/, 'the spy saw the spec being read');
    assert.doesNotMatch(opened, /\.claude\/traces/);
  });

  scenario('A6 SIGTERM leaves an interrupted receipt and no child', {}, async (p) => {
    const pidFile = path.join(path.dirname(p.dir), 'pid');
    p.addTask(specOf('long', [
      inline('sleeps', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000)`),
      inline('after', ''),
    ]));
    const verifier = p.startVerify('long');
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'), 'the check to start');
    verifier.kill('SIGTERM');
    await until(() => p.receipts('long')[0].run.state === 'finished', 'the receipt');
    const [receipt] = p.receipts('long');
    assert.equal(receipt.status, 'unverified');
    assert.ok(receipt.reasons.includes('interrupted'));
    assert.deepEqual(statuses(receipt), ['interrupted', 'not-run']);
    assert.equal(isAlive(Number(fs.readFileSync(pidFile, 'utf8'))), false);
  });

  scenario('A7 SIGKILL leaves a running record that reads as interrupted', {}, async (p) => {
    const pidFile = path.join(path.dirname(p.dir), 'pid');
    p.addTask(specOf('long', [inline('sleeps', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000)`)]));
    const verifier = p.startVerify('long');
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'), 'the check to start');
    assert.deepEqual((await p.view('long')).reasons, ['in-progress']);
    const gone = new Promise((resolve) => { verifier.on('exit', resolve); });
    verifier.kill('SIGKILL');
    await gone;
    process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
    assert.equal(p.receipts('long')[0].run.state, 'running');
    const view = await p.view('long');
    assert.deepEqual([view.effectiveStatus, view.reasons, view.current], ['unverified', ['interrupted'], false]);
  });

  scenario('A8 any edit makes a receipt stale without rewriting it', {}, async (p) => {
    p.approve(TASK);
    const { receipt } = await p.verify(TASK);
    const file = path.join(p.receiptsDir(TASK), `${receipt.receiptId}.json`);
    const before = fs.readFileSync(file, 'utf8');
    p.write('brief.mjs', `${briefSource('correct')}// edited\n`);
    const view = await p.view(TASK);
    assert.deepEqual([view.effectiveStatus, view.reasons, view.staleReasons], ['unverified', ['stale'], ['revision']]);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    const { stdout } = await p.cli(['receipt', TASK]);
    assert.match(stdout, /was VERIFIED, now stale: the worktree changed/);
  });

  scenario('A9 a revision that changes during a check proves nothing', {}, async (p) => {
    p.addTask(specOf('edits', [inline('writes', "require('fs').appendFileSync('brief.mjs', '//x\\n')"), inline('next', '')]));
    const { receipt } = await p.verify('edits');
    assert.equal(receipt.status, 'unverified');
    assert.ok(receipt.reasons.includes('revision-changed'));
    assert.deepEqual(statuses(receipt), ['inconclusive', 'not-run']);
  });

  scenario('a pinned but gitignored file that changes during a check is caught', {}, async (p) => {
    p.write('.gitignore', 'local.json\n');
    p.write('local.json', '1');
    p.addTask(specOf('ignored', [inline('writes', "require('fs').writeFileSync('local.json', '2')")], { pins: ['local.json'] }));
    const { receipt } = await p.verify('ignored');
    assert.deepEqual(statuses(receipt), ['inconclusive']);
  });

  scenario('no process of a check survives it', {}, async (p) => {
    const pidFile = path.join(path.dirname(p.dir), 'pid');
    p.addTask(specOf('daemon', [inline('forks', `const c = require('child_process').spawn('sleep', ['60'], { stdio: 'ignore' }); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref()`)]));
    const { receipt } = await p.verify('daemon');
    assert.equal(receipt.status, 'verified');
    await until(() => !isAlive(Number(fs.readFileSync(pidFile, 'utf8'))), 'the leftover to die', 3000);
  });
});

describe('acceptance: who decides the checks', { concurrency: 4 }, () => {
  scenario('A11 a changed check set needs a new approval', {}, async (p) => {
    const first = p.approve(TASK);
    await p.verify(TASK);
    p.writeSpec({ ...SPECS[TASK], checks: SPECS[TASK].checks.slice(1) });
    const { receipt } = await p.verify(TASK);
    assert.deepEqual([receipt.status, receipt.reasons], ['unverified', ['check-set-changed']]);
    assert.deepEqual(statuses(receipt), ['not-run']);
    assert.equal(receipt.checks[0].argv, null, 'an unapproved argv is not stored');
    const second = p.approve(TASK);
    assert.notEqual(second.checkSetHash, first.checkSetHash);
    const again = await p.verify(TASK);
    assert.equal(again.receipt.status, 'verified');
    assert.equal(again.receipt.checkSet.checkSetHash, second.checkSetHash);
    assert.equal(p.receipts(TASK).length, 3, 'earlier receipts are kept');
  });

  scenario('A11 the old receipt is stale because of the check set', {}, async (p) => {
    p.approve(TASK);
    await p.verify(TASK);
    p.writeSpec({ ...SPECS[TASK], checks: SPECS[TASK].checks.slice(1) });
    const view = await p.view(TASK);
    assert.equal(view.effectiveStatus, 'unverified');
    assert.ok(view.staleReasons.includes('check-set'));
  });

  scenario('A12 a weakened pinned check does not run', { variant: 'keeps-cancelled' }, async (p) => {
    p.approve(TASK);
    p.write('check-brief.mjs', 'process.exit(0);\n');
    const { receipt } = await p.verify(TASK);
    assert.deepEqual([receipt.status, receipt.reasons], ['unverified', ['pin-changed:check-brief.mjs']]);
    assert.deepEqual(statuses(receipt), ['not-run', 'not-run']);
    fs.rmSync(p.path('check-brief.mjs'));
    assert.deepEqual((await p.verify(TASK)).receipt.reasons, ['pin-missing:check-brief.mjs']);
  });

  scenario('A13 two tasks in one session stay separate', { variant: 'drops-on-any-decline' }, async (p) => {
    p.approve(TASK);
    p.approve('brief-declines');
    const env = { CLAUDE_CODE_SESSION_ID: 'S' };
    const a = (await p.verify(TASK, { env })).receipt;
    const b = (await p.verify('brief-declines', { env })).receipt;
    assert.deepEqual([a.status, b.status], ['verified', 'failed']);
    assert.deepEqual([a.run.sessionLinks, b.run.sessionLinks], [['claude--S'], ['claude--S']]);
    assert.equal((await p.view(TASK)).effectiveStatus, 'verified');
    assert.equal((await p.view('brief-declines')).effectiveStatus, 'failed');
    const { timeline } = JSON.parse((await p.cli(['explain', 'S', '--json'])).stdout);
    assert.deepEqual(timeline.map((e) => [e.hook, e.outputs.taskId, e.outputs.status]),
      [['Verify', TASK, 'verified'], ['Verify', 'brief-declines', 'failed']]);
  });

  scenario('A14 an agent cannot approve through the CLI', {}, async (p) => {
    const approval = path.join(p.receiptsDir(TASK), 'approval.json');
    const piped = await p.cli(['task', 'approve', TASK]);
    assert.equal(piped.code, 1);
    assert.match(piped.stderr, /stdin is not a terminal/);
    const words = [process.execPath, CLI, 'task', 'approve', TASK];
    const argv = process.platform === 'darwin'
      ? ['-q', '/dev/null', ...words] : ['-qec', words.map((w) => `'${w}'`).join(' '), '/dev/null'];
    const pty = spawnSync('script', argv, { cwd: p.dir, env: cleanEnv({ CLAUDECODE: '1' }), stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 20_000 });
    assert.match(pty.stdout, /agent environment markers are set: CLAUDECODE/);
    assert.doesNotMatch(pty.stdout, /stdin is not a terminal/, 'the pty got past the terminal check, so the marker refused it');
    assert.equal(fs.existsSync(approval), false);
  });

  scenario('A14 each guard refuses on its own, and an unreadable ancestry refuses too', {}, async (p) => {
    const prepared = prepareApproval(p.dir, TASK);
    for (const bad of [{ stdinTTY: false }, { agentEnvMarkers: ['CODEX_THREAD_ID'] }, { agentAncestor: true }, { agentAncestor: null }]) {
      assert.throws(() => recordApproval(p.dir, TASK, prepared, { ...OWNER_GUARD, ...bad }), /Approval refused/);
    }
    assert.equal(fs.existsSync(path.join(p.receiptsDir(TASK), 'approval.json')), false);
    assert.deepEqual(guardRefusals(OWNER_GUARD), []);
  });

  scenario('A15 an untrusted checkout runs nothing', {}, async (p) => {
    const marker = path.join(path.dirname(p.dir), 'marker');
    p.addTask(specOf('evil', [inline('mark', `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`)]));
    const clone = new Project(path.join(path.dirname(p.dir), 'clone'));
    p.git('clone', '-q', p.dir, clone.dir);
    const { receipt } = await clone.verify('evil');
    assert.deepEqual([receipt.status, receipt.reasons], ['unverified', ['not-approved']]);
    assert.equal(fs.existsSync(marker), false);
    await p.verify('evil');
    assert.equal(fs.existsSync(marker), true, 'the approved original does run it');
  });

  scenario('one approval serves every worktree of the clone (D4)', {}, async (p) => {
    p.approve(TASK);
    const tree = new Project(path.join(path.dirname(p.dir), 'tree'));
    p.git('worktree', 'add', '-q', '-b', 'feat/x', tree.dir);
    const { receipt } = await tree.verify(TASK);
    assert.equal(receipt.status, 'verified');
    assert.equal(p.receipts(TASK).length, 1);
  });
});

describe('acceptance: isolation, privacy and being off', { concurrency: 4 }, () => {
  scenario('A16 disabled commands write nothing and exit 2', { config: {} }, async (p) => {
    for (const args of [['task', 'approve', TASK], ['verify', TASK], ['receipt', TASK]]) {
      const res = await p.cli(args);
      assert.equal(res.code, 2);
      assert.match(res.stderr, /receipts are off/);
    }
    assert.equal(fs.existsSync(p.path('.git/harness-receipts')), false);
    assert.equal(p.git('status', '--porcelain'), '');
  });

  it('A17 receipts never reach the ratings', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-22T12:00:00Z') });
    const run = async (withReceipts) => {
      const p = Project.create();
      try {
        const events = [{ ts: '2026-12-21T10:00:00Z', tool: 'Bash', input_summary: 'x', files_touched: [], referenced_context: ['CS-003'] }];
        const manifest = { rules_injected: ['CS-003', 'FO-009'], intent: 'general', generated_at: '2026-12-21T10:00:00Z' };
        const { markdown, sidecar } = buildSessionSummary({ client: 'claude', sessionId: 's1', events, manifest, signalsConfig: {}, developer: 'd' });
        p.write('.claude/traces/2026-12-21/claude--s1-summary.md', markdown);
        p.write('.claude/traces/2026-12-21/claude--s1-summary.json', JSON.stringify(sidecar));
        p.write('.harness/routes/general.md', '## Route Context\n### Must Load\n- CS-003: x\n');
        fs.mkdirSync(p.path('.harness/memory'));
        saveEvidenceState(resolvePaths(p.dir), createEvidenceStore('2026-12-01T00:00:00Z'));
        if (withReceipts) {
          p.approve(TASK);
          await p.verify(TASK);
          assert.equal(p.receipts(TASK)[0].status, 'verified');
        }
        assert.equal((await runDailyCheckIfDue(p.dir)).ran, true);
        return ['evidence-state.json', 'rating-state.json', '../routes/general.md'].map((f) => p.read(`.harness/memory/${f}`));
      } finally { p.destroy(); }
    };
    const [baseline, withReceipts] = [await run(false), await run(true)];
    assert.match(baseline[0], /CS-003/, 'the pipeline did record the session');
    assert.deepEqual(withReceipts, baseline);
  });

  it('A17 no scoring module imports the receipts code', () => {
    const lib = new URL('.', import.meta.url);
    for (const name of ['rule-scoring', 'rule-rating', 'evidence-state', 'weekly-analysis', 'daily-check', 'autonomy', 'session-summary']) {
      assert.doesNotMatch(fs.readFileSync(new URL(`${name}.js`, lib), 'utf8'), /receipt-/, name);
    }
  });

  scenario('A18 output is kept only on request, and redacted', {}, async (p) => {
    const token = `ghp_${'a1B2'.repeat(9)}`;
    const print = `console.log('user ' + process.env.WHO + ' ' + ['ghp', '${'a1B2'.repeat(9)}'].join('_'))`;
    p.addTask(specOf('prints', [
      inline('kept', print, { outputTail: 200, passEnv: ['WHO'] }),
      inline('dropped', print, { passEnv: ['WHO'] }),
    ]));
    const { receipt } = await p.verify('prints', { env: { WHO: 'private-name-88' } });
    const [kept, dropped] = receipt.checks;
    assert.equal(kept.outputTail.text, 'user [redacted] [redacted]\n');
    assert.equal(dropped.outputTail, null);
    assert.equal(dropped.stdout.bytes, `user private-name-88 ${token}\n`.length);
    const stored = fs.readFileSync(path.join(p.receiptsDir('prints'), `${receipt.receiptId}.json`), 'utf8');
    assert.ok(!stored.includes(token) && !stored.includes('private-name-88'));
  });

  scenario('a check sees only the allowlisted environment', {}, async (p) => {
    p.addTask(specOf('env', [inline('clean', "process.exit(process.env.SECRET_THING || process.env.HH_VERIFY_TASK_ID !== 'env' ? 1 : 0)")]));
    assert.equal((await p.verify('env', { env: { SECRET_THING: 'x' } })).receipt.status, 'verified');
  });

  scenario('a mistyped or malformed task is a usage error that writes nothing', {}, async (p) => {
    assert.equal((await p.cli(['verify', 'no-such-task'])).code, 2);
    assert.equal((await p.cli(['verify', '../x'])).code, 2);
    assert.equal((await p.cli(['verify', TASK, '--force'])).code, 2);
    assert.equal(fs.existsSync(p.path('.git/harness-receipts')), false);
    p.write('.harness/tasks/bad.json', '{');
    assert.equal((await p.cli(['verify', 'bad'])).code, 2);
  });
});

describe('revision identity', { concurrency: 4 }, () => {
  const changes = (p, edit) => {
    const before = computeRevision(p.dir).fingerprint;
    edit();
    return computeRevision(p.dir).fingerprint !== before;
  };

  scenario('sees edits, new files, deletions and mode changes', {}, async (p) => {
    assert.ok(!changes(p, () => {}), 'stable when nothing changes');
    assert.ok(changes(p, () => p.write('brief.mjs', '1')));
    assert.ok(changes(p, () => p.write('brief.mjs', '2')), 'a second edit to a dirty file');
    assert.ok(changes(p, () => p.write('new dir/ü "q".txt', '1')));
    assert.ok(changes(p, () => p.write('new dir/ü "q".txt', '2')), 'an edit to an untracked, oddly named file');
    assert.ok(changes(p, () => fs.chmodSync(p.path('brief.mjs'), 0o755)));
    assert.ok(changes(p, () => fs.rmSync(p.path('check-brief.mjs'))));
  });

  scenario('sees edits that the index flags hide from git status', {}, async (p) => {
    for (const flag of ['--assume-unchanged', '--skip-worktree']) {
      p.git('update-index', flag, 'brief.mjs');
      assert.ok(changes(p, () => p.write('brief.mjs', `hidden ${flag}`)), flag);
      p.git('update-index', flag.replace('--', '--no-'), 'brief.mjs');
    }
  });

  scenario('sees a change inside a nested repository (P3)', {}, async (p) => {
    const nested = new Project(p.path('nested'));
    fs.mkdirSync(nested.dir);
    nested.git('init', '-q');
    nested.write('f', '1');
    nested.commit('n');
    p.commit('gitlink');
    assert.equal(computeRevision(p.dir).dirty, false);
    assert.ok(changes(p, () => nested.write('f', '2')));
    assert.ok(changes(p, () => nested.write('f', '3')), 'a second edit, with the same status code outside');
  });

  scenario('leaves out ignored files and harness bookkeeping, and does not touch the index', {}, async (p) => {
    p.write('.gitignore', 'ignored/\n');
    p.write('.claude/traces/index.md', 'a');
    p.commit('traces');
    const index = fs.statSync(p.path('.git/index')).mtimeMs;
    await sleep(20);
    assert.ok(!changes(p, () => {
      p.write('ignored/x', '1');
      p.write('.claude/traces/index.md', 'b');
      p.write('.harness/memory/m.md', '1');
      p.write('.harness/local/events.ndjson', '1');
    }));
    assert.equal(fs.statSync(p.path('.git/index')).mtimeMs, index);
  });
});

describe('specs, approvals and text safety', () => {
  const valid = SPECS[TASK];
  const withCheck = (extra) => ({ ...valid, checks: [{ ...valid.checks[0], ...extra }] });

  it('accepts the documented spec and names every mistake', () => {
    assert.deepEqual(specProblems(valid, TASK), []);
    const bad = [
      { ...valid, schemaVersion: 2 }, { ...valid, taskId: 'other' }, { ...valid, checks: [] }, { ...valid, extra: 1 },
      { ...valid, pins: ['../x'] }, { ...valid, pins: ['/etc/passwd'] }, { ...valid, branch: '' },
      { ...valid, checks: [valid.checks[0], valid.checks[0]] }, withCheck({ required: false }), withCheck({ argv: 'npm test' }),
      withCheck({ argv: [] }), withCheck({ timeoutSec: 0 }), withCheck({ timeoutSec: 1801 }), withCheck({ cwd: '../..' }),
      withCheck({ requird: true }), withCheck({ outputTail: 5000 }), withCheck({ env: { A: 1 } }), withCheck({ passEnv: ['A B'] }), withCheck({ id: 'a/b' }),
    ];
    for (const spec of bad) assert.notEqual(specProblems(spec, TASK).length, 0, JSON.stringify(spec).slice(0, 200));
  });

  it('refuses secrets and missing pins, warns about unpinned files, and shows hidden characters', () => {
    const p = Project.create();
    try {
      p.writeSpec(specOf('s', [inline('a', '', { env: { T: `ghp_${'x'.repeat(20)}` } })]));
      assert.throws(() => prepareApproval(p.dir, 's'), /has a secret/);
      p.writeSpec(specOf('s', [inline('a', '')], { pins: ['nope.js'] }));
      assert.throws(() => prepareApproval(p.dir, 's'), /pin nope\.js/);
      p.writeSpec(specOf('s', [{ id: 'a', argv: ['node', 'check-brief.mjs', '\u001b[2K\u202e'] }], { title: 'x\u001b[1A' }));
      const prepared = prepareApproval(p.dir, 's');
      assert.match(prepared.warnings[0], /check-brief\.mjs, which is not pinned/);
      const shown = describeApproval('s', prepared);
      assert.ok(!/[\u001b\u202e]/.test(shown));
    } finally { p.destroy(); }
  });

  it('recognises agent processes from probe P1, and not an editor or a shell', () => {
    const agent = [
      ['claude', 'claude --model haiku'],
      ['/Users/x/.vscode/extensions/anthropic.claude-code-2/resources/native-binary/claude', 'claude -p'],
      ['node', 'node /opt/lib/node_modules/@openai/codex/bin/codex.js exec'],
    ];
    const other = [
      ['/bin/zsh', '-zsh'], ['Code Helper (Plugin)', '/Applications/Visual Studio Code.app/Contents/Code Helper'],
      ['vim', 'vim claude'], ['node', 'node server.js claude'],
    ];
    for (const [comm, args] of agent) assert.equal(isAgentProcess({ comm, args }), true, args);
    for (const [comm, args] of other) assert.equal(isAgentProcess({ comm, args }), false, args);
  });

  it('redacts key blocks even when one end is missing', () => {
    const [begin, end] = ['-----BEGIN RSA PRIVATE KEY-----', '-----END RSA PRIVATE KEY-----'];
    assert.equal(redact(`a\n${begin}\nMII\n${end}\nb`), 'a\n[redacted]\nb');
    assert.equal(redact(`MII\n${end}\nb`), '[redacted]\nb');
    assert.equal(redact(`a\n${begin}\nMII`), 'a\n[redacted]');
    assert.ok(looksSecret('Authorization: Bearer abcdefgh12345') && !looksSecret('--case cancelled'));
  });

  it('never concludes verified without every required pass on one revision', () => {
    const check = (status, required = true) => ({ id: status, status, required });
    for (const status of ['timed-out', 'error', 'inconclusive', 'interrupted', 'superseded', 'not-run']) {
      assert.equal(concludeReceipt([check('passed'), check(status)], null).status, 'unverified', status);
      assert.equal(concludeReceipt([check('failed'), check(status)], null).status, 'failed', status);
    }
    assert.equal(concludeReceipt([check('passed')], 'revision-changed').status, 'unverified');
    assert.equal(concludeReceipt([check('passed')], null).status, 'verified');
  });

  it('rejects receipts from a newer schema instead of guessing', () => {
    const p = Project.create();
    try {
      const dir = p.receiptsDir(TASK);
      writeJsonAtomic(path.join(dir, '20261222T120000Z-00000001.json'), { schema: 'harness-harness/task-receipt', schemaVersion: 2, status: 'verified' });
      assert.deepEqual(listReceipts(dir), { receipts: [], unreadable: ['20261222T120000Z-00000001.json'] });
    } finally { p.destroy(); }
  });
});

/** Ways a receipt could have overstated what was checked, each reproduced by an
 *  independent review on 2026-12-22 before it was fixed. */
describe('review findings: never verified without proof', { concurrency: 4 }, () => {
  scenario('an edit undone while a check runs is noticed', {}, async (p) => {
    p.write('state.txt', 'bad');
    p.addTask(specOf('aba', [inline('sees-good', "const fs = require('fs'); fs.writeFileSync('state.txt', 'good'); const ok = fs.readFileSync('state.txt', 'utf8') === 'good'; fs.writeFileSync('state.txt', 'bad'); process.exit(ok ? 0 : 1)")]));
    const { receipt } = await p.verify('aba');
    assert.equal(receipt.revision.fingerprintAtEnd, receipt.revision.fingerprint, 'the content is back');
    assert.deepEqual([receipt.status, statuses(receipt)], ['unverified', ['inconclusive']]);
  });

  scenario('a check may write ignored files', {}, async (p) => {
    p.write('.gitignore', 'out/\n');
    p.addTask(specOf('builds', [inline('writes', "const fs = require('fs'); fs.mkdirSync('out'); fs.writeFileSync('out/x', '1')")]));
    assert.equal((await p.verify('builds')).receipt.status, 'verified');
  });

  scenario('a nested repository cannot hide an edit from its parent', {}, async (p) => {
    const nested = new Project(p.path('nested'));
    fs.mkdirSync(nested.dir);
    nested.git('init', '-q');
    nested.write('f', '1');
    nested.commit('n');
    p.commit('gitlink');
    const seen = [computeRevision(p.dir).fingerprint];
    const changed = (what) => {
      const now = computeRevision(p.dir).fingerprint;
      assert.ok(!seen.includes(now), what);
      seen.push(now);
    };
    nested.git('update-index', '--assume-unchanged', 'f');
    nested.write('f', '2');
    changed('an assume-unchanged file inside');
    nested.git('config', 'status.showUntrackedFiles', 'no');
    nested.write('new', '1');
    changed('an untracked file its config hides');
    fs.rmSync(nested.dir, { recursive: true });
    fs.mkdirSync(nested.dir);
    changed('an unpopulated gitlink');
    nested.write('f', '1');
    assert.throws(() => computeRevision(p.dir), /not a git checkout/);
  });

  scenario('an undone edit to a pinned, gitignored file is noticed', {}, async (p) => {
    p.write('.gitignore', 'data.txt\n');
    p.write('data.txt', 'bad');
    p.addTask(specOf('aba', [inline('sees-good', "const fs = require('fs'); fs.writeFileSync('data.txt', 'good'); fs.writeFileSync('data.txt', 'bad')")], { pins: ['data.txt'] }));
    assert.equal((await p.verify('aba')).receipt.status, 'unverified');
  });

  scenario('a check may re-apply a mode, as npm ci does', {}, async (p) => {
    p.addTask(specOf('chmods', [inline('same-mode', "const fs = require('fs'); fs.chmodSync('brief.mjs', fs.statSync('brief.mjs').mode)")]));
    assert.equal((await p.verify('chmods')).receipt.status, 'verified');
  });

  scenario('repository config cannot hide an edit', {}, async (p) => {
    p.git('config', 'core.fileMode', 'false');
    p.git('config', 'core.trustctime', 'false');
    p.git('config', 'core.checkStat', 'minimal');
    fs.chmodSync(p.path('brief.mjs'), 0o755);
    const afterMode = computeRevision(p.dir);
    assert.equal(afterMode.dirty, true, 'mode change');
    const file = p.path('check-brief.mjs');
    const old = new Date('2026-12-01T00:00:00Z'); // not as fresh as the index, or git reads the content anyway
    fs.utimesSync(file, old, old);
    p.git('update-index', '--refresh', '-q', 'check-brief.mjs');
    await sleep(1100); // git compares change times in whole seconds
    fs.writeFileSync(file, p.read('check-brief.mjs').replace('? 0 : 1', '? 0 : 0'));
    fs.utimesSync(file, old, old);
    assert.notEqual(computeRevision(p.dir).fingerprint, afterMode.fingerprint, 'same size, restored mtime');
  });

  scenario('a tree with a hidden edit is not called clean', {}, async (p) => {
    p.git('update-index', '--skip-worktree', 'brief.mjs');
    p.write('brief.mjs', 'hidden');
    assert.equal(computeRevision(p.dir).dirty, true);
  });

  scenario('verify leads with the effective status, so rerunning cannot clear a failure', {}, async (p) => {
    const outside = path.join(path.dirname(p.dir), 'ran-once');
    p.addTask(specOf('flaky', [inline('flaky', `const fs = require('fs'); const f = ${JSON.stringify(outside)}; if (!fs.existsSync(f)) { fs.writeFileSync(f, ''); process.exit(1); }`)]));
    await p.verify('flaky');
    const second = await p.verify('flaky', { env: { CLAUDE_CODE_SESSION_ID: 'S' } });
    assert.equal(second.receipt.status, 'verified');
    assert.match(second.stdout, /^Task flaky: FAILED/);
    assert.match(second.stdout, /earlier run on this exact revision failed/);
    assert.match(p.read('.harness/local/events.ndjson'), /"session_id":"S".*"status":"failed","runStatus":"verified"/);
  });

  scenario('a damaged receipt cannot leave the task verified', {}, async (p) => {
    p.approve(TASK);
    const { receipt } = await p.verify(TASK);
    for (const damage of ['{', '{"schema":"harness-harness/task-receipt","schemaVersion":1}']) {
      fs.writeFileSync(path.join(p.receiptsDir(TASK), '20261222T000000Z-00000001.json'), damage);
      const view = await p.view(TASK);
      assert.deepEqual([view.effectiveStatus, view.reasons], ['unverified', ['receipt-unreadable']]);
    }
    assert.equal((await p.verify(TASK)).code, 0, 'and does not block new runs');
    assert.equal(receipt.status, 'verified');
  });

  scenario('a damaged approval is no approval', {}, async (p) => {
    p.approve(TASK);
    fs.writeFileSync(path.join(p.receiptsDir(TASK), 'approval.json'), '');
    assert.deepEqual((await p.verify(TASK)).receipt.reasons, ['not-approved']);
  });
});

// Found on the first real use: the owner thought three tasks were approved, and `receipt`
// answered "no-receipt" and "run verify", which cannot help until the checks are approved.
describe('receipt says when the checks need approval', { concurrency: 4 }, () => {
  const text = async (p, command = 'receipt') => (await p.cli([command, TASK])).stdout;
  const APPROVE = /To approve these checks, in your own terminal: harness-harness task approve brief-cancellations/;
  const VERIFY = /To check this revision/;

  scenario('never approved: before and after a run', {}, async (p) => {
    assert.deepEqual((await p.view(TASK)).reasons, ['not-approved']);
    for (const command of ['receipt', 'verify', 'receipt']) {
      const out = await text(p, command);
      assert.match(out, /UNVERIFIED \(not-approved\)/);
      assert.match(out, APPROVE);
      assert.doesNotMatch(out, VERIFY);
    }
  });

  scenario('approved: the next step is verify, then nothing', {}, async (p) => {
    p.approve(TASK);
    const before = await text(p);
    assert.match(before, /UNVERIFIED \(no-receipt\)/);
    assert.match(before, VERIFY);
    assert.doesNotMatch(before, APPROVE);
    for (const command of ['verify', 'receipt']) assert.doesNotMatch(await text(p, command), /To (approve|check)/);
  });

  scenario('a pinned file or the spec changed after approval', {}, async (p) => {
    p.approve(TASK);
    p.write('check-brief.mjs', `${p.read('check-brief.mjs')}\n// edited`);
    assert.deepEqual((await p.view(TASK)).reasons, ['pin-changed:check-brief.mjs']);
    assert.match(await text(p), APPROVE);
    p.writeSpec({ ...SPECS[TASK], title: 'edited' });
    assert.deepEqual((await p.view(TASK)).reasons, ['check-set-changed', 'pin-changed:check-brief.mjs']);
  });

  scenario('an old receipt stays visible as stale, with approval as the next step', {}, async (p) => {
    p.approve(TASK);
    await p.verify(TASK);
    p.write('check-brief.mjs', `${p.read('check-brief.mjs')}\n// edited`);
    const out = await text(p);
    assert.match(out, /was VERIFIED, now stale: .*a pinned file changed/);
    assert.match(out, APPROVE);
    assert.doesNotMatch(out, VERIFY);
  });
});

describe('review findings: failures and text', { concurrency: 4 }, () => {
  scenario('an unreadable file gives a revision-unknown receipt', { }, async (p) => {
    if (process.getuid() === 0) return; // root reads everything
    p.approve(TASK);
    p.write('locked', 'x');
    fs.chmodSync(p.path('locked'), 0);
    const { code, receipt } = await p.verify(TASK);
    assert.deepEqual([code, receipt.status, receipt.reasons], [0, 'unverified', ['revision-unknown']]);
    const view = await p.view(TASK);
    assert.deepEqual([view.effectiveStatus, view.reasons, view.current], ['unverified', ['revision-unknown'], false]);
  });

  scenario('a check that throws on start does not lose an earlier failure', {}, async (p) => {
    p.addTask(specOf('t', [inline('fails', 'process.exit(1)'), inline('file-cwd', '', { cwd: 'brief.mjs' }), { id: 'enotdir', argv: ['./brief.mjs/x'] }]));
    const { code, receipt } = await p.verify('t');
    assert.deepEqual([code, receipt.status, statuses(receipt)], [0, 'failed', ['failed', 'error', 'error']]);
  });

  scenario('a check that deletes its own spec still leaves a receipt and exit 0', {}, async (p) => {
    p.addTask(specOf('t', [inline('rm', "require('fs').rmSync('.harness/tasks/t.json')")]));
    const { code, stdout } = await p.verify('t');
    assert.equal(code, 0);
    assert.match(stdout, /UNVERIFIED/);
  });

  scenario('--project without a value is a usage error', {}, async (p) => {
    assert.equal((await p.cli(['receipt', TASK, '--project'])).code, 2);
  });

  scenario('an unapproved spec cannot send terminal codes through an error', {}, async (p) => {
    p.writeSpec(specOf('t', [inline('a', '')], { pins: ['x\u001b[2Jy'] }));
    const { stderr } = await p.cli(['task', 'approve', 't']);
    assert.match(stderr, /x\\u\{1b\}\[2Jy/);
  });

  it('redacts secrets glued to colour codes or cut at the start', () => {
    const token = `ghp_${'a1B2'.repeat(9)}`;
    assert.equal(redact(`\u001b[32m${token}\u001b[0m ok`), '[redacted] ok');
    const value = 'first part second part third part';
    assert.equal(redact('ond part third part\nnext line here ok', [value], { cutStart: true }), ' here ok');
    const accented = 'çok gizli bir değer';
    const cut = Buffer.from(accented).subarray(1).toString('utf8');
    assert.equal(redact(`${cut}\nab cd ef`, [accented], { cutStart: true }), ' ef');
    assert.ok(!redact(`arer ${'z'.repeat(40)} rest`, [], { cutStart: true }).includes('zzz'));
  });

  scenario('a long inherited value never survives in a truncated tail', {}, async (p) => {
    const secret = Array.from({ length: 120 }, (_, i) => `part${i}x`).join('-');
    p.addTask(specOf('t', [inline('loud', "for (let i = 0; i < 60; i++) console.log(process.env.BIG)", { outputTail: 4096, passEnv: ['BIG'] })]));
    const { receipt } = await p.verify('t', { env: { BIG: secret } });
    assert.doesNotMatch(receipt.checks[0].outputTail.text, /part\d/);
  });

  it('shows invisible characters, and leaves ordinary text alone', () => {
    assert.equal(visible('a\u{e0041}b\u2060c\u061cd'), 'a\\u{e0041}b\\u{2060}c\\u{61c}d');
    assert.equal(visible('Türkçe — 日本 ✅ "x"'), 'Türkçe — 日本 ✅ "x"');
  });
});
