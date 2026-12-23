/**
 * A whole session on what `init` installs (issue #22).
 *
 * The hook tests render {{HH_CLIENT}} themselves, so they passed while a plain
 * install recorded nothing: the Stop hook skipped every summary and no rule was
 * tied to a session. These tests run the commands init registers in settings.json,
 * with the payloads Claude Code sends, and render nothing.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const PACKAGE_DIR = fileURLToPath(new URL('../..', import.meta.url));
const RULE = 'CS-003';
const EDITOR_BLOCK = '<browser_instruction>\nUse read_console_messages to debug. If a tool returns an error, '
  + 'the test page may be wrong.\n</browser_instruction>\n';

let tmpDir;
let projectDir;
let env;

beforeEach(() => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hh-plain-init-')));
  projectDir = path.join(tmpDir, 'project');
  fs.mkdirSync(projectDir);
  // Isolated HOME/XDG, and none of the identities an agent session exports.
  env = { ...process.env, HOME: tmpDir, XDG_RUNTIME_DIR: tmpDir, CLAUDE_PROJECT_DIR: projectDir };
  for (const name of ['HH_CLIENT', 'CLAUDE_SESSION_ID']) delete env[name];
  execFileSync('git', ['init', '-q'], { cwd: projectDir });
  init();
  const route = path.join(projectDir, '.harness', 'routes', 'coding-backend.md');
  fs.writeFileSync(route, `---\nintent: coding:backend\n---\n\n## Route Context\n### Must Load\n- ${RULE}: Functions stay under 40 lines\n`);
});

afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function init(...flags) {
  execFileSync('node', [path.join(PACKAGE_DIR, 'bin', 'harness.js'), 'init', ...flags], { cwd: projectDir, env, stdio: 'pipe' });
}

/** Runs every command registered for the event, as Claude Code does, and returns their stdout. */
function fire(event, sessionId, payload = {}, matched = '') {
  const settings = JSON.parse(fs.readFileSync(path.join(projectDir, '.claude', 'settings.json'), 'utf8'));
  const groups = settings.hooks[event].filter((g) => !g.matcher || g.matcher === '*' || new RegExp(`^(${g.matcher})$`).test(matched));
  const input = JSON.stringify({ session_id: sessionId, hook_event_name: event, ...payload });
  return groups.flatMap((g) => g.hooks)
    .map((h) => execFileSync('bash', ['-c', h.command], { cwd: projectDir, env, input, stdio: ['pipe', 'pipe', 'pipe'] }).toString())
    .join('');
}

const start = (id) => fire('SessionStart', id, { source: 'startup' }, 'startup');
const prompt = (id, text) => fire('UserPromptSubmit', id, { prompt: text });
const stop = (id) => fire('Stop', id);
const useTool = (id, response) => fire('PostToolUse', id,
  { tool_name: 'Read', tool_input: { file_path: path.join(projectDir, 'a.js') }, tool_response: response }, 'Read');

function traceFiles(suffix) {
  return fs.readdirSync(path.join(projectDir, '.claude', 'traces'), { recursive: true })
    .filter((file) => file.endsWith(suffix)).map((file) => path.join(projectDir, '.claude', 'traces', file));
}
const read = (file) => fs.readFileSync(file, 'utf8');
function eventsIn(phase) {
  return read(path.join(projectDir, '.harness', 'local', 'events.ndjson')).trim().split('\n')
    .map((line) => JSON.parse(line)).filter((event) => event.phase === phase);
}
const references = (id) => read(traceFiles(`${id}.jsonl`)[0]).trim().split('\n').flatMap((line) => JSON.parse(line).referenced_context);

describe('plain init: a whole session', () => {
  it('writes a summary that credits the injected rule', () => {
    start('one');
    prompt('one', 'add a test');
    useTool('one', `see ${RULE}`);
    stop('one');
    assert.deepEqual([...eventsIn('skip'), ...eventsIn('error')], []);
    const [summary, ...others] = traceFiles('-summary.json');
    assert.ok(summary, 'the Stop hook wrote no summary');
    assert.deepEqual(others, []);
    assert.match(read(summary), new RegExp(RULE));
    assert.deepEqual(references('one'), [RULE]);
  });

  it('keeps one identity across prompts and restores the session only once', () => {
    start('one');
    assert.match(prompt('one', 'add a test'), /Session Restored/);
    assert.doesNotMatch(prompt('one', 'add a test'), /Session Restored/);
    assert.equal(traceFiles('-manifest.json').length, 1);
  });

  // One pointer shared by every session would credit A's work to B's rules.
  it('credits each of two open sessions with its own rules', () => {
    for (const id of ['one', 'two']) start(id);
    prompt('one', 'add a test');
    prompt('two', 'good morning');
    for (const id of ['one', 'two']) useTool(id, `see ${RULE}`);
    assert.deepEqual(references('one'), [RULE]);
    assert.deepEqual(references('two'), []);
  });

  it('never lets a payload id choose a path outside the traces folder', () => {
    prompt('../../escape', 'add a test');
    assert.equal(fs.existsSync(path.join(projectDir, '.claude', 'escape-manifest.json')), false);
    assert.equal(traceFiles('-manifest.json').length, 1);
  });
});

describe('plain init: text the editor adds to the prompt', () => {
  for (const [name, block] of [
    ['browser_instruction', EDITOR_BLOCK],
    ['system-reminder', '<system-reminder>fix the error in the api test</system-reminder>\n'],
    ['ide_opened_file', '<ide_opened_file>fix error.test.ts</ide_opened_file>\n'],
  ]) {
    it(`takes no part in routing or the error check: ${name}`, () => {
      const out = prompt('one', `${block}good morning`);
      assert.match(out, /intent="general"/);
      assert.doesNotMatch(out, /Learning Capture/);
    });
  }

  it('still routes and checks what the person typed', () => {
    const out = prompt('one', `${EDITOR_BLOCK}fix the api`);
    assert.match(out, /intent="coding:backend"/);
    assert.match(out, /Learning Capture/);
  });

  it('still injects context when the prompt holds nothing else', () => {
    assert.match(prompt('one', EDITOR_BLOCK), /<harness-context intent="general"/);
  });
});

describe('plain init: installed files', () => {
  it('name their client', () => {
    const hooks = path.join(projectDir, '.claude', 'hooks');
    for (const file of fs.readdirSync(hooks).filter((name) => name.startsWith('hh-'))) {
      assert.doesNotMatch(read(path.join(hooks, file)), /\{\{HH_CLIENT\}\}/, file);
    }
  });

  it('records the package version', () => {
    const version = (file) => JSON.parse(read(file)).version;
    assert.equal(version(path.join(projectDir, '.harness', 'config.json')), version(path.join(PACKAGE_DIR, 'package.json')));
  });
});
