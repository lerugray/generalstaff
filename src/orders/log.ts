import { createHash } from "crypto";

const HEADER = /^## (\d{4}-\d{2}-\d{2}) (\d\d:\d\d) (\S+) (.+?)\s+—\s+(.+)$/;
const ZONE_OFFSETS: Record<string, string> = {
  UTC: "Z", GMT: "Z", EST: "-0500", EDT: "-0400", CST: "-0600", CDT: "-0500",
  MST: "-0700", MDT: "-0600", PST: "-0800", PDT: "-0700",
};
const ZONE_ALIASES: Record<string, string> = {
  ET: "America/New_York", CT: "America/Chicago", MT: "America/Denver", PT: "America/Los_Angeles",
};
const zoneFormatters = new Map<string, Intl.DateTimeFormat>();
export const ALERT_AUTHOR = "orders-tracker";

export interface LogEntry {
  id: string;
  line: number;
  at: number;
  header: string;
  author: string;
  title: string;
  body: string;
}

function entryTime(date: string, time: string, zone: string): number {
  const local = `${date}T${time}:00`;
  const utc = Date.parse(local + "Z");
  if (!Number.isFinite(utc) || !new Date(utc).toISOString().startsWith(local)) return NaN;
  const offset = ZONE_OFFSETS[zone.toUpperCase()] ??
    /^(?:UTC|GMT)?([+-]\d\d(?::?\d\d)?)$/i.exec(zone)?.[1] ??
    (/^Z$/i.test(zone) ? "Z" : undefined);
  if (offset) return Date.parse(local + (offset.length === 3 ? offset + ":00" : offset));

  try {
    const named = ZONE_ALIASES[zone.toUpperCase()] ?? zone;
    let formatter = zoneFormatters.get(named);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat("en", { timeZone: named, timeZoneName: "longOffset" });
      zoneFormatters.set(named, formatter);
    }
    const offsetAt = (at: number) =>
      formatter.formatToParts(at).find((part) => part.type === "timeZoneName")!.value.slice(3) || "Z";
    const first = Date.parse(local + offsetAt(utc));
    const secondOffset = offsetAt(first);
    const at = Date.parse(local + secondOffset);
    return offsetAt(at) === secondOffset ? at : NaN;
  } catch {
    return NaN;
  }
}

export function parseOrdersLog(text: string): LogEntry[] {
  const entries: LogEntry[] = [];
  const lines = text.split(/\r?\n/);
  let current: LogEntry | undefined;
  function finish(end: number) {
    if (current) current.body = lines.slice(current.line, end).join("\n").trim();
  }
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith("## ")) continue;
    const [, date, time, zone, author, title] = HEADER.exec(line.trimEnd()) ?? [];
    if (!date) continue;
    finish(index);
    current = undefined;
    const at = entryTime(date, time, zone);
    if (!Number.isFinite(at)) continue;
    current = {
      id: createHash("sha1").update(line).digest("hex").slice(0, 10),
      line: index + 1, at, header: line, author, title, body: "",
    };
    entries.push(current);
  }
  finish(lines.length);
  return entries;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function candidateWords(entry: LogEntry, ownerName: string, ownerTag: string): string | undefined {
  if (entry.author === ALERT_AUTHOR) return undefined;
  const owner = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(ownerName)}(?![\\p{L}\\p{N}])[^\\n]*?\\bverbatim\\b`, "iu");
  const quotes = entry.body.split("\n").flatMap((line) => {
    const match = owner.exec(line);
    if (!match) return [];
    const quote = /"([^"]+)"|“([^”]+)”|'([^']+)'|‘([^’]+)’|`([^`]+)`/.exec(line.slice(match.index + match[0].length));
    return quote ? [quote.slice(1).find(Boolean)!] : [];
  });
  if (quotes.length) return quotes.join("\n");
  // A tag that starts or ends with a letter or digit matches whole words only, so "@ann" is not found in "@anna".
  const before = /^[\p{L}\p{N}]/u.test(ownerTag) ? "(?<![\\p{L}\\p{N}])" : "";
  const after = /[\p{L}\p{N}]$/u.test(ownerTag) ? "(?![\\p{L}\\p{N}])" : "";
  const tag = new RegExp(`${before}${escapeRegex(ownerTag)}${after}`, "iu");
  if (tag.test(entry.header) || /\b(?:RULING|OWNER-ASK)\b/.test(entry.header)) {
    return entry.body || entry.title;
  }
}

const STOP_WORDS = new Set([
  "about", "after", "again", "also", "another", "before", "being", "between", "could",
  "every", "first", "from", "going", "have", "later", "last", "other", "owner",
  "owner-ask", "owner-words", "record", "ruling", "should", "their", "there", "these",
  "thing", "those", "through", "today", "under", "using", "verbatim", "where", "which",
  "while", "with", "without", "would", "yours",
]);

function wordsIn(text: string): string[] {
  return text.match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? [];
}

function keywords(text: string): Set<string> {
  const words = wordsIn(text).filter(
    (word) => /\p{L}/u.test(word) &&
      (word.length >= 5 || /^\p{Lu}/u.test(word) || word.toUpperCase() === word || /-\d+$/.test(word)),
  );
  return new Set(words.map((word) => word.toLowerCase()).filter((word) => !STOP_WORDS.has(word)));
}

export function relevantEvidence(
  entries: LogEntry[],
  order: { id: string; at: number; title: string; words: string },
): { text: string; byLine: Map<number, LogEntry> } {
  const anchor = entries.find((entry) => entry.id === order.id);
  const terms = keywords(`${order.title}\n${order.words}`);
  const hits = entries.flatMap((entry) => {
    const later = anchor ? entry.line > anchor.line && entry.at >= order.at : entry.at > order.at;
    // A header posted again has the same ID as its order: never offer the order its own repeat as evidence.
    if (entry.author === ALERT_AUTHOR || entry.id === order.id || !later) return [];
    const entryWords = new Set(wordsIn(`${entry.title}\n${entry.body}`).map((word) => word.toLowerCase()));
    const score = [...terms].filter((term) => entryWords.has(term)).length;
    return score ? [{ entry, score }] : [];
  });
  const top = [...hits].sort((a, b) => b.score - a.score || b.entry.line - a.entry.line).slice(0, 25);
  const newest = [...hits].sort((a, b) => b.entry.at - a.entry.at || b.entry.line - a.entry.line).slice(0, 5);
  const byLine = new Map([...top, ...newest].map(({ entry }) => [entry.line, entry]));
  const cap = Math.floor(16_000 / Math.max(byLine.size, 1)) - 2;
  const text = [...byLine.values()].map((entry) => {
    const record = `[L${entry.line}] ${entry.header}\n${entry.body}`;
    return record.length <= cap ? record : record.slice(0, cap - 1) + "…";
  }).join("\n\n");
  return { text, byLine };
}
