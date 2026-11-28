import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { checkDoorRule, parseDoorRules } from "../src/door_rules";
import { resolveDoorLaunch, resolveEngineerCommand } from "../src/engineer";
import { validateProject } from "../src/projects";
import type { GreenfieldTask } from "../src/types";

const RULE = {
  name: "art",
  match: { declared: "ART: yes", keywords: ["sprite", "counter art", "lettering"] },
  allow: [{ model: "claude-fable-*", effort_at_least: "xhigh" }],
  exempt_card_names: ["LOOK", "REVIEW", "AUDIT", "STUDY", "VERIFY"],
};

const rule = parseDoorRules([RULE])![0];
const launch = { worker: "claude", model: "claude-fable-example", effort: "xhigh" } as const;

describe("door rule matching", () => {
  test("refuses declared work with a lower effort or the wrong launch model", () => {
    const card = { text: "Landing page\nART: yes" };
    expect(checkDoorRule(rule, card, { ...launch, effort: "high" }))
      .toMatchObject({ decision: "refused", match: "declared", reason: expect.stringContaining("xhigh") });
    expect(checkDoorRule(rule, card, { ...launch, model: "claude-other" }).decision).toBe("refused");
    expect(checkDoorRule(rule, card, launch)).toMatchObject({ decision: "pass", match: "declared" });
  });

  test("falls back to whole keywords and only honors a no declaration with a reason", () => {
    const other = { worker: "codex", model: "engineer" };
    expect(checkDoorRule(rule, { text: "Replace Counter Art\nART: no" }, other))
      .toMatchObject({ decision: "refused", match: "keyword" });
    expect(checkDoorRule(rule, { text: "Check the spritesheet scroll position" }, other).match).toBe("none");
    expect(checkDoorRule(rule, { text: "Replace sprite\nART: no - Verify existing files" }, other))
      .toMatchObject({ decision: "pass", match: "declared_no", reason: "Verify existing files" });
    expect(checkDoorRule(rule, { text: "ART: yes\nART: no - Verify existing files" }, other))
      .toMatchObject({ decision: "refused", match: "declared", declared_no_reason: "Verify existing files" });
  });

  test("recognizes exempt words only as complete basename words", () => {
    const other = { worker: "aider" };
    expect(checkDoorRule(rule, { name: "task-01-ReView.md", text: "ART: yes" }, other))
      .toMatchObject({ decision: "pass", match: "exempt_card_name" });
    expect(checkDoorRule(rule, { name: "task-01-preview.md", text: "ART: yes" }, other).decision).toBe("refused");
    expect(checkDoorRule(rule, { text: "REVIEW\nART: yes" }, other).decision).toBe("refused");
  });

  test("supports worker-only allow entries and rejects misspelled limits", () => {
    const [workerRule] = parseDoorRules([{ ...RULE, allow: [{ worker: "codex" }] }])!;
    expect(checkDoorRule(workerRule, { text: "ART: yes" }, { worker: "codex" }).decision).toBe("pass");
    expect(checkDoorRule(workerRule, { text: "ART: yes" }, launch).decision).toBe("refused");
    expect(() => parseDoorRules([{ ...RULE, allow: [{ model: "*", effort_at_leats: "xhigh" }] }]))
      .toThrow("unknown field");
  });

  test("uses explicit wrapper settings and the same task override as the launch command", () => {
    const project = validateProject({
      id: "example", path: tmpdir(), priority: 1, engineer_command: "bash run_bot.sh",
      engineer_model: "claude-fable-example", engineer_effort: "xhigh",
      verification_command: "true", cycle_budget_minutes: 25, hands_off: ["CLAUDE.md"],
    });
    expect(resolveDoorLaunch(project)).toMatchObject({ worker: "claude", model: undefined, effort: undefined });
    project.engineer_command = "bash run_bot.sh ${cycle_budget_minutes} ${engineer_model} ${engineer_effort}";
    const task: GreenfieldTask = { id: "task-1", title: "ART: yes", status: "pending", priority: 1 };
    const target = resolveDoorLaunch(project, task);
    expect(target).toEqual(launch);
    expect(resolveEngineerCommand(project, task, undefined, target).command)
      .toBe("bash run_bot.sh 25 'claude-fable-example' 'xhigh'");

    task.engineer_provider = "codex";
    task.engineer_model = "engineer-1";
    task.engineer_effort = "high";
    const override = resolveDoorLaunch(project, task);
    expect(override).toEqual({ worker: "codex", model: "engineer-1", effort: "high" });
    expect(resolveEngineerCommand(project, task, undefined, override).command).toContain("-m 'engineer-1'");
    expect(resolveEngineerCommand(project, task, undefined, override).command).toContain('model_reasoning_effort="high"');
  });
});

describe("door rules at dispatch", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "gs-doors-"));
    mkdirSync(join(root, "state", "example"), { recursive: true });
    writeFileSync(join(root, "STOP"), "");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function setup(task: Partial<GreenfieldTask>, enable = true) {
    const rules = enable ? `door_rules: ${JSON.stringify([RULE])}\n` : "";
    writeFileSync(join(root, "projects.yaml"), rules + [
      "projects:",
      "  - id: example",
      `    path: ${JSON.stringify(root)}`,
      "    priority: 1",
      '    engineer_command: "echo NEVER REACHED"',
      "    engineer_provider: aider",
      '    verification_command: "exit 47"',
      "    cycle_budget_minutes: 20",
      "    work_detection: tasks_json",
      "    hands_off: [CLAUDE.md]",
    ].join("\n"));
    writeFileSync(join(root, "state", "example", "tasks.json"), JSON.stringify([
      { id: "example-1", title: "Update exports", status: "pending", priority: 1, ...task },
    ]));
  }

  function cycle() {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), "cycle", "--project=example"], {
      cwd: root, stdout: "pipe", stderr: "pipe",
    });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  }
  const logPath = (root: string) => join(root, "state", "door-checks.jsonl");
  const checks = (root: string) => readFileSync(logPath(root), "utf8").trim().split("\n").map((line) => JSON.parse(line));

  test("refuses before the STOP and other dispatch gates every time", () => {
    setup({ description: "ART: yes" });
    for (let i = 0; i < 2; i++) {
      const result = cycle();
      expect(result).toMatchObject({ code: 1, stderr: expect.stringContaining('REFUSED: Door rule "art"') });
      expect(result.stdout).not.toContain("STOP file detected");
    }
    expect(checks(root)).toHaveLength(2);
    expect(checks(root)[0]).toMatchObject({ decision: "refused", match: "declared", task_id: "example-1", worker: "aider" });
  });

  test("passes a declared no with its reason in JSONL", () => {
    setup({ description: "Check the sprite loader\nART: no - Only verify existing assets" });
    expect(cycle()).toMatchObject({ code: 0, stdout: expect.stringContaining("STOP file detected") });
    expect(checks(root)[0]).toMatchObject({
      decision: "pass", match: "declared_no", declared_no_reason: "Only verify existing assets",
    });
  });

  test("uses the actual card basename and reads the body for keyword fallback", () => {
    const card = "example-1-verify.md";
    writeFileSync(join(root, card), "Check the lettering files.");
    setup({ card_path: card });
    expect(cycle().code).toBe(0);
    expect(checks(root)[0]).toMatchObject({ decision: "pass", match: "exempt_card_name", card_name: card });
    const build = "example-1-build.md";
    writeFileSync(join(root, build), "Replace the lettering files.");
    setup({ card_path: build });
    expect(cycle().code).toBe(1);
    expect(checks(root)[1]).toMatchObject({ decision: "refused", match: "keyword", card_name: build });
  });

  test("defaults off and leaves the previous preflight and audit path in place", () => {
    setup({ description: "ART: yes" }, false);
    expect(cycle()).toMatchObject({ code: 0, stdout: expect.stringContaining("STOP file detected") });
    expect(existsSync(logPath(root))).toBe(false);
  });
});
