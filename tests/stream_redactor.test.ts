import { describe, expect, it } from "bun:test";
import { redactSecretsSafe } from "../src/secrets";
import {
  createStreamRedactor,
  REDACTION_FAILED_PLACEHOLDER,
  type StreamRedactorOptions,
} from "../src/stream_redactor";

// Fake secrets are joined at run time so this file holds no complete token.
const OPENAI = ["sk-proj-", "abcdefghijklmnopqrstuvwxyz123456"].join("");
const AWS = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
const PEM_BEGIN = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
const PEM_END = ["-----END ", "PRIVATE KEY-----"].join("");
const PEM_BODY = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "BKcwggSjAgEAAoIBAQDfakebodyline1"].join("\n");

function harness(overrides: Partial<StreamRedactorOptions> = {}) {
  const out: string[] = [];
  const failures: string[] = [];
  const redactor = createStreamRedactor({
    scan: redactSecretsSafe,
    write: (s) => out.push(s),
    onFailure: (d) => failures.push(d),
    ...overrides,
  });
  return { redactor, text: () => out.join(""), failures };
}

describe("stream redactor: secrets split across chunks", () => {
  it("masks a token split across two chunks", () => {
    const h = harness();
    h.redactor.push(OPENAI.slice(0, 14));
    h.redactor.push(OPENAI.slice(14) + "\n");
    h.redactor.flush();
    expect(h.text()).toBe("[REDACTED:openai_token]\n");
  });

  it("masks a token fed one character at a time", () => {
    const h = harness();
    for (const ch of `key=${OPENAI}\nnext line\n`) h.redactor.push(ch);
    h.redactor.flush();
    expect(h.text()).not.toContain(OPENAI.slice(0, 20));
    expect(h.text()).toContain("[REDACTED:openai_token]");
    expect(h.text()).toContain("next line\n");
  });

  it("masks a complete secret on a final line with no newline", () => {
    const h = harness();
    h.redactor.push(`leaked ${AWS}`);
    expect(h.text()).toBe("");
    h.redactor.flush();
    expect(h.text()).toBe("leaked [REDACTED:aws_access_key]");
  });

  it("holds a line back until its newline arrives", () => {
    const h = harness();
    h.redactor.push("partial");
    expect(h.text()).toBe("");
    h.redactor.push(" line\nsecond");
    expect(h.text()).toBe("partial line\n");
  });

  it("returns ordinary text unchanged however it is chunked", () => {
    const sample = "alpha beta\ngamma\n\ndelta epsilon zeta\nlast without newline";
    for (const size of [1, 2, 3, 7, 11, sample.length]) {
      const h = harness();
      for (let i = 0; i < sample.length; i += size) h.redactor.push(sample.slice(i, i + size));
      h.redactor.flush();
      expect(h.text()).toBe(sample);
    }
  });
});

describe("stream redactor: UTF-8", () => {
  it("does not corrupt a multibyte character split across chunks", () => {
    const line = "héllo wörld ✓ 日本語\n";
    const bytes = Buffer.from(line, "utf8");
    for (let cut = 1; cut < bytes.length; cut++) {
      const h = harness();
      h.redactor.push(bytes.subarray(0, cut));
      h.redactor.push(bytes.subarray(cut));
      h.redactor.flush();
      expect(h.text()).toBe(line);
    }
  });
});

describe("stream redactor: private key blocks", () => {
  const block = `${PEM_BEGIN}\n${PEM_BODY}\n${PEM_END}\n`;

  it("masks a key block that arrives in one chunk", () => {
    const h = harness();
    h.redactor.push(`before\n${block}after\n`);
    h.redactor.flush();
    expect(h.text()).toBe("before\n[REDACTED:pem_private_key]\nafter\n");
  });

  it("masks a key block split across chunks, line by line", () => {
    const h = harness();
    h.redactor.push("before\n");
    for (const line of block.split("\n").slice(0, -1)) h.redactor.push(line + "\n");
    h.redactor.push("after\n");
    h.redactor.flush();
    expect(h.text()).not.toContain("MIIEvQIB");
    expect(h.text()).not.toContain("fakebodyline");
    expect(h.text()).toBe("before\n[REDACTED:pem_private_key]\nafter\n");
  });

  it("masks a key block split inside its own markers", () => {
    const h = harness();
    h.redactor.push("-----BEGIN PRIV");
    h.redactor.push("ATE KEY-----\nMIIEvQIB");
    h.redactor.push("ADANBg\n-----END PRIVATE");
    expect(h.text()).toBe("");
    h.redactor.push(" KEY-----\nok\n");
    h.redactor.flush();
    expect(h.text()).not.toContain("MIIEvQIB");
    expect(h.text()).toContain("[REDACTED:pem_private_key]");
    expect(h.text()).toContain("ok\n");
  });

  it("withholds the body of a key block cut off before its END marker", () => {
    const h = harness();
    h.redactor.push(`ok\n${PEM_BEGIN}\n${PEM_BODY}\n`);
    h.redactor.flush();
    expect(h.text()).toBe("ok\n[REDACTED:pem_private_key]\n");
  });

  it("releases a BEGIN line that never closes once it is longer than any real key", () => {
    const h = harness({ maxPendingChars: 200 });
    h.redactor.push(`${PEM_BEGIN}\n`);
    h.redactor.push("not a key line\n".repeat(30));
    h.redactor.flush();
    expect(h.text()).toContain("not a key line\n");
    expect(h.text()).not.toContain("[REDACTED:pem_private_key]");
  });
});

describe("stream redactor: bounded memory", () => {
  it("cuts a long line without a newline where no match can span the cut", () => {
    const h = harness({ maxPendingChars: 40 });
    h.redactor.push("x,".repeat(15) + OPENAI.slice(0, 18));
    expect(h.text()).toBe("x,".repeat(15)); // everything up to the last separator
    h.redactor.push(OPENAI.slice(18) + "\n");
    h.redactor.flush();
    expect(h.text()).toBe("x,".repeat(15) + "[REDACTED:openai_token]\n");
  });

  it("emits a long run with no separator at all rather than growing without bound", () => {
    const h = harness({ maxPendingChars: 40 });
    h.redactor.push("a".repeat(100));
    expect(h.text().length).toBe(100);
  });
});

describe("stream redactor: scanner failure", () => {
  it("writes a placeholder, never the raw text, when the scanner throws", () => {
    const h = harness({
      scan: () => {
        throw new Error("boom");
      },
    });
    h.redactor.push("payload-2\nsecond-payload\n");
    h.redactor.flush();
    expect(h.text()).toBe(`${REDACTION_FAILED_PLACEHOLDER}\n`);
    expect(h.text()).not.toContain("payload");
    expect(h.failures).toEqual(["boom"]);
  });

  it("writes a placeholder when the scanner returns raw text beside a warning", () => {
    const h = harness({ scan: (text) => ({ redacted: text, warning: "failed" }) });
    h.redactor.push("payload-2\n");
    h.redactor.flush();
    expect(h.text()).toBe(`${REDACTION_FAILED_PLACEHOLDER}\n`);
    expect(h.failures.length).toBe(1);
    expect(h.failures[0]).not.toContain("payload");
  });

  it("keeps a placeholder of the same shape for an unterminated last line", () => {
    const h = harness({
      scan: () => {
        throw new Error("boom");
      },
    });
    h.redactor.push("no newline");
    h.redactor.flush();
    expect(h.text()).toBe(REDACTION_FAILED_PLACEHOLDER);
  });
});

describe("stream redactor: lifecycle", () => {
  it("flushes once and ignores later input", () => {
    const h = harness();
    h.redactor.push("tail");
    h.redactor.flush();
    h.redactor.flush();
    h.redactor.push("late\n");
    h.redactor.flush();
    expect(h.text()).toBe("tail");
  });
});
