import { appendFileSync, mkdirSync } from "fs";
import { readFile, realpath } from "fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "path";
import { redactSecretsSafe } from "./secrets";
import type { GreenfieldTask, ProjectConfig } from "./types";

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type DoorEffort = (typeof EFFORTS)[number];

interface DoorAllowance {
  model?: string;
  worker?: string;
  effort_at_least?: DoorEffort;
}

export interface DoorRule {
  name: string;
  match: { declared?: string; keywords: string[] };
  allow: DoorAllowance[];
  exempt_card_names: string[];
}

export interface DoorLaunch {
  worker: string;
  model?: string;
  effort?: DoorEffort;
}

export interface DoorCard {
  name?: string;
  text: string;
}

function mapping(raw: unknown, field: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${field} must be a mapping`);
  return raw as Record<string, unknown>;
}

function allowFields(fields: Record<string, unknown>, allowed: string[], field: string) {
  for (const key of Object.keys(fields)) {
    if (!allowed.includes(key)) throw new Error(`${field} has unknown field "${key}"`);
  }
}

function string(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !raw.trim() || /[\r\n]/.test(raw)) {
    throw new Error(`${field} must be a non-empty single line`);
  }
  return raw.trim();
}

function strings(raw: unknown, field: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${field} must be a list`);
  return raw.map((value) => string(value, field));
}

export function parseDoorEffort(raw: unknown, field: string): DoorEffort | undefined {
  if (raw === undefined) return undefined;
  if (!EFFORTS.includes(raw as DoorEffort)) throw new Error(`${field} must be one of ${EFFORTS.join(", ")}`);
  return raw as DoorEffort;
}

export function parseDoorRules(raw: unknown): DoorRule[] | undefined {
  if (raw == null) return undefined;
  if (!Array.isArray(raw)) throw new Error("door_rules must be a list");
  const names = new Set<string>();
  return raw.map((value, index) => {
    const field = `door_rules[${index}]`;
    const rule = mapping(value, field);
    allowFields(rule, ["name", "match", "allow", "exempt_card_names"], field);
    const name = string(rule.name, `${field}.name`);
    if (!/^[\w-]+$/.test(name) || names.has(name.toLowerCase())) {
      throw new Error(`${field}.name must be a unique word using letters, digits, underscores or hyphens`);
    }
    names.add(name.toLowerCase());
    const match = mapping(rule.match, `${field}.match`);
    allowFields(match, ["declared", "keywords"], `${field}.match`);
    const declared = match.declared === undefined ? undefined : string(match.declared, `${field}.match.declared`);
    const keywords = strings(match.keywords, `${field}.match.keywords`);
    if (!declared && !keywords.length) throw new Error(`${field}.match needs a declared line or keywords`);
    if (!Array.isArray(rule.allow)) throw new Error(`${field}.allow must be a list`);
    const allow = rule.allow.map((entry) => {
      const allowance = mapping(entry, `${field}.allow entry`);
      allowFields(allowance, ["model", "worker", "effort_at_least"], `${field}.allow entry`);
      const model = allowance.model === undefined ? undefined : string(allowance.model, `${field}.allow.model`);
      const worker = allowance.worker === undefined ? undefined : string(allowance.worker, `${field}.allow.worker`);
      const effort_at_least = parseDoorEffort(allowance.effort_at_least, `${field}.allow.effort_at_least`);
      if (!model && !worker) throw new Error(`${field}.allow entries need a model or worker`);
      return { model, worker, effort_at_least };
    });
    return { name, match: { declared, keywords }, allow, exempt_card_names: strings(rule.exempt_card_names, `${field}.exempt_card_names`) };
  });
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsWord(text: string, phrase: string): boolean {
  const pattern = phrase.split(/\s+/).map(escapeRegex).join("[\\s_-]+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/**
 * Glob match where `*` stands for any run of characters except line breaks. It walks the fixed parts
 * with indexOf instead of building a regular expression, so a pattern with many stars cannot make the
 * dispatch check backtrack for minutes on a long model name.
 */
export function matchesPattern(value: string | undefined, pattern: string): boolean {
  if (value === undefined) return false;
  const parts = pattern.split("*");
  if (parts.length === 1) return value === pattern;
  if (/[\n\r\u2028\u2029]/.test(value)) return false;
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (value.length < first.length + last.length || !value.startsWith(first) || !value.endsWith(last)) return false;
  const end = value.length - last.length;
  let at = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = value.indexOf(part, at);
    if (found < 0 || found + part.length > end) return false;
    at = found + part.length;
  }
  return true;
}

function allows(launch: DoorLaunch, allowance: DoorAllowance): boolean {
  return (!allowance.model || matchesPattern(launch.model, allowance.model)) &&
    (!allowance.worker || matchesPattern(launch.worker, allowance.worker)) &&
    (!allowance.effort_at_least || (launch.effort !== undefined &&
      EFFORTS.indexOf(launch.effort) >= EFFORTS.indexOf(allowance.effort_at_least)));
}

type Check = {
  rule: string;
  decision: "pass" | "refused";
  match: "declared" | "declared_no" | "exempt_card_name" | "keyword" | "none" | "card_unavailable";
  reason: string;
  declared_no_reason?: string;
};

export function checkDoorRule(rule: DoorRule, card: DoorCard, launch: DoorLaunch): Check {
  const lines = card.text.split(/\r?\n/).map((line) => line.trim());
  const normalize = (line: string) => line.toLowerCase().replace(/\s*:\s*/, ": ").replace(/\s+/g, " ");
  const declaration = normalize(rule.match.declared ?? `${rule.name}: yes`);
  const declared = lines.some((line) => normalize(line) === declaration);
  const no = new RegExp(`^${escapeRegex(rule.name)}\\s*:\\s*no\\s+-\\s+(.+)$`, "i");
  const declaredNo = lines.map((line) => no.exec(line)?.[1]).find(Boolean);
  const audit = { rule: rule.name, ...(declaredNo ? { declared_no_reason: declaredNo } : {}) };
  if (!declared && declaredNo) {
    return { ...audit, decision: "pass", match: "declared_no", reason: declaredNo };
  }
  const exempt = card.name && rule.exempt_card_names.find((word) => containsWord(card.name!, word));
  if (exempt) {
    return { ...audit, decision: "pass", match: "exempt_card_name", reason: `Card name has the exempt word ${exempt}.` };
  }
  const keyword = !declared && rule.match.keywords.find((word) => containsWord(card.text, word));
  if (!declared && !keyword) {
    return { ...audit, decision: "pass", match: "none", reason: "Card does not match this rule." };
  }
  const match = declared ? "declared" : "keyword";
  const source = declared ? "the card's declaration" : `the keyword "${keyword}"`;
  if (rule.allow.some((allowance) => allows(launch, allowance))) {
    return { ...audit, decision: "pass", match, reason: `Matched ${source} and the launch is allowed.` };
  }
  const target = [
    `worker ${launch.worker}`, `model ${launch.model ?? "unverified"}`, `effort ${launch.effort ?? "unverified"}`,
  ].join(", ");
  const permitted = rule.allow.map(({ worker, model, effort_at_least }) =>
    [worker && `worker ${worker}`, model && `model ${model}`, effort_at_least && `effort ${effort_at_least} or higher`]
      .filter(Boolean).join(", ")).join(" or ");
  return {
    ...audit, decision: "refused", match,
    reason: `Door rule "${rule.name}" matched ${source}. The launch uses ${target}. ${permitted ? `Allowed: ${permitted}.` : "This rule allows no launches."}`,
  };
}

async function readDoorCard(project: ProjectConfig, task: GreenfieldTask): Promise<DoorCard> {
  let name: string | undefined;
  let file = "";
  if (task.card_path !== undefined) {
    const path = string(task.card_path, "card_path");
    if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) throw new Error("card_path must stay inside the project");
    const root = await realpath(project.path);
    const target = await realpath(resolve(root, path));
    const rel = relative(root, target);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error("card_path must stay inside the project");
    }
    file = await readFile(target, "utf8");
    name = basename(path.replace(/\\/g, "/"));
  }
  const description = task.description;
  if (description !== undefined && typeof description !== "string") throw new Error("description must be a string");
  return { name, text: [task.title, description, file].filter(Boolean).join("\n") };
}

export async function checkDispatchDoors(
  rules: DoorRule[], logPath: string, project: ProjectConfig,
  task: GreenfieldTask | undefined, launch: DoorLaunch, cycleId: string,
): Promise<string | undefined> {
  let card: DoorCard | undefined;
  let error: string | undefined;
  if (task) {
    try {
      card = await readDoorCard(project, task);
    } catch (err) {
      error = `Cannot check door rules for ${task.id}. ${(err as Error).message}`;
    }
  } else {
    error = "Door rules require a selected task card before dispatch.";
  }

  const checks = rules.map((rule): Check => card ? checkDoorRule(rule, card, launch) : {
    rule: rule.name, decision: "refused", match: "card_unavailable", reason: error!,
  });
  mkdirSync(dirname(logPath), { recursive: true });
  const at = new Date().toISOString();
  const rows = checks.map((check) => redactSecretsSafe(JSON.stringify({
    at, cycle_id: cycleId, project_id: project.id, task_id: task?.id,
    card_name: card?.name, ...launch, ...check,
  })).redacted);
  appendFileSync(logPath, rows.join("\n") + "\n");
  return checks.find((check) => check.decision === "refused")?.reason;
}
