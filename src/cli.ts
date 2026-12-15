#!/usr/bin/env bun

import { candidateCheck } from "./git";
import { parseArgs } from "util";
import { createInterface } from "readline";
import { existsSync, readdirSync, readFileSync } from "fs";
import { basename, join, resolve } from "path";
import { aidePath, checkAides, findAide, inboxRowDate, loadAides, readInbox, sayToAide, type InboxRow } from "./aides";
import { runSession, runSessionChain } from "./session";
import { runSingleCycle, countCommitsAhead } from "./cycle";
import { $ } from "bun";
import { loadFleetState, getProjectSummary, getRootDir, cycleDir, getStateDir } from "./state";
import { runAutonomousSession, formatRunSummary } from "./autonomous_session";
import { readForkLedger, pendingForks, recordForkResolution } from "./fork_ledger";
import { readDispatchLedger, pendingDispatches } from "./dispatch_ledger";
import {
  loadProjects,
  loadProjectsYaml,
  loadDispatcherConfig,
  getProject,
  ProjectNotFoundError,
  ProjectsYamlNotFoundError,
} from "./projects";
import {
  isStopFilePresent,
  createStopFile,
  removeStopFile,
  stopForce,
  writeSessionPid,
  removeSessionPid,
} from "./safety";
import { tailProgressLog, loadCycleHistory, loadCycleHistoryJson, printHistoryTable, printHistoryCompact, summarizeCosts, compileGrepPattern, parseSinceFlag, setColorOverride, stripNoColorArgs, loadProgressEvents, shouldColorize, VALID_OUTCOME_FILTERS, type OutcomeFilter } from "./audit";
import { initProject } from "./init";
import { runWelcome } from "./welcome";
import { runDoctor } from "./doctor";
import { runClean } from "./clean";
import { buildInventoryAudit, formatInventoryAudit } from "./inventory_audit";
import {
  loadTasks,
  pendingTasks,
  addTask,
  botPickableTasks,
  interactiveTasks,
  markTaskDone,
  markTaskInteractive,
  markTaskPending,
  removeTask,
  countTasks,
  TasksLoadError,
  TaskValidationError,
} from "./tasks";
import { scanJournalBulletsByProjectAffinity } from "./integrations/journal/scan";
import {
  acceptJournalProposal,
  dismissJournalProposal,
  editTextWithEditor,
  filterUnseenProposals,
  loadDismissedProposalIds,
  proposalToTaskTitle,
} from "./integrations/journal/proposals";
import { pickNextProjects } from "./dispatcher";

// gs-250: pull the trailing digit run out of a task id so the preview
// matches the engineer bot's "lowest gs-NNN numeric suffix first" sort
// convention. Ids with no digits collapse to 0; `localeCompare` on the
// original id tiebreaks those.
function numericIdSuffix(id: string): number {
  const m = /(\d+)(?!.*\d)/.exec(id);
  return m ? parseInt(m[1]!, 10) : 0;
}
import {
  buildFleetSummary,
  buildTodaySessionSummary,
  computeDiskUsage,
  countTests,
  formatSummary,
  formatTodaySessionSummary,
} from "./summary";
import { formatRelativeTime } from "./format";
import { parseWatchFlag, runWatchLoop, stripWatchArgs } from "./watch";
import {
  loadRecentSessions,
  formatSessionsTable,
  formatBacklogTable,
  computeBacklogTotals,
  computeSessionTotals,
  formatSessionTotals,
  formatFleetTable,
  parseSessionsFlag,
  stripSessionsArgs,
  parseSinceIso,
  filterSessionsSince,
  type BacklogRow,
  type FleetRow,
  type SessionSummary,
} from "./sessions";
import { countRemainingWorkDetailed } from "./work_detection";
import {
  loadProviderRegistry,
  getProviderById,
  ProviderConfigError,
} from "./providers/registry";
import type { ProviderHealth, ProviderRole } from "./providers/types";
import type { EngineerProvider, GreenfieldTask, ProjectConfig } from "./types";
import { lookupCachedPreview } from "./integrations/mission_swarm/format";
import { appendFleetMessage } from "./fleet_messages";
import {
  extractProjectFlags,
  guardAideSay,
  inCoSeat,
  refuseDispatcher,
  refuseGoOrExtend,
  refuseProjectCommand,
  refuseSession,
  refuseStart,
  seatForTurn,
} from "./co_seat/guards";

// Sourced from package.json so a release version bump propagates to
// `gs --version` automatically. Previously a hardcoded const, it drifted
// — left at "0.1.0" through v0.2.0..v0.4.1 while package.json moved on.
const VERSION = (
  JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string }
).version;

function printUsage() {
  console.log(`generalstaff v${VERSION}

Usage:
  generalstaff welcome [--skip-cycle]                     First-run wizard (recommended for new users)
    Example: generalstaff welcome
    Example: generalstaff welcome --skip-cycle           # preview the flow without running a real cycle
    # Walks you through provider setup -> register your first project -> run one verified
    # cycle -> read the audit log. Setup is ~5 minutes; a real cycle often takes 10–60+.
    # is plain. If you've already configured GS, the wizard offers to skip steps that have
    # been done. Compose-not-replace: it calls into bootstrap + register + cycle under the hood.

  generalstaff session [--budget=<minutes>] [--max-cycles=<n>] [--dry-run]
                       [--exclude-project=<id>[,<id>...]] [--project=<id>[,<id>...]]
                       [--verbose] [--chain=<n>] [--provider=<claude|openrouter|ollama>]
                                                          Run a session (multiple cycles)
    Example: generalstaff session --budget=480          # overnight 8-hour run
    Example: generalstaff session --max-cycles=5        # stop after 5 cycles
    Example: generalstaff session --dry-run             # preview without committing
    Example: generalstaff session --exclude-project=catalogdna,retrogaze
    Example: generalstaff session --project=raybrain    # run only the listed project(s); sugar for --exclude-project=<everything-else>
    Example: generalstaff session --provider=ollama     # override GENERALSTAFF_REVIEWER_PROVIDER for this session
    Example: generalstaff session --verbose             # stream PROGRESS.jsonl events to stdout
    Example: generalstaff session --chain=3             # run 3 back-to-back sessions with the same options

  generalstaff cycle --project=<id> [--dry-run]           Run one cycle on a project
    Example: generalstaff cycle --project=myapp
    Example: generalstaff cycle --project=myapp --dry-run
  generalstaff cycle verify --project=<id> --checkout=<abs> --base=<sha> --branch=<name>
                            --bundle=<abs dir> --digest=sha256:<hex> --digest-algorithm=gs-patch-digest/v1 [--json]
                                                          Verify a bundled uncommitted change; no engineer runs
  generalstaff changeset bundle --checkout=<abs> --base=<sha> --out=<abs dir> [--json]
                                                          Snapshot a checkout's uncommitted change and print its digest

  generalstaff autonomous [--dry-run] [--project=<id>,...]  Autonomous mode (v0.8.0, opt-in): survey+scope+gate, route decisions
    Example: generalstaff autonomous                     # dry-run scope+gate over autonomous-enabled projects
    Example: generalstaff autonomous --project=myapp     # restrict to one project
  generalstaff forks                                      List pending autonomous-mode decisions awaiting your review
  generalstaff forks resolve <id> "<decided>" [--owner-words "<quoted>"] [--kind ruling|seat_option]
                                                          Record a decision; a ruling needs the owner's quoted words
  generalstaff branches [--candidate REF]                 List pending reviews and optionally check commit inclusion

  generalstaff status [--json] [--watch[=N]] [--sessions[=N]] [--summary] [--backlog] [--totals] [--fleet] [--auto-merge-failed]
                                                          Show fleet state
    Example: generalstaff status
    Example: generalstaff status --json                 # machine-readable output
    Example: generalstaff status --watch                # refresh every 5s until Ctrl-C
    Example: generalstaff status --watch=10             # refresh every 10s
    Example: generalstaff status --sessions             # last 10 sessions as a table
    Example: generalstaff status --sessions=20 --json   # last 20 sessions, JSON
    Example: generalstaff status --summary              # today's cycle/session metrics (UTC)
    Example: generalstaff status --summary --json       # same, as JSON
    Example: generalstaff status --backlog              # per-project backlog buckets
    Example: generalstaff status --backlog --json       # same, as JSON
    Example: generalstaff status --totals               # all-time aggregate session metrics
    Example: generalstaff status --totals --json        # same, as JSON
    Example: generalstaff status --fleet                # one-row-per-project fleet snapshot
    Example: generalstaff status --fleet --json         # same, as JSON

  generalstaff projects                                   List registered projects
    Example: generalstaff projects

  generalstaff sync --project=<id> | --all                Write CLAUDE-GS.md into the project's .claude/ dir
    Example: generalstaff sync --project=my-website      # syncs MISSION, hands_off, open tasks into .claude/CLAUDE-GS.md
    Example: generalstaff sync --all                     # syncs every registered project
    # Interactive Claude sessions in the project dir then inherit GS's
    # discipline surface. Re-run after changing MISSION, hands_off, or
    # the task queue. Reference via \`@.claude/CLAUDE-GS.md\` import in
    # the project's CLAUDE.md, or cite the file path in the first prompt.

  generalstaff todo [--project=<id>] [--limit=<n>]        List pending tasks the bot won't pick (for the operator)
    Example: generalstaff todo                          # interactive queue across the fleet
    Example: generalstaff todo --project=devforge       # just one project
    Example: generalstaff todo --limit=25               # show up to 25 rows
    # Tasks land here when flagged \`interactive_only\`, when \`expected_touches\`
    # intersects hands_off, or when a creative task hits a project without
    # \`creative_work_allowed\`. Complements the bot-pickable queue.

  generalstaff init <path> [--id=<id>] [--priority=N]     Scaffold state dir for a new project
    Example: generalstaff init ./myapp
    Example: generalstaff init ../other-repo --id=other
    Example: generalstaff init ./lowprio --priority=3   # seed template task at priority 3

  generalstaff bootstrap <target-dir> "<idea>" [--stack=<stack>] [--id=<id>] [--force]
                                                          Propose scaffolding for a new project (propose-don't-impose)
    Example: generalstaff bootstrap ../gamr "Tinder for gamers, strictly platonic" --stack=bun-next
    Example: generalstaff bootstrap ./util "utility library" --stack=bun-plain --id=util
    Example: generalstaff bootstrap ./raybrain "local-first second brain" --stack=python-uv
    # Stacks: bun-next, bun-plain, node-next, rust-cargo, python-uv, python-poetry, python-pip, go-mod
    # Writes .generalstaff-proposal/ staging dir — review then move files + register manually.

  generalstaff register <project-id> --path=<target-dir> [--priority=N] [--stack=<stack>] [--yes] [--allow-non-git] [--no-scaffold]
                                                          Append a bootstrapped project to projects.yaml (after review)
    Example: generalstaff register gamr --path=../gamr
    Example: generalstaff register gamr --path=../gamr --priority=3 --yes
    Example: generalstaff register raybrain --path=../raybrain --stack=python-uv
    # Reads state/<id>/tasks.json + hands_off.yaml (from project root or .generalstaff-proposal/).
    # Validates path exists + is git (use --allow-non-git to skip) + engineer_command script is present.
    # Rejects duplicates; prompts y/N before editing. projects.yaml IS in hands_off for the bot,
    # but 'register' is the tool's own write path to its own config — equivalent to 'init'.

  generalstaff stop [--force] | [--status|--check]        Create STOP file (halt dispatcher)
    Example: generalstaff stop                          # halt before next cycle
    Example: generalstaff stop --force                  # also kill the running session process
    Example: generalstaff stop --status                 # read-only: print STOP file + session pid state
    Example: generalstaff stop --check                  # alias of --status

  generalstaff start                                      Remove STOP file (allow dispatch)
    Example: generalstaff start                         # resume after a stop

  generalstaff history [--project=<id>] [--lines=<n>] [--format=compact|json] [--costs]
                       [--since=YYYYMMDD] [--until=YYYYMMDD] [--verified-only]
                       [--outcome=verified|verified_weak|verification_failed|cycle_skipped]
                                                          Cycle history (compact: tab-delimited, no headers)
    Example: generalstaff history --lines=50
    Example: generalstaff history --project=myapp --format=compact
    Example: generalstaff history --format=json          # machine-readable cycle history
    Example: generalstaff history --format=compact --costs  # add reviewer-invocation + est-token columns
    Example: generalstaff history --since=20260401 --until=20260430  # April 2026 cycles only
    Example: generalstaff history --verified-only         # hide cycle_skipped and verification_failed rows
    Example: generalstaff history --outcome=verification_failed  # show only failed cycles

  generalstaff log [--project=<id>] [--lines=<n>|--tail] [--level=error] [--grep=<pattern>] [--since=<ts>]
                                                          Tail PROGRESS.jsonl
    Example: generalstaff log --project=myapp --lines=50
    Example: generalstaff log --tail                     # equivalent to --lines=9999, show everything
    Example: generalstaff log --level=error              # only cycle_skipped / verification_failed / *_error
    Example: generalstaff log --grep='verified|weak'     # case-insensitive regex over event + data
    Example: generalstaff log --since=1h                 # last hour only (also: 30m, 2d, or ISO timestamp)

  generalstaff summary [--no-tests] [--format=json] [--project=<id>]
                                                          Dashboard: cycles, outcomes, duration, tasks, tests
    Example: generalstaff summary                       # one-screen fleet overview
    Example: generalstaff summary --no-tests            # skip scanning tests/ dir
    Example: generalstaff summary --format=json         # machine-readable output
    Example: generalstaff summary --project=myapp       # filter to a single project

  generalstaff doctor [--fix] [--yes] [--verbose] [--json] [--summary]
                                                          Check prerequisites + diagnose resolvable issues
    Example: generalstaff doctor                        # diagnose only
    Example: generalstaff doctor --fix                  # prompt y/N for each fix
    Example: generalstaff doctor --fix --yes            # auto-apply fixes (non-interactive)
    Example: generalstaff doctor --verbose              # add context under each passing sanity check
    Example: generalstaff doctor --json                 # machine-readable {ok, checks[]} on stdout
    Example: generalstaff doctor --json --fix --yes     # emit post-fix state as JSON
    Example: generalstaff doctor --summary              # one-line health signal for scripts/CI
    Example: generalstaff doctor --summary --json       # {total, pass, warn, fail} count object

  generalstaff inventory-audit [--json]                   Scan fleet for bot-pickable tasks (pre-flight)
    Example: generalstaff inventory-audit               # human-readable table
    Example: generalstaff inventory-audit --json        # JSON for scripts / CI

  generalstaff clean [--keep=N] [--log-days=N] [--dry-run] Remove stale worktrees + prune old cycles + rotate logs
    Example: generalstaff clean --keep=10
    Example: generalstaff clean --log-days=7             # delete logs older than 7 days
    Example: generalstaff clean --dry-run                # preview without deleting

  generalstaff task list --project=<id> [--priority=N]    Show pending tasks for a project
    Example: generalstaff task list --project=myapp
    Example: generalstaff task list --project=myapp --priority=1
  generalstaff task add --project=<id> [--priority=N] <title>
                                                          Append a new task to tasks.json
    Example: generalstaff task add --project=myapp "Fix login bug"
  generalstaff task done --project=<id> --task=<task-id>  Mark a task as done
    Example: generalstaff task done --project=myapp --task=my-042
  generalstaff task rm --project=<id> --task=<task-id>    Delete a task from tasks.json
    Example: generalstaff task rm --project=myapp --task=my-042
  generalstaff task interactive --project=<id> <task-id> [--off]
                                                          Flip a task's interactive_only flag
    Example: generalstaff task interactive --project=myapp my-042
    Example: generalstaff task interactive --project=myapp my-042 --off
  generalstaff task count [--project=<id>]                Report pending vs done counts
    Example: generalstaff task count                     # all projects
    Example: generalstaff task count --project=myapp     # single project
  generalstaff task next [--project=<id>] [--json]        Preview the next task(s) the picker would pick (non-mutating)
    Example: generalstaff task next                      # up to max_parallel_slots rows
    Example: generalstaff task next --project=myapp      # restrict preview to one project
    Example: generalstaff task next --json               # { slots: [{project_id, task_id, title}] }
  generalstaff task from-journal --project=<id>           Review journal bullets as task proposals
    Example: generalstaff task from-journal --project=myapp

  generalstaff cycle-redo --project=<id> --task=<task-id>  Reopen a done task as pending
    Example: generalstaff cycle-redo --project=myapp --task=my-042

  generalstaff digest [--latest] [--date=YYYYMMDD] [--list] [--json] [--path] [--regen=<file>]
                                                          Print a session digest to stdout, or list all
    Example: generalstaff digest --latest                # most recent digest
    Example: generalstaff digest --date=20260416         # first digest from that day
    Example: generalstaff digest --list                  # enumerate digests, newest first
    Example: generalstaff digest --latest --json         # structured JSON of the latest digest
    Example: generalstaff digest --list --json           # JSON array of digest summaries
    Example: generalstaff digest --latest --path         # absolute path of the latest digest (for scripting)
    Example: generalstaff digest --regen=digests/digest_20260417_100000.md  # re-render from PROGRESS.jsonl

  generalstaff version                                    Show version + environment info (for bug reports)
    Example: generalstaff version                       # includes bun version, platform, projects.yaml path

  generalstaff config                                     Pretty-print the parsed+validated projects.yaml (with resolved defaults)
  generalstaff aides list|show|say|inbox|watch|check        Optional persistent Aides (see docs/AIDES.md)
    Example: generalstaff config                        # useful for debugging config issues

  generalstaff providers list [--json]                    List configured LLM providers + role routes from provider_config.yaml
    Example: generalstaff providers list
    Example: generalstaff providers list --json         # machine-readable registry
  generalstaff providers ping <provider-id> [--json]      Probe a single provider's health() endpoint
  generalstaff providers ping --all [--json]              Probe every configured provider in parallel
    Example: generalstaff providers ping ollama_llama3
    Example: generalstaff providers ping ollama_llama3 --json
    Example: generalstaff providers ping --all          # summary table (exit 1 if any unreachable)

  generalstaff bot-status [--project=<id>]                Show unmerged commits on each project's bot branch
    Example: generalstaff bot-status                    # all projects
    Example: generalstaff bot-status --project=myapp    # single project

  generalstaff diff <project-id> <cycle-id> [--stat]      Show a past cycle's diff
    Example: generalstaff diff myapp 20260416125750_8w9n
    Example: generalstaff diff myapp 20260416125750_8w9n --stat

  generalstaff view <name> [options]                      Structured fleet views (Phase 6)
    Example: generalstaff view fleet-overview            # one row per project + aggregates
    Example: generalstaff view fleet-overview --json     # same, as JSON
    # Valid views: fleet-overview, task-queue, session-tail, dispatch-detail, inbox, phase-ready

  generalstaff serve [--port=<n>] [--host=<ip>] [--open] [--dry-run]
                                                          Start the local web dashboard (Phase 6)
    Example: generalstaff serve                          # bind 127.0.0.1:3737
    Example: generalstaff serve --port=4000              # override port
    Example: generalstaff serve --open                   # open the default browser after binding
    Example: generalstaff serve --dry-run                # print resolved config and exit

  generalstaff engineer-benchmark --project=<id> --provider=<claude|aider>
                                  --tasks=<csv> [--model=<str>] [--output=<path>]
                                  [--timeout=<seconds>] [--dry-run]
                                                          Replay N shipped tasks against an alt engineer (Phase 7)
    Example: generalstaff engineer-benchmark --project=gamr --provider=aider --tasks=gamr-020,gamr-025,gamr-030
    Example: generalstaff engineer-benchmark --project=gamr --provider=aider --tasks=gamr-020 --dry-run

  generalstaff message send --from=<str> --body=<str> [--kind=<...>] [--session-id=<id>]
                           [--task-id=<id>] [--cycle-id=<id>] [--json]
                                                          Append a message to the fleet inbox (gs-240)
    Example: generalstaff message send --from=ray --body="heads up on the next run"
    Example: generalstaff message send --from=bot --kind=handoff --task-id=gs-240 "body as final arg"

  generalstaff co-seat init|go|extend|stop|status|watchdog|run|park [--id=<id>] ...
                                                          Headless co-seat: a bounded agent turn per event (see: co-seat --help)
    Example: generalstaff co-seat init --id=main
    Example: generalstaff co-seat go --id=main --days=7
    Example: generalstaff co-seat status --id=main

  generalstaff orders <scan|judge|report|claim|release|close|reopen|cycle>  Track owner orders
    Run generalstaff orders --help for command options.

  generalstaff spec check --project=<id> --task=<id> [--json] [--override "<reason>"]
  generalstaff spec check --anchor <file> --card <file> [--json]
  generalstaff spec audit --project=<id> [--out <file>]
                                                          Check a task or card against the owner's SPEC.md; drift audit (see: spec --help)
    Example: generalstaff spec check --project=myapp --task=app-012
    Example: generalstaff spec audit --project=myapp --out=drift-audit.md

  generalstaff --version                                  Show version
  generalstaff --help                                     Show this help

Global flags:
  --no-color                                              Disable ANSI color output (also honors NO_COLOR env var)`);
}

// Co-seat guards (src/co_seat/guards.ts): one plain line on stderr and exit 1.
function refuseInTurn(refusal: string | null): void {
  if (refusal) {
    console.error(`Co-seat refused: ${refusal}.`);
    process.exit(1);
  }
}
const wantsHelp = (a: string[]) => a.includes("--help") || a.includes("-h") || a[1] === "help";

const rawArgs = process.argv.slice(2);

// gs-245: --no-color is global. Detect it before any subcommand parseArgs
// runs (parseArgs is strict-by-default and would reject the unknown flag),
// then strip it from the args array so each subcommand sees its own
// flags only. Combined with the NO_COLOR env var (no-color.org), this
// is the single source of truth for whether ANSI color is emitted.
if (rawArgs.includes("--no-color")) {
  setColorOverride(false);
}
const args = stripNoColorArgs(rawArgs);

if (args.includes("--version") || args.includes("-v")) {
  if (args.includes("--json")) {
    let commit: string | null = null;
    try {
      const proc = Bun.spawn(
        ["git", "-C", process.cwd(), "rev-parse", "--short", "HEAD"],
        { stdout: "pipe", stderr: "pipe" },
      );
      const stdout = await new Response(proc.stdout).text();
      const exitCode = await proc.exited;
      if (exitCode === 0) {
        const sha = stdout.trim();
        if (sha.length > 0) commit = sha;
      }
    } catch {
      commit = null;
    }
    console.log(JSON.stringify({ version: VERSION, commit, bun: Bun.version }));
  } else {
    console.log(VERSION);
  }
  process.exit(0);
}

// gs-244: subcommands with their own --help block short-circuit the
// global help dispatch so that e.g. `session --help` lands in the
// session case and prints session-specific usage instead of the
// global usage table.
const SUBCOMMANDS_WITH_OWN_HELP = new Set([
  "view",
  "session",
  "session-report",
  "cycle",
  "changeset",
  "status",
  "task",
  "todo",
  "serve",
  "integrations",
  "phase",
  "autonomous",
  "aides",
  "co-seat",
  "spec",
]);
if (
  (args.includes("--help") || args.includes("-h") || args.length === 0) &&
  !SUBCOMMANDS_WITH_OWN_HELP.has(args[0] ?? "")
) {
  printUsage();
  process.exit(0);
}

const command = args[0];

try {
switch (command) {
  case "aides": {
    const subcommand = args[1];
    if (!subcommand || subcommand === "help" || args.includes("--help") || args.includes("-h")) {
      console.log("Usage: generalstaff aides list | show <name> | say <name> <message> | inbox <name> [--since <time>] | watch [--json] | check");
      break;
    }
    const rootDir = getRootDir();
    if (subcommand === "check") {
      try {
        const errors = checkAides(rootDir);
        if (errors.length) {
          for (const error of errors) console.error(`Aides: ${error}`);
          process.exitCode = 1;
        } else {
          console.log(`Aides registry valid (${loadAides(rootDir).length} Aide(s)).`);
        }
      } catch (error) {
        console.error(`Aides: ${(error as Error).message}`);
        process.exitCode = 1;
      }
      break;
    }
    // Expected failures (bad registry, usage, unknown Aide, door refusal) print one line, like `check`.
    try {
      const aides = loadAides(rootDir);
      if (subcommand === "list") {
        if (!aides.length) console.log("No Aides registered. See aides.yaml.example.");
        else for (const aide of aides) console.log(`${aide.name}\t${aide.kind}\t${aide.door.type}`);
        break;
      }
      if (subcommand === "show") {
        if (!args[2]) throw new Error("Usage: generalstaff aides show <name>");
        const aide = findAide(aides, args[2]);
        console.log(`${aide.name} (${aide.kind})\nOwner: ${aide.owner}\n${aide.description}`);
        console.log(`Door: ${aide.door.type}\nInbox: ${aide.inbox}`);
        console.log(`Capabilities: ${aide.capabilities.join(", ") || "none"}`);
        console.log(`Credential scope: ${aide.credential_scope}`);
        console.log(`Hard lines: ${aide.hard_lines.join("; ") || "none"}`);
        break;
      }
      if (subcommand === "say") {
        if (!args[2] || args.length < 4) throw new Error("Usage: generalstaff aides say <name> <message>");
        const aide = findAide(aides, args[2]);
        // Inside a co-seat turn, every send counts against aide_messages_per_day first.
        await guardAideSay();
        await sayToAide(aide, args.slice(3).join(" "), rootDir);
        console.log(`Sent to ${aide.name}; outbound row appended to ${aide.inbox}.`);
        break;
      }
      if (subcommand === "inbox") {
        const { values, positionals } = parseArgs({
          args: args.slice(2), allowPositionals: true,
          options: { since: { type: "string" } },
        });
        if (positionals.length !== 1) throw new Error("Usage: generalstaff aides inbox <name> [--since <time>]");
        const aide = findAide(aides, positionals[0]);
        const since = values.since ? Date.parse(values.since) : Number.NEGATIVE_INFINITY;
        if (values.since && Number.isNaN(since)) throw new Error("--since must be an ISO timestamp or date");
        const rows = (await readInbox(aidePath(rootDir, aide.inbox)))
          .filter((row) => inboxRowDate(row) >= since);
        for (const row of rows) {
          console.log(`## ${row.timestamp} ${row.from}: ${row.title}${row.tags.map((tag) => ` [${tag}]`).join("")}`);
          for (const line of row.body) console.log(`- ${line}`);
          console.log();
        }
        break;
      }
      if (subcommand === "watch") {
        const { values } = parseArgs({
          args: args.slice(2), options: { json: { type: "boolean", default: false } },
        });
        const seen = new Map(aides.map((aide) => [aide.name, 0]));
        for (const aide of aides) seen.set(aide.name, (await readInbox(aidePath(rootDir, aide.inbox))).length);
        const emit = (aideName: string, row: InboxRow) => {
          if (values.json) console.log(JSON.stringify({ aide: aideName, ...row }));
          else {
            console.log(`${aideName}: ## ${row.timestamp} ${row.from}: ${row.title}${row.tags.map((tag) => ` [${tag}]`).join("")}`);
            for (const line of row.body) console.log(`- ${line}`);
          }
        };
        await new Promise<void>((done, reject) => {
          let busy = false;
          const timer = setInterval(async () => {
            if (busy) return;
            busy = true;
            try {
              for (const aide of aides) {
                const rows = await readInbox(aidePath(rootDir, aide.inbox));
                const previous = seen.get(aide.name) ?? 0;
                for (const row of rows.slice(previous)) emit(aide.name, row);
                seen.set(aide.name, rows.length);
              }
            } catch (error) {
              clearInterval(timer);
              process.off("SIGINT", stop);
              reject(error);
            } finally { busy = false; }
          }, 1000);
          const stop = () => { clearInterval(timer); process.off("SIGINT", stop); done(); };
          process.on("SIGINT", stop);
        });
        break;
      }
      throw new Error(`Unknown aides command: ${subcommand}`);
    } catch (error) {
      console.error(`Aides: ${(error as Error).message}`);
      process.exitCode = 1;
    }
    break;
  }
  case "orders": {
    const { runOrdersCli } = await import("./orders/cli");
    process.exitCode = await runOrdersCli(args.slice(1), getRootDir());
    break;
  }
  case "spec": {
    const { runSpecCli } = await import("./spec_cli");
    const specArgs = args.slice(1);
    const wantsOverride = specArgs.some((a) => a === "--override" || a.startsWith("--override="));
    if (process.env.GS_CO_SEAT === "1" && wantsOverride) {
      console.error("Co-seat refused: a co-seat turn cannot override the spec-anchor gate.");
      process.exit(1);
    }
    const normalized = specArgs.flatMap((a) => (a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a]));
    process.exitCode = await runSpecCli(normalized, {
      env: process.env.GS_CO_SEAT === "1" ? { ...process.env, GENERALSTAFF_SPEC_GATE_OVERRIDE: undefined } : process.env,
      rootDir: getRootDir(),
    });
    break;
  }
  case "co-seat": {
    const sub = args[1];
    if (!sub || sub === "help" || args.includes("--help") || args.includes("-h")) {
      console.log(
        "Usage: generalstaff co-seat <command> [--id=<id>] [options]\n" +
          "\n" +
          "A co-seat keeps a fleet moving while no person has a session open: a small\n" +
          "driver wakes one bounded agent turn per event or heartbeat. See docs/CO-SEATS.md.\n" +
          "\n" +
          "Commands:\n" +
          "  init                 Write the brief, state and Claude Code settings templates (never overwrites)\n" +
          "  go [--days=N] [--remote]\n" +
          "                       Clear STOP, write GO with the config pin and a deadline (default run_days, at most 30)\n" +
          "  extend [--days=N]    Move the deadline; nothing else\n" +
          "  stop [--remote]      Write STOP and remove GO; a running turn is killed within 10 s\n" +
          "  status [--json]      Live or not, deadline, last turn, markers, pin, caps, last exit\n" +
          "  watchdog             Start the driver detached if it should be running (for a scheduler)\n" +
          "  run [--once]         The driver itself (started for you by go and watchdog)\n" +
          "  park --project=<id> \"<what the person decides>\" [--evidence=<path>]\n" +
          "                       Park a decision in the fork ledger (capped per day)\n" +
          "\n" +
          "--id is optional when exactly one co-seat is declared in projects.yaml.\n",
      );
      break;
    }
    try {
      const refusal = refuseGoOrExtend(sub);
      if (refusal) throw new Error(refusal);
      if (!["init", "go", "extend", "stop", "status", "watchdog", "run", "park"].includes(sub)) {
        throw new Error(`Unknown co-seat command: ${sub} (try: generalstaff co-seat --help)`);
      }
      const { values, positionals } = parseArgs({
        args: args.slice(2),
        allowPositionals: true,
        options: {
          id: { type: "string" },
          days: { type: "string" },
          remote: { type: "boolean", default: false },
          json: { type: "boolean", default: false },
          once: { type: "boolean", default: false },
          project: { type: "string" },
          evidence: { type: "string" },
        },
      });
      let days: number | undefined;
      if (values.days !== undefined) {
        if (!/^\d+$/.test(values.days)) throw new Error("--days must be a whole number of days");
        days = Number(values.days);
      }
      const { loadSeatContext } = await import("./co_seat/context");
      const ctl = await import("./co_seat/ctl");
      // Inside a turn, park and stop act on the turn's own seat whatever --id says.
      const inTurn = inCoSeat();
      const turnDirEnv = process.env.GS_CO_SEAT_DIR;
      if (inTurn && (sub === "park" || sub === "stop")) {
        const own = process.env.GS_CO_SEAT_ID;
        if (!own) throw new Error(`co-seat ${sub} inside a turn needs GS_CO_SEAT_ID`);
        if (values.id !== undefined && values.id !== own) {
          throw new Error(`a co-seat turn may only ${sub} its own seat ("${own}"), not "${values.id}"`);
        }
        values.id = own;
      }
      let ctx;
      try {
        // Park inside a turn runs on the config as pinned by the last go, never on one the turn edited.
        ctx = inTurn && sub === "park" ? await seatForTurn() : await loadSeatContext(values.id);
      } catch (error) {
        // A stop must land even when projects.yaml cannot be validated: write the local STOP by id.
        if (sub === "stop" && values.id) {
          const { reapRecordedTurn } = await import("./co_seat/turn");
          const fb = ctl.fallbackSeatDir(getRootDir(), values.id);
          const targets = [...new Set([...(inTurn && turnDirEnv ? [turnDirEnv] : []), fb.dir])];
          for (const dir of targets) {
            ctl.stopLocal(dir);
            if (!inTurn) await reapRecordedTurn(dir);
          }
          console.log(
            `Co-seat ${values.id}: projects.yaml could not be validated (${(error as Error).message}); ` +
              `wrote STOP and removed GO at ${targets.join(" and ")} (state dir from ${fb.source}). ` +
              `If your driver uses a different directory, create STOP there yourself.`,
          );
          break;
        }
        throw error;
      }
      const tag = `Co-seat ${ctx.seat.id}`;

      if (sub === "init") {
        const r = ctl.initSeat(ctx);
        for (const p of r.written) console.log(`Wrote ${p}`);
        for (const p of r.kept) console.log(`Kept existing ${p}`);
        console.log(`${tag}: templates ready. Edit the brief, then run: generalstaff co-seat go --id=${ctx.seat.id}`);
      } else if (sub === "go") {
        const r = ctl.goSeat(ctx, { days, remote: values.remote });
        console.log(`${tag}: GO set, deadline ${r.go.deadline} (${r.go.days} days), pin ${r.go.pin.slice(0, 12)}`);
        if (r.remoteSet) console.log(`${tag}: remote GO marker committed and pushed`);
        if (r.hint) console.log(`${tag}: ${r.hint}`);
        console.log(`${tag}: watchdog ${r.watchdog.action}${r.watchdog.pid ? ` (pid ${r.watchdog.pid})` : ""}: ${r.watchdog.reason}`);
      } else if (sub === "extend") {
        const go = ctl.extendSeat(ctx, { days });
        console.log(`${tag}: deadline moved to ${go.deadline}`);
      } else if (sub === "stop") {
        // A turn that edited state_dir must not be able to point its stop away from the driver's directory.
        if (inTurn && turnDirEnv && resolve(turnDirEnv) !== resolve(ctx.dir)) ctl.stopLocal(turnDirEnv);
        const r = await ctl.stopSeat(ctx, { remote: values.remote });
        const killed = r.reaped?.state === "killed" ? `; killed the running turn (pid ${r.reaped.turn.pid})` : "";
        console.log(`${tag}: STOP written, GO removed; a running turn is killed within 10 s${killed}${r.remoteSet ? "; remote STOP marker committed and pushed" : ""}`);
      } else if (sub === "status") {
        const status = await ctl.seatStatus(ctx);
        console.log(values.json ? JSON.stringify(status, null, 2) : ctl.formatStatus(status));
      } else if (sub === "watchdog") {
        const r = ctl.watchdogSeat(ctx);
        console.log(`${tag}: watchdog ${r.action}${r.pid ? ` (pid ${r.pid})` : ""}: ${r.reason}`);
      } else if (sub === "run") {
        const { runDriver, installDriverSignalHandlers } = await import("./co_seat/driver");
        const controller = new AbortController();
        const uninstall = installDriverSignalHandlers(controller);
        let result;
        try {
          result = await runDriver(ctx, { once: values.once, abort: controller.signal, exitHook: true });
        } finally {
          uninstall();
        }
        console.log(`${tag}: driver ended: ${result.reason}; turns run: ${result.turns}`);
        process.exit(result.code);
      } else if (sub === "park") {
        if (!values.project) throw new Error('Usage: generalstaff co-seat park --project=<id> "<what the person decides>" [--evidence=<path>]');
        if (positionals.length !== 1) throw new Error('park needs one quoted description: generalstaff co-seat park --project=<id> "<what the person decides>"');
        const { parkItem } = await import("./co_seat/park");
        const r = parkItem(ctx, values.project, positionals[0]!, values.evidence);
        console.log(`${tag}: ${r.outcome === "added" ? "parked" : "already parked, refreshed"}: ${r.id} (${r.used} of ${r.cap} today)`);
      }
    } catch (error) {
      console.error(`Co-seat: ${(error as Error).message}`);
      process.exitCode = 1;
    }
    break;
  }
  case "session": {
    // gs-244: subcommand-level --help / help matching gs-233's view pattern.
    if (args.includes("--help") || args.includes("-h") || args[1] === "help") {
      console.log(
        "Usage: generalstaff session [options]\n" +
          "\n" +
          "Run a session: repeatedly pick the highest-priority project with pending\n" +
          "bot-pickable work and run one cycle, until budget exhausts or no work remains.\n" +
          "\n" +
          "Options:\n" +
          "  --budget=<minutes>            Budget in minutes (default: 480 = 8 hours)\n" +
          "  --max-cycles=<n>              Stop after N cycles even if budget remains\n" +
          "  --dry-run                     Preview without committing\n" +
          "  --exclude-project=<id>[,...]  Skip the listed project id(s)\n" +
          "  --project=<id>[,...]          Run only the listed project(s) (sugar for --exclude-project=<rest>)\n" +
          "  --verbose                     Stream PROGRESS.jsonl events to stdout\n" +
          "  --chain=<n>                   Run N back-to-back sessions with the same options\n" +
          "  --provider=<name>             Reviewer provider (claude|openrouter|ollama); overrides env for this session\n" +
          "\n" +
          "Examples:\n" +
          "  generalstaff session --budget=480             # overnight 8-hour run\n" +
          "  generalstaff session --max-cycles=5           # stop after 5 cycles\n" +
          "  generalstaff session --project=raybrain       # run only raybrain\n" +
          "  generalstaff session --chain=3 --budget=60    # three 1-hour sessions back-to-back\n" +
          "  generalstaff session --provider=ollama        # use Ollama reviewer for this session\n",
      );
      process.exit(0);
    }
    {
      const refusal = refuseSession();
      if (refusal) {
        console.error(`Co-seat refused: ${refusal}.`);
        process.exit(1);
      }
    }
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        budget: { type: "string", default: "480" },
        "max-cycles": { type: "string" },
        "dry-run": { type: "boolean", default: false },
        "exclude-project": { type: "string" },
        project: { type: "string" },
        verbose: { type: "boolean", default: false },
        chain: { type: "string" },
        provider: { type: "string" },
      },
      allowPositionals: false,
    });
    const budget = parseInt(values.budget!, 10);
    if (isNaN(budget) || budget <= 0) {
      console.error("Error: --budget must be a positive integer (minutes)");
      process.exit(1);
    }
    let maxCycles: number | undefined;
    if (values["max-cycles"] !== undefined) {
      const parsed = parseInt(values["max-cycles"], 10);
      if (isNaN(parsed) || parsed <= 0) {
        console.error("Error: --max-cycles must be a positive integer");
        process.exit(1);
      }
      maxCycles = parsed;
    }
    // gs-214: --project=<id>[,<id>] is the inverse of --exclude-project —
    // sugar for "run only these projects, exclude the rest". The translation
    // happens here so runSession keeps a single code path.
    if (values.project !== undefined && values["exclude-project"] !== undefined) {
      console.error("Error: --project cannot be combined with --exclude-project");
      process.exit(1);
    }
    let excludeProjects: string[] | undefined;
    if (values["exclude-project"] !== undefined) {
      excludeProjects = values["exclude-project"]
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }
    if (values.project !== undefined) {
      const requested = values.project
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      const all = await loadProjects();
      const known = new Set(all.map((p) => p.id));
      const resolved = new Set<string>();
      for (const id of requested) {
        if (!known.has(id)) {
          console.warn(
            `Warning: --project="${id}" does not match any registered project (ignored)`,
          );
          continue;
        }
        resolved.add(id);
      }
      excludeProjects = all.map((p) => p.id).filter((id) => !resolved.has(id));
    }
    let chain = 1;
    if (values.chain !== undefined) {
      const parsed = parseInt(values.chain, 10);
      if (isNaN(parsed) || parsed < 1) {
        console.error("Error: --chain must be a positive integer");
        process.exit(1);
      }
      chain = parsed;
    }
    // gs-249: --provider=<name> overrides GENERALSTAFF_REVIEWER_PROVIDER for
    // this session only. Validated against the supported set here so the
    // reviewer module can assume a known-good value without re-checking.
    const VALID_PROVIDERS = ["claude", "openrouter", "ollama"] as const;
    let reviewerProviderOverride: string | undefined;
    if (values.provider !== undefined) {
      const normalized = values.provider.toLowerCase();
      if (!(VALID_PROVIDERS as readonly string[]).includes(normalized)) {
        console.error(
          `Error: unknown --provider: ${values.provider} (supported: ${VALID_PROVIDERS.join(", ")})`,
        );
        process.exit(1);
      }
      reviewerProviderOverride = normalized;
    }
    const sessionOpts = {
      budgetMinutes: budget,
      dryRun: values["dry-run"]!,
      maxCycles,
      excludeProjects,
      verbose: values.verbose!,
      reviewerProviderOverride,
    };
    // gs-119: record this process's PID so `stop --force` can locate
    // and kill it. Best-effort — failure must not prevent the session
    // from running. Cleared in a finally block on normal exit; abnormal
    // exits leave the file stale, which stop --force tolerates.
    try {
      await writeSessionPid(process.pid);
    } catch {
      // Writable state/ is nice-to-have, not load-bearing.
    }
    try {
      if (chain === 1) {
        await runSession(sessionOpts);
      } else {
        await runSessionChain(sessionOpts, chain);
      }
    } finally {
      try {
        await removeSessionPid();
      } catch {
        // May already be gone if stop --force ran concurrently.
      }
    }
    break;
  }

  case "session-report": {
    if (args.includes("--help") || args.includes("-h") || args[1] === "help") {
      console.log(
        "Usage: generalstaff session-report [options]\n" +
          "\n" +
          "Summarize past session_complete events from state/_fleet/PROGRESS.jsonl:\n" +
          "stop-reason distribution, avg duration + cycles per reason, and the\n" +
          "empty-cycles share (sessions that hit the 3-consecutive-empty guard —\n" +
          "the canary for 'bot kept picking stuck tasks').\n" +
          "\n" +
          "Options:\n" +
          "  --last=<n>    Only include the last N sessions (default: all)\n" +
          "  --json        Machine-readable output\n" +
          "\n" +
          "Examples:\n" +
          "  generalstaff session-report              # full history, table\n" +
          "  generalstaff session-report --last=20    # last 20 sessions\n" +
          "  generalstaff session-report --json       # for scripting\n",
      );
      process.exit(0);
    }
    const { values: reportValues } = parseArgs({
      args: args.slice(1),
      options: {
        last: { type: "string" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: false,
    });
    let lastN: number | undefined;
    if (reportValues.last !== undefined) {
      const n = Number(reportValues.last);
      if (!Number.isInteger(n) || n <= 0) {
        console.error(
          `Error: --last must be a positive integer, got: ${reportValues.last}`,
        );
        process.exit(1);
      }
      lastN = n;
    }
    const { buildSessionReport, formatSessionReport } = await import(
      "./session_report"
    );
    const report = await buildSessionReport({ lastN });
    if (reportValues.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatSessionReport(report));
    }
    break;
  }

  case "integrations": {
    const sub = args[1];
    const rest = args.slice(2);
    if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
      console.log(
        "Usage: generalstaff integrations <provider> <subcommand> [options]\n" +
          "\n" +
          "Connect GeneralStaff projects to the external tools your human team\n" +
          "already uses. Integrations are OPTIONAL — the dispatcher does not\n" +
          "depend on any of them. Tokens live in the calling directory's .env.\n" +
          "\n" +
          "Providers:\n" +
          "  basecamp   Basecamp 4 (see docs/integrations/basecamp.md)\n" +
          "\n" +
          "Subcommands per provider:\n" +
          "  auth       One-shot browser OAuth flow to get tokens\n" +
          "  projects   List visible projects (validates tokens)\n" +
          "  whoami     Dump authorization info (accounts + identity)\n" +
          "\n" +
          "Examples:\n" +
          "  cd my-project && generalstaff integrations basecamp auth\n" +
          "  generalstaff integrations basecamp projects --json\n",
      );
      process.exit(sub ? 0 : 1);
    }
    if (sub !== "basecamp") {
      console.error(`Error: unknown integration provider: ${sub}`);
      console.error("  Supported: basecamp");
      process.exit(1);
    }
    const action = rest[0];
    if (!action || action === "--help" || action === "-h" || action === "help") {
      console.log(
        "Usage: generalstaff integrations basecamp <subcommand> [options]\n" +
          "\n" +
          "Subcommands:\n" +
          "  auth       Interactive browser OAuth flow. Requires\n" +
          "             BASECAMP_CLIENT_ID + BASECAMP_CLIENT_SECRET in ./.env.\n" +
          "             See docs/integrations/basecamp.md for registration steps.\n" +
          "  projects   List all projects visible to the current tokens.\n" +
          "             Pass --json for machine-readable output.\n" +
          "  whoami     Print the accounts + identity the token sees.\n" +
          "\n" +
          "Tokens are stored in ./.env (the calling directory), not\n" +
          "the GeneralStaff repo root. Run this from the project whose\n" +
          "Basecamp you want to access.\n",
      );
      process.exit(action ? 0 : 1);
    }
    const envPath = resolve(".env");
    if (action === "auth") {
      const { runAuth } = await import("./integrations/basecamp/auth");
      console.log("Opening browser to Basecamp authorization...");
      console.log(`  Tokens will be saved to: ${envPath}`);
      const result = await runAuth({
        envPath,
        onAuthUrl: (url) => console.log(`  URL (also opened in browser): ${url}`),
      });
      console.log();
      console.log("=".repeat(60));
      console.log("SUCCESS: Basecamp tokens saved to .env");
      console.log("=".repeat(60));
      const acc = result.accounts[0]!;
      console.log(`  account_id:    ${acc.id}`);
      console.log(`  account_name:  ${acc.name}`);
      console.log(`  account_href:  ${acc.href}`);
      console.log(
        `  expires_at:    ${result.tokens.expiresAt} ` +
          `(~${Math.round((result.tokens.expiresAt - Date.now() / 1000) / 60)} min from now)`,
      );
      if (result.accounts.length > 1) {
        console.log();
        console.log(
          `  Note: ${result.accounts.length} accessible accounts; saved the first.`,
        );
        console.log("  Others:");
        for (const a of result.accounts.slice(1)) {
          console.log(`    - id=${a.id} name=${a.name}`);
        }
      }
      console.log();
      console.log("Next: generalstaff integrations basecamp projects");
      break;
    }
    if (action === "projects") {
      const jsonOut = rest.includes("--json");
      const { loadClientConfig, listProjects } = await import(
        "./integrations/basecamp/client"
      );
      const config = loadClientConfig(envPath);
      const projects = await listProjects(config);
      if (jsonOut) {
        console.log(JSON.stringify(projects, null, 2));
      } else {
        console.log(`Account: ${config.accountId}`);
        console.log(`Projects visible: ${projects.length}`);
        console.log();
        console.log(
          `${"id".padStart(12)}  ${"created".padEnd(12)}  ${"name".padEnd(40)}  status`,
        );
        console.log("-".repeat(78));
        for (const p of projects) {
          const name = (p.name || "").slice(0, 40).padEnd(40);
          const created = (p.created_at || "").slice(0, 10).padEnd(12);
          const id = String(p.id).padStart(12);
          console.log(`${id}  ${created}  ${name}  ${p.status}`);
        }
      }
      break;
    }
    if (action === "whoami") {
      const jsonOut = rest.includes("--json");
      const { loadClientConfig, whoAmI } = await import(
        "./integrations/basecamp/client"
      );
      const config = loadClientConfig(envPath);
      const info = await whoAmI(config);
      if (jsonOut) {
        console.log(JSON.stringify(info, null, 2));
      } else {
        console.log(`Accounts visible: ${info.accounts.length}`);
        for (const a of info.accounts) {
          console.log(`  - id=${a.id} name=${a.name} href=${a.href}`);
        }
      }
      break;
    }
    console.error(`Error: unknown basecamp subcommand: ${action}`);
    console.error("  Supported: auth, projects, whoami");
    process.exit(1);
  }

  case "cycle": {
    // Inside a co-seat turn a cycle (or cycle verify) may only target the seat's own
    // projects: EVERY --project value is checked (the command keeps the last one).
    if (inCoSeat() && args[1] !== "show" && args[1] !== "result" && !wantsHelp(args)) {
      refuseInTurn(
        await refuseProjectCommand(args[1] === "verify" ? "verify" : "cycle", extractProjectFlags(args.slice(1))),
      );
    }
    // Verify-only check of a bundled uncommitted change (own flags, own help).
    if (args[1] === "verify") {
      const { runCycleVerifyCli } = await import("./verify_only/cli");
      process.exit(await runCycleVerifyCli(args.slice(2), VERSION));
    }

    // gs-244: subcommand-level --help / help matching gs-233's view pattern.
    if (args.includes("--help") || args.includes("-h") || args[1] === "help") {
      console.log(
        "Usage: generalstaff cycle --project=<id> [options]\n" +
          "       generalstaff cycle show <cycle-id> [--json]\n" +
          "       generalstaff cycle result <cycle-id> --json\n" +
          "       generalstaff cycle verify --project=<id> --checkout=<abs> ... (see: cycle verify --help)\n" +
          "\n" +
          "Run exactly one cycle on a single project — pick one task, execute one\n" +
          "engineer + reviewer pass, and update state. Useful for probing a specific\n" +
          "project without committing to a full session.\n" +
          "\n" +
          "Sub-subcommands:\n" +
          "  show <cycle-id>    Alias for `view dispatch-detail <cycle-id>` (gs-264)\n" +
          "  result <cycle-id>  Emit frozen cycle-result/v1 JSON for desktop gate binding\n" +
          "  verify             Verify a bundled uncommitted change in an isolated worktree\n" +
          "\n" +
          "Options:\n" +
          "  --project=<id>   Project id (required for a run)\n" +
          "  --dry-run        Preview without committing\n" +
          "  --json           Required for `cycle result` (machine-readable v1 document)\n" +
          "\n" +
          "Examples:\n" +
          "  generalstaff cycle --project=myapp\n" +
          "  generalstaff cycle --project=myapp --dry-run\n" +
          "  generalstaff cycle show cyc-001\n" +
          "  generalstaff cycle show cyc-001 --json\n" +
          "  generalstaff cycle result cyc-001 --json\n",
      );
      process.exit(0);
    }

    // cycle-result/v1: read-only machine contract for one cycle (desktop gate).
    // Distinct from `cycle show --json` (DispatchDetailData / gs-264).
    if (args[1] === "result") {
      const { values: resultValues, positionals: resultPositionals } = parseArgs({
        args: args.slice(2),
        options: {
          json: { type: "boolean", default: false },
        },
        allowPositionals: true,
      });
      const cycleId = resultPositionals[0];
      if (!cycleId) {
        console.error("Error: cycle result requires <cycle-id>");
        process.exit(1);
      }
      if (!resultValues.json) {
        console.error(
          "Error: cycle result requires --json (emits cycle-result/v1 only)",
        );
        process.exit(1);
      }
      const { getCycleResultV1, CycleResultError } = await import(
        "./cycle_result_v1"
      );
      try {
        const data = await getCycleResultV1(cycleId);
        console.log(JSON.stringify(data, null, 2));
      } catch (err) {
        if (err instanceof CycleResultError) {
          console.error(`Error: ${err.message}`);
          console.log(JSON.stringify({ error: { code: err.code, message: err.message } }));
          process.exit(1);
        }
        throw err;
      }
      break;
    }

    // gs-264: `cycle show <cycle-id> [--json]` — text-mode-friendly alias
    // for `view dispatch-detail <cycle-id>`. Identical output (same
    // getDispatchDetail call and renderer), just surfaced where users
    // already are for cycle-related operations.
    if (args[1] === "show") {
      const { values: showValues, positionals: showPositionals } = parseArgs({
        args: args.slice(2),
        options: {
          json: { type: "boolean", default: false },
        },
        allowPositionals: true,
      });
      const cycleId = showPositionals[0];
      if (!cycleId) {
        console.error("Error: cycle show requires <cycle-id>");
        process.exit(1);
      }
      const { getDispatchDetail, DispatchDetailError } = await import(
        "./views/dispatch_detail"
      );
      let data;
      try {
        data = await getDispatchDetail(cycleId);
      } catch (err) {
        if (err instanceof DispatchDetailError) {
          console.error(`Error: ${err.message}`);
          process.exit(1);
        }
        throw err;
      }
      if (showValues.json) {
        console.log(JSON.stringify(data, null, 2));
      } else {
        const fmtDur = (s: number | null) =>
          s === null ? "n/a" : `${Math.round(s)}s`;
        const taskLine =
          data.task_id === null
            ? "—"
            : data.task_title
              ? `${data.task_id} — ${data.task_title}`
              : data.task_id;
        console.log(`Cycle:    ${data.cycle_id}`);
        console.log(`Task:     ${taskLine}`);
        console.log(`Project:  ${data.project_id}`);
        console.log(`Verdict:  ${data.verdict}`);
        console.log(`Duration: ${Math.round(data.duration_seconds)}s`);
        console.log("");
        console.log("Phases:");
        for (const [label, phase] of [
          ["engineer", data.engineer],
          ["verification", data.verification],
          ["review", data.review],
        ] as const) {
          const detail = phase.detail ? `  ${phase.detail}` : "";
          console.log(
            `  ${label.padEnd(13)} ${fmtDur(phase.duration_seconds).padStart(5)}${detail}`,
          );
        }
        console.log("");
        console.log(`Diff: +${data.diff_added}/-${data.diff_removed}`);
        if (data.files_touched.length === 0) {
          console.log("Files touched: (none)");
        } else {
          console.log("Files touched:");
          for (const f of data.files_touched) {
            console.log(`  +${f.added}/-${f.removed}  ${f.path}`);
          }
        }
        console.log("");
        console.log("Checks:");
        if (data.checks.length === 0) {
          console.log("  (none recorded)");
        } else {
          for (const c of data.checks) {
            const status = c.passed ? "pass" : "FAIL";
            const detail = c.detail ? `  ${c.detail}` : "";
            console.log(`  ${c.name.padEnd(16)} ${status}${detail}`);
          }
        }
      }
      break;
    }

    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        project: { type: "string" },
        "dry-run": { type: "boolean", default: false },
      },
      allowPositionals: false,
    });
    if (!values.project) {
      console.error("Error: --project=<id> is required");
      process.exit(1);
    }
    const result = await runSingleCycle({
      projectId: values.project,
      dryRun: values["dry-run"]!,
    });
    if (result.reason.startsWith("REFUSED: ")) process.exitCode = 1;
    break;
  }

  case "changeset": {
    const { runChangesetCli } = await import("./verify_only/cli");
    process.exit(await runChangesetCli(args.slice(1)));
  }

  case "status": {
    // gs-244: subcommand-level --help / help matching gs-233's view pattern.
    if (args.includes("--help") || args.includes("-h") || args[1] === "help") {
      console.log(
        "Usage: generalstaff status [options]\n" +
          "\n" +
          "Show fleet state: per-project verification totals + optional subviews.\n" +
          "The --sessions / --summary / --backlog / --totals / --fleet flags are\n" +
          "mutually exclusive subviews; --json renders any of them as JSON.\n" +
          "\n" +
          "Options:\n" +
          "  --json              Machine-readable output\n" +
          "  --watch[=N]         Refresh every N seconds (default 5) until Ctrl-C\n" +
          "  --sessions[=N]      Last N sessions as a table (default 10)\n" +
          "  --summary           Today's cycle/session metrics (UTC)\n" +
          "  --backlog           Per-project backlog buckets\n" +
          "  --totals            All-time aggregate session metrics\n" +
          "  --fleet             One-row-per-project fleet snapshot\n" +
          "  --auto-merge-failed List session-end auto-merge failures (last 30 days by default)\n" +
          "  --since=<iso>       Filter --sessions/--summary/--auto-merge-failed to events at or after an ISO-8601 timestamp\n" +
          "\n" +
          "Examples:\n" +
          "  generalstaff status                           # default fleet state view\n" +
          "  generalstaff status --json                    # JSON of the default view\n" +
          "  generalstaff status --watch=10                # refresh every 10s\n" +
          "  generalstaff status --sessions=20 --json      # last 20 sessions as JSON\n" +
          "  generalstaff status --fleet                   # per-project snapshot\n",
      );
      process.exit(0);
    }
    const rawStatusArgs = args.slice(1);
    const watch = parseWatchFlag(rawStatusArgs);
    const sessionsFlag = parseSessionsFlag(rawStatusArgs);
    const { values: statusValues } = parseArgs({
      args: stripSessionsArgs(stripWatchArgs(rawStatusArgs)),
      options: {
        json: { type: "boolean", default: false },
        summary: { type: "boolean", default: false },
        backlog: { type: "boolean", default: false },
        totals: { type: "boolean", default: false },
        fleet: { type: "boolean", default: false },
        "auto-merge-failed": { type: "boolean", default: false },
        since: { type: "string" },
      },
      allowPositionals: false,
    });

    // gs-247: --since narrows --sessions / --summary to events at or
    // after an ISO-8601 timestamp. Only ISO is accepted (relative
    // durations live in the audit log's --since, not here). Validate
    // before the render so operators get a single clear error.
    // gs-257: --since also narrows --auto-merge-failed.
    let sinceMs: number | undefined;
    if (statusValues.since !== undefined) {
      const parsed = parseSinceIso(statusValues.since);
      if (parsed === null) {
        console.error("Error: --since requires an ISO timestamp");
        process.exit(1);
      }
      if (
        !sessionsFlag.enabled &&
        !statusValues.summary &&
        !statusValues["auto-merge-failed"]
      ) {
        console.error(
          "Error: --since requires --sessions or --summary",
        );
        process.exit(1);
      }
      sinceMs = parsed;
    }

    // gs-199: --backlog is mutually exclusive with the other status
    // subviews. Detect the clash early so the user gets a single clear
    // error instead of whichever branch runs first silently winning.
    if (
      statusValues.backlog &&
      (sessionsFlag.enabled || statusValues.summary || watch.enabled)
    ) {
      console.error(
        "Error: --backlog cannot be combined with --sessions/--summary/--watch",
      );
      process.exit(1);
    }

    // gs-202: --totals aggregates across the full session history; it
    // can't coexist with any other subview.
    if (
      statusValues.totals &&
      (sessionsFlag.enabled ||
        statusValues.summary ||
        statusValues.backlog ||
        watch.enabled)
    ) {
      console.error(
        "Error: --totals cannot be combined with --sessions/--summary/--backlog/--watch",
      );
      process.exit(1);
    }

    // gs-217: --fleet renders a one-row-per-project snapshot; mutually
    // exclusive with every other status subview.
    if (
      statusValues.fleet &&
      (sessionsFlag.enabled ||
        statusValues.summary ||
        statusValues.backlog ||
        statusValues.totals ||
        watch.enabled)
    ) {
      console.error(
        "Error: --fleet cannot be combined with --sessions/--summary/--backlog/--totals/--watch",
      );
      process.exit(1);
    }

    // gs-257: --auto-merge-failed scans PROGRESS.jsonl for session-end
    // auto-merge failures; it's its own subview, mutually exclusive with
    // every other one.
    if (
      statusValues["auto-merge-failed"] &&
      (sessionsFlag.enabled ||
        statusValues.summary ||
        statusValues.backlog ||
        statusValues.totals ||
        statusValues.fleet ||
        watch.enabled)
    ) {
      console.error(
        "Error: --auto-merge-failed cannot be combined with --sessions/--summary/--backlog/--totals/--fleet/--watch",
      );
      process.exit(1);
    }

    const renderStatus = async () => {
      // gs-257: --auto-merge-failed scans PROGRESS.jsonl across all
      // registered projects for `session_end_auto_merge` events where
      // data.result === "failed". Informational — exit 0 whether or not
      // failures exist. Default since = 30 days ago; --since=<iso>
      // overrides.
      if (statusValues["auto-merge-failed"]) {
        const DEFAULT_DAYS = 30;
        const nowMs = Date.now();
        const windowMs =
          sinceMs ?? nowMs - DEFAULT_DAYS * 24 * 60 * 60 * 1000;
        const days = Math.max(
          1,
          Math.round((nowMs - windowMs) / (24 * 60 * 60 * 1000)),
        );
        const projects = await loadProjects();
        const failed: Array<{
          timestamp: string;
          project_id: string;
          branch: string;
          reason: string;
        }> = [];
        for (const p of projects) {
          const events = await loadProgressEvents(
            p.id,
            (e) =>
              e.event === "session_end_auto_merge" &&
              e.data.result === "failed",
          );
          for (const e of events) {
            const ts = Date.parse(e.timestamp);
            if (Number.isNaN(ts) || ts < windowMs) continue;
            const branch =
              typeof e.data.branch === "string" ? e.data.branch : "";
            const rawReason =
              typeof e.data.reason === "string" ? e.data.reason : "";
            failed.push({
              timestamp: e.timestamp,
              project_id: e.project_id ?? p.id,
              branch,
              reason: rawReason,
            });
          }
        }
        failed.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
        if (statusValues.json) {
          console.log(JSON.stringify({ failed }, null, 2));
          return;
        }
        if (failed.length === 0) {
          console.log(
            `No auto-merge failures in the last ${days} day${days === 1 ? "" : "s"}.`,
          );
          return;
        }
        const rows = failed.map((f) => [
          f.timestamp,
          f.project_id,
          f.branch,
          f.reason.length > 80 ? f.reason.slice(0, 77) + "..." : f.reason,
        ]);
        const header = ["Timestamp", "Project", "Branch", "Reason"];
        const widths = header.map((h, i) =>
          Math.max(h.length, ...rows.map((r) => r[i]!.length)),
        );
        const pad = (cells: string[]) =>
          cells.map((c, i) => c.padEnd(widths[i]!)).join("  ");
        const lines = [
          pad(header),
          widths.map((w) => "-".repeat(w)).join("  "),
        ];
        for (const r of rows) lines.push(pad(r));
        console.log(lines.join("\n"));
        return;
      }
      if (statusValues.fleet) {
        const projects = await loadProjects();
        const fleet = await loadFleetState();
        const rows: FleetRow[] = [];
        for (const p of projects) {
          const state = fleet.projects[p.id] ?? null;
          const breakdown = await countRemainingWorkDetailed(p);
          rows.push({
            project_id: p.id,
            last_cycle_at: state?.last_cycle_at ?? null,
            total_cycles: state?.total_cycles ?? 0,
            total_verified: state?.total_verified ?? 0,
            total_failed: state?.total_failed ?? 0,
            bot_pickable: breakdown.pending_bot_pickable,
            auto_merge: p.auto_merge,
            branch: p.branch,
          });
        }
        if (statusValues.json) {
          const totals = rows.reduce(
            (a, r) => ({
              total_cycles: a.total_cycles + r.total_cycles,
              total_verified: a.total_verified + r.total_verified,
              total_failed: a.total_failed + r.total_failed,
              bot_pickable: a.bot_pickable + r.bot_pickable,
            }),
            {
              total_cycles: 0,
              total_verified: 0,
              total_failed: 0,
              bot_pickable: 0,
            },
          );
          console.log(
            JSON.stringify(
              {
                projects: rows.map((r) => ({
                  id: r.project_id,
                  last_cycle_at: r.last_cycle_at,
                  total_cycles: r.total_cycles,
                  total_verified: r.total_verified,
                  total_failed: r.total_failed,
                  bot_pickable: r.bot_pickable,
                  auto_merge: r.auto_merge,
                  branch: r.branch,
                })),
                totals,
              },
              null,
              2,
            ),
          );
        } else {
          console.log(formatFleetTable(rows));
        }
        return;
      }
      if (statusValues.totals) {
        const sessions = await loadRecentSessions(Number.MAX_SAFE_INTEGER);
        const totals = computeSessionTotals(sessions);
        if (statusValues.json) {
          console.log(JSON.stringify(totals, null, 2));
        } else {
          console.log(formatSessionTotals(totals));
        }
        return;
      }
      if (statusValues.backlog) {
        const projects = await loadProjects();
        const rows: BacklogRow[] = [];
        for (const p of projects) {
          const b = await countRemainingWorkDetailed(p);
          rows.push({
            project_id: p.id,
            bot_pickable: b.pending_bot_pickable,
            interactive_only: b.pending_interactive_only,
            handsoff_conflict: b.pending_handsoff_conflict,
            in_progress: b.in_progress,
            done: b.done,
          });
        }
        if (statusValues.json) {
          const totals = computeBacklogTotals(rows);
          const out = {
            projects: rows.map((r) => ({
              id: r.project_id,
              bot_pickable: r.bot_pickable,
              interactive_only: r.interactive_only,
              handsoff_conflict: r.handsoff_conflict,
              in_progress: r.in_progress,
              done: r.done,
            })),
            totals,
          };
          console.log(JSON.stringify(out, null, 2));
        } else {
          console.log(formatBacklogTable(rows));
          // gs-234: friendly note when every project has zero bot-pickable
          // work, so the operator sees a prompt to seed tasks instead of
          // just a row of zeros.
          const totals = computeBacklogTotals(rows);
          if (totals.bot_pickable === 0) {
            console.log(
              "\nAll queues drained. Seed tasks with `generalstaff tasks add <project-id> --title=... --priority=N` or directly in `state/<project-id>/tasks.json`.",
            );
          }
        }
        return;
      }
      if (statusValues.summary) {
        const todaySummary = await buildTodaySessionSummary(
          new Date(),
          sinceMs,
        );
        if (statusValues.json) {
          console.log(JSON.stringify(todaySummary, null, 2));
        } else {
          console.log(formatTodaySessionSummary(todaySummary));
        }
        return;
      }

      const projects = await loadProjects();
      const fleet = await loadFleetState();
      const stopped = await isStopFilePresent();

      if (sessionsFlag.enabled) {
        // gs-247: when --since is set, pull the full history and filter
        // client-side so the requested limit applies to the filtered
        // window, not the raw tail. loadRecentSessions already sorts
        // newest-first, so slicing after the filter preserves ordering.
        let sessions: SessionSummary[];
        if (sinceMs !== undefined) {
          const all = await loadRecentSessions(Number.MAX_SAFE_INTEGER);
          sessions = filterSessionsSince(all, sinceMs).slice(
            0,
            sessionsFlag.limit,
          );
        } else {
          sessions = await loadRecentSessions(sessionsFlag.limit);
        }
        if (statusValues.json) {
          console.log(JSON.stringify(sessions, null, 2));
        } else {
          console.log(
            `=== Recent sessions (last ${sessionsFlag.limit}) ===\n`,
          );
          console.log(formatSessionsTable(sessions));
        }
        return;
      }

      if (statusValues.json) {
        const summaries = await Promise.all(
          projects.map((p) => getProjectSummary(p, fleet)),
        );
        const output = { stopped, projects: summaries };
        console.log(JSON.stringify(output, null, 2));
      } else {
        console.log("=== GeneralStaff Fleet Status ===\n");
        console.log(
          `STOP file: ${stopped ? "PRESENT (halted)" : "absent (ready)"}`,
        );
        console.log(`Registered projects: ${projects.length}\n`);
        for (const p of projects) {
          const state = fleet.projects[p.id];
          console.log(`  ${p.id} (priority ${p.priority})`);
          if (state) {
            if (state.last_cycle_at) {
              console.log(
                `    Last cycle: ${formatRelativeTime(state.last_cycle_at)} (${state.last_cycle_at})`,
              );
            } else {
              console.log(`    Last cycle: never`);
            }
            console.log(
              `    Last outcome: ${state.last_cycle_outcome ?? "none"}`,
            );
            console.log(`    Total cycles: ${state.total_cycles}`);
          } else {
            console.log(`    No cycles yet`);
          }
        }
      }
    };

    if (watch.enabled) {
      await runWatchLoop(renderStatus, watch.intervalSeconds);
    } else {
      await renderStatus();
    }
    break;
  }

  case "projects": {
    const projects = await loadProjects();
    if (projects.length === 0) {
      console.log("No projects registered.");
    } else {
      for (const p of projects) {
        console.log(`${p.id}`);
        console.log(`  path:     ${p.path}`);
        console.log(`  priority: ${p.priority}`);
        console.log(`  budget:   ${p.cycle_budget_minutes} min`);
        console.log(`  branch:   ${p.branch}`);
      }
    }
    break;
  }

  case "sync": {
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        project: { type: "string" },
        all: { type: "boolean" },
      },
      strict: false,
    });
    if (!values.project && !values.all) {
      console.error(
        "Usage: generalstaff sync --project=<id>   # sync one project's CLAUDE-GS.md\n" +
          "       generalstaff sync --all            # sync every registered project\n" +
          "\n" +
          "Writes <project.path>/.claude/CLAUDE-GS.md with MISSION scope,\n" +
          "hands_off list, open tasks, and Hammerstein framing — so an\n" +
          "interactive Claude session in that directory operates under the\n" +
          "same discipline surface the bot does.",
      );
      process.exit(1);
    }
    const { syncProject, syncAllProjects, SyncError } = await import(
      "./sync"
    );
    try {
      const results = values.all
        ? await syncAllProjects()
        : [await syncProject(values.project as string)];
      for (const r of results) {
        const missionNote = r.mission_present ? "" : " (no MISSION.md)";
        const failed = r.written.startsWith("(failed:");
        const status = failed ? r.written : `→ ${r.written}`;
        console.log(
          `${r.project_id}  hands_off=${r.hands_off_count}  open_tasks=${r.open_tasks}${missionNote}  ${status}`,
        );
      }
    } catch (err) {
      if (err instanceof SyncError) {
        console.error(`sync failed for '${err.projectId}': ${err.message}`);
      } else {
        console.error(`sync failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      process.exit(1);
    }
    break;
  }

  case "todo": {
    if (args.includes("--help") || args.includes("-h") || args[1] === "help") {
      console.log(
        "Usage: generalstaff todo [--project=<id>] [--limit=<n>] [--verbose]\n" +
          "\n" +
          "List pending tasks the bot won't pick — work that needs the operator.\n" +
          "A task lands here when it's flagged `interactive_only`, when its\n" +
          "`expected_touches` intersects the project's hands_off list, or when a\n" +
          "`creative: true` task is queued on a project without creative_work_allowed.\n" +
          "\n" +
          "Options:\n" +
          "  --project=<id>  Filter to one project (default: all registered)\n" +
          "  --limit=<n>     Max rows to print (default: 10)\n" +
          "  --verbose       Include the first paragraph of any cached mission-\n" +
          "                  swarm preview inline under the row.\n" +
          "\n" +
          "Output: `<project>/<task-id>  p<priority>  [<reason>]  <title>`\n" +
          "A `[simulated]` suffix appears when the project has a missionswarm\n" +
          "config and a preview is cached for this task (see gs-306/gs-307).\n" +
          "Sorted by priority asc, then project, then task id.\n",
      );
      process.exit(0);
    }
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        project: { type: "string" },
        limit: { type: "string" },
        verbose: { type: "boolean", default: false },
      },
      strict: false,
    });
    let limit = 10;
    if (values.limit !== undefined) {
      const parsed = parseInt(String(values.limit), 10);
      if (
        isNaN(parsed) ||
        parsed < 1 ||
        String(parsed) !== String(values.limit).trim()
      ) {
        console.error("Error: --limit must be a positive integer");
        process.exit(1);
      }
      limit = parsed;
    }
    const allProjects = await loadProjects();
    const scoped = values.project
      ? allProjects.filter((p) => p.id === values.project)
      : allProjects;
    if (values.project && scoped.length === 0) {
      const ids = allProjects.map((p) => p.id).join(", ") || "(none)";
      console.error(
        `Error: project '${values.project}' not found. Registered: ${ids}`,
      );
      process.exit(1);
    }
    interface TodoRow {
      projectId: string;
      project: ProjectConfig;
      task: GreenfieldTask;
      reason: "interactive_only" | "hands_off" | "creative";
    }
    const rows: TodoRow[] = [];
    for (const proj of scoped) {
      let tasks;
      try {
        tasks = await loadTasks(proj.id);
      } catch (err) {
        if (err instanceof TasksLoadError) {
          console.error(`warn: ${proj.id}: ${err.message}`);
          continue;
        }
        throw err;
      }
      const ctx = {
        creativeWorkAllowed: proj.creative_work_allowed === true,
      };
      const items = interactiveTasks(tasks, proj.hands_off ?? [], ctx);
      for (const it of items) {
        rows.push({
          projectId: proj.id,
          project: proj,
          task: it.task,
          reason: it.reason,
        });
      }
    }
    rows.sort((a, b) => {
      if (a.task.priority !== b.task.priority)
        return a.task.priority - b.task.priority;
      if (a.projectId !== b.projectId)
        return a.projectId.localeCompare(b.projectId);
      return a.task.id.localeCompare(b.task.id);
    });
    if (rows.length === 0) {
      console.log(
        values.project
          ? `No interactive tasks for ${values.project}.`
          : "No interactive tasks across the fleet.",
      );
      break;
    }
    const REASON_LABEL: Record<TodoRow["reason"], string> = {
      interactive_only: "interactive",
      hands_off: "hands-off",
      creative: "creative",
    };
    const verbose = values.verbose === true;
    const slice = rows.slice(0, limit);
    for (const r of slice) {
      // gs-307: check for a cached mission-swarm preview and surface
      // it as a row suffix + optional inline excerpt.
      const preview = lookupCachedPreview(r.task, r.project);
      const previewSuffix = preview.exists ? "  [simulated]" : "";
      console.log(
        `${r.projectId}/${r.task.id}  p${r.task.priority}  [${REASON_LABEL[r.reason].padEnd(11)}]  ${r.task.title}${previewSuffix}`,
      );
      if (verbose && preview.exists && preview.firstParagraph) {
        const indented = preview.firstParagraph
          .split(/\r?\n/)
          .map((ln) => `    ${ln}`)
          .join("\n");
        console.log(indented);
      }
    }
    if (rows.length > limit) {
      console.log(`\n... ${rows.length - limit} more (use --limit=<n>)`);
    }
    break;
  }

  case "stop": {
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        force: { type: "boolean", default: false },
        status: { type: "boolean", default: false },
        check: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    const statusMode = values.status || values.check;
    if (statusMode && values.force) {
      console.error(
        "Error: --status/--check and --force are mutually exclusive",
      );
      process.exit(1);
    }
    if (statusMode) {
      // gs-165: read-only inspection of STOP file and recorded session pid.
      // Path computed inline — stopFilePath is module-private in safety.ts
      // by design; mirror the pattern used by src/stop_watcher.ts and
      // src/session.ts rather than exporting it.
      const stopPath = join(getRootDir(), "STOP");
      if (existsSync(stopPath)) {
        console.log(`STOP file: present at ${stopPath}`);
      } else {
        console.log("STOP file: absent");
      }
      const pidPath = join(getRootDir(), "state", "session.pid");
      let pidLine = "Session pid: none recorded";
      if (existsSync(pidPath)) {
        try {
          const raw = readFileSync(pidPath, "utf8").trim();
          if (raw.length > 0) {
            pidLine = `Session pid: ${raw}`;
          }
        } catch {
          // keep default "none recorded" — unreadable pid file is a no-signal.
        }
      }
      console.log(pidLine);
      break;
    }
    if (values.force) {
      const result = await stopForce();
      if (result.pid === null) {
        console.log(
          "STOP file created. No running session pid on record — nothing to kill.",
        );
      } else if (result.killed) {
        console.log(
          `STOP file created. Killed session pid ${result.pid} via ${result.method}.`,
        );
      } else {
        console.error(
          `STOP file created, but failed to kill pid ${result.pid}` +
            (result.error ? `: ${result.error}` : "") +
            ". The process may already be gone.",
        );
      }
    } else {
      await createStopFile();
      console.log("STOP file created. Dispatcher will halt before next cycle.");
    }
    break;
  }

  case "start": {
    const refusal = refuseStart();
    if (refusal) {
      console.error(`Co-seat refused: ${refusal}.`);
      process.exit(1);
    }
    await removeStopFile();
    console.log("STOP file removed. Dispatcher is ready.");
    break;
  }

  case "log": {
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        project: { type: "string" },
        lines: { type: "string" },
        tail: { type: "boolean", default: false },
        level: { type: "string" },
        grep: { type: "string" },
        since: { type: "string" },
      },
      allowPositionals: false,
    });
    if (values.tail && values.lines !== undefined) {
      console.error("Error: --tail and --lines are mutually exclusive");
      process.exit(2);
    }
    const linesValue = values.tail ? 9999 : parseInt(values.lines ?? "20", 10);
    if (values.level !== undefined && values.level !== "error") {
      console.error(`Error: --level must be 'error' (got '${values.level}')`);
      process.exit(2);
    }
    let grepRegex: RegExp | undefined;
    if (values.grep !== undefined) {
      try {
        grepRegex = compileGrepPattern(values.grep);
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exit(2);
      }
    }
    let sinceMs: number | undefined;
    if (values.since !== undefined) {
      try {
        sinceMs = parseSinceFlag(values.since);
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exit(2);
      }
    }
    await tailProgressLog(values.project, linesValue, {
      level: values.level as "error" | undefined,
      grep: grepRegex,
      sinceMs,
    });
    break;
  }

  case "history": {
    const { values: historyValues } = parseArgs({
      args: args.slice(1),
      options: {
        project: { type: "string" },
        lines: { type: "string", default: "20" },
        format: { type: "string", default: "table" },
        costs: { type: "boolean", default: false },
        since: { type: "string" },
        until: { type: "string" },
        "verified-only": { type: "boolean", default: false },
        outcome: { type: "string" },
      },
      allowPositionals: false,
    });
    const fmt = historyValues.format;
    if (fmt !== "table" && fmt !== "compact" && fmt !== "json") {
      console.error(`Error: unknown --format value: ${fmt} (supported: table, compact, json)`);
      process.exit(1);
    }
    if (historyValues["verified-only"] && historyValues.outcome !== undefined) {
      console.error("Error: --verified-only and --outcome are mutually exclusive");
      process.exit(1);
    }
    if (
      historyValues.outcome !== undefined &&
      !(VALID_OUTCOME_FILTERS as readonly string[]).includes(historyValues.outcome)
    ) {
      console.error(
        `Error: unknown --outcome value: ${historyValues.outcome} (supported: ${VALID_OUTCOME_FILTERS.join(", ")})`,
      );
      process.exit(1);
    }
    const loadOpts = {
      since: historyValues.since,
      until: historyValues.until,
      verifiedOnly: historyValues["verified-only"],
      outcome: historyValues.outcome as OutcomeFilter | undefined,
    };
    const limit = parseInt(historyValues.lines!, 10);
    if (fmt === "json") {
      let jsonRows;
      try {
        jsonRows = await loadCycleHistoryJson(historyValues.project, limit, loadOpts);
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exit(2);
      }
      console.log(JSON.stringify(jsonRows, null, 2));
      break;
    }
    let rows;
    try {
      rows = await loadCycleHistory(historyValues.project, limit, loadOpts);
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(2);
    }
    if (fmt === "compact") {
      if (historyValues.costs) {
        const summary = await summarizeCosts(historyValues.project);
        const byProject = historyValues.project ? undefined : summary.by_project;
        printHistoryCompact(rows, undefined, summary.by_cycle, byProject);
      } else {
        printHistoryCompact(rows);
      }
    } else {
      printHistoryTable(rows);
    }
    break;
  }

  case "summary": {
    const { values: summaryValues } = parseArgs({
      args: args.slice(1),
      options: {
        "no-tests": { type: "boolean", default: false },
        "format": { type: "string" },
        "project": { type: "string" },
      },
      allowPositionals: false,
    });
    const format = summaryValues.format;
    if (format !== undefined && format !== "json") {
      console.error(`Error: unknown --format value: ${format} (supported: json)`);
      process.exit(1);
    }
    if (summaryValues.project) {
      try {
        const all = await loadProjects();
        getProject(all, summaryValues.project);
      } catch (err) {
        if (err instanceof ProjectNotFoundError) {
          console.error(`Error: project '${err.projectId}' not found`);
          if (err.availableIds.length > 0) {
            console.error(`  Available: ${err.availableIds.join(", ")}`);
          }
          process.exit(1);
        }
        throw err;
      }
    }
    const summary = await buildFleetSummary(summaryValues.project);
    const tests = summaryValues["no-tests"]
      ? null
      : countTests(resolve("tests"));
    const disk = computeDiskUsage();
    if (format === "json") {
      console.log(JSON.stringify({ summary, tests, disk }, null, 2));
    } else {
      console.log(formatSummary(summary, tests, disk, shouldColorize()));
    }
    break;
  }

  case "doctor": {
    const { values: doctorValues } = parseArgs({
      args: args.slice(1),
      options: {
        fix: { type: "boolean", default: false },
        yes: { type: "boolean", short: "y", default: false },
        // gs-246: opt-in context lines under each passing sanity
        // check. No short flag — top-level `-v` already means
        // --version and is consumed before the subcommand dispatch.
        verbose: { type: "boolean", default: false },
        // gs-251: machine-readable output, pairs with --fix and --verbose.
        json: { type: "boolean", default: false },
        // gs-266: one-line health summary for scripts/CI. Mutex with
        // --verbose (they ask for opposite levels of detail).
        summary: { type: "boolean", default: false },
      },
      allowPositionals: false,
    });
    if (doctorValues.summary && doctorValues.verbose) {
      console.error(
        "Error: --summary and --verbose are mutually exclusive.",
      );
      process.exit(1);
    }
    await runDoctor({
      fix: Boolean(doctorValues.fix),
      assumeYes: Boolean(doctorValues.yes),
      verbose: Boolean(doctorValues.verbose),
      json: Boolean(doctorValues.json),
      summary: Boolean(doctorValues.summary),
    });
    break;
  }

  case "inventory-audit": {
    if (args.includes("--help") || args.includes("-h") || args[1] === "help") {
      console.log(
        "Usage: generalstaff inventory-audit [--json]\n" +
          "\n" +
          "Scan every registered project's tasks.json and report the fleet's\n" +
          "bot-pickable inventory. Recommended as a pre-flight before running\n" +
          "'gs session' — surface inventory starvation before cycles burn budget\n" +
          "on verified_weak empty-diff outcomes.\n" +
          "\n" +
          "Options:\n" +
          "  --json    Machine-readable output\n" +
          "\n" +
          "Examples:\n" +
          "  generalstaff inventory-audit           # human-readable table\n" +
          "  generalstaff inventory-audit --json    # JSON for scripts / CI\n",
      );
      process.exit(0);
    }
    const { values: auditValues } = parseArgs({
      args: args.slice(1),
      options: { json: { type: "boolean", default: false } },
      allowPositionals: false,
    });
    try {
      const audit = await buildInventoryAudit();
      if (auditValues.json) {
        console.log(JSON.stringify(audit, null, 2));
      } else {
        console.log(formatInventoryAudit(audit));
      }
      // Exit 1 when zero bot-pickable tasks — signals "don't dispatch"
      // to scripts and CI pipelines.
      if (audit.summary.fleet_bot_pickable === 0) {
        process.exit(1);
      }
    } catch (err) {
      console.error(
        `Error: inventory audit failed — ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
    break;
  }

  case "clean": {
    const { values: cleanValues } = parseArgs({
      args: args.slice(1),
      options: {
        keep: { type: "string", default: "20" },
        "log-days": { type: "string", default: "30" },
        "dry-run": { type: "boolean", default: false },
      },
      allowPositionals: false,
    });
    console.log("=== GeneralStaff Clean ===\n");
    await runClean(
      parseInt(cleanValues.keep!, 10),
      parseInt(cleanValues["log-days"]!, 10),
      cleanValues["dry-run"] === true,
    );
    break;
  }

  case "task": {
    const sub = args[1];
    // gs-244: subcommand-level --help / help matching gs-233's view pattern.
    // `help` as args[1] is a new keyword here — it does not collide with an
    // existing sub-subcommand name (list/add/done/rm/interactive/count).
    if (
      args.includes("--help") ||
      args.includes("-h") ||
      sub === "--help" ||
      sub === "help"
    ) {
      console.log(
        "Usage: generalstaff task <subcommand> --project=<id> [options]\n" +
          "\n" +
          "Manage per-project task queues (reads/writes state/<id>/tasks.json).\n" +
          "\n" +
          "Subcommands:\n" +
          "  list --project=<id> [--priority=N]                 Show pending tasks\n" +
          "  add  --project=<id> [--priority=N] <title>         Append a new task\n" +
          "  done --project=<id> --task=<task-id>               Mark a task as done\n" +
          "  rm   --project=<id> --task=<task-id>               Delete a task\n" +
          "  interactive --project=<id> <task-id> [--off]       Flip interactive_only flag\n" +
          "  count [--project=<id>]                             Report pending vs done counts\n" +
          "  validate [--project=<id>] [--json]                 Validate tasks.json schema across projects\n" +
          "  next [--project=<id>] [--json]                     Preview next task(s) the picker would pick\n" +
          "  from-journal --project=<id>                        Review journal bullets as task proposals\n" +
          "\n" +
          "Examples:\n" +
          "  generalstaff task list --project=myapp\n" +
          "  generalstaff task add --project=myapp --priority=1 \"Fix login bug\"\n" +
          "  generalstaff task done --project=myapp --task=my-042\n" +
          "  generalstaff task interactive --project=myapp my-042\n" +
          "  generalstaff task count                             # all projects\n",
      );
      process.exit(0);
    }
    if (sub === "list") {
      const { values } = parseArgs({
        args: args.slice(2),
        options: {
          project: { type: "string" },
          priority: { type: "string" },
        },
        allowPositionals: false,
      });
      if (!values.project) {
        console.error("Error: --project=<id> is required");
        process.exit(1);
      }
      let priorityFilter: number | undefined;
      if (values.priority !== undefined) {
        const parsed = parseInt(values.priority, 10);
        if (
          isNaN(parsed) ||
          parsed < 1 ||
          String(parsed) !== values.priority.trim()
        ) {
          console.error("Error: --priority must be a positive integer");
          process.exit(1);
        }
        priorityFilter = parsed;
      }
      // gs-238: when a projects.yaml is present, reject --project=<unknown-id>
      // eagerly so operators get a clear error instead of a silent empty list
      // (loadTasks returns [] for a missing state/<id>/tasks.json). Legacy
      // behaviour is preserved when projects.yaml is absent.
      if (existsSync(join(getRootDir(), "projects.yaml"))) {
        const registered = await loadProjects();
        if (!registered.find((p) => p.id === values.project)) {
          const ids =
            registered.map((p) => p.id).join(", ") || "(none)";
          console.error(
            `Error: project '${values.project}' not found. Registered: ${ids}`,
          );
          process.exit(1);
        }
      }
      let tasks;
      try {
        tasks = await loadTasks(values.project);
      } catch (err) {
        if (err instanceof TasksLoadError) {
          console.error(`Error: ${err.message}`);
          process.exit(1);
        }
        throw err;
      }
      let pending = pendingTasks(tasks);
      if (priorityFilter !== undefined) {
        pending = pending.filter((t) => t.priority === priorityFilter);
      }
      if (pending.length === 0) {
        if (priorityFilter !== undefined) {
          console.log(`No pending tasks at priority ${priorityFilter}.`);
        } else {
          console.log("No pending tasks.");
        }
      } else {
        for (const t of pending) {
          console.log(`${t.id}  p${t.priority}  ${t.status.padEnd(11)}  ${t.title}`);
        }
      }
    } else if (sub === "add") {
      const { values: taskValues, positionals: taskPositionals } = parseArgs({
        args: args.slice(2),
        options: {
          project: { type: "string" },
          priority: { type: "string" },
          // gs-253: queue-time bot-pickability hints.
          "interactive-only": { type: "boolean", default: false },
          "interactive-only-reason": { type: "string" },
          "expected-touches": { type: "string" },
        },
        allowPositionals: true,
      });
      if (!taskValues.project) {
        console.error("Error: --project=<id> is required");
        process.exit(1);
      }
      const title = taskPositionals.join(" ").trim();
      if (!title) {
        console.error(
          "Error: task title cannot be empty\n  Usage: generalstaff task add --project=<id> <title>",
        );
        process.exit(1);
      }
      if (title.length > 500) {
        console.error(
          `Warning: task title is ${title.length} characters (over 500); consider shortening.`,
        );
      }
      let priority = 2;
      if (taskValues.priority !== undefined) {
        const parsed = parseInt(taskValues.priority, 10);
        if (isNaN(parsed) || parsed < 1) {
          console.error("Error: --priority must be a positive integer");
          process.exit(1);
        }
        priority = parsed;
      }
      const interactiveOnly = taskValues["interactive-only"] === true;
      const rawReason = taskValues["interactive-only-reason"];
      const interactiveOnlyReason =
        typeof rawReason === "string" ? rawReason.trim() : undefined;
      if (interactiveOnly && (interactiveOnlyReason === undefined || interactiveOnlyReason.length === 0)) {
        console.error(
          "Error: --interactive-only requires --interactive-only-reason=<string>",
        );
        process.exit(1);
      }
      let expectedTouches: string[] | undefined;
      const rawExpected = taskValues["expected-touches"];
      if (typeof rawExpected === "string") {
        const parts = rawExpected.split(",").map((p) => p.trim());
        if (parts.length === 0 || parts.some((p) => p.length === 0)) {
          console.error(
            "Error: --expected-touches entries must not be empty",
          );
          process.exit(1);
        }
        expectedTouches = parts;
      }
      let task;
      try {
        task = await addTask(taskValues.project, title, priority, {
          interactiveOnly,
          interactiveOnlyReason,
          expectedTouches,
        });
      } catch (err) {
        if (err instanceof TaskValidationError) {
          console.error(`Error: ${err.message}`);
          process.exit(1);
        }
        if (err instanceof TasksLoadError) {
          console.error(`Error: ${err.message}`);
          process.exit(1);
        }
        throw err;
      }
      console.log(`Added ${task.id}: ${task.title}`);
    } else if (sub === "done") {
      const { values: doneValues } = parseArgs({
        args: args.slice(2),
        options: {
          project: { type: "string" },
          task: { type: "string" },
        },
        allowPositionals: false,
      });
      if (!doneValues.project) {
        console.error("Error: --project=<id> is required");
        process.exit(1);
      }
      if (!doneValues.task) {
        console.error("Error: --task=<task-id> is required");
        process.exit(1);
      }
      let result;
      try {
        result = await markTaskDone(doneValues.project, doneValues.task);
      } catch (err) {
        if (err instanceof TasksLoadError) {
          console.error(`Error: ${err.message}`);
          process.exit(1);
        }
        throw err;
      }
      if (result.kind === "project_not_found") {
        console.error(
          `Error: no tasks file for project '${doneValues.project}' (${result.path})`,
        );
        process.exit(1);
      } else if (result.kind === "task_not_found") {
        console.error(
          `Error: task '${doneValues.task}' not found in project '${doneValues.project}'`,
        );
        if (result.availableIds.length > 0) {
          console.error(`  Available: ${result.availableIds.join(", ")}`);
        }
        process.exit(1);
      } else if (result.kind === "already_done") {
        console.log(`${result.task.id} is already done.`);
      } else {
        console.log(`Marked ${result.task.id} as done: ${result.task.title}`);
      }
    } else if (sub === "rm") {
      const { values: rmValues } = parseArgs({
        args: args.slice(2),
        options: {
          project: { type: "string" },
          task: { type: "string" },
        },
        allowPositionals: false,
      });
      if (!rmValues.project) {
        console.error("Error: --project=<id> is required");
        process.exit(1);
      }
      if (!rmValues.task) {
        console.error("Error: --task=<task-id> is required");
        process.exit(1);
      }
      let result;
      try {
        result = await removeTask(rmValues.project, rmValues.task);
      } catch (err) {
        if (err instanceof TasksLoadError) {
          console.error(`Error: ${err.message}`);
          process.exit(1);
        }
        throw err;
      }
      if (result.kind === "project_not_found") {
        console.error(
          `Error: no tasks file for project '${rmValues.project}' (${result.path})`,
        );
        process.exit(1);
      } else if (result.kind === "task_not_found") {
        console.error(
          `Error: task '${rmValues.task}' not found in project '${rmValues.project}'`,
        );
        if (result.availableIds.length > 0) {
          console.error(`  Available: ${result.availableIds.join(", ")}`);
        }
        process.exit(1);
      } else {
        console.log(`Removed ${result.task.id}: ${result.task.title}`);
      }
    } else if (sub === "interactive") {
      // gs-243: toggle a task's interactive_only flag from the CLI.
      // Default: set interactive_only=true. Pass --off to clear it.
      const { values: intValues, positionals: intPositionals } = parseArgs({
        args: args.slice(2),
        options: {
          project: { type: "string" },
          off: { type: "boolean", default: false },
        },
        allowPositionals: true,
      });
      if (!intValues.project) {
        console.error("Error: --project=<id> is required");
        process.exit(1);
      }
      const taskId = intPositionals[0];
      if (!taskId) {
        console.error(
          "Error: task-id positional is required\n" +
            "  Usage: generalstaff task interactive --project=<id> <task-id> [--off]",
        );
        process.exit(1);
      }
      if (intPositionals.length > 1) {
        console.error(
          `Error: unexpected extra positional(s): ${intPositionals.slice(1).join(" ")}`,
        );
        process.exit(1);
      }
      const target = intValues.off === true ? false : true;
      let result;
      try {
        result = await markTaskInteractive(
          intValues.project,
          taskId,
          target,
        );
      } catch (err) {
        if (err instanceof TasksLoadError) {
          console.error(`Error: ${err.message}`);
          process.exit(1);
        }
        throw err;
      }
      if (result.kind === "project_not_found") {
        console.error(
          `Error: no tasks file for project '${intValues.project}' (${result.path})`,
        );
        process.exit(1);
      } else if (result.kind === "task_not_found") {
        console.error(
          `Error: task '${taskId}' not found in project '${intValues.project}'`,
        );
        if (result.availableIds.length > 0) {
          console.error(`  Available: ${result.availableIds.join(", ")}`);
        }
        process.exit(1);
      } else if (result.kind === "unchanged") {
        console.log(
          `${result.task.id} interactive_only already ${result.value}.`,
        );
      } else {
        console.log(
          target
            ? `Marked ${result.task.id} as interactive_only: ${result.task.title}`
            : `Cleared interactive_only on ${result.task.id}: ${result.task.title}`,
        );
      }
    } else if (sub === "count") {
      const { values: countValues } = parseArgs({
        args: args.slice(2),
        options: { project: { type: "string" } },
        allowPositionals: false,
      });
      let targets: string[];
      if (countValues.project) {
        targets = [countValues.project];
      } else {
        const all = await loadProjects();
        if (all.length === 0) {
          console.log("No projects registered.");
          break;
        }
        targets = all.map((p) => p.id);
      }
      for (const id of targets) {
        let tasks;
        try {
          tasks = await loadTasks(id);
        } catch (err) {
          if (err instanceof TasksLoadError) {
            console.error(`Error: ${err.message}`);
            process.exit(1);
          }
          throw err;
        }
        const c = countTasks(tasks);
        console.log(
          `${id}: ${c.pending} pending, ${c.done} done (${c.total} total)`,
        );
      }
    } else if (sub === "validate") {
      // gs-248: schema-validate every project's tasks.json. Reuses the
      // TaskValidationError-raising loadTasks path from src/tasks.ts so
      // the validator and the runtime read the same schema. loadTasks
      // throws on the first invalid entry, so a project's `errors` array
      // contains at most one message; that's the granularity the existing
      // validator exposes and is sufficient for pass/fail signalling.
      const { values: valValues } = parseArgs({
        args: args.slice(2),
        options: {
          project: { type: "string" },
          json: { type: "boolean", default: false },
        },
        allowPositionals: false,
      });
      let targets: string[];
      const yamlExists = existsSync(join(getRootDir(), "projects.yaml"));
      if (valValues.project) {
        if (yamlExists) {
          const registered = await loadProjects();
          if (!registered.find((p) => p.id === valValues.project)) {
            const ids =
              registered.map((p) => p.id).join(", ") || "(none)";
            console.error(
              `Error: project '${valValues.project}' not found. Registered: ${ids}`,
            );
            process.exit(1);
          }
        }
        targets = [valValues.project];
      } else {
        const all = await loadProjects();
        if (all.length === 0) {
          if (valValues.json) {
            console.log(JSON.stringify({}, null, 2));
          } else {
            console.log("No projects registered.");
          }
          break;
        }
        targets = all.map((p) => p.id);
      }
      const results: Record<string, { ok: boolean; errors: string[] }> = {};
      let anyFail = false;
      for (const id of targets) {
        try {
          await loadTasks(id);
          results[id] = { ok: true, errors: [] };
        } catch (err) {
          anyFail = true;
          const msg = err instanceof Error ? err.message : String(err);
          results[id] = { ok: false, errors: [msg] };
        }
      }
      if (valValues.json) {
        console.log(JSON.stringify(results, null, 2));
      } else {
        for (const id of targets) {
          const r = results[id]!;
          if (r.ok) {
            console.log(`${id}: ok (0 issues)`);
          } else {
            const n = r.errors.length;
            console.log(
              `${id}: FAIL (${n} issue${n === 1 ? "" : "s"})`,
            );
            for (const e of r.errors) {
              console.log(`  - ${e}`);
            }
          }
        }
      }
      if (anyFail) process.exit(1);
    } else if (sub === "next") {
      // gs-250: preview which task the picker would select next, without
      // mutating any state. Runs the same pickNextProjects logic session.ts
      // uses when max_parallel_slots > 1, then — for each picked project —
      // loads tasks.json and picks the top bot-pickable task using the same
      // "lowest priority number first; among same-priority, lowest numeric
      // id suffix first" convention the engineer bot follows.
      const { values: nextValues } = parseArgs({
        args: args.slice(2),
        options: {
          project: { type: "string" },
          json: { type: "boolean", default: false },
        },
        allowPositionals: false,
      });
      const dispatcher = await loadDispatcherConfig();
      const allProjects = await loadProjects();
      let candidateProjects = allProjects;
      if (nextValues.project) {
        const match = allProjects.find((p) => p.id === nextValues.project);
        if (!match) {
          const ids = allProjects.map((p) => p.id).join(", ") || "(none)";
          console.error(
            `Error: project '${nextValues.project}' not found. Registered: ${ids}`,
          );
          process.exit(1);
        }
        candidateProjects = [match];
      }
      const fleet = await loadFleetState(dispatcher);
      const maxCount = nextValues.project ? 1 : dispatcher.max_parallel_slots;
      const picks = await pickNextProjects(
        candidateProjects,
        dispatcher,
        fleet,
        new Set<string>(),
        maxCount,
      );
      const slots: Array<{
        project_id: string;
        task_id: string | null;
        title: string | null;
        reason: string | null;
      }> = [];
      for (const pick of picks) {
        let taskId: string | null = null;
        let taskTitle: string | null = null;
        let reason: string | null = null;
        try {
          const tasks = await loadTasks(pick.project.id);
          const pickable = botPickableTasks(tasks, pick.project.hands_off);
          const sorted = pickable.slice().sort((a, b) => {
            if (a.priority !== b.priority) return a.priority - b.priority;
            const na = numericIdSuffix(a.id);
            const nb = numericIdSuffix(b.id);
            if (na !== nb) return na - nb;
            return a.id.localeCompare(b.id);
          });
          const top = sorted[0];
          if (top) {
            taskId = top.id;
            taskTitle = top.title;
          } else {
            // Picker ranked this project first on priority/staleness but
            // it has zero bot-pickable tasks (all done, all
            // interactive_only, or all hands_off_intersect). Surface the
            // "why" so JSON consumers can distinguish "no slot" from
            // "slot with work pending".
            reason = tasks.length === 0
              ? "no_tasks_json_entries"
              : "no_bot_pickable_tasks";
          }
        } catch (err) {
          if (err instanceof TasksLoadError) {
            // Malformed tasks.json: report empty slot rather than crash
            // (preview should never fail-hard on per-project load errors).
            taskId = null;
            taskTitle = null;
            reason = "tasks_json_load_error";
          } else {
            throw err;
          }
        }
        slots.push({
          project_id: pick.project.id,
          task_id: taskId,
          title: taskTitle,
          reason,
        });
      }
      if (nextValues.json) {
        const payload = {
          slots: slots.map((s) => ({
            project_id: s.project_id,
            task_id: s.task_id,
            title: s.title,
            ...(s.reason ? { reason: s.reason } : {}),
          })),
        };
        console.log(JSON.stringify(payload, null, 2));
      } else {
        if (slots.length === 0) {
          console.log("No eligible project — nothing to preview.");
        } else {
          for (const s of slots) {
            if (s.task_id === null) {
              const detail = s.reason
                ? `(${s.reason.replace(/_/g, " ")})`
                : "(no bot-pickable task)";
              console.log(`${s.project_id}  ${detail}`);
            } else {
              const title = (s.title ?? "").slice(0, 80);
              console.log(`${s.project_id}  ${s.task_id}  ${title}`);
            }
          }
        }
      }
    } else if (sub === "from-journal") {
      // gs-313: interactive journal-proposal → tasks.json surface.
      const { values: fjValues } = parseArgs({
        args: args.slice(2),
        options: { project: { type: "string" } },
        allowPositionals: false,
      });
      if (!fjValues.project) {
        console.error("Error: --project=<id> is required");
        process.exit(1);
      }
      let fjProjects;
      try {
        fjProjects = await loadProjects();
      } catch (err) {
        if (err instanceof ProjectsYamlNotFoundError) {
          console.error(`Error: ${err.message}`);
          process.exit(1);
        }
        throw err;
      }
      let fjProject;
      try {
        fjProject = getProject(fjProjects, fjValues.project);
      } catch (err) {
        if (err instanceof ProjectNotFoundError) {
          console.error(
            `Error: project '${err.projectId}' not found. Registered: ${err.availableIds.join(", ") || "(none)"}`,
          );
          process.exit(1);
        }
        throw err;
      }
      if (!fjProject.journal) {
        console.error(
          `Project ${fjValues.project} has no \`journal:\` config — nothing to scan.`,
        );
        process.exit(1);
      }
      const proposals = await scanJournalBulletsByProjectAffinity(
        fjProject.journal.mission_bullet_root,
        fjProject,
      );
      let dismissed;
      try {
        dismissed = await loadDismissedProposalIds(fjValues.project);
      } catch (err) {
        console.error(
          `Error: ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exit(1);
      }
      const queue = filterUnseenProposals(proposals, dismissed);
      if (queue.length === 0) {
        console.log("No new journal proposals (all dismissed or none matched).");
        break;
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const ask = (question: string): Promise<string> =>
        new Promise((resolve) => {
          rl.question(question, (answer) => resolve(answer.trim().toLowerCase()));
        });
      try {
        for (let i = 0; i < queue.length; i++) {
          const proposal = queue[i]!;
          const title = proposalToTaskTitle(proposal);
          console.log(`\nProposal ${i + 1}/${queue.length}`);
          console.log(`  ${title}`);
          console.log(
            `  ${proposal.sourcePath}:${proposal.lineNumber}  date=${proposal.entryDate}  affinity=${proposal.affinityScore}`,
          );
          const choice = await ask(
            "[a]ccept / [d]ismiss / [e]dit / [s]kip / [q]uit: ",
          );
          if (choice === "q" || choice === "quit") {
            break;
          }
          if (choice === "s" || choice === "skip" || choice === "") {
            continue;
          }
          if (choice === "d" || choice === "dismiss") {
            await dismissJournalProposal(fjValues.project, proposal);
            console.log("Dismissed (will not re-surface).");
            continue;
          }
          if (choice === "a" || choice === "accept") {
            try {
              const task = await acceptJournalProposal(fjValues.project, proposal);
              console.log(`Added ${task.id}: ${task.title}`);
            } catch (err) {
              if (err instanceof TaskValidationError) {
                console.error(`Error: ${err.message}`);
              } else if (err instanceof TasksLoadError) {
                console.error(`Error: ${err.message}`);
              } else {
                throw err;
              }
            }
            continue;
          }
          if (choice === "e" || choice === "edit") {
            let edited: string;
            try {
              edited = await editTextWithEditor(title);
            } catch (err) {
              console.error(
                `Error: editor failed — ${err instanceof Error ? err.message : String(err)}`,
              );
              i -= 1;
              continue;
            }
            if (!edited) {
              console.error("Error: edited task title cannot be empty");
              i -= 1;
              continue;
            }
            try {
              const task = await acceptJournalProposal(fjValues.project, proposal, {
                title: edited,
              });
              console.log(`Added ${task.id}: ${task.title}`);
            } catch (err) {
              if (err instanceof TaskValidationError) {
                console.error(`Error: ${err.message}`);
              } else if (err instanceof TasksLoadError) {
                console.error(`Error: ${err.message}`);
              } else {
                throw err;
              }
            }
            continue;
          }
          console.log(
            "Unknown choice — use [a]ccept, [d]ismiss, [e]dit, [s]kip, or [q]uit.",
          );
          i -= 1;
        }
      } finally {
        rl.close();
      }
    } else {
      console.error(
        "Error: task subcommand required (list, add, done, rm, interactive, count, validate, next, or from-journal)\n" +
          "  Usage: generalstaff task list --project=<id>\n" +
          "         generalstaff task add --project=<id> <title>\n" +
          "         generalstaff task done --project=<id> --task=<task-id>\n" +
          "         generalstaff task rm --project=<id> --task=<task-id>\n" +
          "         generalstaff task interactive --project=<id> <task-id> [--off]\n" +
          "         generalstaff task count [--project=<id>]\n" +
          "         generalstaff task validate [--project=<id>] [--json]\n" +
          "         generalstaff task next [--project=<id>] [--json]\n" +
          "         generalstaff task from-journal --project=<id>",
      );
      process.exit(1);
    }
    break;
  }

  case "cycle-redo": {
    refuseInTurn(await refuseProjectCommand("redo", extractProjectFlags(args.slice(1))));
    const { values: redoValues } = parseArgs({
      args: args.slice(1),
      options: {
        project: { type: "string" },
        task: { type: "string" },
      },
      allowPositionals: false,
    });
    if (!redoValues.project) {
      console.error("Error: --project=<id> is required");
      process.exit(1);
    }
    if (!redoValues.task) {
      console.error("Error: --task=<task-id> is required");
      process.exit(1);
    }
    let result;
    try {
      result = await markTaskPending(redoValues.project, redoValues.task);
    } catch (err) {
      if (err instanceof TasksLoadError) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
    if (result.kind === "project_not_found") {
      console.error(
        `Error: no tasks file for project '${redoValues.project}' (${result.path})`,
      );
      process.exit(1);
    } else if (result.kind === "task_not_found") {
      console.error(
        `Error: task '${redoValues.task}' not found in project '${redoValues.project}'`,
      );
      if (result.availableIds.length > 0) {
        console.error(`  Available: ${result.availableIds.join(", ")}`);
      }
      process.exit(1);
    } else if (result.kind === "already_pending") {
      console.log(`${result.task.id} is already pending.`);
    } else {
      console.log(
        `Reopened ${result.task.id} as pending: ${result.task.title}`,
      );
    }
    break;
  }

  case "digest": {
    if (args[1] === "last") {
      const { values: lastValues } = parseArgs({
        args: args.slice(2),
        options: {
          json: { type: "boolean", default: false },
        },
        allowPositionals: false,
      });
      const dispatcher = await loadDispatcherConfig();
      const digestDir = resolve(getRootDir(), dispatcher.digest_dir);
      const files = existsSync(digestDir)
        ? readdirSync(digestDir).filter((f) => /^digest_\d{8}_\d{6}\.md$/.test(f))
        : [];
      if (files.length === 0) {
        console.log("No digests found.");
        break;
      }
      const { statSync } = await import("fs");
      let newest = files[0]!;
      let newestMtime = statSync(join(digestDir, newest)).mtimeMs;
      for (const f of files.slice(1)) {
        const m = statSync(join(digestDir, f)).mtimeMs;
        if (m > newestMtime) {
          newest = f;
          newestMtime = m;
        }
      }
      const chosenPath = join(digestDir, newest);
      const content = readFileSync(chosenPath, "utf8");
      if (lastValues.json) {
        console.log(
          JSON.stringify(
            { path: chosenPath, content, timestamp: new Date(newestMtime).toISOString() },
            null,
            2,
          ),
        );
      } else {
        process.stdout.write(content);
      }
      break;
    }
    const { values: digestValues } = parseArgs({
      args: args.slice(1),
      options: {
        latest: { type: "boolean", default: false },
        date: { type: "string" },
        list: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        path: { type: "boolean", default: false },
        regen: { type: "string" },
      },
      allowPositionals: false,
    });
    if (digestValues.latest && digestValues.date) {
      console.error("Error: --latest and --date are mutually exclusive");
      process.exit(1);
    }
    if (digestValues.list && (digestValues.latest || digestValues.date)) {
      console.error("Error: --list cannot be combined with --latest or --date");
      process.exit(1);
    }
    if (
      digestValues.regen &&
      (digestValues.latest || digestValues.date || digestValues.list || digestValues.path)
    ) {
      console.error(
        "Error: --regen cannot be combined with --latest, --date, --list, or --path",
      );
      process.exit(1);
    }
    const dispatcher = await loadDispatcherConfig();
    if (digestValues.regen) {
      const sourcePath = resolve(getRootDir(), digestValues.regen);
      if (!existsSync(sourcePath)) {
        console.error(`Error: digest file not found: ${sourcePath}`);
        process.exit(1);
      }
      const { regenerateDigest } = await import("./session");
      const { missing } = await regenerateDigest(sourcePath, {
        digest_dir: dispatcher.digest_dir,
      });
      if (missing.length > 0) {
        console.error(
          `Warning: ${missing.length} cycle(s) had no matching cycle_end event in PROGRESS.jsonl ` +
            `(used digest-only fallback): ${missing.map((m) => `${m.project_id}/${m.cycle_id}`).join(", ")}`,
        );
      }
      break;
    }
    const digestDir = resolve(getRootDir(), dispatcher.digest_dir);
    const files = existsSync(digestDir)
      ? readdirSync(digestDir)
          .filter((f) => /^digest_\d{8}_\d{6}\.md$/.test(f))
          .sort()
      : [];
    if (digestValues.list) {
      if (files.length === 0) {
        if (digestValues.json) console.log("[]");
        else console.log("No digests found.");
        break;
      }
      const sorted = [...files].sort().reverse();
      if (digestValues.path) {
        const paths = sorted.map((f) => join(digestDir, f));
        if (digestValues.json) console.log(JSON.stringify(paths, null, 2));
        else for (const p of paths) console.log(p);
        break;
      }
      const entries = sorted.map((f) => {
        const content = readFileSync(join(digestDir, f), "utf8");
        const m = f.match(/^digest_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.md$/);
        const date = m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` : f;
        const cyclesMatch = content.match(/\*\*Cycles:\*\*\s*(\d+)/);
        const cycles = cyclesMatch ? Number(cyclesMatch[1]) : null;
        let verified = 0;
        let failed = 0;
        let skipped = 0;
        for (const om of content.matchAll(/\*\*Outcome:\*\*\s*(\w+)/g)) {
          const o = om[1];
          if (o === "verified" || o === "verified_weak") verified++;
          else if (o === "verification_failed") failed++;
          else if (o === "cycle_skipped") skipped++;
        }
        return { file: f, date, cycles, verified, failed, skipped };
      });
      if (digestValues.json) {
        console.log(JSON.stringify(entries, null, 2));
      } else {
        for (const e of entries) {
          console.log(
            `${e.file}  ${e.date}  cycles=${e.cycles ?? "?"}  verified=${e.verified} failed=${e.failed} skipped=${e.skipped}`,
          );
        }
      }
      break;
    }
    if (files.length === 0) {
      if (digestValues.json) console.log("null");
      else console.log("No digests found.");
      break;
    }
    let chosen: string | undefined;
    if (digestValues.date) {
      if (!/^\d{8}$/.test(digestValues.date)) {
        console.error("Error: --date must be in YYYYMMDD format");
        process.exit(1);
      }
      chosen = files.find((f) => f.startsWith(`digest_${digestValues.date}_`));
      if (!chosen) {
        if (digestValues.json) console.log("null");
        else console.log(`No digests found for date ${digestValues.date}.`);
        break;
      }
    } else {
      chosen = files[files.length - 1];
    }
    const chosenPath = join(digestDir, chosen);
    if (digestValues.path) {
      if (digestValues.json) console.log(JSON.stringify(chosenPath));
      else console.log(chosenPath);
      break;
    }
    const chosenContent = readFileSync(chosenPath, "utf8");
    if (digestValues.json) {
      const { parseDigest } = await import("./session");
      console.log(JSON.stringify({ file: chosen, ...parseDigest(chosenContent) }, null, 2));
    } else {
      process.stdout.write(chosenContent);
    }
    break;
  }

  case "version": {
    const projectsYamlPath = join(getRootDir(), "projects.yaml");
    const projectsYamlFound = existsSync(projectsYamlPath);
    console.log(`generalstaff v${VERSION}`);
    console.log(`bun:           ${Bun.version}`);
    console.log(`platform:      ${process.platform} ${process.arch}`);
    console.log(
      `projects.yaml: ${projectsYamlPath}${projectsYamlFound ? "" : " (not found)"}`,
    );
    break;
  }

  case "config": {
    const yaml = await loadProjectsYaml();
    console.log("=== GeneralStaff Config ===\n");
    console.log(`Projects: ${yaml.projects.length}\n`);
    for (const p of yaml.projects) {
      console.log(`[${p.id}]`);
      console.log(`  path:                 ${p.path}`);
      console.log(`  priority:             ${p.priority}`);
      console.log(`  cycle_budget_minutes: ${p.cycle_budget_minutes}`);
      console.log(`  engineer_command:     ${p.engineer_command}`);
      console.log(`  verification_command: ${p.verification_command}`);
      console.log(`  work_detection:       ${p.work_detection}`);
      console.log(`  concurrency_detection:${p.concurrency_detection}`);
      console.log(`  branch:               ${p.branch}`);
      console.log(`  auto_merge:           ${p.auto_merge}`);
      console.log(`  hands_off (${p.hands_off.length}):`);
      for (const h of p.hands_off) {
        console.log(`    - ${h}`);
      }
      if (p.notes) {
        const lines = p.notes.split("\n").filter((l) => l.length > 0);
        console.log(`  notes:`);
        for (const line of lines) {
          console.log(`    ${line}`);
        }
      }
      console.log();
    }
    console.log("[dispatcher]");
    const d = yaml.dispatcher;
    console.log(`  state_dir:                         ${d.state_dir}`);
    console.log(`  fleet_state_file:                  ${d.fleet_state_file}`);
    console.log(`  stop_file:                         ${d.stop_file}`);
    console.log(`  override_file:                     ${d.override_file}`);
    console.log(`  picker:                            ${d.picker}`);
    console.log(`  max_cycles_per_project_per_session:${d.max_cycles_per_project_per_session}`);
    console.log(`  log_dir:                           ${d.log_dir}`);
    console.log(`  digest_dir:                        ${d.digest_dir}`);
    break;
  }

  case "providers": {
    const sub = args[1];
    if (sub !== "list" && sub !== "ping") {
      console.error(
        `Error: unknown providers subcommand '${sub ?? ""}'. Usage: generalstaff providers list [--json] | generalstaff providers ping <id>|--all [--json]`,
      );
      process.exit(2);
    }
    if (sub === "ping") {
      const { values: pingValues, positionals: pingPositionals } = parseArgs({
        args: args.slice(2),
        options: {
          json: { type: "boolean", default: false },
          all: { type: "boolean", default: false },
        },
        allowPositionals: true,
      });
      const configPath = join(getRootDir(), "provider_config.yaml");
      if (!existsSync(configPath)) {
        console.error(
          "Error: no provider_config.yaml found. See provider_config.yaml.example for format.",
        );
        process.exit(1);
      }
      let registry;
      try {
        registry = await loadProviderRegistry(configPath);
      } catch (err) {
        if (err instanceof ProviderConfigError) {
          console.error(`Error: ${err.message}`);
          process.exit(1);
        }
        throw err;
      }

      const probeById = async (
        id: string,
      ): Promise<{ id: string; health: ProviderHealth }> => {
        try {
          const provider = getProviderById(registry, id);
          if (!provider.health) {
            return {
              id,
              health: {
                reachable: false,
                error: "provider has no health() method",
              },
            };
          }
          return { id, health: await provider.health() };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { id, health: { reachable: false, error: msg } };
        }
      };

      if (pingValues.all) {
        const ids = Array.from(registry.providers.keys());
        if (ids.length === 0) {
          if (pingValues.json) {
            console.log("[]");
          } else {
            console.log("No providers configured.");
          }
          break;
        }
        const results = await Promise.all(ids.map(probeById));
        if (pingValues.json) {
          console.log(
            JSON.stringify(
              results.map((r) => ({ id: r.id, ...r.health })),
              null,
              2,
            ),
          );
        } else {
          const idCol = Math.max(...ids.map((i) => i.length), 2);
          console.log(
            `${"id".padEnd(idCol)}  status       latency  detail`,
          );
          for (const r of results) {
            const status = r.health.reachable ? "reachable" : "unreachable";
            const lat =
              r.health.latencyMs !== undefined ? `${r.health.latencyMs}ms` : "-";
            const detail = r.health.reachable ? "" : (r.health.error ?? "");
            console.log(
              `${r.id.padEnd(idCol)}  ${status.padEnd(12)}  ${lat.padEnd(7)}  ${detail}`,
            );
          }
        }
        if (results.some((r) => !r.health.reachable)) process.exit(1);
        break;
      }

      const id = pingPositionals[0];
      if (!id) {
        console.error(
          "Error: provider id required. Usage: generalstaff providers ping <provider-id> [--json] | --all",
        );
        process.exit(2);
      }
      if (pingPositionals.length > 1) {
        console.error(
          "Error: only one provider id may be supplied (use --all to ping every provider)",
        );
        process.exit(2);
      }
      if (!registry.providers.has(id)) {
        const available = Array.from(registry.providers.keys()).join(", ");
        console.error(
          `Error: unknown provider id '${id}'${available ? ` (available: ${available})` : " (no providers configured)"}`,
        );
        process.exit(1);
      }
      const { health } = await probeById(id);
      if (pingValues.json) {
        console.log(JSON.stringify(health, null, 2));
      } else if (health.reachable) {
        const lat = health.latencyMs !== undefined ? `${health.latencyMs}ms` : "?";
        console.log(`Provider ${id}: reachable (${lat})`);
      } else {
        console.error(
          `Provider ${id}: unreachable — ${health.error ?? "unknown error"}`,
        );
      }
      if (!health.reachable) process.exit(1);
      break;
    }
    const { values: provValues } = parseArgs({
      args: args.slice(2),
      options: {
        json: { type: "boolean", default: false },
      },
      allowPositionals: false,
    });
    const configPath = join(getRootDir(), "provider_config.yaml");
    if (!existsSync(configPath)) {
      if (provValues.json) {
        console.log(
          JSON.stringify(
            {
              providers: [],
              routes: { digest: null, cycle_summary: null, classifier: null },
            },
            null,
            2,
          ),
        );
      } else {
        console.log(
          "No provider_config.yaml found. See provider_config.yaml.example for format.",
        );
      }
      break;
    }
    let registry;
    try {
      registry = await loadProviderRegistry(configPath);
    } catch (err) {
      if (err instanceof ProviderConfigError) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
    const roleOrder: ProviderRole[] = ["digest", "cycle_summary", "classifier"];
    if (provValues.json) {
      const providersArr = Array.from(registry.providers.values());
      const routesOut: Record<string, string | null> = {};
      for (const role of roleOrder) {
        const id = registry.routes[role];
        routesOut[role] =
          id === "noop" || !registry.providers.has(id) ? null : id;
      }
      console.log(
        JSON.stringify({ providers: providersArr, routes: routesOut }, null, 2),
      );
      break;
    }
    console.log("=== GeneralStaff Providers ===\n");
    if (registry.providers.size === 0) {
      console.log("Providers: (none configured)");
    } else {
      console.log(`Providers: ${registry.providers.size}\n`);
      for (const p of registry.providers.values()) {
        console.log(`[${p.id}]`);
        console.log(`  kind:        ${p.kind}`);
        console.log(`  model:       ${p.model}`);
        if (p.kind === "ollama") {
          console.log(`  host:        ${p.host ?? "http://localhost:11434 (default)"}`);
        }
        if (p.api_key_env !== undefined) {
          const present = process.env[p.api_key_env] ? "present" : "missing";
          console.log(`  api_key_env: ${p.api_key_env} (${present})`);
        }
        if (p.kind === "openrouter" || p.kind === "claude") {
          console.log(
            `  status:      not implemented in Phase 2 — parsed but not usable`,
          );
        }
        console.log();
      }
    }
    console.log("[routes]");
    for (const role of roleOrder) {
      const id = registry.routes[role];
      const label =
        id === "noop" || !registry.providers.has(id) ? "(unrouted)" : id;
      console.log(`  ${role.padEnd(14)} ${label}`);
    }
    break;
  }

  case "bot-status": {
    const { values: bsValues } = parseArgs({
      args: args.slice(1),
      options: {
        project: { type: "string" },
      },
      allowPositionals: false,
    });
    const all = await loadProjects();
    let target: typeof all;
    if (bsValues.project) {
      try {
        target = [getProject(all, bsValues.project)];
      } catch (err) {
        if (err instanceof ProjectNotFoundError) {
          console.error(`Error: project '${err.projectId}' not found`);
          if (err.availableIds.length > 0) {
            console.error(`  Available: ${err.availableIds.join(", ")}`);
          }
          process.exit(1);
        }
        throw err;
      }
    } else {
      target = all;
    }
    if (target.length === 0) {
      console.log("No projects registered.");
      break;
    }
    for (const p of target) {
      let headBranch = "HEAD";
      try {
        const out = await $`git -C ${p.path} rev-parse --abbrev-ref HEAD`
          .quiet()
          .text();
        const trimmed = out.trim();
        if (trimmed && trimmed !== "HEAD") headBranch = trimmed;
      } catch {
        // fall through: project path may not be a git repo
      }
      const n = await countCommitsAhead(p.path, p.branch, "HEAD");
      console.log(
        `${p.id}: ${n} commit(s) on ${p.branch} not yet on ${headBranch}`,
      );
    }
    break;
  }

  case "diff": {
    const { values: diffValues, positionals: diffPositionals } = parseArgs({
      args: args.slice(1),
      options: {
        stat: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    const diffProjectId = diffPositionals[0];
    const diffCycleId = diffPositionals[1];
    if (!diffProjectId || !diffCycleId) {
      console.error(
        "Error: project-id and cycle-id are required\n  Usage: generalstaff diff <project-id> <cycle-id> [--stat]",
      );
      process.exit(1);
    }
    const allDiffProjects = await loadProjects();
    const diffProject = allDiffProjects.find((p) => p.id === diffProjectId);
    if (!diffProject) {
      const registered = allDiffProjects.map((p) => p.id).join(", ");
      console.error(
        `Error: project '${diffProjectId}' not found. Registered: ${registered}`,
      );
      process.exit(1);
    }
    const diffDispatcher = await loadDispatcherConfig();
    const diffDir = cycleDir(diffProjectId, diffCycleId, diffDispatcher);
    if (!existsSync(diffDir)) {
      const cyclesRoot = join(
        getRootDir(),
        diffDispatcher.state_dir,
        diffProjectId,
        "cycles",
      );
      let recentIds: string[] = [];
      if (existsSync(cyclesRoot)) {
        recentIds = readdirSync(cyclesRoot).sort().reverse().slice(0, 5);
      }
      const recentLabel =
        recentIds.length > 0 ? recentIds.join(", ") : "(none)";
      console.error(
        `Error: cycle '${diffCycleId}' not found under project '${diffProjectId}'. Recent cycle ids: ${recentLabel}`,
      );
      process.exit(1);
    }
    const patchPath = join(diffDir, "diff.patch");
    let patchContent = "";
    if (existsSync(patchPath)) {
      patchContent = readFileSync(patchPath, "utf8");
    }
    if (patchContent.trim().length === 0) {
      console.log("(no diff captured for this cycle)");
      break;
    }
    if (diffValues.stat) {
      const lines = patchContent.split("\n");
      const files: Array<{
        path: string;
        insertions: number;
        deletions: number;
      }> = [];
      let current: { path: string; insertions: number; deletions: number } | null = null;
      for (const line of lines) {
        const gitMatch = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
        if (gitMatch) {
          if (current) files.push(current);
          current = { path: gitMatch[2], insertions: 0, deletions: 0 };
          continue;
        }
        if (!current) continue;
        if (line.startsWith("+++") || line.startsWith("---")) continue;
        if (line.startsWith("+")) current.insertions++;
        else if (line.startsWith("-")) current.deletions++;
      }
      if (current) files.push(current);
      const pad = files.reduce((m, f) => Math.max(m, f.path.length), 0);
      let totalIns = 0;
      let totalDel = 0;
      for (const f of files) {
        totalIns += f.insertions;
        totalDel += f.deletions;
        const total = f.insertions + f.deletions;
        const bar = "+".repeat(f.insertions) + "-".repeat(f.deletions);
        console.log(` ${f.path.padEnd(pad)} | ${String(total).padStart(4)} ${bar}`);
      }
      console.log(
        ` ${files.length} file${files.length === 1 ? "" : "s"} changed, ${totalIns} insertion${totalIns === 1 ? "" : "s"}(+), ${totalDel} deletion${totalDel === 1 ? "" : "s"}(-)`,
      );
    } else {
      process.stdout.write(patchContent);
    }
    break;
  }

  case "welcome": {
    if (!wantsHelp(args)) refuseInTurn(refuseDispatcher("welcome"));
    // First-run wizard. Composes provider setup + bootstrap + register
    // + one cycle + audit display into a guided flow for non-technical
    // users. Light staff-officer voice; substance is plain. See
    // src/welcome.ts for the step state machine.
    const { values: welcomeValues } = parseArgs({
      args: args.slice(1),
      options: {
        "skip-cycle": { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    const result = await runWelcome({
      skipCycle: welcomeValues["skip-cycle"] === true,
    });
    if (!result.ok) {
      // Reason already printed by the orchestrator. Exit non-zero so
      // shell scripts see the abort.
      process.exit(1);
    }
    break;
  }

  case "init": {
    const { values: initValues, positionals: initPositionals } = parseArgs({
      args: args.slice(1),
      options: {
        id: { type: "string" },
        priority: { type: "string" },
      },
      allowPositionals: true,
    });
    const projectPath = initPositionals[0];
    if (!projectPath) {
      console.error("Error: project path is required\n  Usage: generalstaff init <path> [--id=<id>] [--priority=N]");
      process.exit(1);
    }
    let initPriority = 2;
    if (initValues.priority !== undefined) {
      const parsed = parseInt(initValues.priority, 10);
      if (isNaN(parsed) || parsed < 1 || String(parsed) !== initValues.priority.trim()) {
        console.error("Error: --priority must be a positive integer");
        process.exit(1);
      }
      initPriority = parsed;
    }
    const resolvedPath = resolve(projectPath);
    const projectId = initValues.id ?? basename(resolvedPath).toLowerCase().replace(/[^a-z0-9_-]/g, "-");
    await initProject(projectId, resolvedPath, { priority: initPriority });
    break;
  }

  case "register": {
    const { values: regValues, positionals: regPositionals } = parseArgs({
      args: args.slice(1),
      options: {
        path: { type: "string" },
        priority: { type: "string" },
        stack: { type: "string" },
        yes: { type: "boolean", short: "y", default: false },
        "allow-non-git": { type: "boolean", default: false },
        scaffold: { type: "boolean", default: true },
        "no-scaffold": { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    const regProjectId = regPositionals[0];
    if (!regProjectId) {
      console.error(
        "Error: project-id is required\n" +
          "  Usage: generalstaff register <project-id> --path=<target-dir> [--priority=N] [--stack=<stack>] [--yes] [--allow-non-git] [--no-scaffold]",
      );
      process.exit(1);
    }
    if (!regValues.path) {
      console.error("Error: --path=<target-dir> is required");
      process.exit(1);
    }
    let regPriority: number | undefined;
    if (regValues.priority !== undefined) {
      const parsed = parseInt(regValues.priority, 10);
      if (
        isNaN(parsed) ||
        parsed < 1 ||
        String(parsed) !== regValues.priority.trim()
      ) {
        console.error("Error: --priority must be a positive integer");
        process.exit(1);
      }
      regPriority = parsed;
    }
    // gs-190: explicit stack override for the chicken-and-egg where
    // stack-signal files aren't yet committed at register-time.
    const { ALL_STACK_KINDS: REG_STACKS } = await import("./bootstrap");
    if (
      regValues.stack !== undefined &&
      !REG_STACKS.includes(regValues.stack as (typeof REG_STACKS)[number])
    ) {
      console.error(
        `Error: --stack must be one of: ${REG_STACKS.join(", ")}`,
      );
      process.exit(1);
    }
    const { runRegister } = await import("./register");
    const regScaffold = regValues["no-scaffold"] ? false : regValues.scaffold !== false;
    const regResult = await runRegister({
      projectId: regProjectId,
      projectPath: regValues.path,
      assumeYes: Boolean(regValues.yes),
      priority: regPriority,
      stack: regValues.stack as (typeof REG_STACKS)[number] | undefined,
      allowNonGit: Boolean(regValues["allow-non-git"]),
      scaffold: regScaffold,
    });
    if (!regResult.ok) {
      console.error(`Error: ${regResult.reason}`);
      process.exit(1);
    }
    console.log(
      `Registered "${regProjectId}" in ${regResult.projectsYamlPath}.`,
    );
    if (regResult.scaffoldMessage) {
      console.log(regResult.scaffoldMessage);
    }
    console.log("Appended:\n");
    console.log(regResult.appendedYaml);
    console.log(
      `\nNext: capture project intent for downstream agents.\n` +
        `  In a Claude Code session, run:\n` +
        `    /agents-md-wizard ${regValues.path}\n` +
        `  This drafts AGENTS.md (https://agents.md) at the project root via\n` +
        `  a short interview. Skip with no penalty if the project is obvious.`,
    );
    break;
  }

  case "bootstrap": {
    const { values: bsValues, positionals: bsPositionals } = parseArgs({
      args: args.slice(1),
      options: {
        stack: { type: "string" },
        id: { type: "string" },
        force: { type: "boolean" },
      },
      allowPositionals: true,
    });
    const bsTarget = bsPositionals[0];
    const bsIdea = bsPositionals[1];
    if (!bsTarget || !bsIdea) {
      console.error(
        'Error: target-dir and idea are required\n  Usage: generalstaff bootstrap <target-dir> "<idea>" [--stack=<stack>] [--id=<id>] [--force]',
      );
      process.exit(1);
    }
    const { ALL_STACK_KINDS } = await import("./bootstrap");
    if (
      bsValues.stack !== undefined &&
      !ALL_STACK_KINDS.includes(bsValues.stack as (typeof ALL_STACK_KINDS)[number])
    ) {
      console.error(
        `Error: --stack must be one of: ${ALL_STACK_KINDS.join(", ")}`,
      );
      process.exit(1);
    }
    const { runBootstrap } = await import("./bootstrap");
    const resolvedTarget = resolve(bsTarget);
    const result = await runBootstrap({
      targetDir: resolvedTarget,
      idea: bsIdea,
      stack: bsValues.stack as (typeof ALL_STACK_KINDS)[number] | undefined,
      projectId: bsValues.id,
      force: Boolean(bsValues.force),
    });
    if (!result.ok) {
      console.error(`Error: ${result.reason}`);
      process.exit(1);
    }
    console.log(`Bootstrap complete for project "${result.projectId}".`);
    console.log(`  Target:    ${resolvedTarget}`);
    console.log(`  Stack:     ${result.detectedStack?.kind}`);
    console.log(`  Proposal:  ${result.proposalPath}`);
    if (result.createdScaffold) {
      console.log(`  Scaffold:  wrote minimum-viable package.json/tsconfig.json/.gitignore/README.md`);
    }
    console.log(`\nNext steps:`);
    console.log(`  1. Review ${result.proposalPath}/README-PROPOSAL.md`);
    console.log(`  2. Fill in <FILL IN> sections of CLAUDE-AUTONOMOUS.md`);
    console.log(`  3. Move files into place + register in projects.yaml`);
    break;
  }

  case "view": {
    const VALID_VIEWS = [
      "fleet-overview",
      "task-queue",
      "session-tail",
      "dispatch-detail",
      "inbox",
      "phase-ready",
    ] as const;
    const viewName = args[1];
    const viewArgs = args.slice(2);

    if (!viewName || viewName === "--help" || viewName === "help") {
      console.log(
        "Usage: generalstaff view <name> [options]\n" +
          "\n" +
          "Available views:\n" +
          "  fleet-overview              One row per project + aggregates\n" +
          "  task-queue <project-id>     Task buckets (In-flight/Ready/Blocked/Shipped) (gs-227)\n" +
          "  session-tail [--limit=N]    Newest sessions with per-cycle breakdown (gs-228)\n" +
          "  dispatch-detail <cycle-id>  Full cycle report: phases, diff, checks (gs-229)\n" +
          "  inbox [--since=<iso>]       Fleet message inbox (gs-230)\n" +
          "  phase-ready                 Projects ready to advance to next phase (Phase B)\n",
      );
      process.exit(0);
    }

    if (!(VALID_VIEWS as readonly string[]).includes(viewName)) {
      console.error(
        `Error: unknown view '${viewName}'. Valid views: ${VALID_VIEWS.join(", ")}`,
      );
      process.exit(1);
    }

    // Per-view usage hints — shown when parseArgs rejects an unknown
    // option. task-queue and dispatch-detail take positional args
    // (not --project or --cycle), and new users (reasonably) guess
    // the flag form. Surface a friendly error instead of a raw
    // ERR_PARSE_ARGS_UNKNOWN_OPTION stack trace.
    const VIEW_USAGE: Record<string, string> = {
      "fleet-overview": "view fleet-overview [--json]",
      "task-queue": "view task-queue <project-id> [--json]",
      "session-tail": "view session-tail [--limit=N] [--json]",
      "dispatch-detail": "view dispatch-detail <cycle-id> [--json]",
      "inbox": "view inbox [--since=<iso>] [--json]",
      "phase-ready": "view phase-ready [--json]",
    };
    const handleViewParseError = (err: unknown): never => {
      const anyErr = err as { code?: string; message?: string };
      if (anyErr?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
        console.error(
          `Error: ${anyErr.message}\n` +
            `Usage: generalstaff ${VIEW_USAGE[viewName] ?? `view ${viewName}`}`,
        );
        process.exit(1);
      }
      throw err;
    };

    try {
    if (viewName === "fleet-overview") {
      const { values: viewValues } = parseArgs({
        args: viewArgs,
        options: {
          json: { type: "boolean", default: false },
        },
        allowPositionals: true,
      });
      const { getFleetOverview } = await import("./views/fleet_overview");
      const data = await getFleetOverview();
      if (viewValues.json) {
        console.log(JSON.stringify(data, null, 2));
      } else {
        const headers = [
          "project",
          "last_cycle",
          "cycles",
          "verified",
          "failed",
          "pickable",
          "auto_merge",
          "branch",
        ];
        const cells = data.projects.map((p) => [
          p.id,
          p.last_cycle_at ? formatRelativeTime(p.last_cycle_at) : "never",
          String(p.cycles_total),
          String(p.verified),
          String(p.failed),
          String(p.bot_pickable),
          p.auto_merge ? "yes" : "no",
          p.branch,
        ]);
        const widths = headers.map((h, i) =>
          Math.max(h.length, ...cells.map((row) => row[i].length), 0),
        );
        const fmtRow = (row: string[]) =>
          row.map((v, i) => v.padEnd(widths[i])).join("  ");
        console.log(fmtRow(headers));
        for (const row of cells) console.log(fmtRow(row));
        const passRatePct = `${Math.round(data.aggregates.pass_rate * 100)}%`;
        const slotEff =
          data.aggregates.slot_efficiency_recent === null
            ? "n/a"
            : data.aggregates.slot_efficiency_recent.toFixed(2);
        console.log(
          `\nTotal cycles: ${data.aggregates.total_cycles}  pass_rate: ${passRatePct}  slot_efficiency_recent: ${slotEff}`,
        );
      }
      break;
    }

    if (viewName === "task-queue") {
      const { values: tqValues, positionals: tqPositionals } = parseArgs({
        args: viewArgs,
        options: {
          json: { type: "boolean", default: false },
        },
        allowPositionals: true,
      });
      const projectId = tqPositionals[0];
      if (!projectId) {
        console.error("Error: view task-queue requires <project-id>");
        process.exit(1);
      }
      const { getProjectTaskQueue, TaskQueueError } = await import(
        "./views/task_queue"
      );
      let data;
      try {
        data = await getProjectTaskQueue(projectId);
      } catch (err) {
        if (err instanceof TaskQueueError) {
          console.error(`Error: ${err.message}`);
          process.exit(1);
        }
        throw err;
      }
      if (tqValues.json) {
        console.log(JSON.stringify(data, null, 2));
      } else {
        const MAX_TITLE = 60;
        const trunc = (s: string) =>
          s.length > MAX_TITLE ? s.slice(0, MAX_TITLE - 1) + "…" : s;
        const renderBucket = (
          label: string,
          entries: typeof data.in_flight,
        ) => {
          if (entries.length === 0) {
            console.log(`${label}: (none)`);
            return;
          }
          console.log(`${label}:`);
          for (const e of entries) {
            const parts = [`  ${e.id}`, `[P${e.priority}]`, trunc(e.title)];
            if (e.block_reason) parts.push(`(block: ${e.block_reason})`);
            if (e.age_label) parts.push(`(${e.age_label})`);
            console.log(parts.join(" "));
          }
        };
        renderBucket("In-flight", data.in_flight);
        renderBucket("Ready", data.ready);
        renderBucket("Blocked", data.blocked);
        renderBucket("Shipped", data.shipped);
      }
      break;
    }

    if (viewName === "session-tail") {
      const { values: stValues } = parseArgs({
        args: viewArgs,
        options: {
          json: { type: "boolean", default: false },
          limit: { type: "string" },
        },
        allowPositionals: true,
      });
      let limit = 3;
      if (stValues.limit !== undefined) {
        const parsed = Number(stValues.limit);
        if (
          !Number.isInteger(parsed) ||
          parsed <= 0 ||
          !/^\d+$/.test(String(stValues.limit).trim())
        ) {
          console.error("Error: --limit must be a positive integer");
          process.exit(1);
        }
        limit = parsed;
      }
      const { getRecentSessions, formatAutoMergeSummary } = await import(
        "./views/session_tail"
      );
      const data = await getRecentSessions(limit);
      if (stValues.json) {
        console.log(JSON.stringify(data, null, 2));
      } else if (data.sessions.length === 0) {
        console.log("No sessions yet");
      } else {
        const verdictGlyph = (v: string) =>
          v === "verified" ? "✓" : v === "failed" ? "✗" : "·";
        for (let i = 0; i < data.sessions.length; i++) {
          const s = data.sessions[i];
          if (i > 0) console.log("");
          console.log(`Session: ${s.session_id}`);
          console.log(`  started_at:       ${s.started_at}`);
          console.log(`  duration_minutes: ${s.duration_minutes}`);
          console.log(`  reviewer:         ${s.reviewer ?? "(unknown)"}`);
          console.log(`  stop_reason:      ${s.stop_reason ?? "(in-progress)"}`);
          const autoMergeLine = formatAutoMergeSummary(s);
          if (autoMergeLine !== null) {
            console.log(`  ${autoMergeLine}`);
          }
          if (s.cycles.length === 0) {
            console.log("  cycles: (none)");
          } else {
            console.log("  cycles:");
            for (const c of s.cycles) {
              const taskId = c.task_id ?? "—";
              console.log(
                `    ${verdictGlyph(c.verdict)} ${c.cycle_id}  ${c.verdict.padEnd(8)}  ${taskId}  ${c.project_id}  ${c.duration_seconds}s`,
              );
            }
          }
        }
      }
      break;
    }

    if (viewName === "dispatch-detail") {
      const { values: ddValues, positionals: ddPositionals } = parseArgs({
        args: viewArgs,
        options: {
          json: { type: "boolean", default: false },
        },
        allowPositionals: true,
      });
      const cycleId = ddPositionals[0];
      if (!cycleId) {
        console.error("Error: view dispatch-detail requires <cycle-id>");
        process.exit(1);
      }
      const { getDispatchDetail, DispatchDetailError } = await import(
        "./views/dispatch_detail"
      );
      let data;
      try {
        data = await getDispatchDetail(cycleId);
      } catch (err) {
        if (err instanceof DispatchDetailError) {
          console.error(`Error: ${err.message}`);
          process.exit(1);
        }
        throw err;
      }
      if (ddValues.json) {
        console.log(JSON.stringify(data, null, 2));
      } else {
        const fmtDur = (s: number | null) =>
          s === null ? "n/a" : `${Math.round(s)}s`;
        const taskLine =
          data.task_id === null
            ? "—"
            : data.task_title
              ? `${data.task_id} — ${data.task_title}`
              : data.task_id;
        console.log(`Cycle:    ${data.cycle_id}`);
        console.log(`Task:     ${taskLine}`);
        console.log(`Project:  ${data.project_id}`);
        console.log(`Verdict:  ${data.verdict}`);
        console.log(`Duration: ${Math.round(data.duration_seconds)}s`);
        console.log("");
        console.log("Phases:");
        for (const [label, phase] of [
          ["engineer", data.engineer],
          ["verification", data.verification],
          ["review", data.review],
        ] as const) {
          const detail = phase.detail ? `  ${phase.detail}` : "";
          console.log(
            `  ${label.padEnd(13)} ${fmtDur(phase.duration_seconds).padStart(5)}${detail}`,
          );
        }
        console.log("");
        console.log(`Diff: +${data.diff_added}/-${data.diff_removed}`);
        if (data.files_touched.length === 0) {
          console.log("Files touched: (none)");
        } else {
          console.log("Files touched:");
          for (const f of data.files_touched) {
            console.log(`  +${f.added}/-${f.removed}  ${f.path}`);
          }
        }
        console.log("");
        console.log("Checks:");
        if (data.checks.length === 0) {
          console.log("  (none recorded)");
        } else {
          for (const c of data.checks) {
            const status = c.passed ? "pass" : "FAIL";
            const detail = c.detail ? `  ${c.detail}` : "";
            console.log(`  ${c.name.padEnd(16)} ${status}${detail}`);
          }
        }
      }
      break;
    }

    if (viewName === "phase-ready") {
      const { values: prValues } = parseArgs({
        args: viewArgs,
        options: {
          json: { type: "boolean", default: false },
        },
        allowPositionals: false,
      });
      const { getPhaseReady } = await import("./views/phase_ready");
      const data = await getPhaseReady();
      if (prValues.json) {
        console.log(JSON.stringify(data, null, 2));
      } else if (data.ready.length === 0) {
        console.log(
          `No projects ready to advance. Scanned ${data.total_projects_scanned} project${data.total_projects_scanned === 1 ? "" : "s"}; ${data.total_with_roadmap} have a ROADMAP.yaml.`,
        );
      } else {
        const headers = ["project", "from -> to", "criteria", "detected"];
        const cells = data.ready.map((r) => [
          r.project_id,
          `${r.from_phase} -> ${r.to_phase}`,
          `${r.passed_criteria}/${r.total_criteria}`,
          formatRelativeTime(r.detected_at),
        ]);
        const widths = headers.map((h, i) =>
          Math.max(h.length, ...cells.map((row) => row[i].length), 0),
        );
        const fmtRow = (row: string[]) =>
          row.map((v, i) => v.padEnd(widths[i])).join("  ");
        console.log(fmtRow(headers));
        for (const row of cells) console.log(fmtRow(row));
        console.log(
          `\n${data.ready.length} ready / ${data.total_with_roadmap} with roadmap / ${data.total_projects_scanned} total. Advance with \`generalstaff phase advance --project=<id>\`.`,
        );
      }
      break;
    }

    if (viewName === "inbox") {
      const { values: ibValues } = parseArgs({
        args: viewArgs,
        options: {
          json: { type: "boolean", default: false },
          since: { type: "string" },
        },
        allowPositionals: true,
      });
      const { getInboxView, InboxError } = await import("./views/inbox");
      let data;
      try {
        data = await getInboxView(ibValues.since);
      } catch (err) {
        if (err instanceof InboxError) {
          console.error(`Error: ${err.message}`);
          process.exit(1);
        }
        throw err;
      }
      if (ibValues.json) {
        console.log(JSON.stringify(data, null, 2));
      } else if (data.groups.length === 0) {
        console.log("No messages.");
      } else {
        const glyph = (t: string) =>
          t === "human" ? "▪" : t === "bot" ? "○" : "—";
        for (let gi = 0; gi < data.groups.length; gi++) {
          const g = data.groups[gi];
          if (gi > 0) console.log("");
          console.log(`${g.date_label} (${g.date_iso})`);
          for (const m of g.messages) {
            const parts = [
              `  ${m.timestamp}`,
              glyph(m.from_type),
              m.from,
            ];
            if (m.kind) parts.push(`[${m.kind}]`);
            parts.push(m.body);
            console.log(parts.join(" "));
            if (m.refs.length > 0) {
              const refStrs = m.refs.map((r) => {
                const bits: string[] = [];
                if (r.session_id) bits.push(`session=${r.session_id}`);
                if (r.task_id) bits.push(`task=${r.task_id}`);
                if (r.cycle_id) bits.push(`cycle=${r.cycle_id}`);
                return bits.join(",");
              });
              console.log(`      refs: ${refStrs.join("; ")}`);
            }
          }
        }
      }
      break;
    }
    } catch (err) {
      handleViewParseError(err);
    }

    // Unreachable — VALID_VIEWS guard above catches unknown names.
    console.error(`Error: view '${viewName}' handler missing`);
    process.exit(1);
  }

  case "serve": {
    // gs-268: Phase 6 web dashboard launcher. Thin shim around
    // startServer() in src/server.ts. Arg parsing is validated here so
    // the server module stays focused on request handling.
    if (args.includes("--help") || args.includes("-h") || args[1] === "help") {
      console.log(
        "Usage: generalstaff serve [options]\n" +
          "\n" +
          "Start the local web dashboard server (Phase 6).\n" +
          "\n" +
          "Options:\n" +
          "  --port=<n>     Port to bind (default: 3737)\n" +
          "  --host=<ip>    Host/interface to bind (default: 127.0.0.1)\n" +
          "  --open         Launch the default browser at the bound URL\n" +
          "  --dry-run      Print resolved config and exit (does not bind)\n" +
          "\n" +
          "Examples:\n" +
          "  generalstaff serve\n" +
          "  generalstaff serve --port=4000\n" +
          "  generalstaff serve --host=0.0.0.0 --port=8080\n" +
          "  generalstaff serve --open\n",
      );
      process.exit(0);
    }
    const { values: serveValues } = parseArgs({
      args: args.slice(1),
      options: {
        port: { type: "string" },
        host: { type: "string" },
        open: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
      },
      allowPositionals: false,
    });
    let servePort = 3737;
    if (serveValues.port !== undefined) {
      const parsed = parseInt(serveValues.port, 10);
      if (isNaN(parsed) || parsed < 0 || parsed > 65535 || !/^\d+$/.test(serveValues.port)) {
        console.error(
          "Error: --port must be an integer between 0 and 65535",
        );
        process.exit(1);
      }
      servePort = parsed;
    }
    const serveHost =
      serveValues.host !== undefined && serveValues.host.length > 0
        ? serveValues.host
        : "127.0.0.1";
    const serveOpen = serveValues.open === true;
    const serveDryRun = serveValues["dry-run"] === true;

    if (serveDryRun) {
      console.log(
        `serve: would bind http://${serveHost}:${servePort} (open=${serveOpen})`,
      );
      process.exit(0);
    }

    const { startServer } = await import("./server");
    const running = await startServer({ port: servePort, host: serveHost });
    console.log(`GeneralStaff serving at ${running.url}`);

    let stopped = false;
    const shutdown = (signal: string) => {
      if (stopped) return;
      stopped = true;
      console.log(`\nReceived ${signal}, shutting down…`);
      running.stop();
      process.exit(0);
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));

    if (serveOpen) {
      try {
        const platform = process.platform;
        if (platform === "darwin") {
          Bun.spawn(["open", running.url], { stdout: "ignore", stderr: "ignore" });
        } else if (platform === "win32") {
          Bun.spawn(["cmd", "/c", "start", "", running.url], {
            stdout: "ignore",
            stderr: "ignore",
          });
        } else {
          Bun.spawn(["xdg-open", running.url], { stdout: "ignore", stderr: "ignore" });
        }
      } catch {
        // Silent: if the browser launcher isn't available, the server still runs.
      }
    }
    break;
  }

  case "engineer-benchmark": {
    if (!wantsHelp(args)) refuseInTurn(refuseDispatcher("engineer-benchmark"));
    // gs-271: Phase 7 benchmark harness. Replays previously-shipped
    // tasks against an alternative engineer provider in disposable
    // temp clones so we can decide whether to flip a project's
    // engineer_provider default without putting real cycles at risk.
    if (args.includes("--help") || args.includes("-h") || args[1] === "help") {
      console.log(
        "Usage: generalstaff engineer-benchmark --project=<id> --provider=<claude|aider> --tasks=<csv> [options]\n" +
          "\n" +
          "Replay shipped tasks against an alternative engineer provider in isolated clones.\n" +
          "For each task id supplied, this command:\n" +
          "  1. finds the commit that shipped the task (subject starting with '<id>:')\n" +
          "  2. clones the project at the parent commit into a tmp dir\n" +
          "  3. injects a single-task tasks.json so the engineer picks it deterministically\n" +
          "  4. runs the alt-provider engineer via resolveEngineerCommand\n" +
          "  5. captures engineer exit + diff + verification outcome\n" +
          "  6. tears down the tmp clone\n" +
          "\n" +
          "Options:\n" +
          "  --project=<id>         Managed project to benchmark against (required)\n" +
          "  --provider=<name>      Engineer provider: claude | aider (required)\n" +
          "  --tasks=<csv>          Comma-separated task ids to replay (required)\n" +
          "  --model=<str>          Optional model override (aider default: " + "openrouter/qwen/qwen3-coder-plus" + ")\n" +
          "  --output=<path>        Write the full JSON report to this path\n" +
          "  --timeout=<seconds>    Per-task engineer timeout (default: cycle_budget_minutes+5)\n" +
          "  --dry-run              Resolve args + print synth invocation, don't spawn anything\n" +
          "\n" +
          "Examples:\n" +
          "  generalstaff engineer-benchmark --project=gamr --provider=aider --tasks=gamr-020,gamr-025\n" +
          "  generalstaff engineer-benchmark --project=gamr --provider=aider --tasks=gamr-020 --dry-run\n" +
          "  generalstaff engineer-benchmark --project=gamr --provider=aider --tasks=gamr-020 --output=bench.json\n",
      );
      process.exit(0);
    }

    const { values: benchValues } = parseArgs({
      args: args.slice(1),
      options: {
        project: { type: "string" },
        provider: { type: "string" },
        tasks: { type: "string" },
        model: { type: "string" },
        output: { type: "string" },
        timeout: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        "keep-worktree": { type: "boolean", default: false },
      },
      allowPositionals: false,
    });

    if (!benchValues.project) {
      console.error("Error: --project is required");
      process.exit(1);
    }
    if (!benchValues.provider) {
      console.error("Error: --provider is required (claude|aider)");
      process.exit(1);
    }
    if (benchValues.provider !== "claude" && benchValues.provider !== "aider") {
      console.error(
        `Error: --provider must be one of: claude, aider (got "${benchValues.provider}")`,
      );
      process.exit(1);
    }
    if (!benchValues.tasks) {
      console.error("Error: --tasks is required (comma-separated task ids)");
      process.exit(1);
    }

    const taskIds = benchValues.tasks
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    if (taskIds.length === 0) {
      console.error("Error: --tasks must contain at least one id");
      process.exit(1);
    }

    let benchTimeout: number | undefined;
    if (benchValues.timeout !== undefined) {
      const parsedT = parseInt(benchValues.timeout, 10);
      if (isNaN(parsedT) || parsedT < 1) {
        console.error("Error: --timeout must be a positive integer (seconds)");
        process.exit(1);
      }
      benchTimeout = parsedT;
    }

    const { loadProjectsYaml, getProject } = await import("./projects");
    const { runEngineerBenchmark } = await import("./benchmark");
    const benchYaml = await loadProjectsYaml();
    const benchProject = getProject(benchYaml.projects, benchValues.project);

    console.log(
      `engineer-benchmark: project=${benchProject.id} provider=${benchValues.provider} tasks=${taskIds.length} dry_run=${benchValues["dry-run"]}`,
    );

    const report = await runEngineerBenchmark(benchProject, {
      projectId: benchProject.id,
      taskIds,
      provider: benchValues.provider as EngineerProvider,
      engineerModel: benchValues.model,
      outputPath: benchValues.output,
      dryRun: benchValues["dry-run"] === true,
      taskTimeoutSeconds: benchTimeout,
      keepWorktree: benchValues["keep-worktree"] === true,
    });

    console.log("");
    console.log("Benchmark summary:");
    console.log(`  total:              ${report.summary.total}`);
    console.log(`  verified:           ${report.summary.verified}`);
    console.log(`  verification_failed:${report.summary.verification_failed}`);
    console.log(`  empty_diff:         ${report.summary.empty_diff}`);
    console.log(`  engineer_failed:    ${report.summary.engineer_failed}`);
    console.log(`  engineer_timeout:   ${report.summary.engineer_timeout}`);
    console.log(`  setup_failed:      ${report.summary.setup_failed}`);
    console.log(`  verified_rate:      ${(report.summary.verified_rate * 100).toFixed(1)}%`);
    console.log(
      `  mean engineer dur:  ${report.summary.mean_engineer_duration_seconds.toFixed(1)}s`,
    );
    console.log(
      `  mean verify dur:    ${report.summary.mean_verification_duration_seconds.toFixed(1)}s`,
    );
    if (benchValues.output) {
      console.log(`\nFull report written to: ${benchValues.output}`);
    }
    break;
  }

  case "message": {
    const sub = args[1];
    if (!sub || sub === "--help" || sub === "help") {
      console.log(
        "Usage: generalstaff message send --from=<str> --body=<str> [options]\n" +
          "\n" +
          "Options:\n" +
          "  --from=<str>         Required. Author identifier (e.g. 'ray', 'generalstaff-bot').\n" +
          "  --body=<str>         Required. Message body (or pass as final positional argument).\n" +
          "  --kind=<str>         Optional. One of: blocker, handoff, fyi, decision.\n" +
          "  --session-id=<id>    Optional. Reference a session id.\n" +
          "  --task-id=<id>       Optional. Reference a task id.\n" +
          "  --cycle-id=<id>      Optional. Reference a cycle id.\n" +
          "  --json               Emit the appended message object as JSON.\n",
      );
      process.exit(0);
    }
    if (sub !== "send") {
      console.error(
        `Error: unknown message subcommand '${sub}'. Valid: send`,
      );
      process.exit(1);
    }

    const { values: mValues, positionals: mPositionals } = parseArgs({
      args: args.slice(2),
      options: {
        from: { type: "string" },
        body: { type: "string" },
        kind: { type: "string" },
        "session-id": { type: "string" },
        "task-id": { type: "string" },
        "cycle-id": { type: "string" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });

    const from = mValues.from;
    const body =
      mValues.body !== undefined && mValues.body !== ""
        ? mValues.body
        : mPositionals.length > 0
          ? mPositionals.join(" ").trim()
          : undefined;

    if (!from || !body) {
      console.error(
        "Error: message send requires --from=<str> and --body=<str>",
      );
      process.exit(1);
    }

    const VALID_KINDS = ["blocker", "handoff", "fyi", "decision"] as const;
    let kind: string | undefined;
    if (mValues.kind !== undefined) {
      if (!(VALID_KINDS as readonly string[]).includes(mValues.kind)) {
        console.error(
          `Error: invalid --kind '${mValues.kind}'. Valid: ${VALID_KINDS.join(", ")}`,
        );
        process.exit(1);
      }
      kind = mValues.kind;
    }

    const refEntry: Record<string, string> = {};
    if (mValues["session-id"]) refEntry.session_id = mValues["session-id"];
    if (mValues["task-id"]) refEntry.task_id = mValues["task-id"];
    if (mValues["cycle-id"]) refEntry.cycle_id = mValues["cycle-id"];

    const timestamp = new Date().toISOString();
    const extra: Record<string, unknown> = { timestamp };
    if (kind) extra.kind = kind;
    if (Object.keys(refEntry).length > 0) extra.refs = [refEntry];

    await appendFleetMessage(from, body, extra);

    const entry: Record<string, unknown> = {
      timestamp,
      from,
      body,
      ...(kind ? { kind } : {}),
      ...(Object.keys(refEntry).length > 0 ? { refs: [refEntry] } : {}),
    };

    if (mValues.json) {
      console.log(JSON.stringify(entry));
    } else {
      console.log(`Appended message from ${from} at ${timestamp}`);
    }
    break;
  }

  case "phase": {
    const sub = args[1];
    if (
      args.includes("--help") ||
      args.includes("-h") ||
      sub === "--help" ||
      sub === "help" ||
      sub === undefined
    ) {
      console.log(
        "Usage: generalstaff phase <subcommand> --project=<id> [options]\n" +
          "\n" +
          "Phased autonomous progression. Each project declares a phased\n" +
          "roadmap at state/<id>/ROADMAP.yaml; this command evaluates\n" +
          "completion criteria + advances phases. Phase A (v1) supports\n" +
          "all_tasks_done + custom_check criteria, manual advance only.\n" +
          "\n" +
          "Subcommands:\n" +
          "  status    --project=<id>                       Show current phase + criteria results\n" +
          "  init      --project=<id> [--force]             Scaffold a starter ROADMAP.yaml\n" +
          "  advance   --project=<id> [--force]             Run criteria; advance if all pass\n" +
          "  rollback  --project=<id> --to=<phase> [--force] Roll back to a prior phase\n" +
          "\n" +
          "Notes:\n" +
          "  - --force on advance bypasses the criteria gate (records the\n" +
          "    advance with a 'forced=true' note in PHASE_STATE.json).\n" +
          "  - --force on init overwrites an existing ROADMAP.yaml.\n" +
          "  - --force on rollback allows targeting a phase NOT in\n" +
          "    completed_phases (sets current_phase directly).\n" +
          "  - Auto-advance opt-in: set `auto_advance: true` at the top\n" +
          "    of ROADMAP.yaml to have the session-start detector run\n" +
          "    advance automatically when criteria pass.\n" +
          "  - Rollback does NOT remove tasks seeded by prior advances —\n" +
          "    use `generalstaff task done/rm` to clean up those manually.\n" +
          "\n" +
          "See docs/conventions/roadmap.md for the full schema reference.\n",
      );
      process.exit(0);
    }

    const phaseLib = await import("./phase");
    const phaseStateLib = await import("./phase_state");
    const auditLib = await import("./audit");
    const tasksLib = await import("./tasks");

    if (sub === "init") {
      const { values } = parseArgs({
        args: args.slice(2),
        options: {
          project: { type: "string" },
          force: { type: "boolean" },
        },
        allowPositionals: false,
      });
      if (!values.project) {
        console.error("Error: --project=<id> is required");
        process.exit(1);
      }
      const projectId = values.project;
      if (existsSync(join(getRootDir(), "projects.yaml"))) {
        const registered = await loadProjects();
        if (!registered.find((p) => p.id === projectId)) {
          const ids = registered.map((p) => p.id).join(", ") || "(none)";
          console.error(
            `Error: project '${projectId}' not found. Registered: ${ids}`,
          );
          process.exit(1);
        }
      }
      const path = phaseLib.roadmapPath(projectId);
      if (existsSync(path) && !values.force) {
        console.error(
          `Error: ${path} already exists. Use --force to overwrite.`,
        );
        process.exit(1);
      }
      const { mkdir, writeFile } = await import("fs/promises");
      const { dirname } = await import("path");
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, phaseLib.defaultRoadmapYaml(projectId), "utf-8");
      console.log(`Wrote ${path}`);
      console.log(
        `Edit it to describe ${projectId}'s phased campaign, then run\n` +
          `\`generalstaff phase status --project=${projectId}\` to verify.`,
      );
      break;
    }

    if (sub === "status") {
      const { values } = parseArgs({
        args: args.slice(2),
        options: {
          project: { type: "string" },
          json: { type: "boolean" },
        },
        allowPositionals: false,
      });
      if (!values.project) {
        console.error("Error: --project=<id> is required");
        process.exit(1);
      }
      const projectId = values.project;
      const projects = existsSync(join(getRootDir(), "projects.yaml"))
        ? await loadProjects()
        : [];
      const projectConfig = projects.find((p) => p.id === projectId);
      if (existsSync(join(getRootDir(), "projects.yaml")) && !projectConfig) {
        const ids = projects.map((p) => p.id).join(", ") || "(none)";
        console.error(
          `Error: project '${projectId}' not found. Registered: ${ids}`,
        );
        process.exit(1);
      }
      let roadmap;
      try {
        roadmap = await phaseLib.loadRoadmap(projectId);
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exit(1);
      }
      const state = await phaseStateLib.loadPhaseState(
        projectId,
        roadmap.current_phase,
      );
      const currentPhase = phaseLib.findPhase(roadmap, state.current_phase);
      if (!currentPhase) {
        console.error(
          `Error: PHASE_STATE.json current_phase="${state.current_phase}" no longer matches any phase in ROADMAP.yaml. ` +
            `Edit one or the other to reconcile.`,
        );
        process.exit(1);
      }
      let criteriaResults;
      if (projectConfig) {
        criteriaResults = await phaseLib.evaluateCriteria(
          currentPhase,
          projectConfig,
        );
      }

      if (values.json) {
        console.log(
          JSON.stringify(
            {
              project_id: projectId,
              current_phase: state.current_phase,
              completed_phases: state.completed_phases.map((p) => p.phase_id),
              all_phases: roadmap.phases.map((p) => p.id),
              next_phase: currentPhase.next_phase ?? null,
              criteria: criteriaResults ?? null,
              all_passed: criteriaResults
                ? phaseLib.allPassed(criteriaResults)
                : null,
            },
            null,
            2,
          ),
        );
        break;
      }

      console.log(`Phase status for ${projectId}:`);
      console.log(`  current_phase:   ${state.current_phase}`);
      console.log(`  goal:            ${currentPhase.goal}`);
      console.log(`  next_phase:      ${currentPhase.next_phase ?? "(terminal)"}`);
      if (state.completed_phases.length > 0) {
        const done = state.completed_phases.map((p) => p.phase_id).join(", ");
        console.log(`  completed:       ${done}`);
      }
      console.log("");
      console.log("Completion criteria:");
      if (currentPhase.completion_criteria.length === 0) {
        console.log("  (none declared)");
      } else if (!criteriaResults) {
        console.log("  (skipped — projects.yaml not present, can't run checks)");
      } else {
        for (const r of criteriaResults) {
          const mark = r.passed ? "[x]" : "[ ]";
          console.log(`  ${mark} ${r.kind}: ${r.detail}`);
        }
        console.log("");
        const passed = phaseLib.allPassed(criteriaResults);
        if (passed) {
          console.log(
            `All criteria passed. Run \`generalstaff phase advance --project=${projectId}\` to advance.`,
          );
        } else {
          console.log("One or more criteria not met. Address the [ ] items above.");
        }
      }
      break;
    }

    if (sub === "advance") {
      const { values } = parseArgs({
        args: args.slice(2),
        options: {
          project: { type: "string" },
          force: { type: "boolean" },
        },
        allowPositionals: false,
      });
      if (!values.project) {
        console.error("Error: --project=<id> is required");
        process.exit(1);
      }
      const projectId = values.project;
      const projects = await loadProjects();
      const projectConfig = projects.find((p) => p.id === projectId);
      if (!projectConfig) {
        const ids = projects.map((p) => p.id).join(", ") || "(none)";
        console.error(
          `Error: project '${projectId}' not found. Registered: ${ids}`,
        );
        process.exit(1);
      }
      let roadmap;
      try {
        roadmap = await phaseLib.loadRoadmap(projectId);
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exit(1);
      }
      const state = await phaseStateLib.loadPhaseState(
        projectId,
        roadmap.current_phase,
      );
      const currentPhase = phaseLib.findPhase(roadmap, state.current_phase);
      if (!currentPhase) {
        console.error(
          `Error: PHASE_STATE.json current_phase="${state.current_phase}" no longer matches any phase in ROADMAP.yaml.`,
        );
        process.exit(1);
      }
      if (!currentPhase.next_phase) {
        console.error(
          `Error: phase "${currentPhase.id}" is terminal (no next_phase). Nothing to advance to.`,
        );
        process.exit(1);
      }
      const nextPhase = phaseLib.findPhase(roadmap, currentPhase.next_phase);
      if (!nextPhase) {
        console.error(
          `Error: next_phase="${currentPhase.next_phase}" not found in ROADMAP.yaml`,
        );
        process.exit(1);
      }

      const criteriaResults = await phaseLib.evaluateCriteria(
        currentPhase,
        projectConfig,
      );
      const passed = phaseLib.allPassed(criteriaResults);
      if (!passed && !values.force) {
        console.error(`Cannot advance: completion criteria for "${currentPhase.id}" not met.`);
        for (const r of criteriaResults) {
          if (!r.passed) {
            console.error(`  [ ] ${r.kind}: ${r.detail}`);
          }
        }
        console.error(
          "\nFix the unmet criteria, or use --force to bypass (will record forced=true in audit log).",
        );
        process.exit(1);
      }

      const advance = await phaseLib.executePhaseAdvance(
        projectConfig,
        currentPhase,
        nextPhase,
        criteriaResults,
        { forced: !passed && !!values.force, triggerEvent: "phase_advanced" },
      );

      // Phase B: clear the PHASE_READY.json sentinel if one exists.
      // The new current_phase has fresh criteria; the next session-
      // start detection will re-evaluate and re-write if appropriate.
      const detectorLib = await import("./phase_detector");
      await detectorLib.clearPhaseReadySentinel(projectId);

      console.log(`Advanced ${projectId}: ${advance.from_phase} -> ${advance.to_phase}`);
      if (advance.seeded_task_ids.length > 0) {
        console.log(
          `Seeded ${advance.seeded_task_ids.length} task${advance.seeded_task_ids.length === 1 ? "" : "s"}: ${advance.seeded_task_ids.join(", ")}`,
        );
      } else {
        console.log(`No tasks declared for "${nextPhase.id}"; tasks.json unchanged.`);
      }
      if (advance.forced) {
        console.log("(advanced with --force; criteria were not met)");
      }
      break;
    }

    if (sub === "rollback") {
      const { values } = parseArgs({
        args: args.slice(2),
        options: {
          project: { type: "string" },
          to: { type: "string" },
          force: { type: "boolean" },
        },
        allowPositionals: false,
      });
      if (!values.project) {
        console.error("Error: --project=<id> is required");
        process.exit(1);
      }
      if (!values.to) {
        console.error("Error: --to=<phase_id> is required");
        process.exit(1);
      }
      const projectId = values.project;
      const targetPhase = values.to;
      const projects = await loadProjects();
      const projectConfig = projects.find((p) => p.id === projectId);
      if (!projectConfig) {
        const ids = projects.map((p) => p.id).join(", ") || "(none)";
        console.error(
          `Error: project '${projectId}' not found. Registered: ${ids}`,
        );
        process.exit(1);
      }
      let roadmap;
      try {
        roadmap = await phaseLib.loadRoadmap(projectId);
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exit(1);
      }
      // Validate target is a real phase in the roadmap
      const target = phaseLib.findPhase(roadmap, targetPhase);
      if (!target) {
        console.error(
          `Error: phase "${targetPhase}" not found in ROADMAP.yaml. ` +
            `Declared phases: [${roadmap.phases.map((p) => p.id).join(", ")}].`,
        );
        process.exit(1);
      }

      let rollback;
      try {
        rollback = await phaseStateLib.recordPhaseRollback(
          projectId,
          roadmap.current_phase,
          targetPhase,
          { forced: !!values.force },
        );
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exit(1);
      }

      if (rollback.from_phase === rollback.to_phase) {
        console.log(
          `${projectId} is already on phase "${rollback.to_phase}"; nothing to do.`,
        );
        break;
      }

      await auditLib.appendProgress(projectId, "phase_rolled_back", {
        from_phase: rollback.from_phase,
        to_phase: rollback.to_phase,
        undone_phases: rollback.undone_phases,
        forced: rollback.forced,
        timestamp: new Date().toISOString(),
      });

      // Phase B: clear sentinel — the rolled-back phase has fresh
      // criteria; next session detection will re-evaluate.
      const detectorLib = await import("./phase_detector");
      await detectorLib.clearPhaseReadySentinel(projectId);

      console.log(
        `Rolled back ${projectId}: ${rollback.from_phase} -> ${rollback.to_phase}`,
      );
      if (rollback.undone_phases.length > 0) {
        console.log(
          `Undone phases: [${rollback.undone_phases.join(", ")}] ` +
            `(removed from completed_phases)`,
        );
      } else if (rollback.forced) {
        console.log(
          "(forced rollback; target was not in completed_phases — set current_phase directly)",
        );
      }
      console.log(
        "Note: any tasks seeded by previous advances stay in tasks.json. " +
          "Use `generalstaff task done`/`task rm` to clean up if needed.",
      );
      break;
    }

    console.error(`Unknown phase subcommand: ${sub}`);
    console.error("Run `generalstaff phase --help` for usage.");
    process.exit(1);
  }

  // gs-332 (v0.8.0): autonomous mode — Phase 1 dry-run. SURVEY→SCOPE→
  // GATE+CLASSIFY→LEDGER across projects with `autonomous.enabled: true`.
  case "autonomous": {
    if (!wantsHelp(args)) refuseInTurn(refuseDispatcher("autonomous"));
    if (args[1] === "--help" || args[1] === "help") {
      console.log(
        "Usage: generalstaff autonomous [--execute] [--live-dispatch] [--cycle-dry-run] [--project=<id>[,<id>...]]\n" +
          "\n" +
          "Opt-in autonomous mode (v0.8.0). For each project with\n" +
          "`autonomous.enabled: true`: survey its state (MISSION + git log + tasks),\n" +
          "ask an off-cap model to scope work, run the Hammerstein GATE+CLASSIFY,\n" +
          "then route — design-fork / live-held decisions to the fork-ledger (see\n" +
          "`generalstaff forks`); BOT-SAFE work is dispatched in --execute mode.\n" +
          "\n" +
          "  (default)            PREVIEW: scope+gate+fork-ledger only; nothing runs.\n" +
          "  --execute            dispatch BOT-SAFE work through the normal cycle\n" +
          "                       (engineer→verify→reviewer→bot branch). NEVER pushes\n" +
          "                       or merges — branches land in the dispatch-ledger\n" +
          "                       (see `generalstaff branches`); the merge stays your call.\n" +
          "  --live-dispatch      also branch-dispatch on live/revenue projects\n" +
          "                       (off by default; separate, tighter cap).\n" +
          "  --cycle-dry-run      with --execute: run the full dispatch path but with\n" +
          "                       the engineer as a no-op (safe wiring trial, no edits).\n" +
          "  --project=<id>,...   restrict to a subset of enabled projects\n" +
          "\n" +
          "BYOK per Hard Rule 8: needs OPENROUTER_API_KEY (scoper + gate).\n",
      );
      break;
    }
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        execute: { type: "boolean" },
        "live-dispatch": { type: "boolean" },
        "cycle-dry-run": { type: "boolean" },
        project: { type: "string" },
      },
      strict: false,
    });
    const yaml = await loadProjectsYaml();
    const enabled = yaml.projects.filter((p) => p.autonomous?.enabled);
    if (enabled.length === 0) {
      console.log(
        "No projects have `autonomous.enabled: true` — nothing to do.\n" +
          "Add an `autonomous: { enabled: true }` block to a project in projects.yaml.",
      );
      break;
    }
    const projectFilter =
      typeof values.project === "string"
        ? values.project
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
    const result = await runAutonomousSession(yaml, {
      execute: values.execute === true,
      liveDispatch: values["live-dispatch"] === true,
      cycleDryRun: values["cycle-dry-run"] === true,
      projectFilter,
    });
    console.log(formatRunSummary(result));
    break;
  }

  // gs-332 (v0.8.0): list pending autonomous-mode decisions awaiting Ray.
  case "forks": {
    const yaml = await loadProjectsYaml();
    const ledgerPath = join(getStateDir(yaml.dispatcher), "fork-ledger.json");
    if (args[1] === "resolve") {
      if (process.env.GS_CO_SEAT === "1") {
        console.error("Co-seat refused: a co-seat turn cannot record a fork resolution.");
        process.exit(1);
      }
      const { values: rv, positionals: rp } = parseArgs({
        args: args.slice(2),
        options: {
          "owner-words": { type: "string" },
          kind: { type: "string" },
        },
        allowPositionals: true,
      });
      if (rp.length !== 2 || (rv.kind !== undefined && rv.kind !== "ruling" && rv.kind !== "seat_option")) {
        console.error(
          'Usage: generalstaff forks resolve <id> "<what was decided>" [--owner-words "<quoted words>"] [--kind ruling|seat_option]',
        );
        process.exit(2);
      }
      const res = recordForkResolution(
        ledgerPath,
        rp[0],
        { resolution: rp[1], ownerWords: rv["owner-words"], kind: rv.kind as "ruling" | "seat_option" | undefined },
        new Date().toISOString(),
      );
      if (!res.ok) {
        console.error(`Error: ${res.error}`);
        process.exit(1);
      }
      console.log(`Resolved ${res.entry.id} as ${res.entry.resolution_kind}.`);
      break;
    }
    const ledger = readForkLedger(ledgerPath);
    const pending = pendingForks(ledger);
    if (pending.length === 0) {
      console.log("No pending autonomous-mode decisions in the fork-ledger.");
      break;
    }
    console.log(
      `${pending.length} pending decision(s) awaiting review — ${ledgerPath}\n`,
    );
    for (const f of pending) {
      console.log(`• [${f.project}] (${f.kind}) ${f.title}`);
      console.log(`    first seen ${f.first_seen}`);
    }
    break;
  }

  // gs-332 (v0.8.0): list auto-dispatched branches awaiting review+merge.
  case "branches": {
    if (args.length !== 1 && (args.length !== 3 || args[1] !== "--candidate" || !args[2]?.trim())) {
      console.error("Usage: generalstaff branches [--candidate REF]");
      process.exit(2);
    }
    const target = args[2];
    const checks = new Map<string, ReturnType<typeof candidateCheck>>();
    const yaml = await loadProjectsYaml();
    const ledgerPath = join(
      getStateDir(yaml.dispatcher),
      "dispatch-ledger.json",
    );
    const ledger = readDispatchLedger(ledgerPath);
    const pending = pendingDispatches(ledger);
    if (pending.length === 0) {
      console.log("No auto-dispatched branches awaiting review.");
      break;
    }
    console.log(
      `${pending.length} branch(es) awaiting review+merge — ${ledgerPath}\n`,
    );
    for (const d of pending) {
      console.log(
        `• [${d.project}] ${d.branch}@${(d.sha ?? "").slice(0, 8)}` +
          ` (${d.status}${d.live ? ", LIVE" : ""}) — ${d.title}`,
      );
      console.log(`    first seen ${d.first_seen}`);
      if (target) {
        const project = yaml.projects.find((p) => p.id === d.project);
        if (project && !checks.has(d.project)) checks.set(d.project, candidateCheck(project.path, target));
        const check = checks.get(d.project);
        const result = check?.includes(d.sha) ?? "unknown";
        console.log(`    ${target} (${check?.candidate?.slice(0, 12) ?? "unresolved"}) — ${result}`);
      }
    }
    break;
  }

  default:
    console.error(`Unknown command: ${command}`);
    printUsage();
    process.exit(1);
}
} catch (err) {
  // First-run friendly: if projects.yaml isn't there yet, show the
  // clean message that loadProjectsYaml throws (the message itself
  // points the user at projects.yaml.example), not Bun's stack trace.
  // Other errors re-throw to preserve existing behavior.
  if (err instanceof ProjectsYamlNotFoundError) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
  throw err;
}
