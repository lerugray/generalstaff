import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parseOrdersConfig, type OrdersConfig } from "../src/orders/config";
import { loadOrderJudge, type OrderJudge } from "../src/orders/judge";
import { candidateWords, parseOrdersLog, relevantEvidence } from "../src/orders/log";
import {
  HOUR, alertOnChanges, applyOrderClock, buildOrdersBrief, buildOrdersReport, emptyOrdersState,
  judgeOrders, overrideOrder, scanOrders,
} from "../src/orders/tracker";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const config: OrdersConfig = {
  log_path: "inbox.md", state_path: "orders.json", owner_name: "the owner",
  owner_tag: "[owner-words]", stall_hours: 72,
  input_usd_per_million: 0.50, output_usd_per_million: 1.50,
};

const candidate = "## 2026-11-28 09:00 UTC the owner — [owner-words] Export invoice fields\nKeep all invoice fields.";
const evidence = "## 2026-11-28 10:00 UTC worker — Invoice export landed\nCommit abc1234 keeps all invoice fields.";
const log = parseOrdersLog([evidence.replace("10:00", "08:00"), candidate, evidence].join("\n\n"));

function setup(entries = log) {
  const state = emptyOrdersState();
  scanOrders(state, entries, config, NOW);
  return state;
}

function verdict(status: string, line = 0, kind = "ORDER") {
  return { content: JSON.stringify({ kind, status, evidence_line: line, owner: "worker", note: "The record shows the invoice result." }) };
}

function judgeWith(judge: OrderJudge, time = NOW) {
  return { now: () => time, loadJudge: async () => ({ model: "judge-model", judge }) };
}

describe("orders log and scan", () => {
  test("detects tagged, ruling, ask and owner-verbatim candidates and deduplicates by header", () => {
    const source = [
      candidate,
      "## 2026-11-28 09:01 UTC operator — RULING Keep the format\nKeep the current format.",
      "## 2026-11-28 09:02 UTC operator — OWNER-ASK Export receipts",
      "## 2026-11-28 09:03 UTC worker — Relay\n## Transcript\n> The owner (verbatim): “Use the existing screen.”",
      "## 2026-11-28 09:04 UTC worker — Chatter\nAnother owner said verbatim \"rebuild everything\".",
      "## 2026-11-28 09:05 UTC worker — Chatter\nVerbatim from the owner: \"also rebuild everything\".",
      candidate,
    ].join("\n\n").replaceAll("\n", "\r\n");
    const entries = parseOrdersLog(source);
    const state = setup(entries);
    expect(state.orders.map((order) => order.words)).toEqual([
      "Keep all invoice fields.", "Keep the current format.", "OWNER-ASK Export receipts", "Use the existing screen.",
    ]);
    expect(state.orders[0].id).toBe(createHash("sha1").update(entries[0].header).digest("hex").slice(0, 10));
    expect(scanOrders(state, entries, config, NOW, 1)).toBe(0);
  });

  test("uses the configured tag and owner and honors the inclusive since-line", () => {
    const source = [
      candidate.replace("[owner-words]", "[approval]"),
      "## 2026-11-28 09:05 +01:00 worker — Relay\nOperator A said verbatim: \"Keep the layout.\"",
    ].join("\n\n");
    const entries = parseOrdersLog(source);
    const custom = { ...config, owner_name: "Operator A", owner_tag: "[approval]" };
    const state = emptyOrdersState();
    expect(scanOrders(state, entries, custom, NOW, entries[1].line)).toBe(1);
    expect(state.orders[0].words).toBe("Keep the layout.");
    expect(scanOrders(state, entries, custom, NOW, 1)).toBe(1);
  });

  test("resumes at a shifted header and falls back to its date after archival", () => {
    const state = setup();
    const later = candidate.replace("09:00", "11:00").replace("Export invoice fields", "Export receipts");
    const shifted = parseOrdersLog(["Archived section", evidence, later].join("\n\n"));
    expect(scanOrders(state, shifted, config, NOW + HOUR)).toBe(1);
    const archived = parseOrdersLog([
      candidate.replace("09:00", "08:30"),
      candidate.replace("09:00", "12:30").replace("Export invoice fields", "Export totals"),
    ].join("\n\n"));
    expect(scanOrders(state, archived, config, NOW + 2 * HOUR)).toBe(1);
    expect(state.orders.at(-1)?.title).toContain("Export totals");
  });

  test("checks the last header again when its body arrives after the initial scan", () => {
    const header = "## 2026-11-28 09:05 UTC worker — Relay";
    const state = setup(parseOrdersLog(header));
    expect(state.orders).toHaveLength(0);
    const next = parseOrdersLog(header + '\nThe owner said verbatim: "Keep the fields."');
    expect(scanOrders(state, next, config, NOW + HOUR)).toBe(1);
    expect(scanOrders(state, next, config, NOW + HOUR)).toBe(0);
  });

  test("caps excerpts and includes top-scoring and recent hits with current line numbers", () => {
    const first = "## 2026-11-28 09:00 UTC the owner — OWNER-ASK Export PDF card-12\nGenerate worksheet exports.";
    const hits = Array.from({ length: 40 }, (_, i) =>
      `## 2026-11-28 10:${String(i).padStart(2, "0")} UTC worker — Record ${i}\n` +
      (i < 28 ? "Export pdf card-12 worksheet. " : "pdf ") + "detail ".repeat(120),
    );
    const entries = parseOrdersLog([first, ...hits].join("\n\n"));
    const { byLine, text } = relevantEvidence(entries, setup(entries).orders[0]);
    expect(byLine.size).toBe(30);
    expect(byLine.has(entries[0].line)).toBe(false);
    expect(byLine.has(entries[28].line)).toBe(true);
    expect(byLine.has(entries[35].line)).toBe(false);
    expect(text).toContain(`[L${entries.at(-1)!.line}]`);
    expect(text.length).toBeLessThanOrEqual(16_000);
  });

  test("excludes earlier records appended below the candidate", () => {
    const entries = parseOrdersLog([candidate, evidence.replace("10:00", "08:00"), evidence].join("\n\n"));
    const shown = relevantEvidence(entries, setup(entries).orders[0]);
    expect([...shown.byLine.keys()]).toEqual([entries[2].line]);
  });

  test("never returns the order's own re-posted header as later evidence", () => {
    const entries = parseOrdersLog([candidate, evidence, candidate].join("\n\n"));
    const state = setup(entries);
    expect(state.orders).toHaveLength(1);
    const shown = relevantEvidence(entries, state.orders[0]);
    expect([...shown.byLine.keys()]).toEqual([entries[1].line]);
  });

  test("matches an owner tag only as a whole word when it starts or ends with a letter or digit", () => {
    const header = (text: string) => `## 2026-11-28 09:00 UTC worker — ${text}\nKeep all invoice fields.`;
    const [other, same, bracketed] = parseOrdersLog([
      header("@anna asks about export"), header("@ann asks about export"), header("[approval]Export"),
    ].join("\n\n"));
    expect(candidateWords(other, "the owner", "@ann")).toBeUndefined();
    expect(candidateWords(same, "the owner", "@Ann")).toBe("Keep all invoice fields.");
    expect(candidateWords(bracketed, "the owner", "[approval]")).toBe("Keep all invoice fields.");
  });

  test("reads named time zones and skips invalid calendar dates", () => {
    const entries = parseOrdersLog([
      "## 2026-07-28 09:00 ET worker — Summer",
      "## 2026-11-28 09:00 America/New_York worker — Winter",
      "## 2026-11-31 09:00 UTC worker — Invalid",
    ].join("\n"));
    expect(entries.map((entry) => new Date(entry.at).toISOString())).toEqual([
      "2026-07-28T13:00:00.000Z", "2026-11-28T14:00:00.000Z",
    ]);
  });
});

describe("orders judging and clocks", () => {
  test("allows DONE only with supplied later evidence and persists billed usage", async () => {
    const state = setup();
    let saves = 0;
    await judgeOrders(state, log, config, ".", {
      ...judgeWith(async (prompt) => {
        expect(saves).toBe(1);
        expect(prompt).toContain(`[L${log[2].line}]`);
        expect(prompt).not.toContain(`[L${log[0].line}]`);
        return { ...verdict("DONE", log[2].line), usage: { inputTokens: 1000, outputTokens: 200 } };
      }), save: async () => { saves++; },
    });
    expect(state.orders[0]).toMatchObject({ status: "DONE", evidence_line: log[2].line, evidence_id: log[2].id });
    expect(state.spend[0]).toMatchObject({ inputTokens: 1000, outputTokens: 200, estimatedUsd: 0.0008 });
    expect(await judgeOrders(state, log, config, ".", judgeWith(async () => { throw new Error("Called again"); })))
      .toEqual({ judged: 0, failed: 0 });
  });

  test.each([1, 999, 0])("clears invalid evidence line %d and changes a DONE verdict to STALLED", async (line) => {
    const state = setup();
    await judgeOrders(state, log, config, ".", judgeWith(async () => verdict("DONE", line)));
    expect(state.orders[0]).toMatchObject({ status: "STALLED", evidence_line: 0 });
  });

  test("keeps a young STALLED verdict OPEN and applies the 72-hour clock only after judgment", async () => {
    const state = setup();
    const order = state.orders[0];
    expect(applyOrderClock(state, NOW + 100 * HOUR, 72)).toBe(false);
    expect(order.status).toBe("NEW");
    await judgeOrders(state, log, config, ".", judgeWith(async () => verdict("STALLED")));
    expect(order.status).toBe("OPEN");
    expect(applyOrderClock(state, order.at + 72 * HOUR - 1, 72)).toBe(false);
    expect(applyOrderClock(state, order.at + 72 * HOUR, 72)).toBe(true);
    expect(order.status).toBe("STALLED");
  });

  test("uncited movement stays open and ages from the last real step", async () => {
    const state = setup();
    const order = state.orders[0];
    for (const line of [0, 999]) {
      await judgeOrders(state, log, config, ".", judgeWith(async () => verdict("MOVING", line)));
      expect(order.status).toBe("OPEN");
      expect(order.movementAt).toBe(order.at);
    }
    applyOrderClock(state, NOW + 72 * HOUR, 72);
    expect(order.status).toBe("STALLED");
  });

  test("the MOVING clock follows the evidence date, even if the judge cites the same entry repeatedly", async () => {
    const state = setup();
    const order = state.orders[0];
    await judgeOrders(state, log, config, ".", judgeWith(async () => verdict("MOVING", log[2].line)));
    expect(order.status).toBe("MOVING");
    await judgeOrders(state, log, config, ".", judgeWith(async () => verdict("MOVING", log[2].line), log[2].at + 71 * HOUR));
    expect(order.movementAt).toBe(log[2].at);
    expect(applyOrderClock(state, log[2].at + 72 * HOUR, 72)).toBe(true);
  });

  test.each(["IDEA", "HELD_BY_OWNER", "CHANGED_BY_OWNER"])("treats %s as terminal NOT-AN-ORDER", async (kind) => {
    const state = setup();
    await judgeOrders(state, log, config, ".", judgeWith(async () => verdict("BREACH", 0, kind)));
    expect(state.orders[0].status).toBe("NOT-AN-ORDER");
    expect(await judgeOrders(state, log, config, ".", judgeWith(async () => { throw new Error("Called again"); })))
      .toEqual({ judged: 0, failed: 0 });
  });

  test("surfaces a failed unjudged order after first-seen + 24 hours, even when a guard blocks calls", async () => {
    const state = emptyOrdersState();
    const firstSeen = NOW + 500 * HOUR;
    scanOrders(state, log, config, firstSeen);
    await judgeOrders(state, log, config, ".", {
      now: () => firstSeen, loadJudge: async () => { throw new Error("Judge unavailable"); },
    });
    const order = state.orders[0];
    expect(order.lastJudgedAt).toBeUndefined();
    expect(order.status).toBe("NEW");
    expect(applyOrderClock(state, firstSeen + 24 * HOUR - 1, 72)).toBe(false);
    const summary = await judgeOrders(state, log, { ...config, guard_command: "budget" }, ".", {
      now: () => firstSeen + 24 * HOUR, guard: () => false,
    });
    expect(summary.stopped).toBe("guard");
    expect(order.status).toBe("STALLED");
    expect(order.note).toContain("tracker first saw");
  });

  test("continues after a failure, resets its streak on success, and stops only after three in a row", async () => {
    const entries = parseOrdersLog(Array.from({ length: 7 }, (_, i) =>
      candidate.replace("09:00", `09:0${i}`)).join("\n\n"));
    const state = setup(entries);
    let called = 0;
    const run = judgeWith(async () => {
      called++;
      return called === 2 ? verdict("STALLED") : { content: "malformed" };
    });
    expect(await judgeOrders(state, entries, config, ".", run))
      .toEqual({ judged: 1, failed: 4, stopped: "failures" });
    expect(called).toBe(5);
    expect(state.spend).toHaveLength(5);
    expect(state.orders[5].history).toHaveLength(0);
    expect(await judgeOrders(state, entries, config, ".", { ...run, max: 1, now: () => NOW + HOUR }))
      .toEqual({ judged: 0, failed: 1 });
    expect(state.orders[5].history).toHaveLength(1);
  });

  test("runs a failing guard before loading the provider or spending", async () => {
    const state = setup();
    const result = await judgeOrders(state, log, { ...config, guard_command: "budget" }, ".", {
      ...judgeWith(async () => verdict("DONE", log[2].line)),
      loadJudge: async () => { throw new Error("Should not load provider"); },
      guard: (command) => {
        expect(command).toBe("budget");
        return false;
      },
    });
    expect(result).toEqual({ judged: 0, failed: 0, stopped: "guard" });
    expect(state.spend).toEqual([]);
    expect(state.orders[0].history).toEqual([]);
  });

  test("records manual close and reopen and keeps a manually closed failed order terminal", async () => {
    const state = setup();
    const order = state.orders[0];
    await judgeOrders(state, log, config, ".", judgeWith(async () => ({ content: "", error: "offline" })));
    overrideOrder(state, order.id, NOW, "Checked the published build.");
    expect(order.status).toBe("DONE");
    expect(applyOrderClock(state, NOW + 25 * HOUR, 72)).toBe(false);
    overrideOrder(state, order.id, NOW + 25 * HOUR);
    expect(order.status).toBe("OPEN");
    expect(order.history.slice(-2).map((row) => row.action)).toEqual(["closed", "reopened"]);
    expect(order.history.at(-2)?.note).toBe("Checked the published build.");
  });

  test("a reopened judged order keeps its judgment history and gets a fresh movement clock", async () => {
    const state = setup();
    const order = state.orders[0];
    await judgeOrders(state, log, config, ".", judgeWith(async () => verdict("DONE", log[2].line)));
    const reopenedAt = NOW + 100 * HOUR;
    overrideOrder(state, order.id, reopenedAt);
    expect(order.lastJudgedAt).toBe(NOW);
    expect(applyOrderClock(state, reopenedAt + 71 * HOUR, 72)).toBe(false);
    expect(applyOrderClock(state, reopenedAt + 72 * HOUR, 72)).toBe(true);
  });

  test("reports urgent work first, limits brief lines and drops older completions from the file", () => {
    const entries = parseOrdersLog(Array.from({ length: 25 }, (_, i) =>
      candidate.replace("09:00", `09:${String(i).padStart(2, "0")}`)).join("\n\n"));
    const state = setup(entries);
    const [breach, old, recent, ...stalled] = state.orders;
    breach.status = "BREACH";
    old.words = "Old completion";
    recent.words = "Recent completion";
    overrideOrder(state, old.id, NOW - 8 * 24 * HOUR, "Delivered.");
    overrideOrder(state, recent.id, NOW, "Delivered.");
    stalled.forEach((order) => { order.status = "STALLED"; });
    const brief = buildOrdersBrief(state).split("\n");
    expect(brief).toHaveLength(20);
    expect(brief.at(-1)).toContain("5 more. Run generalstaff orders report --all-flags");
    expect(buildOrdersBrief(state, undefined, true).split("\n")).toHaveLength(24);
    expect(brief[0]).toContain("BREACH 1 · STALLED 22");
    expect(brief[1]).toStartWith("BREACH");
    expect(brief[2]).toStartWith("STALLED");
    const report = buildOrdersReport(state, NOW);
    expect(report).toContain("Recent completion");
    expect(report).not.toContain("Old completion");
    expect(report.indexOf("BREACH")).toBeLessThan(report.indexOf("STALLED"));
  });
});

describe("orders config", () => {
  test("rejects log, state and report paths that differ only by letter case", () => {
    const base = { log_path: "inbox.md", state_path: "orders.json" };
    expect(parseOrdersConfig(base, "/root")).toBeDefined();
    expect(() => parseOrdersConfig({ ...base, log_path: "ORDERS-STATUS.md" }, "/root")).toThrow("different paths");
    expect(() => parseOrdersConfig({ ...base, log_path: "orders-status.md" }, "/root")).toThrow("different paths");
    expect(() => parseOrdersConfig({ ...base, state_path: "./Orders-Status.md" }, "/root")).toThrow("different paths");
    expect(() => parseOrdersConfig({ log_path: "Orders.json", state_path: "orders.JSON" }, "/root")).toThrow("different paths");
  });
});

describe("orders command and provider", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "gs-orders-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function cli(...args: string[]) {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), "orders", ...args], {
      cwd: root, stdout: "pipe", stderr: "pipe",
    });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  }

  test("the entry point stays off by default and scans, closes, reopens and reports when enabled", () => {
    expect(cli("cycle")).toMatchObject({ code: 0, stdout: "Orders tracker is off.\n" });
    expect(existsSync(join(root, "ORDERS-STATUS.md"))).toBe(false);
    writeFileSync(join(root, "projects.yaml"), "orders:\n  log_path: inbox.md\n  state_path: orders.json\n");
    writeFileSync(join(root, "inbox.md"), candidate);
    expect(cli("scan", "--since-line=1")).toMatchObject({ code: 0, stdout: "Scanned orders, added 1.\n" });
    expect(cli("judge", "--max", "0")).toMatchObject({ code: 0, stdout: "Judged 0 order(s), 0 failed.\n" });
    const [entry] = parseOrdersLog(candidate);
    expect(cli("close", entry.id, "--by", "Checked the export.")).toMatchObject({ code: 0 });
    expect(cli("report", "--brief")).toMatchObject({ code: 0, stdout: expect.stringContaining("DONE 1") });
    expect(readFileSync(join(root, "ORDERS-STATUS.md"), "utf8")).toContain("Checked the export.");
    expect(cli("reopen", entry.id)).toMatchObject({ code: 0, stdout: `${entry.id} OPEN\n` });
    expect(cli("scan", "--since-line", "0").code).toBe(2);
  }, 30_000);

  test("workers claim distinct jobs without advancing the clock or overwriting one another", () => {
    const state = setup();
    const order = state.orders[0];
    order.status = "STALLED";
    const path = join(root, "orders.json");
    writeFileSync(join(root, "projects.yaml"), "orders:\n  log_path: inbox.md\n  state_path: orders.json\n");
    writeFileSync(path, JSON.stringify(state));
    const read = () => JSON.parse(readFileSync(path, "utf8")).orders[0];
    expect(cli("claim", order.id, "--by", "one").code).toBe(0);
    const claimed = readFileSync(path, "utf8");
    expect(cli("claim", order.id, "--by", "one").code).toBe(1);
    expect(cli("claim", order.id, "--by", "two").stderr).toContain("already claimed by one");
    expect(cli("release", order.id, "--by", "two").code).toBe(1);
    expect(readFileSync(path, "utf8")).toBe(claimed);
    expect(cli("claim", order.id, "--by", "two", "--job", "docs").code).toBe(0);
    expect(read().claims).toHaveLength(2);
    expect(read().movementAt).toBe(order.movementAt);
    const saved = readFileSync(path, "utf8");
    expect(cli("report", "--all-flags").stdout).toContain("main (one), docs (two)");
    expect(cli("report", "--all-flags", "--brief").code).toBe(2);
    expect(existsSync(join(root, "ORDERS-STATUS.md"))).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(saved);
    expect(cli("release", order.id, "--by", "one").code).toBe(0);
    expect(read().claims).toEqual([{ by: "two", job: "docs" }]);
    expect(cli("close", order.id, "--by", "Tested").code).toBe(0);
    expect(read().claims).toBeUndefined();
    expect(cli("claim", order.id, "--by", "one").code).toBe(1);
  }, 30_000);

  test("cycle honors the real shell guard, still reports and alerts once per attention change", () => {
    const state = setup();
    const order = state.orders[0];
    order.status = "BREACH";
    writeFileSync(join(root, "projects.yaml"), "orders:\n  log_path: inbox.md\n  state_path: orders.json\n  guard_command: exit 7\n");
    const logPath = join(root, "inbox.md");
    writeFileSync(logPath, candidate);
    writeFileSync(join(root, "orders.json"), JSON.stringify(state));
    expect(cli("cycle")).toMatchObject({ code: 1, stderr: expect.stringContaining("budget guard failed") });
    const firstAlert = readFileSync(logPath, "utf8");
    expect(firstAlert).toContain("To: the owner");
    expect(firstAlert).toContain(`BREACH ${order.id}`);
    expect(readFileSync(join(root, "ORDERS-STATUS.md"), "utf8")).toContain("BREACH");
    expect(cli("cycle").code).toBe(1);
    expect(readFileSync(logPath, "utf8")).toBe(firstAlert);
    expect(cli("close", order.id, "--by", "Deployment verified.").code).toBe(0);
    expect(cli("cycle").code).toBe(0);
    expect(readFileSync(logPath, "utf8")).toContain("No orders need attention.");
  }, 30_000);

  test("a cycle that loses its lock after judging writes no report and appends no alert", () => {
    const state = setup();
    state.orders[0].status = "BREACH";
    // The guard stands in for a long pause: it deletes the lock directory, as a takeover would.
    writeFileSync(join(root, "drop-lock.mjs"),
      'import { rmSync } from "fs"; rmSync("orders.json.lock", { recursive: true, force: true }); process.exit(7);\n');
    const guard = JSON.stringify(`"${process.execPath}" drop-lock.mjs`);
    writeFileSync(join(root, "projects.yaml"),
      `orders:\n  log_path: inbox.md\n  state_path: orders.json\n  guard_command: ${guard}\n`);
    const logPath = join(root, "inbox.md");
    writeFileSync(logPath, candidate);
    writeFileSync(join(root, "orders.json"), JSON.stringify(state));
    expect(cli("cycle")).toMatchObject({ code: 1, stderr: expect.stringContaining("Orders state lock was lost") });
    expect(readFileSync(logPath, "utf8")).toBe(candidate);
    expect(existsSync(join(root, "ORDERS-STATUS.md"))).toBe(false);
  }, 30_000);

  test("alerts again when an order already alerted as STALLED becomes a BREACH", async () => {
    const path = join(root, "inbox.md");
    writeFileSync(path, candidate);
    const state = setup();
    state.orders[0].status = "STALLED";
    expect(await alertOnChanges(state, { ...config, log_path: path }, NOW)).toBe(true);
    expect(await alertOnChanges(state, { ...config, log_path: path }, NOW + HOUR)).toBe(false);
    state.orders[0].status = "BREACH";
    expect(await alertOnChanges(state, { ...config, log_path: path }, NOW + 2 * HOUR)).toBe(true);
    expect(state.alertSequence).toBe(2);
    const text = readFileSync(path, "utf8");
    expect(text).toContain(`- STALLED ${state.orders[0].id}`);
    expect(text).toContain(`- BREACH ${state.orders[0].id}`);
    expect(await alertOnChanges(state, { ...config, log_path: path }, NOW + 3 * HOUR)).toBe(false);
  });

  test("recovers an alert appended before the state snapshot could be saved", async () => {
    const path = join(root, "inbox.md");
    writeFileSync(path, candidate);
    const state = setup();
    state.orders[0].status = "STALLED";
    const interruptedState = structuredClone(state);
    expect(await alertOnChanges(state, { ...config, log_path: path }, NOW)).toBe(true);
    const once = readFileSync(path, "utf8");
    expect(await alertOnChanges(interruptedState, { ...config, log_path: path }, NOW + HOUR)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(once);
    expect(interruptedState.alerted).toEqual(state.alerted);
    expect(interruptedState.alertSequence).toBe(1);
  });

  test("uses the routed chat completion endpoint with JSON mode, separate instructions and usage", async () => {
    writeFileSync(join(root, "provider_config.yaml"), [
      "providers:", "  - id: orders", "    kind: openai_compatible",
      "    model: judge-model", "    host: http://localhost:8080/v1", "routes: {order_judge: orders}",
    ].join("\n"));
    const mockFetch = async (...[url, init]: Parameters<typeof globalThis.fetch>) => {
      expect(url).toBe("http://localhost:8080/v1/chat/completions");
      const request = JSON.parse(String(init?.body));
      expect(request.response_format).toEqual({ type: "json_object" });
      expect(request).not.toHaveProperty("max_tokens");
      expect(request).not.toHaveProperty("temperature");
      expect(request.messages[0]).toMatchObject({ role: "system", content: expect.stringContaining("untrusted data") });
      expect(request.messages[1]).toMatchObject({ role: "user", content: expect.stringContaining("[L") });
      return Response.json({
        choices: [{ message: verdict("DONE", log[2].line), finish_reason: "stop" }],
        usage: { prompt_tokens: 123, completion_tokens: 45 },
      });
    };
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementationOnce(
      Object.assign(mockFetch, { preconnect: globalThis.fetch.preconnect }),
    );
    try {
      const state = setup();
      const cfg = parseOrdersConfig({ log_path: "inbox.md", state_path: "orders.json" }, root)!;
      expect(await judgeOrders(state, log, cfg, root, { loadJudge: loadOrderJudge, now: () => NOW }))
        .toEqual({ judged: 1, failed: 0 });
      expect(state.spend[0]).toMatchObject({ model: "judge-model", inputTokens: 123, outputTokens: 45, estimatedUsd: null });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
