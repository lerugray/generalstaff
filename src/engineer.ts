// GeneralStaff — engineer module (build step 8)
// Subprocess wrapper for engineer_command with streaming capture

import { spawn } from "child_process";
import { createWriteStream, mkdirSync, existsSync } from "fs";
import { join, dirname } from "path";
import { ensureCycleDir, writeCycleFile, getRootDir } from "./state";
import { appendProgress } from "./audit";
import { assertNotVerifyOnly } from "./verify_only/guard";
import {
  setActiveEngineerChild,
  clearActiveEngineerChild,
  killChildTree,
  markOwnedUnixProcessGroup,
  holdStopSignals,
  settleOwnedUnixProcessGroup,
  waitForOwnedUnixProcessGroup,
} from "./active_engineer";
import type {
  KillableChild,
  KillChildTreeOptions,
} from "./active_engineer";
import type {
  ProjectConfig,
  DispatcherConfig,
  EngineerProvider,
  GreenfieldTask,
  CycleCreativeContext,
} from "./types";
import { buildAiderCommand, DEFAULT_AIDER_MODEL } from "./engineer_providers/aider";
import { buildGrokCommand, DEFAULT_GROK_MODEL } from "./engineer_providers/grok";
import { buildCodexCommand } from "./engineer_providers/codex";
import { buildKimiCommand } from "./engineer_providers/kimi";
import { ENGINEER_DISCIPLINE } from "./prompts/engineer_discipline";
import { parseTaskClaimFromEngineerStdout } from "./prompts/engineer_claim";
import { redactSecretsSafe } from "./secrets";
import { createStreamRedactor } from "./stream_redactor";
import { isStopFilePresent } from "./safety";
import type { DoorLaunch } from "./door_rules";

export type { CycleCreativeContext };

/**
 * Narrow per-call overrides for the engineer lifecycle. Production callers
 * pass nothing; tests use these to exercise the real timeout / escalation
 * paths on a short clock without touching process-wide timers.
 */
export interface RunEngineerOptions {
  /** Hard engineer timeout in ms. Default: (cycle_budget_minutes + 2) minutes. */
  timeoutMs?: number;
  /** SIGKILL escalation delay after SIGTERM, in ms. Default 10s. */
  escalationMs?: number;
  doorLaunch?: DoorLaunch;
}

export interface EngineerResult {
  exitCode: number | null;
  durationSeconds: number;
  timedOut: boolean;
  logPath: string;
  /** gs-302: claim-timeout timer killed the child before any claim line. */
  killedNoClaim?: boolean;
  /** gs-291: parsed from engineer stdout claim line, else peeked task id when set. */
  attempted_task_id?: string;
  /** STOP was already present when the engineer was about to spawn; nothing ran. */
  stoppedBeforeSpawn?: boolean;
}

// Re-exports preserve the public surface for callers (and tests) that
// import these directly from "./engineer". The live registry now lives
// in ./active_engineer so session.ts can reach it without transitively
// importing state.ts / audit.ts (gs-131).
export { killChildTree, getActiveEngineerChild, killActiveEngineer, markOwnedUnixProcessGroup } from "./active_engineer";
export type { KillableChild, KillChildTreeOptions } from "./active_engineer";

// Share the task → project → built-in precedence between dispatch and launch.
function selectEngineer(project: ProjectConfig, task?: GreenfieldTask): {
  provider: EngineerProvider; source: "task" | "project" | "default";
} {
  if (task?.engineer_provider) return { provider: task.engineer_provider, source: "task" };
  if (project.engineer_provider) return { provider: project.engineer_provider, source: "project" };
  return { provider: "claude", source: "default" };
}

const MODEL_PLACEHOLDER = "${engineer_model}";
const EFFORT_PLACEHOLDER = "${engineer_effort}";

export function resolveDoorLaunch(project: ProjectConfig, task?: GreenfieldTask): DoorLaunch {
  const { provider: worker } = selectEngineer(project, task);
  const model = task?.engineer_model ?? project.engineer_model;
  const effort = task?.engineer_effort ?? project.engineer_effort;
  if (worker === "claude") {
    return {
      worker,
      model: model && /^[a-z\d][\w.:/@+-]*$/i.test(model) &&
        project.engineer_command.includes(MODEL_PLACEHOLDER) ? model : undefined,
      effort: project.engineer_command.includes(EFFORT_PLACEHOLDER) ? effort : undefined,
    };
  }
  if (worker === "aider") return { worker, model: model ?? DEFAULT_AIDER_MODEL };
  if (worker === "grok") return { worker, model: model ?? DEFAULT_GROK_MODEL };
  return { worker, model, effort: worker === "codex" ? effort : undefined };
}

function shellArgument(value: string | undefined): string {
  return "'" + (value ?? "").replaceAll("'", "'\"'\"'") + "'";
}

// Claude expands shell-safe template arguments in the project's command.
// Generated provider commands own the quoting for their own arguments.
export function resolveEngineerCommand(
  project: ProjectConfig,
  nextTask?: GreenfieldTask,
  context?: CycleCreativeContext,
  doorLaunch?: DoorLaunch,
): {
  provider: EngineerProvider;
  command: string;
  source: "task" | "project" | "default";
} {
  const { provider, source } = selectEngineer(project, nextTask);

  // Model override follows the same precedence but is applied by the
  // provider module itself (it reads project.engineer_model). For the
  // task-level model override to take effect we synthesize a project
  // config with the task's model overlaid. With door rules active, a
  // Claude wrapper receives the settings through explicit placeholders.
  const effectiveProject: ProjectConfig =
    nextTask?.engineer_model
      ? { ...project, engineer_model: nextTask.engineer_model }
      : project;

  switch (provider) {
    case "claude": {
      let command = project.engineer_command.replace(
        /\$\{cycle_budget_minutes\}/g,
        String(project.cycle_budget_minutes),
      );
      if (doorLaunch) {
        command = command.replaceAll(MODEL_PLACEHOLDER, () => shellArgument(doorLaunch.model))
          .replaceAll(EFFORT_PLACEHOLDER, () => shellArgument(doorLaunch.effort));
      }
      return {
        provider,
        source,
        command,
      };
    }
    case "aider":
      return {
        provider,
        source,
        command: buildAiderCommand(effectiveProject, context, nextTask),
      };
    case "grok":
      return {
        provider,
        source,
        command: buildGrokCommand(effectiveProject, context, nextTask),
      };
    case "codex":
      return {
        provider,
        source,
        command: buildCodexCommand(effectiveProject, context, nextTask, doorLaunch?.effort),
      };
    case "kimi":
      return {
        provider,
        source,
        command: buildKimiCommand(effectiveProject, context, nextTask),
      };
  }
}

export async function runEngineer(
  project: ProjectConfig,
  cycleId: string,
  config?: DispatcherConfig,
  dryRun: boolean = false,
  nextTask?: GreenfieldTask,
  context?: CycleCreativeContext,
  runOpts: RunEngineerOptions = {},
): Promise<EngineerResult> {
  assertNotVerifyOnly("the engineer");
  const cycDir = ensureCycleDir(project.id, cycleId, config);
  const logPath = join(cycDir, "engineer.log");

  const { provider, command, source } = resolveEngineerCommand(project, nextTask, context, runOpts.doorLaunch);

  await appendProgress(project.id, "engineer_invoked", {
    provider,
    provider_source: source,
    command: provider === "claude" ? project.engineer_command : "(generated by provider module)",
    engineer_model: nextTask?.engineer_model ?? project.engineer_model,
    task_override: nextTask?.engineer_provider !== undefined,
    peeked_task_id: nextTask?.id,
    cycle_budget_minutes: project.cycle_budget_minutes,
    dry_run: dryRun,
    ...(context?.isCreative
      ? {
          creative: true,
          effective_branch: context.effectiveBranch,
          voice_reference_path_count: context.voiceReferencePaths.length,
        }
      : {}),
  }, cycleId);

  if (dryRun) {
    await writeCycleFile(
      project.id,
      cycleId,
      "engineer.log",
      `[DRY RUN] provider=${provider}\nWould execute:\n${command}\n`,
      config,
    );
    await appendProgress(project.id, "engineer_completed", {
      exit_code: 0,
      duration_seconds: 0,
      timed_out: false,
      dry_run: true,
    }, cycleId);
    return {
      exitCode: 0,
      durationSeconds: 0,
      timedOut: false,
      logPath,
      ...(nextTask?.id ? { attempted_task_id: nextTask.id } : {}),
    };
  }

  // gs-302-ish: shrunk buffer from +5 to +2 after 2026-04-23 observed a
  // claude -p run 35m on a 30-min cycle_budget_minutes, exit=1 with zero
  // commits (engineer.ts:173 fired the hard kill at the 35-min mark).
  // +5 was "polite grace for wrap-up"; +2 trims the worst-case wasted
  // Claude burn when claude -p gets stuck without committing. Revisit
  // once the structural early-kill (no-claim-signal-by-N-min) lands.
  const timeoutMs =
    runOpts.timeoutMs ?? (project.cycle_budget_minutes + 2) * 60 * 1000;
  const killOpts =
    runOpts.escalationMs !== undefined
      ? { escalationMs: runOpts.escalationMs }
      : {};

  // Fresh STOP check immediately before spawn. The session watcher fires
  // once and only reaches engineers registered at that moment; a parallel
  // sibling that passed executeCycle's early check and then spent time
  // preparing its worktree would otherwise start a brand-new engineer
  // after the operator asked for a stop. Reading the STOP file here (no
  // sticky in-process flag) keeps later sessions unaffected.
  if (await isStopFilePresent()) {
    await writeCycleFile(
      project.id,
      cycleId,
      "engineer.log",
      `=== GeneralStaff Engineer ===\nCommand: ${command}\n` +
        `=== STOP file present before spawn — engineer not started ===\n`,
      config,
    );
    await appendProgress(project.id, "engineer_completed", {
      exit_code: null,
      duration_seconds: 0,
      timed_out: false,
      stopped_before_spawn: true,
    }, cycleId);
    return {
      exitCode: null,
      durationSeconds: 0,
      timedOut: false,
      logPath,
      stoppedBeforeSpawn: true,
    };
  }

  const startTime = Date.now();

  return new Promise<EngineerResult>((resolve) => {
    const logStream = createWriteStream(logPath, { flags: "w" });
    logStream.write(`=== GeneralStaff Engineer ===\n`);
    logStream.write(`Command: ${command}\n`);
    logStream.write(`CWD: ${project.path}\n`);
    logStream.write(`Budget: ${project.cycle_budget_minutes} min\n`);
    logStream.write(`Started: ${new Date().toISOString()}\n`);
    logStream.write(`${"=".repeat(40)}\n\n`);

    // gs-279: claude-path creative cycles need the creative context passed
    // through the environment because the project's own engineer_command.sh
    // owns the actual engineer invocation (GS can't prepend to the prompt
    // the way it can for aider). Projects that opt in to creative work on
    // the claude path should read these vars from their engineer script —
    // see docs/internal/RULE-RELAXATION-2026-04-20.md for the contract.
    // Aider bakes the creative context directly into its generated bash
    // via buildAiderCommand, so for the aider path these vars are purely
    // informational. Both paths always get OPENROUTER_API_KEY etc. via
    // ...process.env as before.
    const creativeEnv: Record<string, string> = context?.isCreative
      ? {
          GENERALSTAFF_CREATIVE_CYCLE: "1",
          GENERALSTAFF_BOT_BRANCH: context.effectiveBranch,
          GENERALSTAFF_DRAFTS_DIR: context.draftsDir,
          GENERALSTAFF_VOICE_REFERENCE_PATHS:
            context.voiceReferencePaths.join(":"),
        }
      : {};

    // ponytail engineering discipline — non-creative cycles only. The claude
    // path's engineer_command.sh references $GENERALSTAFF_ENGINEER_DISCIPLINE;
    // aider embeds the same text directly. Empty for creative (prose) cycles,
    // where code-minimalism is meaningless.
    const disciplineEnv: Record<string, string> = context?.isCreative
      ? {}
      : { GENERALSTAFF_ENGINEER_DISCIPLINE: ENGINEER_DISCIPLINE };

    // gs-282: expose GeneralStaff's own root so engineer prompts can point
    // the bot at the `task done` CLI regardless of which project's worktree
    // it's running inside. Line-oriented edits to `state/<id>/tasks.json`
    // repeatedly corrupted JSON (dropped commas between siblings, 2026-04-20);
    // the CLI reads+parses+writes a well-formed file. Always set, both
    // providers, both cycle types.
    const rootEnv: Record<string, string> = {
      GENERALSTAFF_ROOT: getRootDir(),
    };
    const peekedTaskEnv: Record<string, string> =
      nextTask?.id != null
        ? { GENERALSTAFF_PEEKED_TASK_ID: nextTask.id }
        : {};
    const doorEnv = runOpts.doorLaunch ? { GENERALSTAFF_DOOR_CHECKED: "1" } : {};

    const stdoutCapBytes = 256 * 1024;
    let stdoutBytes = 0;
    let stdoutCapture = "";

    // gs-secfix: run subprocess output through the same secret scanner used
    // for diffs and reviewer prompts before persisting it. Each stream gets a
    // redactor that holds output until a piece of text is safe to scan on its
    // own, so a secret split across two pipe chunks is still masked. If the
    // scanner throws or reports a failure, the affected text is replaced by a
    // placeholder and one warning is emitted; the cycle continues and no raw
    // output is written.
    let redactionWarningEmitted = false;
    function emitRedactionWarning(detail: string): void {
      if (redactionWarningEmitted) return;
      redactionWarningEmitted = true;
      const warning =
        `[generalstaff] WARNING: secret redaction failed (${detail}); ` +
        `output was withheld from the log and console`;
      logStream.write(`\n${warning}\n`);
      process.stderr.write(`${warning}\n`);
    }
    const stdoutRedactor = createStreamRedactor({
      scan: redactSecretsSafe,
      write: (s) => {
        logStream.write(s);
        process.stdout.write(s);
      },
      onFailure: emitRedactionWarning,
    });
    const stderrRedactor = createStreamRedactor({
      scan: redactSecretsSafe,
      write: (s) => {
        logStream.write(s);
        process.stderr.write(s);
      },
      onFailure: emitRedactionWarning,
    });
    // Idempotent: 'error' and 'close' both fire when a spawn fails.
    function flushOutput(): void {
      stdoutRedactor.flush();
      stderrRedactor.flush();
    }

    // Unix: detach into a new process group so STOP/timeout can signal the
    // whole tree (-pid) without orphans retaining stdio. Ownership is
    // recorded so killChildTree never negative-signals arbitrary callers.
    // Windows keeps the existing taskkill /T /F path (detached not used).
    const isolateUnixGroup = process.platform !== "win32";
    // Spawn and tracking happen with the signal listeners already in place, so
    // a stop signal cannot slip in between and orphan the detached engineer.
    const child = holdStopSignals(() => {
      const spawned = spawn("bash", ["-c", command], {
        cwd: project.path,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...rootEnv, ...creativeEnv, ...disciplineEnv, ...peekedTaskEnv, ...doorEnv },
        detached: isolateUnixGroup,
      });
      if (isolateUnixGroup) {
        markOwnedUnixProcessGroup(spawned);
      }
      setActiveEngineerChild(spawned);
      return spawned;
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutRedactor.push(chunk);
      if (stdoutBytes < stdoutCapBytes) {
        const s = chunk.toString("utf8");
        const room = stdoutCapBytes - stdoutBytes;
        stdoutCapture += s.length <= room ? s : s.slice(0, room);
        stdoutBytes += Math.min(s.length, room);
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrRedactor.push(chunk);
    });

    let timedOut = false;
    let killedNoClaim = false;
    const timer = setTimeout(() => {
      timedOut = true;
      logStream.write(
        `\n\n=== TIMED OUT after ${(timeoutMs / 60_000).toFixed(2)} min ===\n`,
      );
      killChildTree(child, killOpts);
    }, timeoutMs);

    let claimTimer: ReturnType<typeof setTimeout> | undefined;
    if (project.engineer_claim_timeout_minutes != null) {
      const claimTimeoutMs =
        project.engineer_claim_timeout_minutes * 60 * 1000;
      claimTimer = setTimeout(() => {
        if (parseTaskClaimFromEngineerStdout(stdoutCapture) === undefined) {
          killedNoClaim = true;
          logStream.write(
            `\n\n=== NO TASK CLAIM within ${project.engineer_claim_timeout_minutes} min ===\n`,
          );
          killChildTree(child, killOpts);
        }
      }, claimTimeoutMs);
    }

    child.on("close", async (code) => {
      // Held output goes out before the footer and before anything else is written.
      flushOutput();
      clearTimeout(timer);
      if (claimTimer !== undefined) clearTimeout(claimTimer);
      // The leader closing is not group termination: members that
      // redirected their stdio may still be running. Settlement keeps (or
      // arms) the group escalation until the group is observed gone.
      const settlement = settleOwnedUnixProcessGroup(child, killOpts);
      await waitForOwnedUnixProcessGroup(child);
      clearActiveEngineerChild(child);
      const durationSeconds = (Date.now() - startTime) / 1000;

      if (settlement.lingering) {
        logStream.write(
          `\n=== owned process group ${child.pid} still has members after the leader exited ` +
            `(live or not yet reaped); terminating (SIGTERM, then SIGKILL) ===\n`,
        );
      }
      logStream.write(
        `\n${"=".repeat(40)}\n` +
          `Exit code: ${code}\n` +
          `Duration: ${durationSeconds.toFixed(1)}s\n` +
          `Ended: ${new Date().toISOString()}\n`,
      );
      await new Promise<void>((finish) => logStream.end(finish));

      const parsedClaim = parseTaskClaimFromEngineerStdout(stdoutCapture);
      const attempted_task_id = parsedClaim ?? nextTask?.id;

      await appendProgress(project.id, "engineer_completed", {
        exit_code: code,
        duration_seconds: Math.round(durationSeconds),
        timed_out: timedOut,
        ...(killedNoClaim ? { killed_no_claim: true } : {}),
      }, cycleId);

      resolve({
        exitCode: code,
        durationSeconds,
        timedOut,
        logPath,
        ...(killedNoClaim ? { killedNoClaim: true } : {}),
        ...(attempted_task_id ? { attempted_task_id } : {}),
      });
    });

    child.on("error", async (err) => {
      flushOutput();
      clearTimeout(timer);
      if (claimTimer !== undefined) clearTimeout(claimTimer);
      settleOwnedUnixProcessGroup(child, killOpts);
      await waitForOwnedUnixProcessGroup(child);
      clearActiveEngineerChild(child);
      const durationSeconds = (Date.now() - startTime) / 1000;

      const isNotFound = (err as NodeJS.ErrnoException).code === "ENOENT";
      const isPermission = (err as NodeJS.ErrnoException).code === "EACCES";

      logStream.write(`\n=== SPAWN ERROR ===\n`);
      logStream.write(`Command: ${command}\n`);
      logStream.write(`CWD: ${project.path}\n`);
      logStream.write(`Error: ${err.message}\n`);
      if (isNotFound) {
        logStream.write(
          `\nThe command could not be found. Common fixes:\n` +
          `  - Ensure 'bash' is installed and in PATH\n` +
          `  - Check that the engineer_command in projects.yaml is correct\n` +
          `  - Run 'generalstaff doctor' to verify prerequisites\n`,
        );
      } else if (isPermission) {
        logStream.write(
          `\nPermission denied. Common fixes:\n` +
          `  - Make the script executable: chmod +x <script>\n` +
          `  - Check file ownership and permissions in ${project.path}\n`,
        );
      }
      await new Promise<void>((finish) => logStream.end(finish));

      console.error(
        `[generalstaff] engineer spawn failed for ${project.id}: ${err.message}` +
        (isNotFound ? " (command not found — run 'generalstaff doctor' to check prerequisites)" : "") +
        (isPermission ? " (permission denied — check script is executable)" : ""),
      );

      const parsedClaim = parseTaskClaimFromEngineerStdout(stdoutCapture);
      const attempted_task_id = parsedClaim ?? nextTask?.id;

      await appendProgress(project.id, "engineer_completed", {
        exit_code: null,
        duration_seconds: Math.round(durationSeconds),
        timed_out: false,
        error: err.message,
        command,
        ...(killedNoClaim ? { killed_no_claim: true } : {}),
      }, cycleId);

      resolve({
        exitCode: null,
        durationSeconds,
        timedOut: false,
        logPath,
        ...(killedNoClaim ? { killedNoClaim: true } : {}),
        ...(attempted_task_id ? { attempted_task_id } : {}),
      });
    });
  });
}
