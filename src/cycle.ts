// GeneralStaff — cycle module (build step 12)
// Orchestrate: engineer → verification → reviewer → audit log

import { readFile } from "fs/promises";
import { existsSync, realpathSync } from "fs";
import { join, resolve as resolvePath } from "path";
import { $ } from "bun";
import {
  ensureCycleDir,
  writeCycleFile,
  loadProjectState,
  saveProjectState,
  withFleetStateTransaction,
  updateProjectFleetState,
  getRootDir,
  botWorktreePath,
} from "./state";
import { appendProgress } from "./audit";
import { runEngineer, type EngineerResult } from "./engineer";
import { checkDispatchDoors, type DoorLaunch } from "./door_rules";
import { loadTasks, nextBotPickableTask } from "./tasks";
import { runAdvisor, buildAdvisorPlan, normalizeAdvisorConfig } from "./advisor";
import { runJudgmentGate, shouldGateSkipCycle } from "./judgment_gate";
import {
  decideSpecGate,
  parseOverride,
  recordSpecOverride,
  runSpecGate,
  specChecksPath,
} from "./spec_gate";
import { runVerification } from "./verification";
import { runReviewer, runQuorumReview, type ReviewerResult } from "./reviewer";
import { runMissionSwarmPreview } from "./integrations/mission_swarm/hook";
import { isStopFilePresent, isWorkingTreeClean, isBotRunning, matchesHandsOff, matchesHandsOffSymlinkAware } from "./safety";
import { loadProjectsYaml, getProject, ProjectNotFoundError } from "./projects";
import { formatSecretRedactionWarning, redactSecrets } from "./secrets";
import { patchDigestFromBytes } from "./cycle_result_v1";
import { assertNotVerifyOnly } from "./verify_only/guard";
import type {
  ProjectConfig,
  DispatcherConfig,
  CycleResult,
  CycleOutcome,
  SingleCycleOptions,
  DiffStats,
  GreenfieldTask,
} from "./types";

function generateCycleId(): string {
  const ts = new Date()
    .toISOString()
    .replace(/[-:T]/g, "")
    .replace(/\.\d+Z$/, "");
  const rand = Math.random().toString(36).slice(2, 6);
  return `${ts}_${rand}`;
}

async function getGitSha(
  projectPath: string,
  ref: string = "HEAD",
): Promise<string> {
  try {
    const result = await $`git -C ${projectPath} rev-parse ${ref}`.text();
    return result.trim();
  } catch {
    return "unknown";
  }
}

export function validateKnownGitSha(sha: string, label: string): string | null {
  return sha === "unknown" || sha.length === 0
    ? `could not resolve ${label}`
    : null;
}

// Count commits reachable from `branch` but not from `base`.
// Returns 0 if branch missing, base missing, or branch fully merged into base.
export async function countCommitsAhead(
  projectPath: string,
  branch: string,
  base: string,
): Promise<number> {
  try {
    const out = await $`git -C ${projectPath} rev-list --count ${base}..${branch}`
      .quiet()
      .text();
    const n = parseInt(out.trim(), 10);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

// Build the "bot branch has unmerged commits ahead of HEAD" error reason.
// Resolves project.path to an absolute path so the suggested `git -C <path>`
// command works regardless of the user's current working directory.
//
// Retained post-gs-177 for the auto_merge=true conflict path
// (`auto-merge of <branch> into HEAD failed`) and for any future
// strict-abort use case. With gs-177 the auto_merge=false path no
// longer aborts — it accumulates instead, so this helper is unused by
// the dispatcher's normal happy paths but kept exported because tests
// pin its message shape.
export function formatUnmergedBranchError(
  project: ProjectConfig,
  branch: string,
  unmerged: number,
): string {
  const resolvedPath = resolvePath(project.path);
  return (
    `${branch} has ${unmerged} unmerged commit(s) ahead of HEAD; ` +
    `resetting would destroy that work. Merge manually ` +
    `(git -C ${resolvedPath} merge --no-ff ${branch}) or set ` +
    `auto_merge: true in projects.yaml for project ${project.id}.`
  );
}

// gs-177: decide what to do with the bot's branch when it has commits
// the main HEAD doesn't. Pure function so the policy can be tested in
// isolation from the cycle orchestration. See DESIGN.md §v5 for the
// design rationale (option (a) — accumulator).
//
// Three outcomes:
//   "reset"             — branch is clean of unmerged work (or doesn't
//                         exist yet). Safe to fast-reset bot/work to
//                         HEAD before the new cycle.
//   "merge-then-reset"  — auto_merge=true and there's unmerged work.
//                         Merge bot/work into HEAD first, then reset
//                         (which is then a no-op anyway).
//   "accumulate"        — auto_merge=false and there's unmerged work.
//                         Skip the reset; let bot/work accumulate
//                         verified-cycle commits across the session.
//                         Master is untouched until human merge.
export type BotBranchHandling =
  | { kind: "reset" }
  | { kind: "merge-then-reset"; unmerged: number }
  | { kind: "accumulate"; unmerged: number };

export function decideBotBranchHandling(
  project: ProjectConfig,
  branchExists: boolean,
  unmerged: number,
): BotBranchHandling {
  if (!branchExists) return { kind: "reset" };
  if (unmerged <= 0) return { kind: "reset" };
  if (project.auto_merge) return { kind: "merge-then-reset", unmerged };
  return { kind: "accumulate", unmerged };
}

async function autoCommitState(
  project: ProjectConfig,
  cycleId: string,
  outcome: CycleOutcome,
): Promise<void> {
  try {
    // v0.18.1: commits state/ only, and only when the root is its own repo.
    const { commitRootState } = await import("./state_commit");
    await commitRootState(getRootDir(), "state: cycle " + cycleId.slice(0, 12) + " — " + outcome);
  } catch {
    // Non-fatal — state commit is convenience, not critical
    console.log("Warning: could not auto-commit state artifacts");
  }
}

async function cleanupWorktree(project: ProjectConfig): Promise<void> {
  const wt = botWorktreePath(project);
  if (existsSync(wt)) {
    try {
      await $`git -C ${project.path} worktree remove ${wt} --force`.quiet();
    } catch {
      // git worktree remove may fail if already pruned
    }
    // Belt-and-suspenders: rm the directory if git left it behind
    // (happens when worktree was already detached but dir remains)
    if (existsSync(wt)) {
      const { rmSync } = require("fs");
      try { rmSync(wt, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  }
}

/**
 * Persist fleet counters, reset project runtime state, remove the bot
 * worktree and auto-commit state artifacts — each step attempted
 * independently, so a fleet persistence failure can no longer leave
 * `current_cycle_id` set or the worktree behind. The first failure is
 * rethrown after every step ran; later failures are logged and attached
 * to it as `suppressed`. Never turns a failed persist into success.
 */
export async function finalizeCycleStateAndCleanup(
  project: ProjectConfig,
  config: DispatcherConfig,
  cycleId: string,
  result: {
    final_outcome: CycleOutcome;
    started_at: string;
    ended_at: string;
  },
): Promise<void> {
  const durationMinutes =
    (new Date(result.ended_at).getTime() -
      new Date(result.started_at).getTime()) /
    60_000;

  const failures: Array<{ step: string; error: unknown }> = [];
  const attempt = async (step: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (error) {
      failures.push({ step, error });
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `[generalstaff] cycle ${cycleId} finalizer: ${step} failed for ${project.id}: ${message}`,
      );
    }
  };

  await attempt("fleet state persistence", () =>
    withFleetStateTransaction((fleet) => {
      updateProjectFleetState(
        fleet,
        project.id,
        result.final_outcome,
        durationMinutes,
      );
    }, config),
  );

  await attempt("project state reset", async () => {
    const projState = await loadProjectState(project.id, config);
    projState.current_cycle_id = null;
    projState.last_cycle_id = cycleId;
    projState.last_cycle_outcome = result.final_outcome;
    projState.last_cycle_at = result.ended_at;
    projState.cycles_this_session += 1;
    await saveProjectState(projState, config);
  });

  await attempt("worktree cleanup", () => cleanupWorktree(project));
  await attempt("state auto-commit", () =>
    autoCommitState(project, cycleId, result.final_outcome),
  );

  if (failures.length > 0) {
    const [first, ...rest] = failures;
    if (first!.error instanceof Error && rest.length > 0) {
      (first!.error as Error & { suppressed?: unknown[] }).suppressed = rest.map(
        (f) => f.error,
      );
    }
    throw first!.error;
  }
}

// Pre-cycle cleanup. If the prior cycle was killed (engineer timeout,
// STOP file mid-run, manual taskkill, host crash), cleanupWorktree may
// not have fired — leaving .bot-worktree behind. The next `git worktree
// add` then fails. This runs defensively before engineer spawn, removes
// any stale worktree, and surfaces a warning (but does not crash) when
// removal fails — e.g. another process holds an open handle on Windows.
export async function preflightCleanupWorktree(
  project: ProjectConfig,
  rmFn?: (path: string) => void,
): Promise<{ wasStale: boolean; removed: boolean; warning?: string }> {
  const wt = botWorktreePath(project);
  if (!existsSync(wt)) {
    return { wasStale: false, removed: false };
  }
  try {
    await $`git -C ${project.path} worktree remove ${wt} --force`.quiet();
  } catch {
    // not tracked or already pruned — fall through to fs rm
  }
  if (!existsSync(wt)) {
    return { wasStale: true, removed: true };
  }
  const rm = rmFn ?? ((p: string) => {
    const { rmSync } = require("fs");
    rmSync(p, { recursive: true, force: true });
  });
  try {
    rm(wt);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      wasStale: true,
      removed: false,
      warning: `stale ${wt} could not be removed (likely locked by another process): ${msg}`,
    };
  }
  return { wasStale: true, removed: !existsSync(wt) };
}

export type VerifiedMergeResult =
  | { ok: true; mode: "descendant" | "state_only" | "verified" }
  | {
      ok: false;
      kind: "conflict" | "verification_failed" | "head_moved" | "error";
      reason: string;
    };

// Land only the branch's already-verified tree or a checked combined tree.
// GeneralStaff's own state commits are exempt; another project's state/
// directory may contain application code and must go through verification.
// checkId belongs to this merge check, never to the originating cycle.
//
// Every path builds the merge commit in the disposable .bot-worktree and
// lands it with `merge --ff-only`, so a commit that reaches HEAD after the
// ancestry check makes the land refuse instead of merging an untested tree,
// and a conflict never leaves the main checkout mid-merge.
export async function mergeVerified(
  project: ProjectConfig,
  branch: string,
  msg: string,
  checkId: string,
  config?: DispatcherConfig,
  dryRun: boolean = false,
): Promise<VerifiedMergeResult> {
  const wt = botWorktreePath(project);
  try {
    const cleanup = await preflightCleanupWorktree(project);
    if (cleanup.wasStale && !cleanup.removed) {
      return { ok: false, kind: "error", reason: cleanup.warning ?? `could not remove stale ${wt}` };
    }
    const inProgress = await $`git -C ${project.path} rev-parse -q --verify MERGE_HEAD`.quiet().nothrow();
    if (inProgress.exitCode === 0) {
      return { ok: false, kind: "error", reason: `a merge is already in progress in ${project.path}` };
    }
    const headBefore = (await $`git -C ${project.path} rev-parse HEAD`.quiet().text()).trim();
    const resolveSource = async () => (await $`git -C ${project.path} rev-parse --verify --end-of-options ${branch + "^{commit}"}`.quiet().text()).trim();
    const source = await resolveSource();
    const descendant = await $`git -C ${project.path} merge-base --is-ancestor ${headBefore} ${source}`.quiet().nothrow();
    if (descendant.exitCode > 1) {
      return { ok: false, kind: "error", reason: descendant.stderr.toString().trim() || "could not check merge ancestry" };
    }
    let mode: "descendant" | "state_only" | "verified" =
      descendant.exitCode === 0 ? "descendant" : "verified";
    if (mode === "verified" && realpathSync(project.path) === realpathSync(getRootDir())) {
      const base = (await $`git -C ${project.path} merge-base ${headBefore} ${source}`.quiet().text()).trim();
      // Preserve unusual filenames and both endpoints of renames, so moving
      // application code into state/ cannot hide a non-state deletion.
      const paths = (await $`git -C ${project.path} diff --no-renames --name-only -z ${base} ${headBefore}`.quiet().text())
        .split("\0").filter(Boolean);
      if (paths.every((path) => path.startsWith("state/"))) mode = "state_only";
    }

    try {
      await $`git -C ${project.path} worktree add --detach ${wt} ${headBefore}`.quiet();
      const merge = await $`git -C ${wt} merge --no-ff ${source} -m ${msg}`.quiet().nothrow();
      if (merge.exitCode !== 0) {
        return { ok: false, kind: "conflict", reason: merge.stderr.toString().trim() || merge.stdout.toString().trim() };
      }
      const sha = (await $`git -C ${wt} rev-parse HEAD`.quiet().text()).trim();
      if (mode === "verified") {
        const verification = await runVerification(project, checkId, config, dryRun, wt);
        if (verification.outcome === "failed") {
          return { ok: false, kind: "verification_failed", reason: `merged tree failed verification; log: ${verification.logPath}` };
        }
      }
      if (await resolveSource() !== source ||
          (await $`git -C ${wt} rev-parse HEAD`.quiet().text()).trim() !== sha) {
        return { ok: false, kind: "head_moved", reason: "The source or merge commit changed during verification. Check the new commit and retry." };
      }
      const landed = await $`git -C ${project.path} merge --ff-only ${sha}`.quiet().nothrow();
      if (landed.exitCode !== 0) {
        const headNow = (await $`git -C ${project.path} rev-parse HEAD`.quiet().text()).trim();
        const detail = landed.stderr.toString().trim();
        return headNow !== headBefore
          ? { ok: false, kind: "head_moved", reason: `HEAD moved during the merge check; nothing landed (${detail})` }
          : { ok: false, kind: "error", reason: `could not fast-forward HEAD to the merge: ${detail}` };
      }
      return { ok: true, mode };
    } finally {
      await cleanupWorktree(project);
    }
  } catch (err) {
    return { ok: false, kind: "error", reason: err instanceof Error ? err.message : String(err) };
  }
}

export function validateExpectedWorktree(
  expectedBranch: string,
  expectedSha: string,
  actualBranch: string,
  actualSha: string,
  hasGitMarker: boolean,
): string | null {
  if (!hasGitMarker) return "worktree has no .git marker";
  if (actualBranch !== expectedBranch) {
    return `worktree is on ${actualBranch || "(detached)"}, expected ${expectedBranch}`;
  }
  if (actualSha !== expectedSha) {
    return `worktree HEAD ${actualSha || "(unknown)"} does not match expected ${expectedSha}`;
  }
  return null;
}

/**
 * Dispatcher-owned confinement preflight. The legacy engineer launchers may
 * recreate this same worktree, but dispatch does not begin until Git has
 * proved that the expected branch can be checked out at the expected SHA.
 */
export async function prepareExpectedWorktree(
  project: ProjectConfig,
  branch: string,
  expectedSha: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const wt = botWorktreePath(project);
  try {
    await $`git -C ${project.path} worktree prune`.quiet().nothrow();
    await $`git -C ${project.path} worktree add ${wt} ${branch}`.quiet();
    const [actualBranch, actualSha] = await Promise.all([
      $`git -C ${wt} symbolic-ref --short HEAD`.quiet().text().then((s) => s.trim()),
      $`git -C ${wt} rev-parse HEAD`.quiet().text().then((s) => s.trim()),
    ]);
    const reason = validateExpectedWorktree(
      branch,
      expectedSha,
      actualBranch,
      actualSha,
      existsSync(join(wt, ".git")),
    );
    return reason ? { ok: false, reason } : { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

async function getGitDiff(
  projectPath: string,
  startSha: string,
  endSha: string,
): Promise<string> {
  if (startSha === endSha) return "";
  return $`git -C ${projectPath} diff ${startSha} ${endSha}`.text();
}

async function getGitDiffStat(
  projectPath: string,
  startSha: string,
  endSha: string,
): Promise<string> {
  if (startSha === "unknown" || endSha === "unknown") return "";
  if (startSha === endSha) return "(no changes)";
  try {
    const result =
      await $`git -C ${projectPath} diff --stat ${startSha} ${endSha}`.text();
    return result.trim();
  } catch {
    return "";
  }
}

export interface GitNameStatusEntry {
  status: string;
  oldPath?: string;
  newPath: string;
}

/**
 * Parse `git diff --name-status -z`. With `-z`, Git emits raw path bytes
 * separated by NULs, so quoted names, backslashes, tabs, newlines, and
 * non-ASCII paths do not need ad-hoc unquoting. Rename/copy records carry
 * two path fields.
 */
export function parseGitNameStatusZ(output: string): GitNameStatusEntry[] {
  if (!output) return [];
  const fields = output.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const entries: GitNameStatusEntry[] = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    if (!status) continue;
    if (/^[RC]\d*$/.test(status)) {
      const oldPath = fields[i++];
      const newPath = fields[i++];
      if (oldPath === undefined || newPath === undefined) {
        throw new Error(`malformed git --name-status -z record for ${status}`);
      }
      entries.push({ status, oldPath, newPath });
      continue;
    }
    const newPath = fields[i++];
    if (newPath === undefined) {
      throw new Error(`malformed git --name-status -z record for ${status}`);
    }
    entries.push({ status, newPath });
  }
  return entries;
}

export function extractChangedFiles(nameStatusZ: string): string[] {
  const files: string[] = [];
  for (const entry of parseGitNameStatusZ(nameStatusZ)) {
    if (entry.oldPath !== undefined) files.push(entry.oldPath);
    files.push(entry.newPath);
  }
  return [...new Set(files)];
}

async function getGitNameStatusZ(
  projectPath: string,
  startSha: string,
  endSha: string,
): Promise<string> {
  if (startSha === endSha) return "";
  return $`git -C ${projectPath} diff --name-status -z ${startSha} ${endSha}`.text();
}

// gs-133: cross-reference reviewer-reported hands_off_violations against
// the actual diff. Returns which violations are real (a file in the diff
// matches the violation string as a glob, using matchesHandsOff for
// parity with the cycle's own hands-off gate) and which are hallucinated.
export function crossCheckReviewerHandsOff(
  reviewerViolations: string[],
  changedFiles: string[],
): { real: string[]; dropped: string[] } {
  const real: string[] = [];
  const dropped: string[] = [];
  for (const v of reviewerViolations) {
    const hasMatch = changedFiles.some(
      (f) => matchesHandsOff(f, [v]) !== null,
    );
    if (hasMatch) real.push(v);
    else dropped.push(v);
  }
  return { real, dropped };
}

// gs-133: mutates the reviewer result in place — drops hallucinated
// hands_off_violations and, when the reviewer's only failure reason was
// those hallucinations, flips the verdict from verification_failed to
// verified. Returns the dropped list + whether the verdict was flipped so
// the caller can emit a reviewer_hallucination progress event.
export function applyReviewerSanityCheck(
  reviewerResult: ReviewerResult,
  changedFiles: string[],
): { dropped: string[]; flipped: boolean } {
  const resp = reviewerResult.response;
  if (!resp || resp.hands_off_violations.length === 0) {
    return { dropped: [], flipped: false };
  }
  const { real, dropped } = crossCheckReviewerHandsOff(
    resp.hands_off_violations,
    changedFiles,
  );
  if (dropped.length === 0) {
    return { dropped: [], flipped: false };
  }
  resp.hands_off_violations = real;
  let flipped = false;
  if (
    reviewerResult.verdict === "verification_failed" &&
    real.length === 0 &&
    resp.scope_drift_files.length === 0 &&
    resp.silent_failures.length === 0
  ) {
    reviewerResult.verdict = "verified";
    resp.verdict = "verified";
    resp.reason =
      `verdict flipped: all reported hands_off_violations were hallucinated ` +
      `(${dropped.join(", ")})`;
    flipped = true;
  }
  return { dropped, flipped };
}

// gs-280: JSON syntax gate. Reads every `.json` file in `changedFiles`
// from `cwd` and attempts `JSON.parse`; returns the list of files that
// failed to parse, with the error message truncated. Empty list =
// gate passes. Motivation: bot engineers' line-oriented edits to
// state/<project>/tasks.json have on multiple occasions (2026-04-20)
// dropped the closing `},` between sibling task objects. Verification
// (pytest/ruff/etc.) doesn't parse tasks.json; reviewer eyeballs the
// diff text but not JSON structure. Without this gate, malformed JSON
// lands on bot/work and subsequent cycles' `loadTasks` peek throws —
// the silent try/catch in runCycle then sets nextTask=undefined and
// gs-279's creative-cycle branch routing stops firing.
//
// The gate is exported + async-pure so tests can exercise it against
// tmpdir fixtures without standing up a full cycle.
export async function detectMalformedJsonFiles(
  cwd: string,
  changedFiles: string[],
): Promise<Array<{ file: string; error: string }>> {
  const jsonFiles = changedFiles.filter((f) => f.endsWith(".json"));
  const malformed: Array<{ file: string; error: string }> = [];
  for (const file of jsonFiles) {
    const absPath = join(cwd, file);
    try {
      const content = await readFile(absPath, "utf8");
      JSON.parse(content);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      malformed.push({ file, error: msg.slice(0, 500) });
    }
  }
  return malformed;
}

// gs-318: anti-state-wipe guard. State-tracking files (tasks.json,
// MISSION.md, PROGRESS.jsonl, STATE.json under state/<id>/, plus
// state/_fleet/PROGRESS.jsonl) are intended to be append-only or
// stable. Deletion of these files indicates corrupt cycle state —
// the cycle is committing a bulk file removal that almost certainly
// came from operating on a stale base or a clean-tree preflight that
// over-cleaned. Block the commit before the reviewer step.
//
// Motivation: 2026-04-24 incident. Home-PC's morning chained
// dispatcher session ran a "verified" cycle that deleted 21 state
// files (-6743 lines net) — every public-state project's tasks.json
// + MISSION.md + PROGRESS.jsonl + STATE.json plus _fleet/
// PROGRESS.jsonl. Reviewer marked it verified_weak; only the
// divergence with work-PC's parallel push surfaced the wipe later.
//
// Pure parsing — no filesystem reads. Returns the deleted-state-file
// paths for surfacing in the failure reason. Empty list = gate
// passes.
export function detectStateFileDeletions(nameStatusZ: string): string[] {
  if (!nameStatusZ) return [];
  const STATE_FILE = /^state\/[^/]+\/(tasks\.json|MISSION\.md|PROGRESS\.jsonl|STATE\.json)$/;
  const FLEET_FILE = /^state\/_fleet\/PROGRESS\.jsonl$/;
  const isStateFile = (path: string): boolean =>
    STATE_FILE.test(path) || FLEET_FILE.test(path);

  const deletions: string[] = [];
  for (const entry of parseGitNameStatusZ(nameStatusZ)) {
    if (entry.status === "D" && isStateFile(entry.newPath)) {
      deletions.push(entry.newPath);
    } else if (entry.status.startsWith("R") && entry.oldPath && isStateFile(entry.oldPath)) {
      // A rename removes the source path just as surely as a deletion.
      deletions.push(entry.oldPath);
    }
  }
  return [...new Set(deletions)];
}

export function diffSummaryStats(diff: string): DiffStats {
  if (!diff) {
    return { files_changed: 0, insertions: 0, deletions: 0 };
  }
  let insertions = 0;
  let deletions = 0;
  const files = new Set<string>();
  for (const line of diff.split("\n")) {
    const fileMatch = line.match(/^diff --git a\/.+ b\/(.+)$/);
    if (fileMatch) {
      files.add(fileMatch[1]);
      continue;
    }
    // Skip file headers; count only hunk body lines.
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) insertions++;
    else if (line.startsWith("-")) deletions++;
  }
  return {
    files_changed: files.size,
    insertions,
    deletions,
  };
}

// gs-332: the `task done` CLI resolves tasks.json via getRootDir()=process.cwd()
// and engineers run it with cwd=the worktree, so a completed task's status flip
// lands in the worktree's tasks.json — which isn't necessarily committed to
// bot/work (state/ may be hands_off, or the path is a junction to a file
// outside the repo). So the committed-diff signal alone can miss a genuinely
// completed task and roll the cycle back as false "scope drift". This helper
// checks the candidate tasks.json copies (worktree first, then project-local,
// then GS-root) for the attempted task being now done. Pure file IO so it's
// unit-testable without git. Returns a human-readable "marked done" line, or null.
export async function findDoneTaskAcrossLayouts(
  candidatePaths: string[],
  taskId: string,
): Promise<string | null> {
  for (const lp of candidatePaths) {
    if (!existsSync(lp)) continue;
    try {
      const tasks = JSON.parse(await readFile(lp, "utf8")) as Array<{
        id?: string;
        title?: string;
        status?: string;
      }>;
      const t = Array.isArray(tasks)
        ? tasks.find((x) => x.id === taskId)
        : undefined;
      if (t && t.status === "done") {
        return `${t.id}: ${(t.title ?? "").slice(0, 120)} (status -> done)`.trim();
      }
    } catch {
      // ignore unreadable/malformed tasks.json — try the next candidate
    }
  }
  return null;
}

async function detectMarkedDoneTasks(
  project: ProjectConfig,
  startSha: string,
  endSha: string,
  attemptedTaskId?: string,
): Promise<string> {
  if (startSha === endSha) return "(No changes detected)";

  if (project.work_detection === "catalogdna_bot_tasks") {
    // Check for newly checked items in bot_tasks.md
    try {
      const diff =
        await $`git -C ${project.path} diff ${startSha} ${endSha} -- bot_tasks.md`.text();
      if (!diff.trim()) return "(bot_tasks.md not modified)";

      // Extract lines that went from [ ] to [x]
      const addedChecked = diff
        .split("\n")
        .filter((l) => l.startsWith("+") && /^\+- \[x\]/.test(l))
        .map((l) => l.slice(1).trim());

      if (addedChecked.length === 0) return "(No tasks newly marked done)";
      return addedChecked.join("\n");
    } catch {
      return "(Could not read bot_tasks.md diff)";
    }
  }

  if (project.work_detection === "tasks_json") {
    // Primary: status changes to "done" committed in the bot/work diff.
    try {
      const diff =
        await $`git -C ${project.path} diff ${startSha} ${endSha} -- state/${project.id}/tasks.json`.text();
      if (diff.trim()) {
        const doneLines = diff
          .split("\n")
          .filter((l) => l.startsWith("+") && /"status":\s*"done"/.test(l));
        if (doneLines.length > 0) {
          const addedLines = diff
            .split("\n")
            .filter((l) => l.startsWith("+") && !l.startsWith("+++"));
          return addedLines.map((l) => l.slice(1).trim()).join("\n");
        }
      }
    } catch {
      // fall through to live-state fallback
    }

    // gs-332 fallback: the `task done` CLI resolves tasks.json via
    // getRootDir()=process.cwd(); engineers run it with cwd=the worktree, so
    // the status flip lands in the worktree's tasks.json (uncommitted when
    // state/ is hands_off). Check the worktree copy first (still present at
    // detect time), then project-local and GS-root.
    if (attemptedTaskId) {
      const found = await findDoneTaskAcrossLayouts(
        [
          join(project.path, ".bot-worktree", "state", project.id, "tasks.json"),
          join(project.path, "state", project.id, "tasks.json"),
          join(getRootDir(), "state", project.id, "tasks.json"),
        ],
        attemptedTaskId,
      );
      if (found) return found;
    }
    return "(No tasks newly marked done)";
  }

  if (project.work_detection === "git_issues") {
    // git_issues mode tracks pending work as commits ahead of origin/master.
    // There is no per-cycle "task done" signal — work is removed when commits
    // are merged upstream.
    return "(git_issues mode: no per-cycle task tracking)";
  }

  if (project.work_detection === "git_unmerged") {
    // git_unmerged mode tracks pending work as bot-branch commits ahead of
    // local master. No per-cycle "task done" signal — work is removed when
    // the branch is merged into master.
    return "(git_unmerged mode: no per-cycle task tracking)";
  }

  return "(Unknown work_detection mode)";
}

async function findSessionNote(
  project: ProjectConfig,
  startSha: string,
  endSha: string,
): Promise<string> {
  if (startSha === endSha) return "";

  // Check for new files in docs/Sessions/ for catalogdna
  try {
    const diff =
      await $`git -C ${project.path} diff --name-only ${startSha} ${endSha} -- docs/Sessions/`.text();
    const newFiles = diff.trim().split("\n").filter(Boolean);
    if (newFiles.length === 0) return "";

    // Read the most recent session note
    const latest = newFiles[newFiles.length - 1];
    const content = await readFile(join(project.path, latest), "utf8");
    // Truncate to avoid blowing up the reviewer prompt
    return content.length > 5000
      ? content.slice(0, 5000) + "\n\n[... truncated]"
      : content;
  } catch {
    return "";
  }
}

/**
 * gs-281: peek at the next bot-pickable task for a project, returning
 * `undefined` when there isn't one (or when tasks.json can't be parsed).
 *
 * `loadTasks` returns `[]` silently when `state/<id>/tasks.json` doesn't
 * exist (the common non-greenfield case). So anything thrown from
 * `loadTasks` here means the file exists but failed to parse or validate
 * — in that case we log a `task_peek_failed` progress event with the
 * error message, so operators have a grep-able signal, and fall through
 * to `undefined` so the cycle proceeds on the legacy non-creative path.
 *
 * Exported for unit testing the two branches (missing vs. malformed).
 */
export async function peekNextBotPickableTask(
  project: ProjectConfig,
  cycleId: string,
  sessionExcludedTaskIds?: ReadonlySet<string>,
): Promise<GreenfieldTask | undefined> {
  try {
    const tasks = await loadTasks(project.id);
    return nextBotPickableTask(tasks, project.hands_off, {
      creativeWorkAllowed: project.creative_work_allowed,
    }, sessionExcludedTaskIds);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await appendProgress(project.id, "task_peek_failed", {
      error: message,
    }, cycleId);
    return undefined;
  }
}

export async function executeCycle(
  project: ProjectConfig,
  config: DispatcherConfig,
  dryRun: boolean = false,
  reviewerProviderOverride?: string,
  sessionExcludedTaskIds?: ReadonlySet<string>,
): Promise<CycleResult> {
  assertNotVerifyOnly("a full cycle");
  const cycleId = generateCycleId();
  const startedAt = new Date().toISOString();
  console.log(`\n=== Cycle ${cycleId} on ${project.id} ===`);

  ensureCycleDir(project.id, cycleId, config);

  // Mutable builder. Populated as the cycle progresses; finalized once at the
  // bottom via a single assembly block. Defaults match the "skip" shape so
  // pre-engineer short-circuits only need to set `reason` + break out.
  const result: CycleResult = {
    cycle_id: cycleId,
    project_id: project.id,
    started_at: startedAt,
    ended_at: "",
    cycle_start_sha: "skipped",
    cycle_end_sha: "skipped",
    engineer_exit_code: null,
    verification_outcome: "failed",
    reviewer_verdict: "verification_failed",
    final_outcome: "cycle_skipped",
    reason: "",
  };

  // Which terminal block to run:
  //   "skip" — emit cycle_skipped, no state updates, no cleanup
  //   "full" — emit cycle_end, update fleet/project state, cleanup, auto-commit
  let terminus: "skip" | "full" = "skip";
  let handsOffViolations: Array<{ file: string; pattern: string }> | undefined;

  // gs-279: creative-work cycle state. Set after the nextTask peek below.
  // `branch` is the *effective* branch the cycle operates on — for creative
  // cycles it's overridden to project.creative_work_branch (see guardrail 2
  // of docs/internal/RULE-RELAXATION-2026-04-20.md). `voiceReferencePaths`
  // is the resolved per-cycle list (task override ∪ project default) passed
  // down to the engineer so it can read those files before drafting.
  let isCreative = false;
  let branch = project.branch;
  let voiceReferencePaths: string[] = [];
  let nextTask: GreenfieldTask | undefined;
  let doorLaunch: DoorLaunch | undefined;
  let engineerResult: EngineerResult | undefined;
  let mainHeadStartSha = "unknown";
  /** Digest of diff.patch bytes as written; frozen onto cycle_end (closes G2). */
  let writtenPatchDigest: string | null = null;

  assemble: {
    if (config.door_rules?.length) {
      nextTask = await peekNextBotPickableTask(project, cycleId, sessionExcludedTaskIds);
      const { resolveDoorLaunch } = await import("./engineer");
      doorLaunch = resolveDoorLaunch(project, nextTask);
      let refusal: string | undefined;
      try {
        refusal = await checkDispatchDoors(
          config.door_rules, join(getRootDir(), config.state_dir, "door-checks.jsonl"),
          project, nextTask, doorLaunch, cycleId,
        );
      } catch (error) {
        refusal = `Could not log the door check. ${(error as Error).message}`;
      }
      if (refusal) {
        result.reason = `REFUSED: ${refusal}`;
        console.error(result.reason);
        break assemble;
      }
    }

    // 1. Pre-flight skip paths
    if (await isStopFilePresent()) {
      console.log("STOP file detected — aborting cycle.");
      result.reason = "STOP file present";
      break assemble;
    }

    const concurrency = isBotRunning(project);
    if (concurrency.running) {
      console.log(`Bot already running on ${project.id}: ${concurrency.reason}`);
      result.reason = concurrency.reason!;
      break assemble;
    }

    const treeCheck = await isWorkingTreeClean(project.path);
    if (!treeCheck.clean) {
      console.log(`Working tree not clean: ${treeCheck.reason}`);
      result.reason = treeCheck.reason!;
      break assemble;
    }

    const preflight = await preflightCleanupWorktree(project);
    if (preflight.wasStale) {
      if (preflight.removed) {
        console.log("Removed stale .bot-worktree from a prior cycle.");
        await appendProgress(project.id, "worktree_preflight", {
          status: "removed",
        }, cycleId);
      } else {
        console.error(`Warning: ${preflight.warning}`);
        await appendProgress(project.id, "worktree_preflight", {
          status: "warning",
          warning: preflight.warning,
        }, cycleId);
      }
    }

    // 1a. Peek at the next bot-pickable task BEFORE branch handling. For
    //     creative-tagged tasks on opted-in projects, we override the
    //     effective branch to project.creative_work_branch (guardrail 2
    //     of docs/internal/RULE-RELAXATION-2026-04-20.md — keeps drafts
    //     off bot/work so correctness and creative cycles don't
    //     contaminate each other's SHAs). The same peek also resolves
    //     task-level engineer_provider overrides downstream (gs-275).
    //     Non-greenfield projects (catalogdna_bot_tasks etc.) fall
    //     through silently (loadTasks returns [] when the file is
    //     missing); malformed tasks.json logs a task_peek_failed event
    //     (gs-281) so operators have a grep-able signal.
    if (!doorLaunch) {
      nextTask = await peekNextBotPickableTask(project, cycleId, sessionExcludedTaskIds);
    }

    // 1b. Creative-work detection. Requires BOTH task-level `creative: true`
    //     AND project-level `creative_work_allowed: true` — if only one is
    //     set, the task picker already skipped the task (see tasks.ts
    //     `creative_work_not_allowed_for_project`) so `nextTask` is a
    //     different (non-creative) task and this branch is false.
    if (nextTask?.creative === true && project.creative_work_allowed === true) {
      isCreative = true;
      branch = project.creative_work_branch ?? "bot/creative-drafts";
      voiceReferencePaths =
        nextTask.voice_reference_override ??
        project.voice_reference_paths ??
        [];
      const draftsDirDisplay =
        project.creative_work_drafts_dir ?? "drafts/";
      console.log(
        `\n[WARN] Starting CREATIVE_WORK cycle for ${project.id}:${nextTask.id}.\n` +
        `       Creative work bypasses Hard Rule #1 via project opt-in.\n` +
        `       Bot will draft; human review is MANDATORY before publication.\n` +
        `       Branch: ${branch} — drafts in ${draftsDirDisplay}.\n` +
        `       See docs/internal/RULE-RELAXATION-2026-04-20.md.`,
      );
    }

    // 2. Decide what to do with the bot's branch (gs-177 / DESIGN.md §v5).
    //    Three handling modes:
    //      - "reset"            : branch clean of unmerged or doesn't exist
    //      - "merge-then-reset" : auto_merge=true, fold unmerged into HEAD
    //      - "accumulate"       : auto_merge=false, leave bot/work alone
    //                             (gs-177's new path — eliminates the
    //                              one-cycle-per-session ceiling)
    const branchSha = await getGitSha(project.path, branch);
    const initialBranchExists = branchSha !== "unknown";
    const unmerged = initialBranchExists
      ? await countCommitsAhead(project.path, branch, "HEAD")
      : 0;
    const handling = decideBotBranchHandling(
      project,
      initialBranchExists,
      unmerged,
    );

    let skipReset = false;
    if (handling.kind === "merge-then-reset") {
      // Opt-in: fast-forward-or-merge bot's prior verified work into HEAD
      // before resetting. Use --no-ff so the merge is always legible in
      // the history even when a fast-forward would work.
      console.log(
        `Auto-merging ${handling.unmerged} commit(s) from ${branch} into HEAD...`,
      );
      const msg = `Merge branch '${branch}' (auto, ${handling.unmerged} cycle-commit(s))`;
      const merge = await mergeVerified(project, branch, msg, `${cycleId}-merge`, config, dryRun);
      if (!merge.ok) {
        result.reason =
          `auto-merge of ${branch} into HEAD failed (${merge.kind}) — ${merge.reason}; manual intervention required`;
        if (merge.kind === "verification_failed" || merge.kind === "head_moved") {
          result.blocked_for_session = true;
          result.reason += "; project blocked for the rest of this session";
        }
        console.log(`\nERROR: ${result.reason}\n`);
        break assemble;
      }
      console.log(`Merged ${branch} into HEAD.`);
    } else if (handling.kind === "accumulate") {
      // gs-177 / DESIGN.md §v5(a): auto_merge=false with unmerged work.
      // Leave bot/work where it is — the new cycle's worktree will start
      // from the accumulated head, and Cycle N+1 sees Cycle N's
      // tasks.json updates naturally. Master is unchanged; the user
      // reviews bot/work in batch when they're ready.
      console.log(
        `Branch ${branch} has ${handling.unmerged} unmerged commit(s); ` +
          `accumulating (auto_merge=false). Master is untouched — ` +
          `human review then \`git merge --no-ff ${branch}\` when ready.`,
      );
      skipReset = true;
    }

    if (!skipReset) {
      // Either branch was clean of unmerged work, didn't exist, or we just
      // merged it in above (in which case bot/work and HEAD are now equal
      // and the reset is a no-op).
      try {
        await $`git -C ${project.path} branch -f ${branch} HEAD`.quiet();
        console.log(`Branch ${branch} reset to HEAD`);
      } catch {
        // Branch may not exist yet or may be checked out — log and continue
        console.log(`Warning: could not reset ${branch} to HEAD, continuing with current position`);
      }
    }

    // 3. Capture start SHA on the bot's branch
    const branchExists =
      (await getGitSha(project.path, branch)) !== "unknown";
    const cycleStartSha = branchExists
      ? await getGitSha(project.path, branch)
      : await getGitSha(project.path); // fallback to HEAD if branch doesn't exist yet
    result.cycle_start_sha = cycleStartSha;
    await appendProgress(project.id, "cycle_start", {
      start_sha: cycleStartSha,
      branch,
      ...(isCreative
        ? { creative: true, task_id: nextTask?.id }
        : {}),
    }, cycleId);
    console.log(`Start SHA (${branch}): ${cycleStartSha.slice(0, 8)}`);
    const startShaError = validateKnownGitSha(cycleStartSha, `start SHA for ${branch}`);
    if (startShaError) {
      result.final_outcome = "verification_failed";
      result.reason =
        `safety preflight failed: ${startShaError}; ` +
        "project blocked for the rest of this session";
      result.blocked_for_session = true;
      result.diff_stats = { files_changed: 0, insertions: 0, deletions: 0 };
      terminus = "full";
      break assemble;
    }

    // 3a. Pre-cycle advisor (gs-327, 2026-05-14)
    //
    // Optional pre-cycle audit via external advisor (Hammerstein CLI by
    // default). Zero overhead when project.advisor is unset / disabled.
    // Verdict is always logged to PROGRESS.jsonl as `advisor_verdict`;
    // with `gate: true`, a `block` verdict skips the cycle (cycle_skipped,
    // reason `advisor_gated`). Hammerstein-audit-reviewed: history capped
    // at 3 cycles, fixed verdict schema, latency-bounded by
    // timeout_seconds. Implementation in src/advisor.ts. Docs: docs/
    // ADVISOR.md.
    const advisorCfg = normalizeAdvisorConfig(project.advisor);
    if (advisorCfg && nextTask) {
      // gs-327: dynamic-import getRecentCycles so test helpers that mock
      // ./src/state don't have to enumerate every export the cycle imports
      // (they vastly outnumber the cycle's needs). The dynamic resolution
      // runs only when advisor is enabled, which the existing test surface
      // never does. Defensive fall-through to empty history on any error.
      let recentCycles: Awaited<ReturnType<typeof import("./state").getRecentCycles>> = [];
      try {
        const stateMod = await import("./state");
        if (typeof stateMod.getRecentCycles === "function") {
          recentCycles = await stateMod.getRecentCycles(
            project.id,
            advisorCfg.history_cycles ?? 3,
            config,
          );
        }
      } catch {
        recentCycles = [];
      }
      const plan = buildAdvisorPlan(project, {
        taskTitle: nextTask.title || nextTask.id,
        // GreenfieldTask doesn't carry a description body in v1; pass
        // an empty body so the advisor works from title + hands_off +
        // recent-cycle history. Future: extend GreenfieldTask with an
        // optional `description` field if richer task semantics are
        // queued upstream.
        taskBody: "",
        handsOff: project.hands_off,
        recentCycles: recentCycles.map((c) => ({
          cycle_id: c.cycle_id,
          cycle_ts: c.timestamp,
          outcome: c.outcome,
          summary: c.reason ?? undefined,
        })),
      });
      const verdict = await runAdvisor(plan, advisorCfg);
      const verdictLogPayload = {
        task_id: nextTask.id,
        verdict: verdict.verdict,
        reason: verdict.reason,
        provider: verdict.provider,
        duration_sec: verdict.duration_sec,
        // raw_output truncated to keep PROGRESS.jsonl line-bounded
        raw_output: verdict.raw_output?.slice(0, 4000),
      };
      await appendProgress(
        project.id,
        "advisor_verdict",
        verdictLogPayload,
        cycleId,
      );
      console.log(
        `Advisor (${verdict.provider}) → ${verdict.verdict} ` +
          `(${verdict.duration_sec.toFixed(1)}s): ${verdict.reason.slice(0, 120)}`,
      );
      if (advisorCfg.gate && verdict.verdict === "block") {
        result.reason = `advisor_gated: ${verdict.reason.slice(0, 200)}`;
        break assemble;
      }
    }

    // 3b. Pre-cycle judgment gate (gs-330, 2026-06-16, v0.7.0)
    //
    // Lightweight, self-contained slop screen: the canonical Hammerstein
    // system-prompt judges whether the picked task is load-bearing toward the
    // project goal or stupid-industrious slop. Off by default (zero overhead).
    // "flag" logs the verdict and proceeds (advisory); "skip" skips the cycle
    // on REJECT (cycle_skipped, reason `judged_stupid_industrious`). Graceful
    // no-op (always proceeds) on a missing OPENROUTER_API_KEY, a call failure,
    // a timeout, or an unparseable verdict — only an explicit REJECT under
    // `skip` blocks a cycle. Inline OpenRouter, so distinct from the external-
    // CLI advisor above; the two compose. Implementation: src/judgment_gate.ts.
    const gateMode = project.judgment_gate ?? "off";
    if (gateMode !== "off" && nextTask) {
      const gv = await runJudgmentGate(
        { id: project.id, notes: project.notes },
        { id: nextTask.id, title: nextTask.title },
      );
      await appendProgress(
        project.id,
        "judgment_verdict",
        {
          task_id: nextTask.id,
          verdict: gv.verdict,
          reason: gv.reason,
          quadrant: gv.quadrant,
          model: gv.model,
          duration_sec: gv.duration_sec,
          mode: gateMode,
          // raw_output truncated to keep PROGRESS.jsonl line-bounded
          raw_output: gv.raw_output?.slice(0, 4000),
        },
        cycleId,
      );
      console.log(
        `Judgment gate (${gv.model}) → ${gv.verdict.toUpperCase()} ` +
          `(${gv.duration_sec.toFixed(1)}s): ${gv.reason.slice(0, 120)}`,
      );
      if (shouldGateSkipCycle(gateMode, gv.verdict)) {
        result.reason = `judged_stupid_industrious: ${gv.reason.slice(0, 200)}`;
        break assemble;
      }
    }

    // 3c. Pre-cycle spec-anchor gate (v0.18.0)
    //
    // Checks the picked task against the project's SPEC.md (the owner's own
    // words), not against the plan: "does this task build what the owner asked
    // for?". Off by default (zero overhead). "flag" logs the verdict and
    // proceeds; "block" proceeds only on ON-SPEC and fails closed on OFF-SPEC,
    // UNCLEAR and checker error (cycle_skipped, reason `spec_gate_<verdict>`).
    // A missing anchor file warns and proceeds in both modes. An override
    // (GENERALSTAFF_SPEC_GATE_OVERRIDE) lets a blocked card proceed but never
    // a stand-in verdict. Implementation: src/spec_gate.ts; docs/SPEC-GATE.md.
    const specMode = project.spec_gate ?? "off";
    if (specMode !== "off" && nextTask) {
      assertNotVerifyOnly("the spec-anchor gate");
      const checksPath = specChecksPath(join(getRootDir(), "state", project.id));
      const sv = await runSpecGate(project, nextTask, { checksPath });
      await appendProgress(
        project.id,
        "spec_verdict",
        {
          task_id: nextTask.id,
          kind: sv.kind,
          verdict: sv.verdict,
          reason: sv.reason,
          user_can: sv.user_can,
          anchor_step: sv.anchor_step,
          owner_words_present: sv.owner_words_present,
          stand_in: sv.stand_in,
          no_anchor: sv.no_anchor === true ? true : undefined,
          source: sv.source,
          model: sv.model,
          duration_sec: sv.duration_sec,
          mode: specMode,
          raw_output: sv.raw_output?.slice(0, 4000),
        },
        cycleId,
      );
      console.log(
        sv.no_anchor
          ? `Spec gate WARNING: ${sv.reason}; cycle proceeds`
          : `Spec gate (${sv.model ?? sv.source}) → ${sv.verdict.toUpperCase()} ` +
              `(${sv.duration_sec.toFixed(1)}s): ${sv.reason.slice(0, 120)}`,
      );
      const decision = decideSpecGate(
        specMode,
        sv,
        parseOverride(process.env.GS_CO_SEAT === "1" ? undefined : process.env.GENERALSTAFF_SPEC_GATE_OVERRIDE),
      );
      if (decision.overridden) {
        recordSpecOverride(checksPath, nextTask.id, sv, decision.overridden.reason);
        await appendProgress(
          project.id,
          "spec_override",
          {
            task_id: nextTask.id,
            verdict: sv.verdict,
            reason: decision.overridden.reason,
          },
          cycleId,
        );
        console.log(`Spec gate OVERRIDDEN: ${decision.overridden.reason}`);
      } else if (decision.overrideNote) {
        console.log(`Spec gate override ignored: ${decision.overrideNote}`);
      }
      if (!decision.proceed) {
        result.reason = `${decision.reasonCode}: ${sv.reason.slice(0, 200)}`;
        break assemble;
      }
    }

    // 4. Engineer step
    //
    // gs-275: the task peek happens earlier (step 1a) so creative
    // cycles can route to the creative branch; that same peek also
    // resolves task-level engineer_provider / engineer_model overrides
    // (precedence: task > project > default), so by here `nextTask` is
    // already the bot-pickable task the engineer will work on. Non-
    // greenfield projects (catalogdna_bot_tasks, git_issues,
    // git_unmerged) passed through the peek as `undefined` and engineer
    // resolution falls back to project-level defaults.
    // gs-329: log the *resolved* engineer command, not the raw
    // engineer_command template — the template shows a literal
    // ${cycle_budget_minutes} and, for non-claude providers, a command
    // the provider doesn't even use. The dynamic import dodges test
    // mocks that stub only runEngineer (same reason the advisor block
    // above dynamic-imports ./state). The context object is shared with
    // the runEngineer call below so the logged command matches what runs.
    const engineerCtx = {
      isCreative,
      effectiveBranch: branch,
      voiceReferencePaths,
      draftsDir: project.creative_work_drafts_dir ?? "drafts/",
    };
    const { resolveEngineerCommand } = await import("./engineer");
    const resolvedEngineerCmd =
      resolveEngineerCommand?.(project, nextTask, engineerCtx)?.command ??
      project.engineer_command.replace(
        /\$\{cycle_budget_minutes\}/g,
        String(project.cycle_budget_minutes),
      );
    console.log(`Running engineer: ${resolvedEngineerCmd}`);

    mainHeadStartSha = await getGitSha(project.path, "HEAD");
    const mainStartError = validateKnownGitSha(
      mainHeadStartSha,
      "main HEAD before engineer dispatch",
    );
    if (mainStartError) {
      result.final_outcome = "verification_failed";
      result.reason =
        `safety preflight failed: ${mainStartError}; ` +
        "project blocked for the rest of this session";
      result.blocked_for_session = true;
      result.cycle_end_sha = cycleStartSha;
      result.diff_stats = { files_changed: 0, insertions: 0, deletions: 0 };
      terminus = "full";
      break assemble;
    }

    const worktreePreflight = await prepareExpectedWorktree(
      project,
      branch,
      cycleStartSha,
    );
    if (!worktreePreflight.ok) {
      result.final_outcome = "verification_failed";
      result.reason =
        `engineer confinement preflight failed for ${branch}: ${worktreePreflight.reason}; ` +
        "engineer was not dispatched";
      result.cycle_end_sha = cycleStartSha;
      result.diff_stats = { files_changed: 0, insertions: 0, deletions: 0 };
      terminus = "full";
      await appendProgress(project.id, "worktree_preflight", {
        status: "failed",
        branch,
        expected_sha: cycleStartSha,
        reason: worktreePreflight.reason,
      }, cycleId);
      console.error(`\nERROR: ${result.reason}`);
      break assemble;
    }
    await appendProgress(project.id, "worktree_preflight", {
      status: "verified",
      branch,
      expected_sha: cycleStartSha,
    }, cycleId);

    engineerResult = await runEngineer(
      project,
      cycleId,
      config,
      dryRun,
      nextTask,
      engineerCtx,
      ...(doorLaunch ? [{ doorLaunch }] : []),
    );
    console.log(
      `Engineer finished: exit=${engineerResult.exitCode}, ` +
        `${engineerResult.durationSeconds.toFixed(0)}s`,
    );
    result.engineer_exit_code = engineerResult.exitCode;

    // 4a. If the STOP file was written mid-engineer (gs-131), the session
    //     watcher will have killed the subprocess. Route to cycle_skipped
    //     rather than the gs-111 abnormal-exit path — the operator didn't
    //     observe a bug, they asked for a stop.
    if (await isStopFilePresent()) {
      console.log("STOP file detected during engineer run — skipping cycle.");
      result.reason = "STOP file triggered during engineer";
      break assemble;
    }

    // 5. Capture end SHA on the bot's branch
    const cycleEndSha = await getGitSha(project.path, branch);
    result.cycle_end_sha = cycleEndSha;
    console.log(`End SHA (${branch}): ${cycleEndSha.slice(0, 8)}`);
    terminus = "full";

    const mainHeadEndSha = await getGitSha(project.path, "HEAD");
    const endShaError =
      validateKnownGitSha(cycleEndSha, `${branch} after engineer execution`) ??
      validateKnownGitSha(mainHeadEndSha, "main HEAD after engineer execution");
    if (endShaError) {
      result.final_outcome = "verification_failed";
      result.reason =
        `safety failure: ${endShaError}; project blocked for the rest of this session`;
      result.blocked_for_session = true;
      result.diff_stats = { files_changed: 0, insertions: 0, deletions: 0 };
      console.error(`\nERROR: ${result.reason}`);
      break assemble;
    }

    // 6. Diff capture (between branch SHAs — works regardless of which dir we're in)
    let fullDiff = "";
    let nameStatusZ = "";
    try {
      [fullDiff, nameStatusZ] = await Promise.all([
        getGitDiff(project.path, cycleStartSha, cycleEndSha),
        getGitNameStatusZ(project.path, cycleStartSha, cycleEndSha),
      ]);
    } catch (err) {
      result.final_outcome = "verification_failed";
      result.reason =
        `safety failure: could not capture cycle diff or changed paths: ` +
        `${err instanceof Error ? err.message : String(err)}`;
      result.blocked_for_session = true;
      result.diff_stats = { files_changed: 0, insertions: 0, deletions: 0 };
      console.error(`\nERROR: ${result.reason}`);
      break assemble;
    }
    const diffStat = await getGitDiffStat(
      project.path,
      cycleStartSha,
      cycleEndSha,
    );
    const redactedDiff = redactSecrets(fullDiff || "(empty diff)\n");
    if (redactedDiff.hits.length > 0) {
      console.warn(formatSecretRedactionWarning("diff.patch", redactedDiff.hits));
      await appendProgress(project.id, "secret_redaction", {
        artifact: "diff.patch",
        hits: redactedDiff.hits,
      }, cycleId);
    }
    await writeCycleFile(
      project.id,
      cycleId,
      "diff.patch",
      redactedDiff.redacted,
      config,
    );
    writtenPatchDigest = patchDigestFromBytes(redactedDiff.redacted);
    await appendProgress(project.id, "diff_summary", {
      start_sha: cycleStartSha,
      end_sha: cycleEndSha,
      branch,
      files_changed: diffStat,
      diff_length: fullDiff.length,
    }, cycleId);

    // 6a. If engineer exited abnormally (killed mid-task or non-zero exit),
    //     block verification + reviewer. Partial work from a killed engineer
    //     must never be accepted as verified. (Fix: gs-111 — observed
    //     2026-04-17 cycle 10 when engineer timeout killed claude.exe but the
    //     partial diff was still reviewed and marked verified.)
    if (engineerResult.exitCode === null || engineerResult.exitCode !== 0) {
      result.final_outcome = "verification_failed";
      if (
        engineerResult.killedNoClaim &&
        project.engineer_claim_timeout_minutes != null
      ) {
        result.reason =
          `engineer killed early: no task-claim signal within ${project.engineer_claim_timeout_minutes} min (engineer_claim_timeout_minutes)`;
      } else {
        result.reason = `engineer exited abnormally (code=${engineerResult.exitCode})`;
      }
      result.verification_outcome = "failed";
      result.reviewer_verdict = "verification_failed";
      result.diff_stats = diffSummaryStats(fullDiff);
      console.log(`\nSkipping verification and reviewer: ${result.reason}`);
      break assemble;
    }

    // A command that ignored the prepared worktree can commit straight to
    // the main branch. An empty bot-branch diff must never launder that
    // unreviewed main movement into verified_weak.
    if (!fullDiff.trim() && mainHeadEndSha !== mainHeadStartSha) {
      result.final_outcome = "verification_failed";
      result.reason =
        `engineer confinement failure: main HEAD moved ` +
        `${mainHeadStartSha.slice(0, 8)} → ${mainHeadEndSha.slice(0, 8)} ` +
        `while ${branch} remained unchanged; unreviewed main-branch commit detected`;
      result.blocked_for_session = true;
      result.verification_outcome = "failed";
      result.reviewer_verdict = "verification_failed";
      result.diff_stats = { files_changed: 0, insertions: 0, deletions: 0 };
      console.error(`\nERROR: ${result.reason}`);
      break assemble;
    }

    // 6b. Skip verification and reviewer if diff is empty — nothing to test or review
    if (!fullDiff.trim()) {
      result.final_outcome = "verified_weak";
      result.reason = "empty diff, skipping verification and reviewer";
      result.verification_outcome = "weak";
      result.reviewer_verdict = "verified_weak";
      result.diff_stats = { files_changed: 0, insertions: 0, deletions: 0 };
      console.log(`\nSkipping verification and reviewer: ${result.reason}`);
      break assemble;
    }

    // 6c. Check for hands-off violations — skip verification + reviewer if found.
    // Uses the symlink-aware variant so a bot that creates `safe-alias.ts ->
    // src/reviewer.ts` and edits through the alias is caught. baseDir is the
    // bot worktree — the place the diff paths actually resolve against.
    const diffStats = diffSummaryStats(fullDiff);
    const changedFiles = extractChangedFiles(nameStatusZ);
    const wtBase = botWorktreePath(project);
    const violations: Array<{ file: string; pattern: string }> = [];
    for (const file of changedFiles) {
      const pattern = matchesHandsOffSymlinkAware(
        file,
        project.hands_off,
        wtBase,
      );
      if (pattern) {
        violations.push({ file, pattern });
      }
    }
    if (violations.length > 0) {
      handsOffViolations = violations;
      const violationList = violations
        .map((v) => `${v.file} (matched ${v.pattern})`)
        .join(", ");
      result.final_outcome = "verification_failed";
      result.reason = `hands-off violation: ${violationList}`;
      result.verification_outcome = "failed";
      result.reviewer_verdict = "verification_failed";
      result.diff_stats = diffStats;
      console.log(`\nHands-off violation detected: ${result.reason}`);
      break assemble;
    }

    // 6d. gs-280: JSON syntax gate. Check that every `.json` file in
    //     the diff still parses. Catches the specific failure mode
    //     where a line-oriented bot edit to tasks.json drops a
    //     closing `},` between sibling objects — verification
    //     (pytest/ruff/etc.) won't parse it, reviewer eyeballs the
    //     diff but not structure, and the malformed file then breaks
    //     the NEXT cycle's task-peek (silent try/catch → nextTask
    //     undefined → creative-cycle routing stops firing). Read
    //     from the bot's worktree when present so we're checking the
    //     exact bytes the engineer committed; fall back to project
    //     path when the worktree isn't there (pre-cycle-6 code path).
    const jsonGateCwd = existsSync(botWorktreePath(project))
      ? botWorktreePath(project)
      : project.path;
    const malformedJson = await detectMalformedJsonFiles(
      jsonGateCwd,
      changedFiles,
    );
    if (malformedJson.length > 0) {
      const summary = malformedJson.map((m) => m.file).join(", ");
      result.final_outcome = "verification_failed";
      result.reason = `malformed JSON in diff: ${summary}`;
      result.verification_outcome = "failed";
      result.reviewer_verdict = "verification_failed";
      result.diff_stats = diffStats;
      console.log(`\nJSON syntax gate failed: ${result.reason}`);
      await appendProgress(project.id, "malformed_json", {
        files: malformedJson,
        changed_files: changedFiles,
      }, cycleId);
      break assemble;
    }

    // 6e. gs-318: anti-state-wipe gate. State-tracking files are
    //     intended to be append-only or stable; bulk deletion is
    //     never a normal cycle outcome. Catches the 2026-04-24
    //     incident where a cycle wiped 21 state files in one commit
    //     (see detectStateFileDeletions for full context).
    const stateDeletions = detectStateFileDeletions(nameStatusZ);
    if (stateDeletions.length > 0) {
      const list = stateDeletions.join(", ");
      result.final_outcome = "verification_failed";
      result.reason = `state-wipe gate: ${stateDeletions.length} state file(s) deleted: ${list}`;
      result.verification_outcome = "failed";
      result.reviewer_verdict = "verification_failed";
      result.diff_stats = diffStats;
      console.log(`\nState-wipe gate failed: ${result.reason}`);
      await appendProgress(project.id, "state_wipe_blocked", {
        deleted_files: stateDeletions,
      }, cycleId);
      break assemble;
    }

    // 7. Independent verification gate
    //    Run in the worktree if it exists (tests the bot's code, not master)
    const wt = botWorktreePath(project);
    const verCwd = existsSync(wt) ? wt : undefined;
    if (verCwd) {
      console.log(`Running verification gate in worktree: ${wt}`);
    } else {
      console.log("Running verification gate...");
    }
    const verResult = await runVerification(
      project, cycleId, config, dryRun, verCwd,
    );
    console.log(
      `Verification: ${verResult.outcome} (exit ${verResult.exitCode})`,
    );

    // 8. Reviewer agent
    //
    // gs-279: creative cycles SKIP the reviewer (RULE-RELAXATION-2026-04-20
    // guardrail 4). The reviewer's scope-drift + hands_off checks don't
    // translate cleanly to prose, and human review is the gate for
    // creative work. Verification still runs above so objective failures
    // (markdown lint, spell check) block the cycle normally. The hands_off
    // check above the verification step also still runs — creative opt-in
    // relaxes Rule #1 only, not Rule #5.
    if (isCreative) {
      console.log("Creative cycle — skipping reviewer (human review is the gate).");
      result.verification_outcome = verResult.outcome;
      result.diff_stats = diffStats;
      if (verResult.outcome === "failed") {
        result.final_outcome = "verification_failed";
        result.reviewer_verdict = "verification_failed";
        result.reason = `Verification gate failed (exit ${verResult.exitCode})`;
      } else if (verResult.outcome === "weak") {
        result.final_outcome = "verified_weak";
        result.reviewer_verdict = "verified_weak";
        result.reason = "Creative cycle — verification weak (human review pending)";
      } else {
        result.final_outcome = "verified";
        result.reviewer_verdict = "verified";
        result.reason = "Creative cycle — draft produced (human review pending)";
      }
    } else {
      const markedDone = await detectMarkedDoneTasks(
        project,
        cycleStartSha,
        cycleEndSha,
        nextTask?.id,
      );
      const sessionNote = await findSessionNote(
        project,
        cycleStartSha,
        cycleEndSha,
      );

      let verificationOutput = "";
      try {
        verificationOutput = await readFile(verResult.logPath, "utf8");
      } catch {
        // ok
      }

      // Reviewer runs in worktree if available (so it can read the bot's files)
      const reviewerCwd = existsSync(wt) ? wt : undefined;

      // gs-306: optional mission-swarm preview. Graceful-skips when
      // the project has no missionswarm config, MISSIONSWARM_ROOT is
      // unset, or the subprocess fails. Never throws into the cycle.
      let missionswarmContext: string | undefined;
      if (nextTask && project.missionswarm) {
        try {
          const preview = await runMissionSwarmPreview(nextTask, project);
          if (preview.summary) {
            missionswarmContext = preview.summary;
            console.log(
              `Mission-swarm preview ${preview.cacheHit ? "cache-hit" : "fresh"} ` +
                `for ${nextTask.id} (${project.missionswarm.default_audience}).`,
            );
          } else if (preview.skipReason) {
            console.log(
              `Mission-swarm preview skipped for ${nextTask.id}: ${preview.skipReason}`,
            );
          }
        } catch (err) {
          console.log(
            `Mission-swarm preview errored (graceful-skip): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }

      const reviewerPromptParams = {
        projectId: project.id,
        markedDoneTasks: markedDone,
        sessionNoteOrNone: sessionNote,
        fullDiff: redactedDiff.redacted,
        diffStat,
        verificationCommand: project.verification_command,
        verificationExitCode: verResult.exitCode,
        verificationOutputTruncated: verificationOutput,
        handsOffList: project.hands_off,
        missionswarmContext,
        publicFacing: project.public_facing,
      };
      // gs quorum-review: >1 configured reviewer => multi-voice quorum
      // (parallel-independent, synthesized into one verdict). Absent or a
      // single-entry list => the existing single-reviewer path (which honors
      // the CLI/env provider override). The quorum config defines its own
      // providers, so that single-provider override does not apply in quorum
      // mode. The returned ReviewerResult shape is identical either way, so
      // the sanity check + outcome logic below are unchanged.
      const useQuorum = (project.review?.reviewers.length ?? 0) > 1;
      console.log(
        useQuorum
          ? `Running quorum reviewer (${project.review!.reviewers.length} voices)...`
          : "Running reviewer agent...",
      );
      const reviewerResult = useQuorum
        ? await runQuorumReview(
            project,
            cycleId,
            reviewerPromptParams,
            config,
            dryRun,
            reviewerCwd,
          )
        : await runReviewer(
            project,
            cycleId,
            reviewerPromptParams,
            config,
            dryRun,
            reviewerCwd,
            reviewerProviderOverride ? { provider: reviewerProviderOverride } : undefined,
          );
      console.log(`Reviewer verdict: ${reviewerResult.verdict}`);
      if (reviewerResult.parseError) {
        console.log(`Reviewer parse error: ${reviewerResult.parseError}`);
      }

      // 8a. Sanity-check reviewer hands_off_violations against actual
      //     changed files. Some reviewer models (observed on Ollama
      //     qwen3:8b, 2026-04-17) hallucinate violations naming files
      //     not present in the diff, which then fails cycles that should
      //     pass. See gs-133.
      const sanity = applyReviewerSanityCheck(reviewerResult, changedFiles);
      if (sanity.dropped.length > 0) {
        await appendProgress(project.id, "reviewer_hallucination", {
          dropped_violations: sanity.dropped,
          changed_files: changedFiles,
          verdict_flipped: sanity.flipped,
        }, cycleId);
        if (sanity.flipped) {
          console.log(
            `Reviewer verdict flipped verification_failed → verified ` +
            `(all hands_off_violations hallucinated: ${sanity.dropped.join(", ")})`,
          );
        } else {
          console.log(
            `Dropped ${sanity.dropped.length} hallucinated hands_off_violation(s): ` +
            `${sanity.dropped.join(", ")}`,
          );
        }
      }

      // 9. Determine final outcome
      if (verResult.outcome === "failed") {
        result.final_outcome = "verification_failed";
        result.reason = `Verification gate failed (exit ${verResult.exitCode})`;
      } else if (reviewerResult.verdict === "verification_failed") {
        result.final_outcome = "verification_failed";
        result.reason = reviewerResult.response?.reason ?? "Reviewer rejected";
      } else if (
        verResult.outcome === "weak" ||
        reviewerResult.verdict === "verified_weak"
      ) {
        result.final_outcome = "verified_weak";
        result.reason =
          reviewerResult.response?.reason ?? "Weak verification or low confidence";
      } else {
        result.final_outcome = "verified";
        result.reason = reviewerResult.response?.reason ?? "Verification passed, scope matched";
      }
      result.verification_outcome = verResult.outcome;
      result.reviewer_verdict = reviewerResult.verdict;
      result.diff_stats = diffStats;
    }
  }

  // --- Single terminal assembly block ---
  if (terminus === "skip") {
    await appendProgress(project.id, "cycle_skipped", {
      reason: result.reason,
    }, cycleId);
    result.ended_at = new Date().toISOString();
  } else {
    result.ended_at = new Date().toISOString();
    console.log(`\nCycle outcome: ${result.final_outcome} — ${result.reason}`);

    // gs-132: when a cycle is verification_failed and the engineer made
    // real commits (non-empty diff), reset the bot branch back to the
    // start SHA so the bad commits are discarded. Without this, the next
    // cycle's auto-merge path — or session-end auto-merge — will
    // fast-forward those rejected commits onto HEAD.
    const canRollback =
      result.cycle_start_sha !== "unknown" &&
      result.cycle_start_sha !== "skipped" &&
      result.cycle_end_sha !== "unknown" &&
      result.cycle_end_sha !== "skipped" &&
      result.cycle_start_sha !== result.cycle_end_sha;
    if (result.final_outcome === "verification_failed" && canRollback) {
      const beforeSha = result.cycle_end_sha;
      let rollbackSucceeded = false;
      try {
        // Use update-ref so the reset works even when the branch is the
        // checked-out ref in a worktree (the typical .bot-worktree
        // setup). `git branch -f` refuses in that case. Rolls back the
        // effective branch — bot/work for correctness cycles, the
        // creative_work_branch for creative cycles (gs-279).
        await $`git -C ${project.path} update-ref refs/heads/${branch} ${result.cycle_start_sha}`.quiet();
        console.log(
          `Rolled back ${branch}: ${beforeSha.slice(0, 8)} → ${result.cycle_start_sha.slice(0, 8)}`,
        );
        result.cycle_end_sha = result.cycle_start_sha;
        rollbackSucceeded = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        result.blocked_for_session = true;
        result.reason =
          `${result.reason}; CRITICAL: rollback of ${branch} failed (${msg}) — ` +
          "project blocked for the rest of this session";
        console.error(`ERROR: ${result.reason}`);
      }
      await appendProgress(project.id, "cycle_rollback", {
        branch,
        before_sha: beforeSha,
        after_sha: result.cycle_end_sha,
        reason: result.reason,
        success: rollbackSucceeded,
        blocked_for_session: result.blocked_for_session === true,
      }, cycleId);
    }

    // Field order mirrors the pre-refactor event layout so on-disk JSON
    // line shape is unchanged for downstream consumers. gs-279 adds the
    // `creative` flag (and task_id) for creative cycles so auditors can
    // grep `cycle_end` events by creative/non-creative cleanly.
    // gs-291: attempted_task_id — engineer stdout claim wins, else peeked
    // nextTask id when present (additive field for gs-290 + analytics).
    const cycleEndAttemptedId =
      engineerResult?.attempted_task_id ?? nextTask?.id;
    if (cycleEndAttemptedId) {
      result.attempted_task_id = cycleEndAttemptedId;
    }
    // Additive identity fields (2026-09-25): freeze checkout/branch/base and
    // patch digest on cycle_end so desktop can bind without live drift (G1/G2).
    const cycleEndData: Record<string, unknown> = {
      outcome: result.final_outcome,
      reason: result.reason,
      start_sha: result.cycle_start_sha,
      end_sha: result.cycle_end_sha,
      engineer_exit_code: result.engineer_exit_code,
      verification_outcome: result.verification_outcome,
      reviewer_verdict: result.reviewer_verdict,
      checkout_path: project.path,
      branch,
      base_revision: result.cycle_start_sha,
      ...(writtenPatchDigest ? { patch_digest: writtenPatchDigest } : {}),
      ...(handsOffViolations ? { hands_off_violations: handsOffViolations } : {}),
      diff_stats: result.diff_stats,
      duration_seconds: Math.round(
        (new Date(result.ended_at).getTime() -
          new Date(result.started_at).getTime()) /
          1000,
      ),
      ...(cycleEndAttemptedId
        ? { attempted_task_id: cycleEndAttemptedId }
        : {}),
      ...(isCreative ? { creative: true, task_id: nextTask?.id } : {}),
    };
    await appendProgress(project.id, "cycle_end", cycleEndData, cycleId);

    await finalizeCycleStateAndCleanup(project, config, cycleId, result);
  }

  return result;
}

// --- Single cycle entry point (for `generalstaff cycle` command) ---

export async function runSingleCycle(options: SingleCycleOptions) {
  const yaml = await loadProjectsYaml();
  let project;
  try {
    project = getProject(yaml.projects, options.projectId);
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

  const result = await executeCycle(project, yaml.dispatcher, options.dryRun);
  console.log(`\n=== Cycle complete: ${result.final_outcome} ===`);
  return result;
}

// Re-export for cli.ts
export { loadProjectsYaml };
