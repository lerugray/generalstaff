// GeneralStaff — streaming secret redaction for subprocess output.
//
// A child process writes to a pipe in arbitrary pieces: a 64 KiB pipe buffer,
// a write(2) boundary, an interleave with the other stream. Scanning each
// piece alone lets a secret that straddles two pieces slip through as two
// harmless-looking halves. This wrapper holds output back until a piece of
// text is safe to scan on its own, scans it, and passes only the scanner's
// result on. It never passes unscanned text on.
//
// The scanner is injected (src/engineer.ts passes redactSecretsSafe) so this
// module has no imports of its own and can be tested without a subprocess.

import { StringDecoder } from "string_decoder";

export interface StreamScanResult {
  redacted: string;
  /** Present when the scanner failed and `redacted` is not trustworthy. */
  warning?: string;
}

export interface StreamRedactorOptions {
  /** The secret scanner. A throw or a `warning` is treated as a failure. */
  scan: (text: string) => StreamScanResult;
  /** Receives redacted text only, in order. */
  write: (text: string) => void;
  /** Called on every failed scan; the caller de-duplicates. Never gets output text. */
  onFailure?: (detail: string) => void;
  /**
   * Bound on text held back without a newline (and on a held PEM block), in
   * UTF-16 code units. Default 256 KiB. Tests shrink it.
   */
  maxPendingChars?: number;
}

export interface StreamRedactor {
  push(chunk: Buffer | string): void;
  /** Scan and write everything still held. Idempotent; later pushes are ignored. */
  flush(): void;
}

/** Written in place of any text the scanner could not be trusted with. */
export const REDACTION_FAILED_PLACEHOLDER = "[REDACTED:redaction_failed]";
const PEM_PLACEHOLDER = "[REDACTED:pem_private_key]";

export const DEFAULT_MAX_PENDING_CHARS = 256 * 1024;
// A private key is a few KiB. A block held this long is not one.
const MAX_PEM_HOLD_CHARS = 64 * 1024;

// Mirrors the markers in src/secrets.ts (kept local so this module imports nothing).
const PEM_BEGIN = /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/;
const PEM_END = /-----END (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/;
// Characters that can sit inside one secret-shaped match: token characters,
// plus whitespace (the "Bearer <token>" form). A forced cut is made only after
// a character outside this set, so it never lands inside a match.
const MATCH_INTERIOR = /[A-Za-z0-9_.~+/=\s-]/;

export function createStreamRedactor(opts: StreamRedactorOptions): StreamRedactor {
  const decoder = new StringDecoder("utf8");
  const maxPending = opts.maxPendingChars ?? DEFAULT_MAX_PENDING_CHARS;
  const maxPemHold = Math.min(MAX_PEM_HOLD_CHARS, maxPending);
  let pending = "";
  let finished = false;

  function emit(text: string): void {
    if (text === "") return;
    let out: string;
    try {
      const result = opts.scan(text);
      if (result.warning) {
        // redactSecretsSafe returns the raw input beside its warning.
        opts.onFailure?.("the scanner reported a failure");
        out = placeholderFor(text);
      } else {
        out = result.redacted;
      }
    } catch (err) {
      opts.onFailure?.(err instanceof Error ? err.message : String(err));
      out = placeholderFor(text);
    }
    opts.write(out);
  }

  function placeholderFor(text: string): string {
    return REDACTION_FAILED_PLACEHOLDER + (text.endsWith("\n") ? "\n" : "");
  }

  function drain(final: boolean): void {
    for (;;) {
      const begin = PEM_BEGIN.exec(pending);
      if (begin) {
        const lineStart = pending.lastIndexOf("\n", begin.index) + 1;
        if (lineStart > 0) {
          // Lines before the block carry no key material.
          emit(pending.slice(0, lineStart));
          pending = pending.slice(lineStart);
          continue;
        }
        const afterBegin = begin.index + begin[0].length;
        const end = PEM_END.exec(pending.slice(afterBegin));
        if (end) {
          const blockEnd = afterBegin + end.index + end[0].length;
          emit(pending.slice(0, blockEnd));
          pending = pending.slice(blockEnd);
          continue;
        }
        if (final) {
          // A key cut off mid-block: nothing after BEGIN is safe to write.
          emit(pending.slice(0, begin.index));
          opts.write(PEM_PLACEHOLDER + "\n");
          pending = "";
          return;
        }
        if (pending.length <= maxPemHold) return; // hold until the END marker arrives
        // Longer than any real key, so not a key block: treat it as ordinary text.
      }

      const nl = pending.lastIndexOf("\n");
      if (nl >= 0) {
        emit(pending.slice(0, nl + 1));
        pending = pending.slice(nl + 1);
      }
      if (final) {
        emit(pending);
        pending = "";
        return;
      }
      if (pending.length > maxPending) {
        // A line with no newline for longer than the bound. Cut where no
        // secret-shaped match can span the cut; hold the rest.
        let cut = pending.length;
        for (let i = pending.length - 1; i >= 0; i--) {
          if (!MATCH_INTERIOR.test(pending[i]!)) {
            cut = i + 1;
            break;
          }
        }
        emit(pending.slice(0, cut));
        pending = pending.slice(cut);
      }
      return;
    }
  }

  return {
    push(chunk) {
      if (finished) return;
      pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
      drain(false);
    },
    flush() {
      if (finished) return;
      finished = true;
      pending += decoder.end();
      drain(true);
    },
  };
}
