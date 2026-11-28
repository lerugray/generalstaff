# Door rules

Door rules let the owner require a model or worker for a class of work. They are off until you add a rule in `projects.yaml`.

## Why they exist

A project can have a default model and individual tasks can choose a different one. A requirement written only in a card or plan can disappear during that routing. A door rule checks the worker and launch settings before the cycle can run any other gate.

## Turn them on

Put the rules at the top level of `projects.yaml`.

```yaml
door_rules:
  - name: art
    match:
      declared: "ART: yes"
      keywords: [sprite, sprites, counter art, map art, illustration, lettering]
    allow:
      - model: "claude-fable-*"
        effort_at_least: xhigh
    exempt_card_names: [LOOK, REVIEW, AUDIT, STUDY, VERIFY]
```

An allow entry can specify a `model`, a `worker`, or both. A worker is the engineer provider selected by dispatch, such as `claude` or `codex`. The wildcard `*` matches any number of characters in a model or worker name. Every field in one allow entry must match. Any matching entry satisfies the rule. Every matching rule must pass. An empty allow list refuses the entire class.

Set `engineer_model` and, where supported, `engineer_effort` on the project or individual task. Task settings take precedence. Codex can receive an explicit effort setting through its generated command. Claude launches use the project's own command. A Claude wrapper can receive the validated settings as shell arguments through unquoted `${engineer_model}` and `${engineer_effort}` placeholders.

```yaml
engineer_command: 'bash scripts/run_bot.sh ${cycle_budget_minutes} ${engineer_model} ${engineer_effort}'
engineer_provider: claude
engineer_model: claude-fable-example
engineer_effort: xhigh
```

The bundled wrapper passes those arguments to the Claude CLI. A custom wrapper must pass them through and work on the task given by `GENERALSTAFF_PEEKED_TASK_ID`.

## How they work

Dispatch checks the selected task's title, optional `description` and optional Markdown file at `card_path`. Set `card_path` relative to the project root. A card can declare a class on its own line, for example `ART: yes`. When the declaration is absent the rule looks for whole keywords or phrases, ignoring case.

A card can declare `ART: no - Verify existing exports` to explain why it falls outside the class. Each such declaration and reason is logged. A card file whose basename contains an exempt word passes that rule, for example `project-042-REVIEW.md`. Use these names for read-only work.

A refused launch skips the cycle and prints the rule, the actual selection and what is allowed. There is no override flag. Every check is recorded in `door-checks.jsonl` in the dispatcher's state directory, including declarations, exemptions and refusals. Remove the rules or set `door_rules: []` to turn them off.

## Limits

Door rules apply to GeneralStaff engineer dispatch. With rules active, dispatch needs a task card it can inspect. Legacy work sources that provide no selected task card are refused. Launches started outside GeneralStaff do not pass through this check.

A rule that requires a model or effort needs a setting the launch receives explicitly. Defaults hidden in a CLI or custom wrapper cannot establish that match. The check trusts the owner-configured command to forward its arguments and the model service to honor them. It does not inspect work after launch. Keep card files and routing configuration under the owner's control.
