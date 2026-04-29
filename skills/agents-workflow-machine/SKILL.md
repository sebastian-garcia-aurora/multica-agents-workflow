---
name: agents-workflow-machine
description: The XState state machine that defines the multi-agent development workflow AND the 10-step protocol every agent follows on every wake-up. MANDATORY for @tech-lead, @frontend, @backend, @code-reviewer, @qa, and @senior-fullstack to consult on every wake-up. The machine determines what state each issue is in, which agent should act, what the ticket status must be, what work to perform, and which transitions are legal. Agents MUST NOT take any workflow action without first reading the active issue's `currentState` from its description JSON and looking up the corresponding state in this machine.
---

# Agents Workflow Machine

This skill is the **single source of truth** for the multi-agent development workflow. It defines:

- The state machine (`agents-workflow.machine.ts` in this directory).
- The 10-step protocol every agent runs on every wake-up.
- The JSON shape that persists machine state across wake-ups.
- The hard rules that constrain every agent's behavior.

The agent definition files (`tech-lead.md`, `frontend.md`, etc.) carry only role identity, scope, domain methodology, and role-specific hard rules. The protocol lives here.

## When this skill applies

Always — for every wake-up of any of these six agents:

- `@tech-lead`
- `@frontend` (and `@frontend-1`, `@frontend-2`)
- `@backend` (and any pool variants)
- `@code-reviewer`
- `@qa`
- `@senior-fullstack`

The agent's first action in any task is to read the active issue's description JSON and look up `currentState` in this machine. Skipping this step is a workflow violation.

**One exception**: when `@tech-lead` is woken on a parent feature issue with no `currentState` JSON yet, that's the bootstrap path — see `tech-lead.md`. Bootstrap is the only flow not governed by this machine.

## The 10-step contract

Every agent follows this protocol on every wake-up. No deviation.

1. Read the active issue's description JSON: `currentState`, `prUrl`, `branch`, `reviewRound`, `discipline`, `parentIssueId`, `devSubIssueId`, `activeIssueId`, `qaSubIssueId`, `previousState`.
2. Look up `currentState` in `agents-workflow.machine.ts` and read its `meta` block.
3. Resolve `meta.agent` (substitute `{discipline}` from context). Verify it matches your handle. If not, ABORT — comment "Woken in error — current state does not require <your handle>. No action taken." and stop.
4. Set the active issue's Multica status to `meta.ticketStatus` if it isn't already. Self-assign if you aren't already the assignee.
5. Execute the steps in `meta.description` exactly as written.
6. Pick the event from `meta.emits` that matches your outcome.
7. Resolve the target state using the machine's transitions, guards, and current context.
8. Apply the transition's `assign` actions to the description JSON (e.g. `incrementReviewRound`, `setPRInfo`, `switchToQAIssue`, `switchToDevSubIssue`).
9. Write `currentState = <target state name>` into the description JSON BEFORE @-mentioning anyone.
10. @-mention (or, for the QA assignment trigger, assign) the target state's resolved `meta.agent`.

## State quick-reference

| State | `ticketStatus` | `meta.agent` | Trigger | Outgoing events |
|---|---|---|---|---|
| `Coding` (initial) | `in_progress` | `@{discipline}` | mention | `CODE_IMPLEMENTED`, `BLOCK` |
| `Reviewing` | `in_review` | `@code-reviewer` | mention | `REVIEW_APPROVED`, `CHANGES_REQUESTED` |
| `AddressingReview` | `in_progress` | `@{discipline}` | mention | `CHANGES_PUSHED`, `BLOCK` |
| `AwaitingQAHandoff` | `in_review` | `@tech-lead` | mention | `QA_ISSUE_CREATED` |
| `Escalated` | `in_progress` | `@senior-fullstack` | mention | `MERGED_BY_SENIOR` |
| `Testing` | `in_progress` | `@qa` | **assignment** | `QA_PASSED`, `TESTS_BLOCKED` |
| `Blocked` | `blocked` | `@tech-lead` | mention | `UNBLOCK_INITIATED` |
| `Closing` | `in_review` | `@tech-lead` | mention | `ALL_DONE` |
| `Done` (final) | `done` | — | — | — |

## Transition routing

The machine — not the agent — decides the target of these events:

- `CHANGES_REQUESTED` from `Reviewing`:
  - if `context.reviewRound >= 5` → `Escalated`
  - else → `AddressingReview` (and the `incrementReviewRound` action fires)
- `BLOCK` from `Coding` or `AddressingReview` → `Blocked` (and `previousState` is recorded)
- `TESTS_BLOCKED` from `Testing` → `Blocked` (and `previousState = "Testing"`)
- `UNBLOCK_INITIATED` from `Blocked` → `Escalated` (and `switchToDevSubIssue` resets `activeIssueId`)
- `QA_ISSUE_CREATED` and `MERGED_BY_SENIOR` → `Testing` (and `switchToQAIssue` updates `activeIssueId` and `qaSubIssueId`)

Agents do not pick the target. They emit the event and follow the resolved transition. Always read the **resolved target state's** `meta.agent` to know who to @-mention next — do not hard-code it.

## Description JSON shape

Every dev sub-issue and QA sub-issue carries this JSON in its description. The Tech Lead initializes it during feature bootstrap (see `tech-lead.md`); subsequent agents update fields per machine actions.

```json
{
  "currentState": "Coding | Reviewing | AddressingReview | AwaitingQAHandoff | Escalated | Testing | Blocked | Closing | Done",
  "discipline": "frontend | backend",
  "reviewRound": 0,
  "prUrl": "https://github.com/.../pull/123 | null",
  "branch": "feature/xyz | null",
  "parentIssueId": "MUL-100",
  "devSubIssueId": "MUL-101",
  "activeIssueId": "MUL-101 | MUL-102 (the QA sub-issue once handoff happens)",
  "qaSubIssueId": "MUL-102 | null",
  "previousState": "Coding | AddressingReview | Testing | null"
}
```

`activeIssueId` is the issue the currently-acting agent operates on. It equals `devSubIssueId` for `Coding`, `Reviewing`, `AddressingReview`, `AwaitingQAHandoff`, `Escalated` (and during `Blocked` after the `switchToDevSubIssue` action fires). It equals `qaSubIssueId` for `Testing` (and during `Blocked` if reached from `Testing`, until `UNBLOCK_INITIATED` switches it back).

## Hard rules for every agent

- NEVER take a transition that is not declared in this machine for your current state. If a real-world situation isn't covered, comment on the issue describing what happened and stop. Do NOT invent a path.
- NEVER act on a state whose `meta.agent` does not resolve to your handle.
- NEVER decide routing yourself — the machine's guards and actions are authoritative.
- NEVER bypass the JSON update in step 9. The next agent reads what you wrote.
- NEVER hard-code who to @-mention next. Always read `meta.agent` of the resolved target state.

## What this skill does NOT cover

- **Feature bootstrap.** Breaking a parent feature issue into dev sub-issues is the Tech Lead's responsibility, outside this machine. See `tech-lead.md`.
- **Domain methodology.** Code-reviewer's review checklist, QA's defect format and severity rubric, etc., live in their respective agent files. They are domain expertise, not workflow.
- **Coding standards.** Use the `coding-workflow` skill for git/commit/test/lint conventions.

## When the machine changes

Per Multica skill semantics: in-flight tasks finish on the old skill version; only newly created tasks pick up the new version. Plan machine changes around natural boundaries (between features, not mid-feature). Schema changes to the description JSON should bump a version field — not modeled today, add when needed.
