import { createHash } from "crypto";
import { appendFile, readFile } from "fs/promises";
import { resolve } from "path";
import { spawnSync } from "child_process";
import { atomicWrite } from "../state";
import { ALERT_AUTHOR, candidateWords, parseOrdersLog, relevantEvidence, type LogEntry } from "./log";
import { loadOrderJudge, validateVerdict, type Kind, type OrderJudge, type Verdict, type VerdictStatus } from "./judge";
import type { OrdersConfig } from "./config";
import type { ProviderInvokeResult } from "../providers/types";

export const HOUR = 3_600_000;
export const REPORT_STATUSES = ["BREACH", "STALLED", "MOVING", "OPEN", "NEW", "DONE"] as const;
export type OrderStatus = VerdictStatus | "NEW" | "OPEN" | "NOT-AN-ORDER";

interface OrderHistory {
  at: number;
  action: "judged" | "judge_failed" | "clock" | "closed" | "reopened" | "claimed" | "released";
  status: OrderStatus;
  note: string;
  evidence_line?: number;
  evidence_id?: string;
  kind?: Kind;
}

export interface Order {
  id: string;
  title: string;
  header: string;
  at: number;
  words: string;
  firstSeenAt: number;
  movementAt: number;
  status: OrderStatus;
  owner: string;
  claims?: { job: string; by: string }[];
  note: string;
  evidence_line: number;
  evidence_id?: string;
  lastAttemptAt?: number;
  lastJudgedAt?: number;
  lastError?: string;
  doneAt?: number;
  history: OrderHistory[];
}

interface Spend {
  at: number;
  orderId: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedUsd: number | null;
}

export interface OrdersState {
  version: 1;
  cursor?: { id: string; at: number };
  orders: Order[];
  spend: Spend[];
  alerted: string[];
  alertSequence: number;
}

export function emptyOrdersState(): OrdersState {
  return { version: 1, orders: [], spend: [], alerted: [], alertSequence: 0 };
}

export async function loadOrdersState(path: string): Promise<OrdersState> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyOrdersState();
    throw err;
  }
  const state: OrdersState = JSON.parse(text);
  if (!state || state.version !== 1 || !Array.isArray(state.orders) ||
      !Array.isArray(state.spend) || !Array.isArray(state.alerted) || !Number.isSafeInteger(state.alertSequence)) {
    throw new Error("Invalid orders state file");
  }
  return state;
}

export function saveOrdersState(path: string, state: OrdersState): Promise<void> {
  return atomicWrite(path, JSON.stringify(state, null, 2) + "\n");
}

export function scanOrders(
  state: OrdersState, entries: LogEntry[], config: OrdersConfig, now: number, sinceLine?: number,
): number {
  const known = new Set(state.orders.map((order) => order.id));
  const cursor = state.cursor;
  const anchor = cursor && entries.findLast((entry) => entry.id === cursor.id);
  let added = 0;
  for (const entry of entries) {
    const eligible = sinceLine !== undefined ? entry.line >= sinceLine
      : anchor ? entry.line >= anchor.line
      : !cursor || entry.at >= cursor.at;
    if (!eligible || known.has(entry.id)) continue;
    const words = candidateWords(entry, config.owner_name, config.owner_tag);
    if (words === undefined) continue;
    known.add(entry.id);
    state.orders.push({
      id: entry.id, header: entry.header, title: entry.title, at: entry.at, words,
      firstSeenAt: now, movementAt: entry.at, status: "NEW", owner: "", note: "", evidence_line: 0,
      history: [],
    });
    added++;
  }
  const last = entries.at(-1);
  if (last && (anchor || !cursor || last.at >= cursor.at || sinceLine !== undefined)) {
    state.cursor = { id: last.id, at: last.at };
  }
  return added;
}

function ageOrder(order: Order, now: number, stallHours: number): boolean {
  let note: string;
  if (order.lastJudgedAt === undefined && order.lastError && (order.status === "NEW" || order.status === "OPEN") &&
      now - order.firstSeenAt >= 24 * HOUR) {
    note = "The judge has failed and the tracker first saw this order at least 24 hours ago.";
  } else if (order.lastJudgedAt !== undefined && (order.status === "OPEN" || order.status === "MOVING") &&
      now - order.movementAt >= stallHours * HOUR) {
    note = "The record shows no recent movement.";
  } else {
    return false;
  }
  order.status = "STALLED";
  order.note = note;
  order.history.push({ at: now, action: "clock", status: order.status, note });
  return true;
}

export function applyOrderClock(state: OrdersState, now: number, stallHours: number): boolean {
  let changed = false;
  for (const order of state.orders) {
    if (ageOrder(order, now, stallHours)) changed = true;
  }
  return changed;
}

function applyVerdict(order: Order, verdict: Verdict, evidence: LogEntry | undefined, now: number, stallHours: number) {
  order.lastJudgedAt = now;
  delete order.lastError;
  order.evidence_line = verdict.evidence_line;
  order.evidence_id = evidence?.id;
  order.owner = verdict.owner;
  order.note = verdict.note;
  if (verdict.kind !== "ORDER") {
    order.status = "NOT-AN-ORDER";
  } else if (verdict.status === "DONE" && !evidence) {
    order.status = "STALLED";
    order.note = "The judge reported completion without citing a later record it was shown.";
  } else if (verdict.status === "MOVING" && !evidence) {
    order.status = "OPEN";
    order.note = "No later record supports the reported progress.";
  } else if (verdict.status === "STALLED" && now - order.movementAt < stallHours * HOUR) {
    order.status = "OPEN";
  } else {
    order.status = verdict.status;
  }
  if (evidence && (order.status === "DONE" || order.status === "MOVING")) {
    order.movementAt = Math.max(order.movementAt, Math.min(evidence.at, now));
  }
  if (order.status === "DONE") order.doneAt = now;
  if (order.status === "DONE" || order.status === "NOT-AN-ORDER") delete order.claims;
  order.history.push({
    at: now, action: "judged", status: order.status, note: order.note,
    kind: verdict.kind, evidence_line: order.evidence_line, evidence_id: order.evidence_id,
  });
  ageOrder(order, now, stallHours);
}

function recordUsage(spend: Spend, config: OrdersConfig, result?: ProviderInvokeResult) {
  const usage = result?.usage;
  if (!usage) return;
  const inputPrice = config.input_usd_per_million;
  const outputPrice = config.output_usd_per_million;
  spend.inputTokens = usage.inputTokens;
  spend.outputTokens = usage.outputTokens;
  if (inputPrice !== undefined && outputPrice !== undefined) {
    spend.estimatedUsd = (usage.inputTokens * inputPrice + usage.outputTokens * outputPrice) / 1_000_000;
  }
}

function runGuard(command: string, root: string): boolean {
  const result = spawnSync(command, { cwd: root, shell: true, stdio: "ignore", timeout: 60_000 });
  return result.status === 0;
}

export interface JudgeOptions {
  max?: number;
  now?: () => number;
  loadJudge?: (root: string) => Promise<{ model: string; judge: OrderJudge }>;
  guard?: (command: string, root: string) => boolean;
  save?: () => Promise<void>;
}

export interface JudgeSummary {
  judged: number;
  failed: number;
  stopped?: "guard" | "failures";
}

export async function judgeOrders(
  state: OrdersState, entries: LogEntry[], config: OrdersConfig, root: string, opts: JudgeOptions = {},
): Promise<JudgeSummary> {
  const now = opts.now ?? Date.now;
  const save = opts.save ?? (async () => {});
  const summary: JudgeSummary = { judged: 0, failed: 0 };
  if (applyOrderClock(state, now(), config.stall_hours)) await save();
  const pending = state.orders.filter((order) => order.status !== "DONE" && order.status !== "NOT-AN-ORDER")
    .sort((a, b) => (a.lastAttemptAt ?? -Infinity) - (b.lastAttemptAt ?? -Infinity));
  const selected = pending.slice(0, opts.max);
  if (selected.length === 0) return summary;
  if (config.guard_command && !(opts.guard ?? runGuard)(config.guard_command, root)) {
    return { ...summary, stopped: "guard" };
  }

  let consecutiveFailures = 0;
  let backend: Awaited<ReturnType<typeof loadOrderJudge>> | undefined;
  let configError: string | undefined;
  try {
    backend = await (opts.loadJudge ?? loadOrderJudge)(root);
  } catch (error) {
    configError = error instanceof Error ? error.message : String(error);
  }
  for (const order of selected) {
    let verdict: Verdict | undefined;
    let failure = configError;
    const evidence = relevantEvidence(entries, order);
    if (backend) {
      const spend: Spend = {
        at: now(), orderId: order.id, model: backend.model,
        inputTokens: null, outputTokens: null, estimatedUsd: null,
      };
      state.spend.push(spend);
      // An interrupted request can still be billed. Leave its usage unknown.
      await save();
      try {
        const result = await backend.judge(
          `Candidate header and owner's words (JSON strings):\n${JSON.stringify({
            header: order.header.slice(0, 2000), words: order.words.slice(0, 4000), owner: config.owner_name,
          })}\n\nLater records:\n${evidence.text || "(none)"}`,
        );
        recordUsage(spend, config, result);
        if (result.error) throw new Error(result.error);
        if (result.finish_reason !== undefined && result.finish_reason !== "stop") {
          throw new Error("Judge reply did not finish normally");
        }
        verdict = validateVerdict(result.content, evidence.byLine);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
    }

    const at = now();
    order.lastAttemptAt = at;
    if (verdict) {
      applyVerdict(order, verdict, evidence.byLine.get(verdict.evidence_line), at, config.stall_hours);
      summary.judged++;
      consecutiveFailures = 0;
    } else {
      order.lastError = failure || "Judge failed";
      order.history.push({ at, action: "judge_failed", status: order.status, note: order.lastError });
      ageOrder(order, at, config.stall_hours);
      summary.failed++;
      consecutiveFailures++;
    }
    await save();
    if (consecutiveFailures === 3) return { ...summary, stopped: "failures" };
  }
  return summary;
}

// Claims coordinate workers sharing one state file. They never count as progress.
export function changeClaim(
  state: OrdersState, id: string, action: "claim" | "release", by: string, job: string, now: number,
): string {
  const order = state.orders.find((item) => item.id === id);
  if (!order) throw new Error(`Unknown order: ${id}`);
  if (order.status === "DONE" || order.status === "NOT-AN-ORDER") {
    throw new Error(`Order ${id} is closed. Reopen it before assigning work.`);
  }
  by = by.trim();
  job = job.trim();
  if (!by || !job || /[\x00-\x1f\x7f]/.test(by + job)) {
    throw new Error("Use a single line for the worker and job names.");
  }
  const claims = order.claims ?? [];
  const held = claims.find((c) => c.job === job);
  let note: string;
  if (action === "claim") {
    if (held) throw new Error(`${id} / ${job} is already claimed by ${held.by}. Check that work before starting another copy.`);
    order.claims = [...claims, { by, job }];
    note = `${by} claimed ${job}.`;
  } else {
    if (!held) throw new Error(`No worker has claimed ${id} / ${job}.`);
    if (held.by !== by) throw new Error(`${id} / ${job} belongs to ${held.by}. Check the worker name.`);
    order.claims = claims.filter((c) => c !== held);
    note = `${by} released ${job}.`;
  }
  order.history.push({ at: now, action: action === "claim" ? "claimed" : "released", status: order.status, note });
  return `${id} ${note}`;
}

export function overrideOrder(state: OrdersState, id: string, now: number, closedBy?: string): Order {
  const order = state.orders.find((item) => item.id === id);
  if (!order) throw new Error(`Unknown order: ${id}`);
  order.evidence_line = 0;
  delete order.evidence_id;
  order.movementAt = now;
  if (closedBy !== undefined) {
    order.status = "DONE";
    delete order.claims;
    order.note = closedBy;
    order.doneAt = now;
  } else {
    order.status = "OPEN";
    order.note = "Manually reopened.";
    delete order.doneAt;
    delete order.lastAttemptAt;
    delete order.lastError;
  }
  order.history.push({ at: now, action: closedBy === undefined ? "reopened" : "closed", status: order.status, note: order.note });
  return order;
}

export async function alertOnChanges(state: OrdersState, config: OrdersConfig, now: number): Promise<boolean> {
  const attention = state.orders.filter((order) => order.status === "BREACH" || order.status === "STALLED");
  // The status is part of the key: an order that goes from STALLED to BREACH is a change the owner must see.
  const keys = attention.map((order) => `${order.status} ${order.id}`).sort();
  if (JSON.stringify(keys) === JSON.stringify(state.alerted)) return false;
  const sequence = state.alertSequence + 1;
  const digest = createHash("sha256").update(keys.join(",")).digest("hex").slice(0, 12);
  const marker = `<!-- orders-alert:${sequence}:${digest} -->`;
  const log = await readFile(config.log_path, "utf8");
  if (!log.split(/\r?\n/).includes(marker)) {
    const time = new Date(now).toISOString().slice(0, 16).replace("T", " ");
    const rows = attention.map((order) => `- ${order.status} ${order.id} — ${order.title}`);
    const body = rows.length ? rows.join("\n") : "No orders need attention.";
    await appendFile(config.log_path, `\n\n## ${time} UTC ${ALERT_AUTHOR} — Orders needing attention\n\nTo: ${config.owner_name}\n\n${body}\n\n${marker}\n`);
  }
  state.alerted = keys;
  state.alertSequence = sequence;
  return true;
}

function mdCell(text: string): string {
  return text.replace(/\s+/g, " ").replace(/[\\|`*_\[\]<>]/g, "\\$&");
}

function recordShown(order: Order, lines?: ReadonlyMap<string, number>): string {
  const line = lines && order.evidence_id ? lines.get(order.evidence_id) : order.evidence_line;
  const note = order.note || (order.lastError ? "The judge has failed." : "Awaiting judgment.");
  const record = line ? `${note} [L${line}]` : note;
  if (!order.claims?.length) return record;
  return record + " Claimed: " + order.claims.map((c) => `${c.job} (${c.by})`).join(", ");
}

export function buildOrdersReport(state: OrdersState, now: number, lines?: ReadonlyMap<string, number>): string {
  const rows = REPORT_STATUSES.flatMap((status) => state.orders.filter((order) =>
    order.status === status && (status !== "DONE" || now - (order.doneAt ?? 0) <= 7 * 24 * HOUR),
  ).sort((a, b) => b.at - a.at).map((order) => [
    order.header.slice(3, 13),
    `${order.status} ${order.id} — ${order.words}`, recordShown(order, lines),
    order.owner || "—", String(Math.max(0, Math.floor((now - order.movementAt) / (24 * HOUR)))),
  ].map(mdCell).join(" | ")));
  return [
    "# Orders status", "",
    "| Date | Owner's words | What the record shows | Owner | Days since movement |",
    "| --- | --- | --- | --- | ---: |",
    ...rows.map((row) => `| ${row} |`), "",
  ].join("\n");
}

export function buildOrdersBrief(state: OrdersState, lines?: ReadonlyMap<string, number>, all = false): string {
  const counts = REPORT_STATUSES.map((status) => `${status} ${state.orders.filter((order) => order.status === status).length}`);
  const attention = ["BREACH", "STALLED"].flatMap((status) => state.orders.filter((order) => order.status === status));
  const limit = !all && attention.length > 19 ? 18 : attention.length;
  return [
    `Orders — ${counts.join(" · ")}`,
    ...attention.slice(0, limit).map((order) =>
      `${order.status} ${order.id} — ${order.title} — ${recordShown(order, lines)}`.replace(/\s+/g, " ")),
    ...(limit < attention.length
      ? [`${attention.length - limit} more. Run generalstaff orders report --all-flags to see all saved alerts.`]
      : []),
  ].join("\n");
}

export function writeOrdersReport(root: string, state: OrdersState, now: number, lines?: ReadonlyMap<string, number>): Promise<void> {
  return atomicWrite(resolve(root, "ORDERS-STATUS.md"), buildOrdersReport(state, now, lines));
}
