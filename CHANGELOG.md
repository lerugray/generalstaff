# Changelog

All notable changes to GeneralStaff are documented here.

This project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
The format is loosely based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
in practice, entries prioritize
*why-it-shipped* over taxonomical neatness.

## v0.20.1 (2026-12-23)

- Stopping GeneralStaff at the exact moment it starts an engineer no longer leaves that engineer running. The stop signals (Ctrl-C, `kill`, a closed terminal) were only caught once the engineer was up, so a signal in that split second ended GeneralStaff alone. They are now caught before the engineer starts. A slow Linux test machine found it; three new tests hold the moment open and send each signal into it.
- The PowerShell launcher tests allow for a slow first start of PowerShell on a fresh Windows machine.

## v0.20.0 (2026-12-15)

### Check what made it into a build

Run `generalstaff branches --candidate HEAD` to see whether your current checkout includes each pending dispatch. You can also use a release tag or commit. The command leaves review decisions alone.

Automatic merges now pin the source and proposed merge commits. If either changes during verification, GeneralStaff stops and asks you to check the new commit.

### Coordinate workers on an order

- Use `orders claim ID --by WORKER` before starting a job. A second claim for that job fails. Use `--job NAME` to split an order into independent jobs.
- Claiming work leaves the progress clock alone. A MOVING verdict needs a citation to a later record.
- A short report now tells you how many alerts it omitted. Use `orders report --all-flags` to read all saved alerts without calling the judge or rewriting the report.

The spec gate also includes [#8](https://github.com/lerugray/GeneralStaff/pull/8), which checks what a task asks the worker to do.

## v0.19.1 — 2026-11-28

- Timeouts and STOP now wait until every process the engineer started is actually dead before reporting the cycle finished. Before, the wait ended the moment the kill signal was sent, so on a busy Linux machine a process that ignored the polite stop could still be alive for a split second after the cycle reported it gone (seen once in CI on Ubuntu, reproduced 4 times in 30 under load). On Linux the wait now reads /proc and treats a finished-but-unreaped process as dead; other platforms keep waiting for the group to empty.

## v0.19.0 — 2026-11-28

- The opt-in [orders tracker](docs/ORDERS-TRACKER.md) compares the owner's orders with the log and surfaces breaches and stalls, including when the judge is unavailable.
- Opt-in [door rules](docs/DOOR-RULES.md) refuse dispatch when a task requires a different model or worker and log each check.
- Review fixes in the orders tracker: `report` and `cycle` check the state lock again before they write `ORDERS-STATUS.md` or append an alert, so a run that lost the lock leaves nothing behind. An order that moves from STALLED to BREACH now produces a new alert. A header posted a second time is no longer offered to its own order as later evidence. An owner tag that starts or ends with a letter or digit matches whole words only, so `@ann` no longer matches `@anna`. The log, state and report paths are compared without letter case, so `orders-status.md` cannot be set as the log on macOS or Windows, where it would overwrite the report.
- Review fix in door rules: `*` in a model or worker pattern is matched without a regular expression. A pattern with many stars could stall the dispatch check for minutes on a long model name. Matching is otherwise unchanged, and `*` still does not match a line break.
- Hardening of the engineer log: subprocess output is now scanned for secrets a line at a time, and a private-key block as a whole, so a secret split across two reads from the pipe is still masked. A line is held until its newline arrives (or the process ends); a line over 256 KiB is cut where no secret-shaped match can span the cut. A private-key start marker with no end marker holds the output after it (up to 64 KiB); if the process ends first, that remainder is replaced by `[REDACTED:pem_private_key]`. If the scanner fails, the affected output is replaced with `[REDACTED:redaction_failed]` and a warning is logged, where before the raw output was written. The cycle still continues.

## v0.18.1 — 2026-11-07

Running the test suite can no longer commit your staged work, neither can GeneralStaff's own state commits, and CI is green again.

The cycle, session-start and session-end steps commit the dispatcher's `state/` folder. They used to stage `state/` and then commit the whole index, so anything else you had staged went into a "state: ..." commit with it. When the GeneralStaff root was a plain folder inside another repository, git committed that outer repository instead. About twenty test helpers set their root to a folder under `tests/fixtures/`, inside this repo, so running `bun test` with anything staged committed it.

- State commits now record only `state/`, and only when the root is the top level of its own git repository. Other staged changes stay staged and uncommitted.
- Test helpers that run full cycles or sessions now use a throwaway directory in the system temp folder (`tests/helpers/temp_dir.ts`).
- CI is green again. Two co-seat tests set a seat's deadline from a fixed date (2026-11-01) and then checked it against the real clock, so they began failing on 2026-11-02, the day after v0.17.0 shipped. They now use the fixed clock throughout. A new test fails any test file that pins a fixed date and also passes the real clock to the code under test, and CI runs the clock-injected co-seat suites a second time with the system clock 400 days ahead (`GENERALSTAFF_TEST_CLOCK_SKEW_DAYS`).
- A test preload (`tests/preload/real_checkout_guard.ts`, set in `bunfig.toml`) fails the run if any test moves HEAD or changes the index of the checkout it runs from. Set `GENERALSTAFF_SKIP_CHECKOUT_GUARD=1` to turn it off when you commit on purpose during a long run.

## v0.18.0 — 2026-11-07

A new spec-anchor gate checks each task against the owner's own words before it runs. Until now a stand-in could pass every review, because each review compared the work against the plan and none against the owner.

The existing verification gate checks a cycle against its task, and the judgment gate asks whether a task is slop. Neither reads what the owner asked for. The new gate does. Put the owner's words in `SPEC.md`, set `spec_gate: flag` or `spec_gate: block` on a project, and each picked task is compared against that file. The verdict is ON-SPEC, OFF-SPEC or UNCLEAR, and in `block` mode only ON-SPEC proceeds. It is off by default, and with `spec_gate: off` nothing runs. Guide: `docs/SPEC-GATE.md`.

- Config per project: `spec_gate: off | flag | block`, `spec_anchor` (default `SPEC.md`), `owner_docs`, `picture_first`. Optional task fields: `user_facing`, `owner_words`, `owner_quote`, `first_screen`. An `OWNER-ASK: "<words>"` line in a free-text card also counts. Owner words need at least three words. A fix that restores approved behaviour is simply not marked `user_facing`; the gate never reads a fix exemption from a title. A malformed value throws at load. Commented example in `projects.yaml.example`.
- The checker reads only the anchor and the card, is told to assume drift, and decides the kind of work (build, verify or ship) before the verdict. A user-facing build card with no owner words returns UNCLEAR without a model call. An `owner_quote` counts only if its text occurs verbatim in a file listed in `owner_docs`. A card that gives the user an easier stand-in for the experience the owner described is OFF-SPEC with `stand_in: true`.
- Only a normally completed reply with a valid verdict counts. A timeout, a non-stop finish reason, an empty reply or a malformed one is an `error`, which `block` mode treats as a refusal. A project with no anchor file logs a warning and proceeds, so list `SPEC.md` and the `owner_docs` in the project's `hands_off`. An anchor that resolves outside the project is not read.
- Verdicts are cached in `state/<project>/spec_checks.jsonl`, keyed on the prompt version, the anchor and the card. Errors are not cached. Each check adds a `spec_verdict` event to `PROGRESS.jsonl`.
- `GENERALSTAFF_SPEC_GATE_OVERRIDE="<reason>"` (or `--override`) lets a blocked card proceed. It needs a reason of at least three words, is logged as a `spec_override` event, and never passes a verdict with `stand_in: true`. A co-seat turn cannot use it.
- The checker model is the new `spec_checker` role in `provider_config.yaml`. Unrouted, it uses the inline OpenRouter path with `GENERALSTAFF_SPEC_GATE_MODEL`, which defaults to the judgment gate's model. OpenRouter and Ollama providers now pass back the finish reason when they have one.
- Adds `generalstaff spec check` (for a task, or for any card file against any anchor file; exit 0 ON-SPEC, 3 OFF-SPEC, 4 UNCLEAR, 1 could not check) and `generalstaff spec audit`, a drift report of every user-facing task with its owner words, latest verdict and overrides, for use before a launch.
- With `picture_first: true`, a user-facing build task needs a `first_screen` picture that exists, or it returns UNCLEAR.
- Fork-ledger resolutions carry `resolution_kind: ruling | seat_option`. `generalstaff forks resolve` stores a ruling only when it carries quoted owner words, and records a pick without words as a seat option.
- Documented practice, not enforced in code: looks judge intent and quote the owner's words (template in `examples/spec-gate/look-brief.md`), and client issues stay in the client's own words.
- Nothing changes for a project that leaves `spec_gate` off. The judgment gate and the reviewer behave as before.

## v0.17.0 — 2026-11-01

Co-seats keep a fleet moving while nobody has a session open, a review that did not complete can no longer pass, and auto-merge checks the tree it actually lands.

A review that did not really happen can no longer count as a pass. A diff over the reviewer's size cap is no longer cut and reviewed anyway: it goes to a reviewer whose cap fits, or the review fails. A `claude -p` reviewer that exits nonzero, is killed, or hits the time limit now fails even if it printed a verdict, so the fallback reviewer runs and a quorum drops that voice. OpenRouter and Ollama reviews that stop for any reason other than a normal stop (such as the output limit) fail, and both now time out instead of hanging. Failures are typed (`input_delivery_failed`, `nonzero_exit`, `reviewer_timeout`, `empty_response`, `token_limit`, `provider_error`) and logged with the exit code or stop reason and the diff sizes. The default cap is 50,000 characters. A diff over the cap now fails review (and that cycle's commits roll back) instead of being reviewed half-read. To raise the cap set `GENERALSTAFF_REVIEWER_MAX_DIFF_CHARS=200000`, or `GENERALSTAFF_REVIEWER_MAX_DIFF_CHARS_<PROVIDER>`, or `max_diff_chars` on a quorum reviewer. `GENERALSTAFF_REVIEWER_TIMEOUT_MS` sets the reviewer time limit.

Auto-merge now checks the combined tree when HEAD has moved since the bot's work was verified, leaving HEAD unchanged if that check fails (reported in #7). Session-end merges use the same check and record their result in the audit log.

Co-seats: a headless orchestrator seat that keeps a fleet moving while nobody has a session open, with every safety rail enforced in code rather than in a prompt.

- A small driver with no model in it, `generalstaff co-seat run`, wakes one bounded agent turn when a cycle finishes, an Aide inbox gets a row, an outside sentinel file appears, or a heartbeat is due. The turn reads a standing brief and a state file, acts inside declared authority, rewrites the state file and ends. Anything only a person can decide is parked for them. Guide: `docs/CO-SEATS.md`; templates and scheduler examples: `examples/co-seat/`.
- Cycles stay the only way code lands. A seat starts gated cycles, verifies outside work with `cycle verify`, and reads verdicts with `cycle result --json`. It adds no merge path, and a seat may list an `auto_merge` project only when its config says `authority.land: true`.
- Rails that hold without trusting the turn: meters that fail closed (any error or unreadable output reads as 100 percent used), ordered runners with fallback, a local, fleet and remote STOP that also kills a running turn within seconds, a single-instance lock, a deadline you extend on purpose, and a config pin that holds turns when the seat's own config, its projects' config or the brief changes.
- Adds `generalstaff co-seat init|go|extend|stop|status|watchdog|run|park`. `watchdog` is meant for cron, a systemd timer, launchd or Task Scheduler. `park` writes to the same fork ledger as autonomous mode, so parked items show in `generalstaff forks` and the dashboard, and it enforces a per-day cap.
- With `GS_CO_SEAT=1` set for a turn, `generalstaff start`, `session`, `autonomous`, `welcome`, `engineer-benchmark`, `co-seat go`, `co-seat extend`, `co-seat run` and `co-seat watchdog` refuse. `cycle`, `cycle verify` and `cycle-redo` refuse a project outside the seat's list (and a repeated `--project`), `aides say` and `co-seat park` count against daily caps, and every one of these first checks the config still matches the pin `go` recorded. A turn cannot lift a stop, extend its own life or widen its own authority.
- Config: co-seats are declared under `dispatcher.co_seats` in `projects.yaml` (a commented example is in `projects.yaml.example`). A malformed block throws at load. Every turn's full prompt, events, runner, meter reading and outcome are written to `state/_co-seat/<id>/turns.jsonl`.
- A driver that dies does not leave its turn running: the turn's pid is recorded and the next driver or `co-seat stop` kills it. A turn that fails to start hands its events to the next one. A running turn is also stopped at the deadline.
- Out of scope: releases, deploys, publishing, a model-run merge path, and killing a turn when a meter crosses its limit mid-turn.

## v0.16.1 — 2026-10-26

Verify-only now passes on Linux, macOS and Windows, and it is more careful about the processes it stops.

- CI is green on all three platforms again. Test stubs are cross-platform and PATH uses the platform's own separator. (#2)
- On abort, verify-only stops the whole git process tree it started on Windows. (#2)
- The verify-only CLI meets the GeneralStaff desktop app's verify-gate contract, checked against the real CLI. (#3)
- Process-group handling parses `/proc/<pid>/stat` safely, works on systems that hide other users' processes, and never signals its own group. When it can't prove its processes are gone, the receipt says so. (#3)
- `generalstaff cycle result --json` no longer crashes on an unreadable receipt artifact. It exits 1 with a `receipt_evidence_unreadable` error. (#5)
- Windows: a git process that had already finished is no longer reported as "could not be started". A reap that can't be proven reports `git_reap_failed`. (#6)

## v0.16.0 — 2026-09-29

You can now run the gate on work GeneralStaff didn't write: your own change, or one from Claude Code, Cursor or another agent. You get the same checks and a receipt.

A frozen, machine-readable cycle result for tools that must not guess a verdict.

- Adds `generalstaff cycle result <cycle-id> --json`, which emits the versioned `cycle-result/v1` document (contract and JSON Schema in `docs/contracts/`). It reports `passed` only when the cycle's own verification and reviewer records both pass for the same recorded patch, checkout, branch and base revision; anything missing, conflicting, malformed or changed since reads `unavailable` or `stale_uncertain`.
- `cycle_end` now also records `patch_digest`, `checkout_path`, `branch` and `base_revision` (additive fields). Cycles recorded before this change can never read `passed`.

Verify a change you have not committed.

- Adds `generalstaff cycle verify`: verifies a snapshot of an uncommitted change in an isolated worktree and writes a `cycle-result/v1` receipt bound to that snapshot. It runs the project's verification command and the reviewer and nothing else; no engineer, advisor, judgment gate or bot can be reached from it, and it never writes to the checkout. Hands-off matches are recorded on the receipt rather than failing the change. The command has its own time budgets, owns and reaps the verification command's process group, and writes its terminal record on every path (timeout, signal, error).
- Adds `generalstaff changeset bundle`, which snapshots a checkout's uncommitted change (tracked changes plus untracked, non-ignored files) into a patch bundle and prints its `gs-patch-digest/v1` digest. Contract and test vectors: `docs/contracts/gs-patch-digest-v1.md`, `tests/fixtures/gs-patch-digest-v1/`. Workflow, flags, exit codes and refusals: `docs/contracts/verify-only-cycle.md`.
- `cycle-result/v1` gains optional fields (`identity.patchDigestAlgorithm`, `evidence.bundlePath`, `verify`) and an algorithm-aware digest recompute. Cycles that record none of them read exactly as before; the autonomous `cycle` path is unchanged.
- The reviewer prompt gains an optional verify-only section (absent, and byte-identical, everywhere else), and `ReviewerResult` an optional `provider` field.
- Verify pins your global git excludes file for each git call it makes and records the file's path and SHA-256 in the receipt. A globally ignored `.env` stays out of the bundle.
- If verify can't prove that the verification command's processes have all exited, the check fails.
- Adds `--verification-timeout`, `--reviewer-timeout` and `--overall-timeout` (defaults 600, 300 and 900 seconds). Verify refuses an overall timeout below the other two combined, before it runs anything. `docs/contracts/verify-only-cycle.md` gives the worst-case wall clock.
- The receipt flags a check whose temporary worktree verify couldn't remove.
- Stopping or interrupting a check also stops the git processes it started.

## v0.15.0 — 2026-09-25

Aides: persistent agents beside the fleet.

- Adds optional Aides registry, door messaging, append-only inbox records, CLI commands, and a read-only dashboard section. Aide credentials stay outside GeneralStaff; Aide-authored code enters through the existing verification gate.

## v0.14.0 — 2026-09-07

Parallel-cycle reliability and clearer operating guarantees.

- Concurrent cycle finalizers update fleet counters through a per-file transaction,
  preventing lost updates inside one GeneralStaff process. Atomic writes also
  serialize replacements of each destination to avoid Windows rename contention.
  They use exclusive temporary files and clean them after failed writes or renames.
- STOP reaches every registered engineer. A fresh check prevents a preparing
  sibling from launching after STOP. On Unix, owned engineer process groups
  receive termination and escalation; engineer completion waits for cleanup,
  including descendants whose leader has already closed its output streams.
  Dispatcher signal/exit cleanup covers those owned groups. Windows retains
  its `taskkill /T /F` path.
- Fleet persistence failures still attempt project-state reset and worktree
  cleanup, then surface the original failure.
- Adds the previously unreleased OpenRouter provider adapter for registry-routed
  digests, cycle summaries and classification. It uses the configured model and
  a named environment variable for its API key; default routes remain Ollama.
  Thanks to Daniel Liu for the adapter contribution.
- Documents the actual merge/push boundary: autonomous execution inherits
  `auto_merge`; automatic local merging is off by default. There is no built-in
  dispatcher push stage or general remote-access restriction on configured tools.
- Replaces the obsolete free-model example with an explicit provider model choice
  and corrects stale project instructions. Default provider routes are unchanged.

Fleet transactions serialize within one process; they are not cross-process
locks or a durable database. Verification and operator-configured scope gates
remain in place.

## v0.13.0 — 2026-08-23

Trust-surface release, driven by an external cold read of the repo. No gate-behavior changes.

- **Subprocess logs are now secret-redacted.** Engineer and verification subprocess output
  passes through the same secret scanner used for diffs before anything is persisted
  (`[REDACTED:<kind>]` markers); a scanner failure warns loudly instead of failing the cycle.
  SECURITY.md's absolute "never logs" claim narrowed to what the code actually guarantees.
- **Site copy corrected.** "Source never leaves your machine" and "stop reading diffs"
  replaced with claims that are literally true; site version references un-stuck from v0.8.0.
- **CI now proves the cross-platform claim.** Three-OS matrix (Ubuntu/macOS/Windows) plus
  installer smoke jobs on Ubuntu and macOS.
- **Installer pinned.** install.sh defaults to the latest release tag (not mutable master)
  with a frozen lockfile; branch override remains explicit.
- **docs/COMPATIBILITY.md.** One page for the CLI / Desktop / dashboard / Hammerstein
  relationship, plus a mode-by-mode push-guarantees table — including one honestly
  UNRESOLVED row where README and DESIGN disagree about autonomous-mode remote pushes.
- Workshop residue (lane reports) moved out of the repo root to docs/internal/.

## [0.12.0] — 2026-08-10

- Added optional `claim_battery_command`, a third verification stage that runs
  after `player_path_command` (or after `verification_command` when player
  path is unset) and fails the cycle on a non-zero exit. Exit 0 means every
  enumerated claim-vs-screen verdict is TRUE; GeneralStaff does not author
  the battery — the project does.
- Added the claim-vs-screen battery convention: enumerate claims from
  changelogs / defect-fix lists / send-gate features, drive real input to
  the claimed moment, require before/after delta pairs, hash-guard identical
  frames as auto-FALSE, refute-first judges that look at the images, and
  dual-assert option lists in DOM and pixels.
- Documented ordering with `customer_facing_smoke`: unit verification first,
  player path second, claim battery third, and the optional public-facing
  smoke last. Absent `claim_battery_command` remains a clean no-op.

Verified locally at 2,226 passing + 4 skipped across 2,230 tests, 0 failing.
CI is the source of truth as the suite changes.

## [0.11.0] — 2026-08-09

- Added optional `player_path_command`, a second verification stage that runs
  after `verification_command` and fails the cycle on a non-zero exit. It lets
  a project put a project-authored shipped-artifact user-path probe under
  GeneralStaff management; GeneralStaff does not claim to supply the probe.
- Added the player-path verification convention and a fail-loud reference
  skeleton that stages outside the repository, hashes the exercised copy,
  drives adapter-provided real input, and emits evidence-gated JSON.
- Documented ordering with `customer_facing_smoke`: unit verification first,
  player path second, and the optional public-facing smoke last.

Verified locally at 2,214 passing + 4 skipped across 2,218 tests, 0 failing.
CI is the source of truth as the suite changes.

## [0.10.0] — 2026-07-29

Two new engineer providers, both subscription CLIs you authenticate yourself:
`engineer_provider: codex` runs cycles on the OpenAI Codex CLI (`codex exec`,
workspace-write sandbox), and `engineer_provider: kimi` runs them on Moonshot's
kimi-code CLI (`kimi -p`). Both follow the grok pattern — your own login, no
API keys passing through GS, commit handling stays on the GS side. Marked
experimental until they accumulate real-cycle mileage.

Also in this release: a README freshness pass. The tested-configurations
section now reflects reality (daily dogfood on macOS since June; Windows
carried the first ~220 verified cycles and remains supported), the
multi-provider and BYOK claims are stated plainly, and the dogfooding section
notes the 30+ project fleet the same discipline runs beyond this repo.

13 new provider tests; suite verified locally at 2,207 across 80 files, 0
failing.

## [0.9.0] — 2026-07-26

The gate fails closed. Worktree/SHA preflight failures and rollback failures
now block the project for the session instead of continuing. Diff checks
handle C-quoted and renamed paths without quote/rename gaps, Bash is removed
from the reviewer, and likely secrets are masked in persisted artifacts and
reviewer egress. (Backfilled entry: this release shipped 2026-07-26 without a
changelog entry or manifest bump; recorded 2026-07-29.)

## [0.8.0] — 2026-06-22

Autonomous mode. GeneralStaff has always *executed* the tasks you queue —
dispatch, verify, review, gate the merge. This release adds the step in front:
it can now propose its own work, judge it, and either run it or route the
decision to you. Opt-in, default-off; existing projects behave identically.
Current test coverage is reported in the Unreleased baseline above and by CI.

### Added

- **Autonomous mode (`gs autonomous`).** For each project that opts in
  (`autonomous: { enabled: true }`), a run does four things: **SURVEY** its
  real state (MISSION + git log + already-queued tasks), **SCOPE** concrete
  next work via an off-cap model, run the Hammerstein **GATE+CLASSIFY** (the
  same judgment gate from v0.7.0, now also tagging each item BOT-SAFE vs
  DESIGN-FORK in one call), then **ROUTE**: bot-safe work gets dispatched
  through the normal cycle; taste/scope/revenue/legal calls — and anything held
  back on a live product — land in a ledger for you. The point: the parts of a
  portfolio that need a human decision surface as decisions, and the mechanical
  parts get done, without you having to drive each one.
- **Two modes, safe by default.** `gs autonomous` previews — it scopes,
  gates, and writes the decision ledger but dispatches nothing. `gs autonomous
  --execute` dispatches the bot-safe work through the existing cycle (engineer →
  verification gate → reviewer → bot branch), reusing every safety rail
  unchanged. It **never pushes or merges** — dispatched branches land in a
  dispatch-ledger and the merge stays your call. `--cycle-dry-run` runs the full
  dispatch path with the engineer as a no-op, for a zero-cost trial of the
  wiring.
- **Live-product rail.** Projects marked `live: true` are revenue surfaces:
  even their bot-safe work is held for review rather than auto-run, unless you
  pass `--live-dispatch` (a separate, tighter cap; still branch-only,
  never pushed). Mirrors the rail that's been running the standalone fleet loop.
- **`gs forks` / `gs branches`.** Review surfaces: `forks` lists the pending
  decisions awaiting you (design-forks + live-held); `branches` lists the
  auto-dispatched branches awaiting review+merge. Both ledgers dedup across runs
  and preserve resolved entries so nothing re-surfaces once you've handled it.
- **Config: an `autonomous:` block** on a project (`enabled`, `scoper_model`,
  `scope_count`, `live`) and on the dispatcher (fleet defaults +
  `dispatch_cap` / `live_dispatch` / `live_dispatch_cap`). BYOK per Hard Rule 8:
  the scoper and gate run on your `OPENROUTER_API_KEY` (default model
  `qwen/qwen3.6-plus`, well under a cent per call). The ledger DATA files are
  gitignored — the machinery is public, which projects you run and what they
  decide is yours.

### Notes

- Default-off everywhere: a project without an `autonomous:` block is never
  surveyed or scoped — zero overhead, identical behavior to v0.7.x.
- Dispatch reuses `cycle.ts` deliberately (not a separate executor), so the
  reviewer, hands_off enforcement, and `PROGRESS.jsonl` audit trail all apply to
  autonomously-generated work exactly as they do to hand-queued tasks.

## [0.7.2] — 2026-06-16

A reviewer-signal fix. Current test coverage is reported by CI rather than
frozen in this historical entry.

### Fixed

- **A genuinely-completed cycle could be rolled back as false "scope drift"
  (gs-332).** The reviewer judges scope-match partly from which task the cycle
  marked done — a signal derived only from the bot/work committed diff of
  tasks.json. But the `task done` CLI resolves tasks.json via `getRootDir()` =
  the process cwd, and engineers run it with cwd = the worktree, so the status
  flip lands in the *worktree's* tasks.json, which isn't always in the committed
  diff (state/ may be hands_off, or the path is a junction to a file outside the
  repo). A real completed task could therefore be rolled back as unclaimed work.
  `detectMarkedDoneTasks` now falls back to reading the resolved tasks.json
  (worktree → project-local → GS-root) for the attempted task's status —
  additive, only consulted when the committed diff carries no done-marking
  (`findDoneTaskAcrossLayouts`, unit-tested). Surfaced by the v0.7.1
  grok-provider demo: grok built a complete, verified Snake game every run, but
  the cycle kept rolling back until this landed. Engine-agnostic.

## [0.7.1] — 2026-06-16

Adds a third engineer provider. Backward-compatible; existing projects behave
identically. 2,111 tests passing.

### Added

- **`grok` engineer provider.** Set `engineer_provider: grok` on a project to
  run the engineer half of each cycle on xAI's [Grok CLI](https://x.ai/cli)
  instead of `claude -p` or aider. As with the aider provider, GS generates the
  full invocation internally (worktree setup → deps → repo-context → CLI →
  exit) and the `engineer_command` field is ignored.
  - **Billed to your flat-rate grok.com subscription — no per-token cost, no
    Claude-quota burn.** Auth is the CLI's own `grok login` (`~/.grok/auth.json`)
    or a `GROK_DEPLOYMENT_KEY` env var (Hard Rule 8 BYOK); there is no API key
    to pass.
  - Runs headless and autonomous (`grok --single … --always-approve`). Default
    model `grok-composer-2.5-fast`; override via `engineer_model` (`grok-build`
    is the reasoning variant) or per-task `task.engineer_model`.
  - Pre-req: `curl -fsSL https://x.ai/cli/install.sh | bash`, then `grok login`.
    Docs: README + `projects.yaml.example`.

## [0.7.0] — 2026-06-16

One framework feature, opt-in and backward-compatible. A `projects.yaml`
unchanged from v0.6.x behaves identically — the gate is off by default.
2,105 tests passing.

### Added

- **Pre-cycle judgment gate.** A lightweight, self-contained slop screen.
  Set `judgment_gate: flag` (or `skip`) on a project and — after the picker
  resolves the next task, before the engineer spends a cycle's tokens — GS
  runs the canonical Hammerstein system-prompt against the picked task: is it
  *load-bearing* toward the project goal, or *stupid-industrious* slop (effort
  that pattern-matches progress but doesn't advance it)? Verdict KEEP /
  REJECT, logged to `PROGRESS.jsonl` as a `judgment_verdict` event.
  - `off` (default) — disabled, zero overhead.
  - `flag` — log the verdict, proceed regardless (advisory).
  - `skip` — on REJECT, skip the cycle (`cycle_skipped`, reason
    `judged_stupid_industrious`); the task stays bot-pickable for next cycle.

  Flag-first by design: the framework calls itself "not a veto," and the
  load-bearing-vs-slop boundary is genuinely contestable on borderline tasks,
  so the default never blocks legitimate work. It fills the gap the reviewer
  can't: the reviewer is *post*-execution (is the code correct?); this gate is
  *pre*-execution (is the task the right shape?). Previously the bot could
  spend a whole cycle writing correct code for a wrong-shaped task and the
  reviewer would pass it.

  Inline OpenRouter (`qwen/qwen3.6-plus` by default; override via
  `GENERALSTAFF_JUDGMENT_GATE_MODEL`), well under a cent/task, ~10-20s/cycle.
  No external binary — just `OPENROUTER_API_KEY` (Hard Rule 8 BYOK; same key
  the OpenRouter reviewer already uses). Graceful no-op: a missing key, fetch
  failure, timeout, or unparseable verdict all proceed — only an explicit
  REJECT under `skip` ever blocks a cycle. Composes with the external-CLI
  `advisor` (both can run). The Hammerstein system-prompt is vendored verbatim
  from the public, AGPL-3.0 [Hammerstein framework](https://github.com/lerugray/hammerstein)
  at `src/prompts/hammerstein_gate.md`. Full docs:
  [`docs/JUDGMENT-GATE.md`](docs/JUDGMENT-GATE.md).

  Proved out in the `wintermute` experiment — the gate reliably separates
  load-bearing from slop on clear-cut cases and is contestable only on
  genuinely borderline items. That result is single-model on a toy goal; a
  frontier-model pass is a documented v2 candidate. The gate earns its keep
  most where tasks are vaguer or auto-generated; for a hand-curated
  `tasks.json` it's a mostly-quiet safety net.

## [0.6.0] — 2026-06-03

Two framework features, both opt-in and backward-compatible. A
`projects.yaml` unchanged from v0.5.x behaves identically. 2,077 tests
passing.

### Added

- **Multi-reviewer quorum review.** Add a `review:` block to any project
  to replace the single-reviewer gate with two or more independent voices
  run in parallel and synthesized into one verdict. Each entry declares a
  `provider`, optional `model`, `fallback`, and `label`. Two policies:
  `conservative` (any blocker holds the merge; the default, safest when
  `auto_merge: true`) and `majority`. `min_real_reviews` (default 2) sets
  the floor for a genuine quorum: if fewer voices respond without error,
  GS falls back to single-reviewer and says so in the audit log rather
  than presenting one survivor as if vetted by many. Absent `review:` is
  the existing single-reviewer behavior, bit-for-bit. (db77c28)
- **Repo-structure map + agent self-planning on every engineer dispatch.**
  Every cycle injects a ranked structural map of the repo at the top of
  the engineer prompt (`aider --show-repo-map`, capped at ~700 tokens),
  then has the agent plan its own work before touching files, with no
  human plan-approval. The map is best-effort: if it can't be built, the
  cycle dispatches exactly as before. The `hands_off` list and the
  verification gate still bind regardless of the agent's plan. All
  engineer providers (claude, aider, GSD). (e445062 / 736514d)

### Ops / marketing

Landing page (GitHub Pages), itch.io page plus cover and banner, CI
deploy workflow. Framework behavior unchanged.

## [0.5.0] — 2026-05-19

A backlog-clearing release: the 17-task `interactive_only` queue triaged
to zero. Three fixes, four opt-in features, two docs.

### Fixed

- **The pre-cycle advisor never ran.** v0.4.0 shipped the advisor — the
  `AdvisorConfig` type, `src/advisor.ts`, the `cycle.ts` call site — but
  `src/projects.ts` never parsed the `advisor:` key out of
  `projects.yaml`. So `project.advisor` was always `undefined`, and the
  advisor block was dead on every project and every engineer_provider
  since v0.4.0. `projects.ts` now parses and validates it. (gs-329)
- **Heartbeat watchdog kill-loop.** The supervisor's 2-second watchdog
  poll killed a stuck session but never cleared its own interval — so if
  the child did not die on the first `killProcess`, the poll re-fired
  every 2s, re-logging "killing stuck session" indefinitely. New
  `escalatingKill`: kill, 5s grace, one escalated retry, then a loud
  `process.exit(1)` hard-stop. The watchdog can no longer spin. (gs-328)
- **`run_bot.sh` lost task-done status changes.** The embedded engineer
  prompt told the bot to mark a task done *after* its final commit. The
  dispatcher detects completed work by diffing committed `tasks.json`, so
  a post-commit status write was never seen and was discarded at worktree
  teardown. Reordered: mark done, `git add -A`, commit. (gs-289)

### Added

- **`engineer_claim_timeout_minutes`** — optional per-project early-kill.
  If the engineer emits no task-claim signal within N minutes it is
  killed early instead of burning the full cycle budget on a run stuck at
  task selection. Opt-in; the budget timer is unchanged. (gs-302)
- **`customer_facing_smoke`** — optional shell probe run after
  `verification_command` on `public_facing` projects. A non-zero exit
  fails the cycle regardless of the reviewer verdict. The hard gate the
  rg-017 incident asked for: a `verified` verdict on a customer-facing
  project should mean the customer surface was loaded, not just that unit
  tests passed. (gs-316)
- **`register --scaffold`** — `register` now idempotently appends the
  GeneralStaff integration entries (`state/`, `bot_status.md`,
  `.bot-worktree/`) to the target project's `.gitignore`. `--no-scaffold`
  opts out. (gs-305)
- **`task from-journal`** — a new `task` subcommand that surfaces journal
  bullets (via the gs-312 affinity scanner) as task proposals: accept /
  dismiss / edit / skip per bullet. Rule-based and local — no LLM, no
  network. Opt-in; requires a `journal:` project config. (gs-313)

### Docs

- `docs/internal/CUSTOMER-FACING-SMOKE-DESIGN-2026-04-24.md` — the
  rg-017 post-mortem and the design behind `customer_facing_smoke`. (gs-317)
- `docs/CLAUDE-WORKFLOWS.md` — the bite-sized, one-decision-at-a-time
  surfacing workflow for interactive sessions over a fleet. (gs-326)

No breaking changes. Every new feature is opt-in; a `projects.yaml`
unchanged from v0.4.x behaves identically.

## [0.4.1] — 2026-05-14

Hotfix to v0.4.0 after the first real heartbeat smoke test surfaced
two issues:

1. `runCycle()` in `src/heartbeat/dispatch.ts` constructed the
   `bun src/cli.ts cycle` command with `--project=${project}`
   interpolated inline. Bun's `$` shell template treats that as TWO
   tokens (`--project=` literal + `${project}` quoted), which fails
   parseArgs with ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL. Fix: build
   the full `--project=X` string outside the template, interpolate
   as one token. Empirically verified.

2. The heartbeat-mode agent went off-script when its Bash call
   errored — read source files, ran diagnostic commands, started
   editing `dispatch.ts` to fix the bug itself. That's exactly the
   layer separation the heartbeat router is supposed to prevent
   (engineering happens in the cycle, with hands_off + reviewer;
   the router is upstream of that safety net). Tightened
   `scripts/heartbeat-system-prompt.md` to put hard rules at the
   top + an explicit "on Bash error, write one outbox line and
   STOP" rule. Added `--tools Bash` to the supervisor's claude
   invocation so the router literally can't Read/Edit/etc.
   Defense-in-depth.

3. Bumped supervisor's `--permission-mode` from `auto` to
   `bypassPermissions`. Auto still surfaced a tool-permission
   prompt on first Bash use during the smoke test. Router runs
   one of five known dispatcher commands; the cycle downstream has
   its own permission posture.

No breaking changes. Existing v0.4.0 users on `enabled: false`
configs see no behavior change.

### Changed

- `src/heartbeat/supervisor.ts`: launch flags tightened to
  `--permission-mode bypassPermissions --tools Bash` (with rationale
  inline in the source).
- `src/heartbeat/dispatch.ts`: `runCycle` constructs `--project=X`
  outside the bun template.
- `scripts/heartbeat-system-prompt.md`: rewritten — hard rules
  promoted to top, "stop-on-error" added, tool surface declared
  explicitly.

## [0.4.0] — 2026-05-14

v0.4.0 ships two interconnected features that emerged from a single
2026-05-14 home-PC drive session: **24/7 heartbeat-mode dispatch** (an
event-driven outer launcher that sidesteps Anthropic's 2026-06-15
`claude -p` SDK-billing carve-out) and an **optional pre-cycle
Hammerstein advisor** layer (wires the manual `h audit "<plan>"`
pattern into the dispatcher between picker and engineer). Both are
additive, opt-in, and rollback-by-disabling. 2,034 tests passing, no
breaking changes.

### Added

- **Heartbeat-mode dispatch (gs-326).** New `src/heartbeat/` module
  keeps an interactive Claude Code session alive via the Stop-hook
  contract, watches `io/inbox.jsonl` for action messages, restarts
  the child for fresh context per message (same property `-p`
  provides), bills against the regular subscription instead of the
  SDK pool. Action vocabulary: `run_cycle <project>`,
  `run_session [--max-cycles=N]`, `digest`, `status`,
  `manual <text>`. Architecture inspired by
  [Siigari/claude-heartbeat](https://github.com/Siigari/claude-heartbeat)
  (MIT, 2026-05-13); this is a TypeScript port + GS-aware action
  dispatcher.

  Launchers: `scripts/heartbeat-run.ps1` (Windows),
  `scripts/heartbeat-run.sh` (Unix). Inbox CLI:
  `bun scripts/heartbeat-inbox.ts <action> [args]`. Settings
  isolated to `scripts/heartbeat-settings.json` — passed via
  `--settings`, doesn't affect normal interactive sessions on the
  repo. Watchdog default 30 min (covers 5-15 min cycles); fsync'd
  state writes; orphan reaper; graceful shutdown.

  Coexists with existing scheduled-task dispatch; rollback is "stop
  the supervisor." Full setup, action protocol, ToS framing:
  [`docs/HEARTBEAT.md`](docs/HEARTBEAT.md).

- **Pre-cycle advisor layer (gs-327).** Optional `advisor` block on
  `ProjectConfig`. When `enabled: true`, GS shells out to the `h` CLI
  (Hammerstein) between picker and engineer with the proposed task
  plan + bounded recent-cycle history; verdict lands in
  `PROGRESS.jsonl` as `advisor_verdict` event. With `gate: true`, a
  `block` verdict skips the cycle (`cycle_skipped: advisor_gated`).

  Defaults: off (zero overhead when not configured), provider
  `hammerstein`, timeout 90s, history capped at 3 cycles
  (Hammerstein-audit recommendation). Latency: ~60s typical per
  cycle when enabled — acceptable for 10-15 min cycle work, disable
  for 30s mechanical jobs. v1 supports only `provider: hammerstein`;
  multi-provider direct routing deferred to v2.

  Pre-flight `h audit` of the advisor plan itself ran 2026-05-14
  with verdict "ship with modifications"; modifications landed
  (history cap, gate as project-level Boolean, fixed verdict schema,
  latency bound). Full setup: [`docs/ADVISOR.md`](docs/ADVISOR.md).

### Changed

- README status line bumped to v0.4.0 + 2,034 tests.
- README adds dedicated sections for heartbeat + advisor.
- `projects.yaml.example` documents the `advisor` block.
- `.gitignore` excludes `io/` (heartbeat runtime state, per-machine).

### Internals

- New `src/types.ts` additions: `AdvisorConfig`, `AdvisorVerdict`,
  `AdvisorVerdictKind`, `AdvisorProvider`. New ProgressEventType:
  `advisor_verdict`.
- New `src/advisor.ts` (advisor module, ~210 lines).
- New `src/heartbeat/{types,hook,supervisor,dispatch}.ts` (~500
  lines).
- Cycle.ts integration: ~50 new lines around step 3a; dynamic-imports
  `getRecentCycles` from state so test mocks aren't forced to enumerate
  every export.

## [0.3.0] — 2026-05-08

v0.3.0 ships the phased autonomous progression arc that was on the
v0.2.0 deferred list (Phases A → B → B+ all in this release), plus a
weak-streak circuit breaker, an inventory-audit CLI, configurable
empty-cycle limits, structured engineer task-claim plumbing, and the
contributor docs the public-launch posture needed (QUICKSTART, SECURITY,
a pre-PR checklist). 44 commits since v0.2.0, no breaking changes.

### Added

- **Phased autonomous progression — Phase B+** (2026-05-04). Three
  follow-ons to Phase B:
  - **Opt-in auto-advance.** Set `auto_advance: true` at the top of
    `ROADMAP.yaml` (sibling of `current_phase`) to have the
    session-start detector run the equivalent of `gs phase advance`
    automatically when criteria pass. Default off (preserves the
    Phase B "commander gate" by default). Emits a distinct
    `phase_auto_advanced` event so the audit log can tell auto vs.
    manual advances apart.
  - **Multi-phase rollback CLI.** New `gs phase rollback
    --project=<id> --to=<phase> [--force]` walks back to a prior
    phase, popping `completed_phases` entries until the target is
    re-opened. `--force` allows targeting a phase that's not in
    `completed_phases` (sets `current_phase` directly). Does NOT
    remove already-seeded tasks — the commander cleans those up
    via `gs task done`/`task rm` if needed. Emits `phase_rolled_back`.
  - **Tasks templates with placeholder expansion.** New
    `tasks_template:` field on phases, same shape as `tasks:` but
    string fields support `{phase_id}`, `{prev_phase}`,
    `{project_id}`, `{date}`, `{datetime}` placeholders that
    resolve at advance time. Unknown placeholders fail at
    `loadRoadmap` time (typos surface immediately). Literal
    `tasks:` and templated tasks both seed into the queue on
    advance. Lets a single roadmap declare boilerplate that adapts
    per-phase.

  Two new PROGRESS.jsonl event types: `phase_auto_advanced`,
  `phase_rolled_back`. Full reference in
  [`docs/conventions/roadmap.md`](docs/conventions/roadmap.md).
- **Phased autonomous progression — Phases A + B** (`gs phase`
  command, `gs view phase-ready` view, `state/<project>/ROADMAP.yaml`
  schema, `PHASE_STATE.json` runtime tracker, `PHASE_READY.json`
  session-start sentinel). Projects can declare phased campaigns
  upfront with per-phase goals, completion criteria, and literal
  task seeding. The dispatcher detects ready phases at session
  start; the commander still advances manually via `gs phase
  advance` (auto-advance is intentionally OFF — the design's
  "commander gate" approach). v1 evaluates `all_tasks_done` and
  `custom_check` criteria; `launch_gate` / `git_tag` /
  `lifecycle_transition` are accepted by the schema but return
  "not implemented in v1." Three new event types in PROGRESS.jsonl:
  `phase_complete`, `phase_advanced`, `phase_ready_for_advance`.
  Full schema reference in
  [`docs/conventions/roadmap.md`](docs/conventions/roadmap.md);
  original design at
  [`docs/internal/FUTURE-DIRECTIONS-2026-04-19.md`](docs/internal/FUTURE-DIRECTIONS-2026-04-19.md).
  *Why:* the dispatcher previously required a human to hand-queue
  each wave of tasks. With phased roadmaps the commander writes
  the campaign once, the dispatcher detects when criteria pass at
  session start and writes a sentinel + emits an event, then the
  commander advances at phase boundaries to seed the next wave.
  Removes the reseed driver from the critical path of long-running
  autonomy.

  CLI surface:
  - `phase init --project=<id> [--force]` — scaffold a starter
    ROADMAP.yaml.
  - `phase status --project=<id> [--json]` — show current phase
    + per-criterion pass/fail.
  - `phase advance --project=<id> [--force]` — evaluate criteria,
    advance + seed next phase tasks if pass; clears the
    PHASE_READY.json sentinel on success.
  - `view phase-ready [--json]` — list of projects with a sentinel
    file present, sorted oldest-detected first.

  Originally listed v0.3.0 deferrals (auto-advance, rollback,
  templates, dashboard rendering, advance button, LAUNCH-PLAN.md
  gate, evaluators) all landed in this release — see Phase B+ entry
  above and the dashboard / phase-evaluators entries below.

- **Phase evaluators: `launch_gate`, `git_tag`, `lifecycle_transition`**
  (closed via gs-303 / gs-304 path). The Phases A+B v1 release accepted
  these criterion types in the schema but returned "not implemented in
  v1." All three are now wired:
  - `launch_gate` reads checkbox state from `LAUNCH-PLAN.md` (per-task
    completion gate).
  - `git_tag` uses `git rev-parse` with `GIT_CEILING_DIRECTORIES` to
    check whether a specific tag exists on the project's repo.
  - `lifecycle_transition` reads the new `lifecycle:` field on
    projects.yaml entries (e.g., `pre-launch` → `live` transitions
    for projects that gate phase advancement on production status).
  *Why:* phase evaluators were the structural extension point for
  Phase B's "criteria pass → ready to advance" pattern; the v1 set
  was only `all_tasks_done` + `custom_check`, which constrained
  phase design to "did the queue empty" or "did this script exit 0."
  The new evaluators let phases gate on real product milestones
  (released, tagged, status-transitioned).
- **Dashboard `/phase` route + commander advance button.** Web
  dashboard now renders `gs view phase-ready` JSON visually and
  exposes a click-to-advance button per project, replacing the
  CLI-only Phase A+B surface. Wires the JSON view module that the
  Phase B+ dispatch already produced into the existing dashboard
  frontend.
- **Weak-streak circuit breaker** (gs-323 / gs-324). Fleet-wide
  counter for consecutive `verified_weak` (empty-diff) cycles across
  any project. Default threshold 3 — at the third consecutive
  weak cycle the session halts with stop reason `weak-streak` and
  prints a recommendation to run `gs inventory-audit`. Configurable
  via `dispatcher.weak_streak_threshold` (set 0 to disable).
  *Why:* before this gate, a starved fleet (no pickable tasks
  anywhere) would chew through a session's budget in 30-second
  empty cycles. Now the circuit trips early with a diagnostic
  hint instead of the user discovering a wasted session at the
  digest.
- **`gs inventory-audit` CLI.** New diagnostic command that scans
  every registered project's `tasks.json`, separates pickable from
  unpickable (interactive_only, hands_off-intersect, expected_touches
  conflicts), and produces a report. Pairs with the weak-streak
  circuit breaker — when the breaker trips, this is the first
  thing to run. Exposed in dashboard via `verified_weak` yellow
  status color so streak-trips are visible without inspecting logs.
- **Configurable consecutive-empty limit** (gs-292). New
  `dispatcher.max_consecutive_empty` config (default 3) and
  per-project `max_consecutive_empty` override that lets the
  empty-diff exclusion logic adapt to project shapes (a project
  that legitimately produces "no work this cycle, the build is
  pending" outcomes can raise its limit; a project where empty
  diffs almost always indicate confusion can lower its limit).
  Parallel mode honors the max of per-project effective limits in
  each round.
- **Session-local empty-diff task exclusion** (gs-290). Tasks that
  produce empty diffs are temporarily excluded from picker
  consideration for the rest of the session, preventing the picker
  from cycling through the same stuck task repeatedly. Exclusion
  resets at session end.
- **Structured engineer task-claim** (gs-291). The engineer now
  explicitly emits the `attempted_task_id` it picked up in the
  cycle prompt, surfaced on `cycle_end` events. Closes a long-
  standing observability gap where the audit log showed "engineer
  worked on something, here's the diff" without the explicit task
  ID; reviewer attribution + later digest accounting both improve.
- **Greenfield work-detection fallback** (gs-304). When a project
  has no `tasks.json` of its own, the picker falls back to the
  GS-root `tasks.json` (i.e., the dispatcher project itself can
  always cycle on its own backlog without per-project state). Fixes
  the chicken-and-egg case for fresh project registrations.
- **Per-project notification breakdown** (gs-303). Session-complete
  notifications now include per-project cycle accounting (verified /
  failed / skipped) and accurate session-tag attribution, replacing
  the v0.2.0 fleet-totals-only summary.
- **`scan-bullets-by-project-affinity` library** (gs-312, jr-003).
  Extracted from the journal-reader skill into a reusable library
  for matching free-text journal entries against project IDs by
  affinity heuristics. Used by mission-bullet integration; available
  for future GS-managed-project consumption.
- **Usage-budget integration tests** (gs-301a-e, scenarios 1-11).
  Comprehensive coverage of the v0.2.0 usage-budget gate across
  per-project vs fleet semantics, `max_usd` modes, `max_tokens`,
  `max_cycles`, validation, and rolling-window math. Closes the
  test-coverage gap on the v0.2.0 budget surface that was holding
  back confidence in unattended-run behavior.
- **`QUICKSTART.md`** at repo root — five-minute path from clone to
  first verified cycle, including verdict legend and merge workflow.
  Addresses the "where do I start" gap surfaced in external review.
- **`SECURITY.md`** at repo root — secret storage guidance, OS-level
  protection recommendations, threat model for multi-user desktops
  and CI adapters, vulnerability reporting path. Documents the
  BYOK security posture explicitly.

### Changed

- **README hero block sharpened** for HN-readiness — adversarial-
  engineering frame leads ("treats agentic AI as an adversarial
  input to your codebase"), specific failure-mode list ("mark tasks
  done when tests fail," "produce empty diffs and call them
  complete"), and a real audit-log excerpt as the proof. ~37% prose
  cut without losing claims (gs-321 stop-slop pass).
- **README "What the gate doesn't catch" section** — honesty pass
  that explicitly documents what the verification gate does not
  enforce (semantic correctness, design quality, security review).
  Pre-empts the obvious HN comment.
- **Sister projects section** reframed as registered fleet members
  rather than "things the operator also works on" — the reader sees the
  dispatcher dogfooding itself across a real portfolio.
- **README Hammerstein companion section** (gs-325) — surfaces the
  Hammerstein strategic-reasoning framework + CLI as the optional
  decision-support layer that pairs with the dispatcher (audit
  before firing, scope before drafting).
- **CONTRIBUTING.md** — removed pre-launch "private repo" framing,
  added explicit pre-PR checklist (covers verification gate
  preservation, RULE-RELAXATION-doc requirement, DESIGN.md append
  discipline, doc updates for new CLI surfaces, security flag),
  added explicit note on the maintainer's private companion-repo
  pattern so external contributors aren't confused.

### Fixed

- **Aider engineer task selection** (799416a). Aider provider was
  reading the unresolved `nextTask` placeholder from the prompt
  template instead of the pre-resolved task content, leading to
  cycles that picked up nothing or the wrong task. Fix embeds the
  pre-resolved nextTask content in the prompt directly.
- **mshook-004 cache invalidation regression test** (gs-309). Hook
  cache was not invalidating on certain file-mtime patterns; test
  coverage added to prevent regression.
- **`gs-292` test suite reconciliation with `gs-323` weak-streak**
  (release-prep fix). The gs-292 tests were written before the
  gs-323 weak-streak circuit breaker landed, and their dispatcher
  configs requested 5-7 consecutive cycles which the gs-323 default
  threshold (3) was hard-stopping. Test fixtures now set
  `weak_streak_threshold: 0` for the modes that need >3 cycles, so
  the gs-292 limit is what halts. No product behavior change.

## [0.2.0] — 2026-05-02

The post-v0.1.0-launch run. Two weeks of dogfood on top of the initial
4-day build window produced enough substantive features to warrant a
minor-version bump rather than continuing to drift the v0.1 line.

### Added

- **Usage-budget gate** (gs-296 / gs-297 / gs-298). Session-level
  consumption cap wired into the dispatcher loop. Fleet-wide and
  per-project `session_budget` config with exactly-one-unit
  validation (`max_usd` / `max_tokens` / `max_cycles`), hard-stop
  and advisory enforcement modes, and a `skip-project` option on
  per-project caps so one project exhausting its share drops off
  the picker without ending the session. Reads Claude Code's own
  5-hour session blocks via the `ccusage` library, so the gate
  reflects real spend rather than a pre-cycle estimate. Design in
  [`docs/internal/USAGE-BUDGET-DESIGN-2026-04-21.md`](docs/internal/USAGE-BUDGET-DESIGN-2026-04-21.md).
  *Why:* unattended runs without a Claude subscription / OpenRouter
  credit surprise.
- **Basecamp 4 integration** (closed 2026-04-21). First-party OAuth2
  setup helper, thin TypeScript client, and
  `generalstaff integrations basecamp auth | whoami | projects` CLI
  subcommands. Optional plumbing; the dispatcher itself does not
  depend on Basecamp. A GS-managed project can pull Basecamp state
  into its own cycle prompts. Docs in
  [`docs/integrations/basecamp.md`](docs/integrations/basecamp.md).
  *Why:* Operational notes and playtester feedback are real Basecamp
  state that GS-managed projects may need to read.
- **AGENTS.md wizard, Phase A** (closed 2026-04-25). Conversational
  discovery wizard at `.claude/skills/agents-md-wizard/` producing
  an `AGENTS.md` at project root. Type-branched question sets
  (heavy 8-12 questions for business / game / research / infra;
  lightweight 2-3 for side-hustle / personal-tool / nonsense; skip
  for no-plan-needed). Wired into `generalstaff register` with a
  skip-by-default prompt; standalone via `generalstaff plan
  <project>`. AGENTS.md is the cross-platform agent-config standard
  adopted by Claude Code, Cursor, Aider, Codex, Zed, and others, so
  the artifact gives free integration with whatever other AI tool
  the user has.
- **Multi-agent orchestration tooling** (closed 2026-04-25). Scripts
  at [`scripts/orchestration/`](scripts/orchestration/) for
  spawning, monitoring, and routing work across parallel Claude
  Code sessions. Four tiers in increasing weight: in-process
  `Agent` subagents, opt-in Agent Teams (inter-agent messaging),
  Tier 2 background `claude -p` spawns for bounded one-shot
  side-quests, Tier 3 detached visible cmd windows for work that
  must outlive the primary session. Inbox-injection hook (v4)
  routes messages between sessions via a shared outbox without
  shared state. Used in dogfood for parallel feature sprints
  across managed projects.
- **`gs welcome` first-run wizard.** Conversational 5-minute setup
  for non-technical users: numbered model-list picker (Claude /
  Gemini / Aider / Codex), provider auto-detect, optional
  initial-cycle dry-run, `--skip-cycle` flag for sessions where the
  user just wants config without dispatch. Lowers the friction wall
  for users coming from "I have a project I want to point this at"
  to "I have a working dispatcher" significantly.
- **Claude subscription auth (Pro / Max).** The `claude` provider
  now supports Anthropic subscription authentication via Claude
  Code's existing token, in addition to the BYOK API-key path.
  This removes the "BYOK only" requirement for users on a paid
  Claude plan and materially expands the addressable audience
  (anyone with a Pro / Max sub can run GS without a separate API
  spend).
- **Mac / Linux session launcher** (`scripts/run_session.sh`).
  Mirrors the Windows `run_session.bat` for cross-platform parity.
  Closes the loop on the macOS / Linux dogfood gap that was
  blocking new-Mac onboarding.
- **`gs` shim install to `~/.local/bin`** (`install.sh` update).
  First-run friction fix: users no longer have to `bun run` from
  the repo dir or fiddle with PATH manually.
- **Per-machine `provider_config.yaml` gitignore** at repo root.
  Provider config is per-machine state that should not sync via git;
  the example file at `provider_config.yaml.example` is the
  canonical reference shape.

### Changed

- `loadTelegramCredentials` now respects runtime `HOME` /
  `USERPROFILE` rather than process-start values. Closes a
  cross-platform gotcha where the credentials path resolved against
  the wrong home directory in detached spawns.
- `welcome` wizard slop pass — direct conversational copy throughout,
  no AI-tells ("Notably," "Crucially," etc.) per the project's
  voice discipline.
- README hero block: surfaced subscription auth + Mac validation as
  prominent callouts.
- README em-dashes swept consistent with the project's stop-slop
  discipline (em-dashes are voice-allowed in long prose but not in
  short framing copy).
- `DESIGN.md` extended with v8 architectural index — running summary
  of the full design history through Phase 7 + post-launch additions.
- New `docs/internal/VOICE.md` codifies the editorial voice
  calibration the README + CHANGELOG + announce posts use.

### Fixed

- Self-contained test fixture for `fleet-overview` test removes the
  hidden coupling on one machine's state that was making the test
  pass locally and fail in CI-equivalent contexts.
- Project-specific state migrated to the private GS overlay
  (gitignored from public repo) — both projects carry IP-sensitive
  state that should not ship in public clones.
- `state/{mission-employment,mission-housing}/` excluded via
  `.gitignore` for the same private-state reason (career data,
  geographic preferences, financial criteria).

### Project fleet

- 17+ managed projects in operational rotation as of v0.2.0
  (registered private + public-state). Today's PM session
  registered `twar-pc` (PC version of *The War Against Russia*,
  Crimean War strategic wargame) as the latest private-state Mode B
  project; `state/twar-pc/MISSION.md` + `tasks.json` in private GS.

### Verification stats

- Test files: 48 → 58 (+21%)
- Test definitions: ~1,628 → ~1,820 (+12%)
- All passing as of v0.2.0 tag.
- Verification gate continues to enforce the same Boolean check
  (tests pass + diff non-empty + reviewer scope match) on every
  cycle. Rejection rate over the v0.1.0 → v0.2.0 window remained
  in the same 7-10% range as the launch window — the gate is doing
  what it's supposed to, neither over- nor under-rejecting.

## [0.1.0] — 2026-04-19

Initial public release. Built across 4 calendar days (2026-04-15
scaffold + Phase 0 design → 2026-04-19 v0.1.0 tag) by the bot
running on itself. See README §"Built in 4 days" for the full
launch narrative + verification-stat breakdown.

Phases 1-7 shipped through v0.1.0:

1. Sequential MVP, independent verification gate, reviewer, open
   audit log
2. Multi-provider LLM routing (Ollama + OpenRouter + Claude),
   digest narrative, provider registry
3. Dispatcher generality across non-dogfood projects
4. Parallel worktrees opt-in (default `max_parallel_slots: 1`
   preserves Phase 1-3 behavior)
5. Visual anchor — five hand-built dashboard reference views
6. Local web dashboard (`generalstaff serve`, port 3737)
7. Pluggable engineer providers (claude / aider; OpenRouter
   Qwen 3.6+ Plus cleared 80% on 10-task benchmark) +
   creative-work opt-in (per-project + per-task gating)

Cross-platform support: Windows + macOS + Linux. AGPL-3.0
license to block SaaS-fork by closed-source competitors.
