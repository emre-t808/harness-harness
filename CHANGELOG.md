# Changelog

## Unreleased

## 0.5.1 (2026-12-23)

The prompt hook works on Linux, and automatic rule changes are now opt-in.

### Upgrade from 0.5.0

1. Update the package: `npm install -g harness-harness@0.5.1`, or without `-g` if it is a project dependency.
2. In each project, run `harness-harness init --force`. It replaces the installed hooks and keeps your routes, config, memory and own hooks. Step 1 alone fixes the prompt hook on Linux; this step brings the other hook fixes and the JSON session summaries that the new scoring reads.
3. New trace files are named `claude--<id>`. Older ones stay readable.
4. If you use a delegate assembler, it now receives `HH_CLIENT=claude`. Key its manifest pointer as `claude--<id>`, and stamp each manifest with `generated_at`.

### Changed

- **The daily check no longer changes routes on its own.** In 0.5.0 it could promote, demote and reorder rules by default. It now runs in shadow mode: it evaluates every gate and logs the decision, and writes no route. Changing routes needs `"autonomy": { "enabled": true, "mode": "apply" }`, an evidence store (`migrate-evidence --apply`) and a valid `.harness/local/reliability-readiness.json`. No command writes that file yet, so in practice 0.5.1 only logs. Automatic demotion also needs `"autoDemote": true`. `analyze` and `apply`, which you run yourself, still write.
- **The daily check no longer adds proposals to `route-overrides.md`.** One project had 784 pending and none approved after 60 days. Set `"proposals": { "generate": true }` to turn it back on. `analyze` still records proposals.
- **Promotion counts completed calendar weeks**, not analysis runs, so running the analysis more often no longer makes a rule look stable.

### Added

- **New config keys.** `protectedRules` lists rules that are never proposed for demotion. `routesDir` names the folder your routes live in, if it is not `.harness/routes`.
- **Task verification receipts (opt-in, report-only).** `task approve`, `verify` and `receipt` record whether owner-approved checks pass on an identified revision (HEAD plus a hash of every non-ignored change). With `receipts.enabled`, `init` also installs a Stop hook that starts `verify` in the background for tasks bound to a branch checked out in any worktree of the clone, and a UserPromptSubmit hook that shows the agent the status, failing check ids and argv, never output. Off by default: `settings.json`, the installed hooks and `init`'s output are then unchanged. Receipts never feed rule scores, ratings or routes. See "Task Verification Receipts" in the README.
- **`expect.content_excludes`: a rule can forbid text (OI-R91).** The rule is `violated` when any triggered `Write`/`Edit` contains the pattern (case-insensitive, first 2 KB), and `behavioral-compliance` (0.5) when every recorded write is clean. `content_includes` passes as soon as one write matches, so a forbidden phrase could not be expressed with it: one clean file hid a bad one. No existing signal scores differently, so the label stays `behavioral-v3`.
- **Applicability + violation semantics in behavioral scoring** (`src/lib/rule-scoring.js`). A rule that declares `behavioral_signals` but whose triggers never fired now scores `null` with evidence `not-applicable` instead of `0.0`/`ignored` — downstream `parseSummary`'s numeric row regex intentionally skips `n/a` rows, so never-applicable sessions no longer feed false-negative zeros into Elo ratings and the promotion gate. New evidence states: `violated` (0.0 — an `expect.absent` trigger fired, or a `file_not_modified` guard was breached; trumps all positive evidence including explicit references) and `applicable-unmet` (0.0 — a trigger fired but no expectation was met; honest zero, distinguishable from "never applicable"). New signal schema fields: `trigger.tool_glob` (glob-match the tool name, e.g. `mcp__*{Google,google}*`), `trigger.input_regex` (regex on `input_summary`, e.g. `\bgws\b` on Bash commands), `expect.absent: true` (trigger firing IS the violation), `expect.present: true` (trigger firing IS the compliance), `expect.applicable_only: true` (trigger marks applicability only). Context: `scoreRuleCompliance` had zero callers since Phase 7/8 shipped; the Happiness install found 880 injections of one rule scoring 0.00 because only literal rule-ID citations counted. Follow-up (not in this change): port the `templates/hooks/session-summary.js` template to call `scoreRuleCompliance` so fresh installs get behavioral scoring without a hand-wired hook.

### Fixed

- **The native assembler reads its input on Linux.** It opened `/dev/stdin` by path, which fails on Linux when stdin is a socket, as it is under a Node parent process. `hh-assembler.js` then exited 1 with no message and injected nothing. It now reads file descriptor 0. 0.5.0 has this bug. Projects with a delegate assembler were not affected.
- **A demotion needs evidence from the route it changes**: at least 3 sessions there. It used to count sessions from every route.
- **Promoting or demoting a rule keeps its text.** The rule line used to be replaced by a status note, which deleted the rule.
- **`apply`, `health` and the session start message read the file `analyze` writes.** They looked at the shared overrides file and reported no proposals.
- **`npm test` runs on Node 20**, which `engines` supports. `node --test` accepts a glob only from Node 21.
- **A plain `init` records sessions again (#22).** `init` left `{{HH_CLIENT}}` unrendered, so the Stop hook skipped every summary (`invalid-identity-or-client`), and the native assembler never wrote the per-session manifest pointer `trace-capture.sh` reads, so no rule was credited to a session. Neither is in 0.5.0. `init` now renders `claude` into the hooks it installs, and the native assembler writes the pointer.
- **The native assembler uses the payload's `session_id` (#22).** It read only `CLAUDE_SESSION_ID`, which Claude Code does not set for hooks, so every prompt got a new `session-<timestamp>` manifest and the "Session Restored" block. It now keys the session as the other hooks do.
- **Text the editor adds to a prompt no longer picks the route (#22).** `<browser_instruction>`, `<system-reminder>` and `<ide_*>` blocks are removed before intent classification and the error-keyword check.
- **`init` writes the package version into `.harness/config.json`**, not `0.2.0` (#22).
- **Behaviour decides a rule with signals; scorer `behavioral-v3` (OI-R78, D186).** A cited rule with signals used to score 1.0 `referenced` although none of its checks fired, and a fired but unmet check scored 1.0 when cited. For a rule with signals a citation now only lifts a behavioural result (1.5 vs 0.5); with no fired check it is `not-applicable`, a fired unmet check is `applicable-unmet` 0.0, and `prevented-mistake` needs a fired check. Rules without signals keep `referenced` 1.0. `SCORER_VERSION` is `behavioral-v3`: the evidence store makes an observation from any other scorer `report-only` (`older-scorer-version`), the daily pipeline re-derives stored eligibility before rebuilding ratings, and readiness built on an older scorer is not ready with a named reason (OI-R79).
- **A rule whose only signals are `applicable_only` is scored like a rule without signals (OI-R81, D193).** Such a signal says when a rule applies but declares no behaviour, so under D186 the rule could only score `applicable-unmet` 0.0 or `not-applicable` and its rating could only fall. It now scores `referenced` 1.0 when cited and `ignored` 0.0 otherwise. A rule with any other signal is still scored by behaviour. The label stays `behavioral-v3`: only one session's sidecar had been scored under v3 when this landed, and its sidecar is rewritten at every turn.
- **`apply` keeps colon route names in budget changes (OI-R64).** `- coding:meta: utilization …` parsed as route `coding` and was skipped. The route now ends at the last `: ` before `utilization`.
- **A promotion carries the rule's text or is refused (OI-R65).** A route with no line for the rule used to get a bare `- <ID>`. It now gets `- <ID>: <title> — <summary>` from the catalogue named by the new optional `rulesCatalogDir` config key (summary from another route's line, else the entry's `**Anti-pattern:**` sentence). Without a catalogue or summary, the whole promotion is refused with the reason and nothing is written.
- **A turn with no tool calls is a later revision, not an equal-time conflict (OI-R73).** The Stop hook rewrites a session's sidecar every turn. A prompt with no tool calls still rewrites the manifest, so the scored rules and `sourceHash` changed while `lastEventAt` (the last trace event) did not, and the evidence store quarantined the session (`equal-time-conflicting-hash`), dropping it from the eligible count. `context-assembler.js` now stamps each manifest with `generated_at`, and `buildSessionSummary` takes `lastEventAt` as the later of the last trace event and that stamp. The stamp never enters `sourceHash` and never stands in for missing events; a manifest without one keeps the event-only window. A project with a delegate assembler must stamp `generated_at` too.
- **`assembler-hook.js`: the delegate assembler gets the client identity.** The rendered shell hooks key a session's state dir, trace and manifest pointer as `<client>--<id>`, but the wrapper ran its delegate with the session's plain environment, where Claude Code never sets `HH_CLIENT`. A delegate that keys by client (as Happiness's `scripts/context-assembler.js` does) then used the raw id: it missed the session's `state.md`, and `trace-capture.sh` missed the manifest pointer, so every rule reference scored `[]`. The wrapper now passes the rendered client to the delegate's environment only. An inherited `HH_CLIENT` still wins, as in the shell hooks, and an unrendered placeholder passes nothing, which keeps the legacy raw-id layout. It is not a `settings.json` env, because that would also reach the session's Bash tool.
- **`post-compact.sh` is side-effect only.** PostCompact has no injection channel, so the restore block it printed (project identity, state, Active Work, decisions; about 4.7 KB) was dead output. SessionStart with `source: "compact"` is the restore path. The hook now prints nothing and logs one `PostCompact` row for the payload session. A missing or invalid identity writes nothing.
- **`trace-capture.sh`: no identity, no trace (PRD §5.4).** With no `session_id` in the payload and no `CLAUDE_SESSION_ID`, the hook used to adopt the session named by the shared `current-manifest-path` pointer, or write `unknown.jsonl`. The assembler rewrites that pointer on every prompt of every session, so with two sessions open an id-less event could be filed under the other one. It now writes nothing and logs one `phase: error` event naming the cause, like `session-start.sh`; an invalid supplied identity or an unreadable payload also leaves an `error` row instead of exiting silently. `resolveSessionId` (the JS mirror) returns `null` for no identity and drops `useLegacyPointer`.
- **`rules.yaml` text survives a parse + write unchanged.** The parser stripped the quotes around a value without unescaping it, and the serializer escaped `"` but not `\`, so every `rules ingest` added one backslash before each quote in a rule text. That text then no longer matched the hash in its own id. Double-quoted values are now unescaped (`\\`, `\"`), the serializer escapes `\` before `"`, and it quotes any string whose plain form would read back differently, e.g. `[[other-moc]]`, which used to come back as an array. Fields outside the known field order take the same path.
- **`session-start.sh`: no shared `unknown` session, `fork` accepted, start row carries the id.** With no `session_id` in the payload and no `CLAUDE_SESSION_ID`, the hook used to create `.harness/sessions/unknown/`, mixing unrelated sessions' state. It now writes nothing and logs one `phase: error` event naming the cause (PRD §5.4). Any other unusable payload also leaves an `error` row instead of exiting silently. `source: "fork"` (Claude Code forks a session) is accepted like `resume`; before, the hook exited without creating state. The `start` event is logged after the payload is parsed, so it carries the real session id instead of `unknown`.
- **`trace-capture.sh`: failure events are traced as failures.** The end event used to be logged as `PostToolUse` for every call. It now uses the payload's `hook_event_name`, so a `PostToolUseFailure` event is logged as one, and its trace row records `outcome: "fail"` with the payload's `error` as the response.
- **Spurious "Smart Assembler did not produce output" banner (fallback race).** `assembler-fallback.sh` ran in parallel with `hh-assembler.js` on the same UserPromptSubmit event and compared the success marker's mtime against the previous prompt — racing the very process it was checking. Whenever the tiny bash check finished before the assembler rewrote the marker (or two prompts landed within `stat %m`'s 1-second resolution), it injected the fallback banner even though the assembler produced full output in the same prompt. The fallback is now built into the `hh-assembler.js` wrapper itself (single process, no marker heuristic): it emits the banner only when its own run actually failed — delegate threw or produced no output, or the native assembler could not be loaded — with the real cause in the banner and a structured `phase: error` event in `.harness/local/events.ndjson`. The separate `assembler-fallback.sh` template, its install entry, and its hook registration are gone; `init` removes a previously installed copy. Also fixed in passing: after a failed delegate run the old wrapper "fell through" to the native assembler, but the delegate had already consumed stdin, so the native path always exited silently — the wrapper now reports the failure instead of a dead retry.

## 0.5.0 (2026-05-09)

### Fixed (the headline issues)

- **Session-ID join (Finding 1).** `trace-capture.sh` now reads `session_id` from stdin first (falling back to `CLAUDE_SESSION_ID` env, then `unknown`) instead of relying on the env var alone. Trace files were silently being written to `unknown.jsonl` because the env var isn't set in many Claude Code hook contexts, which broke the join with `session-{id}-manifest.json` and stopped the Stop hook from ever producing summaries. Audit before/after: a Happiness install went from 0 summaries in the last 7 days to summaries on every session.
- **Silent error handling (Finding 3).** Every `} catch { /* non-fatal */ }` in `daily-check.js` is gone. Failures now emit structured `phase: error` records to `.harness/local/events.ndjson` with the step name, error message, and fatal flag, so operators can see exactly what is failing instead of getting a green `Done.` while half the pipeline crashed.

### Added

- **Event log + observability layer.** Every hook now appends a structured NDJSON record to `.harness/local/events.ndjson` with start/end timestamps, exit codes, decisions, and errors. Schema: `ts`, `event_id`, `session_id`, `hook`, `handler`, `phase` (`start`/`end`/`error`/`decision`), `exit_code`, plus optional `inputs`/`outputs`/`step`/`error`/`decision` payloads. Auto-rotates at 10 MB. Two new CLI commands:
  - `harness-harness tail` — `tail -f` the events log
  - `harness-harness explain [session_id]` — reconstruct a session's hook timeline (default: most recent), pairing start/end records into single entries with durations, surfacing orphan starts as crashed hooks. Supports `--json` for scripting.
- **Autonomous rule promotion / demotion (Finding 4).** Default-on. After `generateProposals`, daily-check feeds each proposal through `shouldAutoApply` with three gates:
  - Promotion: `weeks_above_threshold ≥ 3` AND `sessions_injected ≥ 5`
  - Demotion: `avgScore = 0` AND `sessions ≥ 5` on the same route
  - Cool-down: same rule cannot be auto-moved more than once per 7 days
  
  Every auto-application snapshots affected route configs into `.harness/local/reverts/{event_id}.json` first. Every decision (apply or skip) is logged to events.ndjson with the `action` and `reason`. New CLI:
  - `harness-harness revert` — list available rollback snapshots
  - `harness-harness revert <event_id>` — restore a snapshot
  
  Disable: `{ "autonomy": { "enabled": false } }` in `.harness/config.json`.
- **Delegate assembler (Finding 2).** Projects with their own assembler can take over context production via `{ "assembler": { "delegate": "scripts/my-assembler.js" } }`. The harness-harness assembler will exec the configured script with stdin piped through and emit its output verbatim, falling through to its own logic only if the delegate fails. Designed for cases like Happiness, where a richer bespoke assembler was running in parallel with the harness's own — producing two `<harness-context>` blocks per prompt.

### Migration for existing users (0.4.x → 0.5.0)

1. **Update:** `npx harness-harness@0.5.0 init --update`
2. **Old `unknown.jsonl` traces** remain on disk; new traces use `session-{id}.jsonl`. Both are readable by `analyze`.
3. **If you have a custom assembler in your project**, set `assembler.delegate` in `.harness/config.json` and remove the duplicate hook entry from `.claude/settings.json`.
4. **To opt out of autonomous promotion:** `{ "autonomy": { "enabled": false } }` in `.harness/config.json`. With the default gate (3 weeks above threshold + 5 sessions), no rule moves on day one of an upgrade — autonomy only kicks in once a rule has demonstrably been stable for several weekly analyses.

### Why this release matters

These four fixes turn harness-harness from "instrumented but blind" into "instrumented and observable." Before 0.5.0, the harness could detect rule effectiveness but you could not see what it did, why it didn't promote anything, or why summaries stopped appearing. After 0.5.0, every hook invocation is one queryable line in events.ndjson, and the harness can act on its own evidence.

## 0.4.0 (2026-04-14)

### Features

- **Semantic content verification** — New `content_includes` behavioral signal. Rules can verify that agent diffs contain required constructs (e.g., `content_includes: "\\btimingSafeEqual\\b"`). Matches produce a new `content-verified` evidence type scoring 1.0 (or 1.75 when combined with an explicit reference).
- **Rule pruning / write-back** — New `harness-harness rules prune` command. Identifies underrated and ghost rules, writes a review proposal, and on `--apply` rewrites the source files (with backups) and removes entries from `rules.yaml`. Never silent: two-step propose → apply flow.
- **Elo-unified promote/demote** — `weekly-analysis.js` now uses population-anchored thresholds (`mean ± σ`) derived from the Elo rating state. Falls back to the absolute `0.75` / `0.10` constants only when the rated population is under 10 rules. `formatProposals()` reports which threshold system was used.
- **Integration test coverage** — End-to-end tests for `rules ingest` (including nested CLAUDE.md ID uniqueness), propagation state roundtrip, daily-check → rule-rating persistence, and `rules prune` propose + apply.

### Privacy change

- Traces now capture the first 2KB of `Edit` / `Write` content as a base64-encoded `response_snippet` field. This enables `content_includes` verification. Users who want the v0.3.x behavior set `trace.captureResponseSnippets: false` in `.harness/config.json`.

### Migration

Run `harness-harness init --force` to regenerate hooks with the extended trace schema.

## 0.2.1 (2026-04-07)

### Bug Fixes — Multi-Repo & Team Support

This release fixes 10 bugs that prevented Harness Harness from working correctly when multiple developers share a repo. After this update, a second developer can clone a harness-initialized repo, run `init --local-only`, and have fully working context injection with personal overrides.

**Critical:**
- **Assembler now works without npm install** — The generated `hh-assembler.js` hook uses a multi-strategy import (bare specifier first, absolute path fallback) so it works in projects without `harness-harness` in `node_modules`
- **Partial budget overrides no longer clobber team values** — `parseRouteConfig` returns only explicitly-set budget keys; defaults are applied after merging (dev > team > defaults)

**Moderate:**
- **Fixed `\Z` regex anchor** — `loadWorkStatus` now uses `$` (valid JavaScript) instead of `\Z` (Python/PCRE only)
- **Developer identity in audit trail** — `markApplied` now writes "applied (date by developer)" to the overrides file
- **No more "undefined sessions"** — `formatProposals` uses fallback when session count is missing
- **Last `/tmp/` marker fixed** — `assembler-fallback.sh` session marker moved to `~/.cache/harness-harness/`

**Low:**
- **Relative paths in settings.json** — Hook commands now use `./.claude/hooks/...` instead of absolute paths
- **Atomic file locking** — `withFileLock` uses `O_EXCL` for race-free lock acquisition
- **Dead code removed** — Unused `loadFileToRules` function deleted
- **CLI accepts positional path** — `harness-harness init /path` now works (previously required `--project`)

### Migration

Existing users: run `harness-harness init --force` to regenerate hooks with all fixes.

## 0.2.0 (2026-04-06)

### Features

- **Automatic Daily Aggregation** — The Stop hook now checks if 24 hours have passed since the last analysis. If due, it runs the full pipeline inline: aggregate scores, generate proposals, auto-reorder routes, and clean up expired traces. No cron job or LaunchAgent needed.
- **Session Start Notifications** — The SessionStart hook checks for pending notifications and displays a one-liner ("Harness: N pending notification(s)") so users know when new proposals are available.
- **Notification System** — New `notifications.md` in `.harness/memory/` tracks daily analysis results for the next session to pick up.

### Changes

- `session-summary.js` (Stop hook) now calls `runDailyCheckIfDue()` after writing the session summary
- `session-start.sh` (SessionStart hook) checks `notifications.md` for pending items
- `init.js` substitutes `{{HARNESS_PACKAGE_DIR}}` in hook templates for dynamic imports
- `paths.js` adds `notificationsFile` path
- New public API exports: `runDailyCheckIfDue`, `runAggregation`, `getLastAggregationDate`, `writeNotification`
- New package export: `harness-harness/daily-check`

### Migration

Existing users: run `harness-harness init --force` to reinstall hooks with daily aggregation support.

## 0.1.1 (2026-04-02)

### Documentation

- Updated value proposition: "Coding agents harness LLMs — but who harnesses the coding agents?"
- New five-pillar framing: Focused, Updated, Reminded, Refueled, Learning
- Added technical documentation HTML page with architecture diagrams, hook lifecycle timeline, and self-improvement loop visualization
- Added disclaimer about Claude Code-only support
- Added hook compatibility FAQ to README

## 0.1.0 (2026-04-02)

First public release.

### Features

- **Smart Context Assembler** — Intent-based routing that classifies your message (frontend, backend, meta, general) and loads only relevant rules within a token budget
- **Trace Capture** — Every tool call Claude makes is recorded as a JSONL event with rule references, files touched, and outcomes
- **Effectiveness Scoring** — Each injected rule is scored at session end: 0.0 (ignored), 1.0 (referenced), 2.0 (prevented a mistake)
- **Weekly Analysis** — Aggregates scores across sessions, generates proposals to promote/demote rules, auto-reorders by effectiveness
- **Route Overrides** — Apply approved proposals to route configs (demotions, promotions, budget rebalancing)
- **Session Lifecycle** — Create, archive, and clean up session state directories with configurable retention
- **Trace Cleanup** — Delete expired raw trace files while preserving permanent summaries

### Hooks (7 Claude Code events)

- **SessionStart** — Creates session directory, injects git context and state on startup/resume/compact
- **UserPromptSubmit** — Smart Assembler with assembler-fallback safety net
- **PostToolUse** — Trace capture (all tools) + state nudge (Edit/Write)
- **Stop** — Session summary with effectiveness scores and slot utilization
- **PreCompact** — Saves working state snapshot before context compression
- **PostCompact** — Re-injects project identity, session state, and decisions after compaction
- **SessionEnd** — Catches missed Stop hooks, archives session state

### CLI Commands

- `harness-harness init` — Scaffold harness into any project (with `--merge`, `--replace`, `--trace-only` modes)
- `harness-harness health` — Effectiveness dashboard
- `harness-harness analyze` — On-demand weekly analysis with `--dry-run` and `--days` options
- `harness-harness apply` — Execute approved route override proposals
- `harness-harness cleanup` — Trace file retention management
- `harness-harness routes list` — List configured routes with budget breakdown
- `harness-harness routes create` — Create custom routes from templates

### Init Modes

- **Default** — Detects conflicting hooks, warns, installs alongside
- **--merge** — Explicitly installs alongside existing hooks
- **--replace** — Backs up existing UserPromptSubmit hooks, replaces with assembler
- **--trace-only** — Only installs tracing hooks (no context injection)

### Route Templates

- `general.md` — Default fallback for unmatched intents
- `coding-frontend.md` — Frontend/UI development
- `coding-backend.md` — Backend/API development
- `coding-meta.md` — Harness and tooling work
