import { readFile } from "fs/promises";
import { join } from "path";
import { parseArgs } from "util";
import { parse } from "yaml";
import { acquireLock } from "../co_seat/lock";
import { parseOrdersConfig } from "./config";
import { parseOrdersLog } from "./log";
import {
  alertOnChanges, applyOrderClock, buildOrdersBrief, changeClaim, judgeOrders, loadOrdersState,
  overrideOrder, saveOrdersState, scanOrders, writeOrdersReport,
} from "./tracker";

const USAGE = `Usage:
  generalstaff orders scan [--since-line N]
  generalstaff orders judge [--max N]
  generalstaff orders report [--brief | --all-flags]
  generalstaff orders claim ID --by WORKER [--job NAME]
  generalstaff orders release ID --by WORKER [--job NAME]
  generalstaff orders close ID --by "evidence"
  generalstaff orders reopen ID
  generalstaff orders cycle`;

async function readIfPresent(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function integerOption(value: unknown, flag: string, min: number): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (typeof value !== "string" || !/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min) {
    throw new Error(`${flag} requires an integer of at least ${min}`);
  }
  return number;
}

function parseCommand(args: string[]) {
  const [command, ...rest] = args;
  if (!["scan", "judge", "report", "close", "reopen", "claim", "release", "cycle"].includes(command)) {
    throw new Error(`Unknown orders command: ${command}`);
  }
  const assignment = command === "claim" || command === "release";
  const manual = assignment || command === "close" || command === "reopen";
  const { values, positionals } = parseArgs({
    args: rest, strict: true, allowPositionals: manual,
    options: {
      ...(command === "scan" ? { "since-line": { type: "string" as const } } : {}),
      ...(command === "judge" ? { max: { type: "string" as const } } : {}),
      ...(command === "report" ? { brief: { type: "boolean" as const }, "all-flags": { type: "boolean" as const } } : {}),
      ...(assignment ? { job: { type: "string" as const } } : {}),
      ...(assignment || command === "close" ? { by: { type: "string" as const } } : {}),
    },
  });
  if (manual && positionals.length !== 1) throw new Error(`${command} requires one order ID`);
  const by = typeof values.by === "string" ? values.by.trim() : undefined;
  if (values.brief && values["all-flags"]) throw new Error("Choose --brief or --all-flags.");
  if (assignment && !by) throw new Error(`${command} requires --by WORKER`);
  if (command === "close" && !by) throw new Error("close requires --by evidence");
  return {
    command, id: positionals[0], by, job: String(values.job ?? "main"), all: !!values["all-flags"], brief: values.brief === true,
    sinceLine: integerOption(values["since-line"], "--since-line", 1), max: integerOption(values.max, "--max", 0),
  };
}

export async function runOrdersCli(args: string[], root: string): Promise<number> {
  if (args.length === 0 || args[0] === "help" || args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  let options: ReturnType<typeof parseCommand>;
  try {
    options = parseCommand(args);
  } catch (error) {
    console.error(`Orders: ${(error as Error).message}\n${USAGE}`);
    return 2;
  }

  try {
    const raw = parse(await readIfPresent(join(root, "projects.yaml"))) as { orders?: unknown } | null;
    const config = parseOrdersConfig(raw?.orders, root);
    if (!config) {
      console.log("Orders tracker is off.");
      return 0;
    }
    if (options.all) {
      const saved = await loadOrdersState(config.state_path);
      console.log(buildOrdersBrief(saved, undefined, true));
      return 0;
    }
    const lock = acquireLock(`${config.state_path}.lock`, { tickMs: 60_000 });
    if (!lock.ok) throw new Error(`Orders state is busy (${lock.reason})`);
    const heartbeat = setInterval(() => {
      if (lock.handle.verify()) lock.handle.touch();
    }, 15_000);
    try {
      const state = await loadOrdersState(config.state_path);
      const requireLock = () => {
        if (!lock.handle.verify()) throw new Error("Orders state lock was lost");
      };
      const save = () => {
        requireLock();
        return saveOrdersState(config.state_path, state);
      };
      const now = Date.now();
      if (options.command === "claim" || options.command === "release") {
        const line = changeClaim(state, options.id, options.command, options.by!, options.job, now);
        await save();
        console.log(line);
        return 0;
      }
      if (options.command === "close" || options.command === "reopen") {
        const order = overrideOrder(state, options.id, now, options.by);
        await save();
        console.log(`${order.id} ${order.status}`);
        return 0;
      }

      const entries = parseOrdersLog(await readIfPresent(config.log_path));
      if (options.command === "scan" || options.command === "cycle") {
        const added = scanOrders(state, entries, config, now, options.sinceLine);
        applyOrderClock(state, now, config.stall_hours);
        await save();
        console.log(`Scanned orders, added ${added}.`);
      }
      let stopped = false;
      if (options.command === "judge" || options.command === "cycle") {
        const summary = await judgeOrders(state, entries, config, root, { max: options.max, save });
        stopped = summary.stopped !== undefined;
        console.log(`Judged ${summary.judged} order(s), ${summary.failed} failed.`);
        if (summary.stopped === "guard") console.error("Orders judging stopped because the budget guard failed.");
        if (summary.stopped === "failures") console.error("Orders judging stopped after three consecutive failures.");
        if (summary.failed) {
          const latest = state.orders.filter((order) => order.lastError).sort((a, b) => b.lastAttemptAt! - a.lastAttemptAt!)[0];
          console.error(`Last judge error: ${latest?.lastError}`);
        }
      }
      if (options.command === "report" || options.command === "cycle") {
        const reportedAt = Date.now();
        if (applyOrderClock(state, reportedAt, config.stall_hours)) await save();
        const lines = new Map(entries.map((entry) => [entry.id, entry.line]));
        requireLock();
        await writeOrdersReport(root, state, reportedAt, lines);
        console.log(options.brief ? buildOrdersBrief(state, lines) : "Wrote ORDERS-STATUS.md.");
        if (options.command === "cycle") {
          requireLock();
          if (await alertOnChanges(state, config, reportedAt)) await save();
        }
      }
      return stopped ? 1 : 0;
    } finally {
      clearInterval(heartbeat);
      lock.handle.release();
    }
  } catch (error) {
    console.error(`Orders: ${(error as Error).message}`);
    return 1;
  }
}
