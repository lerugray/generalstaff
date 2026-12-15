# GeneralStaff

[![Test](https://github.com/lerugray/generalstaff/actions/workflows/test.yml/badge.svg)](https://github.com/lerugray/generalstaff/actions/workflows/test.yml)

![GeneralStaff: a verification gate for autonomous coding agents. Your agent says the work is done; it doesn't get the last word. Open source, bring your own keys, full audit log.](docs/images/banner.png)

## In plain English

GeneralStaff lets you describe, in plain words, the software you want, then puts AI to work building it while you stay in charge. The catch with letting AI write code on its own is that it tends to report a job as finished when it isn't. GeneralStaff stops that. Before any work is accepted it has to pass a check: the tests must pass, real changes must exist, and a second AI has to confirm the work matches what was asked. If it fails, the work is thrown out instead of kept, and you can read a full record of everything the AI did.

The maintainer is a game designer with no coding background. He builds and runs GeneralStaff by directing AI in plain English rather than writing the code himself. The craft is in structuring the work and verifying it until you can trust the result. GeneralStaff itself was built that way.

**Verification-gate discipline for autonomous coding agents.**
**Your code. Your keys. Your audit log.**

## The wedge

Let an agent attempt bounded work. Deterministically reject changes that violate scope or fail project-authored evidence. Preserve everything needed to audit the decision.

The gate is code, not a prompt. Every cycle runs `verification_command` (your tests), checks the diff is non-empty, and asks a separate reviewer to confirm the diff matches the task and respects the `hands_off` list. Fail any of these and the cycle is rolled back. Every prompt, response, tool call, and diff is written to `state/<project>/PROGRESS.jsonl`.

## Install and run one cycle

macOS / Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/lerugray/generalstaff/master/install.sh | bash
gs welcome
```

Windows: run `install.ps1` from the same URL, then `gs welcome`.

The installer clones into `./GeneralStaff/`, installs `bun` if it is missing, and writes the `gs` shim. `gs welcome` asks ~5 questions—provider, project path, verification command, files to protect—and runs one verified cycle end-to-end.

After the wizard, queue a task manually and run a single cycle:

```bash
gs task add --project=<id> "describe one concrete change"
gs cycle --project=<id>
cat state/<id>/PROGRESS.jsonl
```

The bot works in `.bot-worktree/` on a `bot/work` branch. Automatic local merging is off by default; setting `auto_merge: true` enables merges into the project checkout’s current branch. See the [mode guarantees](docs/COMPATIBILITY.md).

## What the gate catches

- Failed tests or a non-zero `verification_command`.
- Empty diffs reported as complete.
- Edits to files in the `hands_off` list.
- A diff that does not match the task's declared scope.

## What the gate does not catch

- **Scope-match is not correctness.** Tests are the correctness signal. If they pass for the wrong reason, the gate ratifies the cycle.
- **Pre-diff failures.** A missing toolchain, a bad worktree setup, or an engineer crash leaves nothing to verify. The gate cannot catch what never reached it.
- **Empty-diff streaks.** When the queue is thin the engineer may return `verified_weak` with no diff. Watch substantive landings, not raw cycle count.
- **Remote effects of engineer commands and hooks.** GeneralStaff has no built-in remote-push stage, but it does not enforce a remote-access restriction on the tools you configure.

## Does the task build what the owner asked for?

The verification gate checks a cycle against its task. It does not check the task against the owner. A stand-in that enters at the plan level, such as a demo, a rehearsal or a form where the owner described an experience, passes every later review because each layer compares against the layer above it.

The optional spec-anchor gate checks that. Put the owner's own words in a `SPEC.md` at the project root and set `spec_gate: flag` or `spec_gate: block` for the project. Before a task runs, the gate compares the task card to those words and returns ON-SPEC, OFF-SPEC or UNCLEAR. A task that adds a user-facing feature must carry the owner's words for it, or it comes back UNCLEAR. In `block` mode anything but ON-SPEC skips the cycle. It is off by default. See [`docs/SPEC-GATE.md`](docs/SPEC-GATE.md).

## Verify work that is already done

The gate can also check changes GeneralStaff didn't write: yours, or ones from Claude Code, Cursor or any other agent. `generalstaff changeset bundle` snapshots the uncommitted change with a digest. `generalstaff cycle verify` replays it in an isolated worktree, runs your `verification_command` and the reviewer, and writes a receipt bound to that digest. GeneralStaff's own engineer never runs. Register the project first, with `--checkout` as its path.

```bash
generalstaff changeset bundle --checkout=/work/app --base=<full commit id> --out=/tmp/app-bundle
generalstaff cycle verify --project=app --checkout=/work/app --base=<full commit id> --branch=main \
  --bundle=/tmp/app-bundle --digest=sha256:<printed by bundle> --digest-algorithm=gs-patch-digest/v1
generalstaff cycle result <cycle-id> --json
```

- Verify leaves your working files, index, HEAD and branches untouched. It replays the change in a separate worktree, then removes that worktree and git's bookkeeping entry for it under `.git/worktrees`.
- The receipt holds the verdict. Verify refuses any bundle that doesn't reproduce the digest. Exit 0 means pass and 1 means fail, both with a receipt; 2, 3 and 4 write none.
- Your global git excludes apply, so a globally ignored `.env` stays out of every bundle.
- If verify can't prove the verification command's processes have exited, the check fails.
- Discover caps and the actual worst-case wall clock with `generalstaff cycle verify --print-budgets --json` (no project or state needed). Use `budgets.worstCaseWallClockSec` plus a supervision margin; see the [budget contract](docs/contracts/verify-only-cycle.md#time-budgets).

Contracts: [`docs/contracts/verify-only-cycle.md`](docs/contracts/verify-only-cycle.md) and [`docs/contracts/gs-patch-digest-v1.md`](docs/contracts/gs-patch-digest-v1.md).

## Optional layers

These sit on top of the same gate. None are required to start.

- **Autonomous mode.** `gs autonomous` scopes and queues its own work, then routes it through the same verification gate. Default-off; execution inherits your project’s `auto_merge` setting. Exact per-mode push guarantees: [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md). Config: `projects.yaml.example`.
- **Aides.** Register persistent, named agents with their own credentials and memory; send requests through declared doors and keep their decisions in local inboxes. See [`docs/AIDES.md`](docs/AIDES.md) and [`aides.yaml.example`](aides.yaml.example).
- **Co-seats.** A headless seat that keeps the fleet moving while you are away. It wakes one short agent turn when cycles finish, starts the next gated cycle, and parks anything only you can decide. Its usage meters, stops, deadline and caps are enforced in code, and work still lands only through the gate. See [`docs/CO-SEATS.md`](docs/CO-SEATS.md).
- **GeneralStaff Workbench.** The desktop surface for directing a GeneralStaff fleet in plain English. Choose a project and which AI should do the job, direct the work through conversation, answer decisions, and inspect the result. The GeneralStaff CLI remains the verification gate; Workbench does not accept work just because an agent says it is finished. It runs as a thin Visual Studio Code extension and isolated profile, with code, diffs, previews, and a terminal available when needed.
- **Check a release.** Run `generalstaff branches --candidate HEAD` to check which pending dispatches are in the current checkout. [How the check works](docs/ORDERS-TRACKER.md#check-a-candidate).
- **Orders tracker.** Claim a job, check its last recorded progress and list every saved alert. See [Orders tracker](docs/ORDERS-TRACKER.md).
- **Door rules.** Require specific models or workers for a class of work before dispatch. See [Door rules](docs/DOOR-RULES.md).
- **Local dashboard.** `generalstaff serve --open` opens a fleet view at `127.0.0.1:3737`. No telemetry, no hosted tier.
- **Hammerstein.** A separate strategic-audit CLI for plans before they reach the queue. See [`docs/ADVISOR.md`](docs/ADVISOR.md) and [`docs/JUDGMENT-GATE.md`](docs/JUDGMENT-GATE.md). Compatibility notes for all layers: [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md).

## Origin

Named for Kurt von Hammerstein-Equord's officer typology: clever/stupid × industrious/lazy. The "general staff" quadrant handles execution on behalf of command. Confident officers without judgment sit in the stupid-industrious quadrant, where they cause unbounded damage. Autonomous coding agents without verification gates live there.

A wargame designer built this by treating AI failure modes as an adversarial rules problem: enumerate the bad outcomes, encode the defenses as Boolean checks, and keep a complete audit log. The result is a local, BYOK dispatcher that gates every cycle before it touches your main branch.

## Documentation

- [`QUICKSTART.md`](QUICKSTART.md) — step-by-step first cycle.
- [`SECURITY.md`](SECURITY.md) — key storage, threat model, limitations.
- [`DESIGN.md`](DESIGN.md) — architecture and hard rules.
- [`docs/SPEC-GATE.md`](docs/SPEC-GATE.md): checking tasks against the owner's words.
- [`CHANGELOG.md`](CHANGELOG.md) — release notes.
- [`projects.yaml.example`](projects.yaml.example) — configuration schema.

## Contributing

[`CONTRIBUTING.md`](CONTRIBUTING.md). Correctness PRs welcome; taste-work PRs need a conversation first.

## License

[AGPL-3.0-or-later](LICENSE).
