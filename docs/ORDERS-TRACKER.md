# Orders tracker

The tracker compares the owner's orders with what the fleet did next. It is off by default.

## Why it exists

An order can be narrowed, stretched to cover more work, routed to a different worker, or dropped after it starts. Each worker sees part of the record. The tracker gives the owner one place to see which orders need attention and which record supports each judgment.

## How it works

The tracker reads an existing Markdown log. Each entry starts with a dated header and may have a body.

```markdown
## 2026-11-28 09:00 UTC the owner — [owner-words] OWNER-ASK: Export invoices
Use the existing invoice screen and keep the current export fields.

## 2026-11-28 10:00 UTC dispatch — Invoice export landed
Commit abc1234 adds export to the invoice screen. The live check verified all existing fields.
```

A header with the owner tag, `RULING`, or `OWNER-ASK` is a candidate. A tag that starts or ends with a letter or digit must match a whole word. So is a body line that names the owner before the word `verbatim` and a quote. `scan` gives each candidate an ID from its header and remembers the last entry it read. When that header leaves the log, the tracker resumes by date. `--since-line N` starts from line N, inclusive. Scanning overlapping records keeps one copy of each candidate.

`judge` compares candidates with a bounded selection of later entries. The judge can classify a candidate as an order, idea, owner-held item or owner-changed item. Ideas, owner holds and owner changes leave the active list. An order marked DONE needs a later entry that supports the work as requested. A worker's completion claim needs a commit, live check or landed result. Any citation outside the supplied entries is cleared. A DONE verdict without a valid citation becomes STALLED.

The clock marks a judged order STALLED after 72 hours without recorded movement. A STALLED verdict within that window stays OPEN. If the judge fails and the tracker first saw the order at least 24 hours ago, the order surfaces as STALLED even without a verdict. Failed judgments are retried. Three consecutive failures stop paid calls for that run.

## Turn it on

Add this top-level block to `projects.yaml`. Relative paths start at the GeneralStaff root.

```yaml
orders:
  log_path: state/inbox.md
  state_path: state/orders.json
  owner_name: the owner
  owner_tag: "[owner-words]"
  stall_hours: 72
  # guard_command: bun run scripts/check-budget.ts
  # input_usd_per_million: 0.50
  # output_usd_per_million: 1.50
```

The log and state paths are required. Remove the block or add `enabled: false` to pause the tracker. If set, the guard runs once before judging begins. A nonzero exit or timeout stops judging. The state file keeps the scan cursor, order history and a spend row for each request. Supply both prices to estimate USD from the token counts returned by the endpoint. Missing usage or prices leave the estimate blank in state.

Route the judge in `provider_config.yaml` to an OpenAI-compatible chat endpoint that supports JSON mode. The `host` is the base URL before `/chat/completions`. For an endpoint that needs authentication, set `api_key_env` to the name of your environment variable. A `kind: openrouter` descriptor also works.

```yaml
providers:
  - id: orders
    kind: openai_compatible
    host: http://localhost:8080/v1
    model: judge-model
routes:
  order_judge: orders
```

## Commands

```text
generalstaff orders scan [--since-line N]
generalstaff orders judge [--max N]
generalstaff orders report [--brief]
generalstaff orders close ID --by "evidence"
generalstaff orders reopen ID
generalstaff orders cycle
```

`report` writes `ORDERS-STATUS.md` at the GeneralStaff root. It lists breaches and stalled orders first, followed by moving, open and new orders and completions from the last seven days. `--brief` also prints at most 20 lines of counts and items needing attention. Close and reopen add manual actions to the order's history.

`cycle` scans, judges and writes the report in one run. When the list of breaches or stalled orders changes, or an order in that list changes status, it appends one entry to the log addressed to the configured owner.

## Limits

The judge sees entries with overlapping keywords, up to 25 ranked hits and five recent hits. It can miss progress written without shared terms or recorded elsewhere. The tracker checks that a citation points to a supplied entry. The judge decides what that entry supports. The configured endpoint receives the candidate and selected excerpts, so choose it with the contents of the log in mind.

Keep distinct orders in distinct headers. Rewriting a header changes its ID. If an order's header has been archived, evidence selection uses the order's timestamp. Headers accept UTC, numeric offsets and named time zones.

A line that starts with `## ` and has the dated header shape begins a new entry even inside a code fence, so indent example headers in an entry body. The log and state paths may point outside the GeneralStaff root, and the tracker trusts them as written. It rejects a log, state or report path that differs from another only by letter case, but it does not detect a symlink or hard link to the same file. The state file is trusted too: loading checks its top-level shape but not each order, so keep a copy before you edit it by hand.
