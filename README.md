# Multica Agents Workflow

A deterministic multi-agent development workflow for Multica, defined as an XState state machine and a set of agent definition files.

## Structure

```
multica-agents-workflow/
├── README.md                                    ← you are here
├── agents/
│   ├── tech-lead.md                             ← Bowser 🦖 — orchestrator
│   ├── frontend.md                              ← Mario 👷🏼‍♂️ — frontend dev
│   ├── backend.md                               ← Luigi 👷🏼‍♂️ — backend dev
│   ├── code-reviewer.md                         ← Toad 🍄 — PR reviewer
│   ├── qa.md                                    ← Yoshi 🐢 — QA engineer
│   └── senior-fullstack.md                      ← Wario 👷🏼‍♂️ — escalation path
└── skills/
    └── agents-workflow-machine/                 ← attach to all six agents
        ├── SKILL.md                             ← protocol + state cheat-sheet
        └── agents-workflow.machine.ts           ← canonical state machine
```

## How it fits together

- The **state machine** (`agents-workflow.machine.ts`) is the contract. It defines nine states, the events that move between them, the guards that pick a target, and a `meta` block on every state with `ticketStatus`, `agent`, `triggerType`, `description`, and `emits`.
- The **`agents-workflow-machine` skill** is the single source of truth for the 10-step protocol every agent runs on every wake-up. It also documents the JSON shape that gets persisted in each issue's description.
- The **agent files** carry only role identity, scope (which states they act in), domain methodology where applicable (review checklist, QA defect format, etc.), and role-specific hard rules. They reference the skill for everything else.

The runtime contract: agents persist `currentState` (and the rest of the machine context) in each issue's description JSON. On every wake-up, an agent reads the JSON, looks up its state in the machine, and acts on the `meta` block. Multica does not execute the machine — agents do, by following the skill's protocol.

## Setup

### 1. Push to GitHub (recommended)

The skill is most useful when version-controlled. Push this directory to a repo, then in Multica use **Skills → Import → From GitHub** with a URL like:

```
https://github.com/<you>/<repo>/tree/main/skills/agents-workflow-machine
```

Multica will pull `SKILL.md` and `agents-workflow.machine.ts` into your workspace.

(Alternatives: **From local** if you'd rather drop the skill at `~/.claude/skills/agents-workflow-machine/` and import via local scan; **New** if you want to paste the contents into Multica's UI directly.)

### 2. Attach the skill to all six agents

In Multica's agent UI, attach the `agents-workflow-machine` skill to each of:

- `@tech-lead`
- `@frontend` (and `@frontend-1`, `@frontend-2` if you've split the pool)
- `@backend` (and any backend pool variants)
- `@code-reviewer`
- `@qa`
- `@senior-fullstack`

The agent files in `agents/` already declare this in their `skills:` frontmatter — keep the declaration consistent with what's attached in the UI.

### 3. Create the six agents

Use each `.md` file in `agents/` as the agent's definition in Multica. The frontmatter (`name`, `description`, `tools`, `skills`, `model`) maps to the agent's config; the body is the agent's prompt.

If you operate with multiple frontend or backend agents (a pool — `@frontend-1`, `@frontend-2`, etc.), duplicate the `frontend.md` / `backend.md` definitions and change only the `name` field. The protocol and behavior are identical.

### 4. Create your first parent feature issue

Assign a parent feature issue to `@tech-lead`. The Tech Lead will follow its bootstrap path (see `agents/tech-lead.md` → "Bootstrapping a feature"), break the feature into dev sub-issues, initialize each one's description JSON, and @-mention the appropriate dev agent. From there, the machine runs.

## Iterating on the machine

When you change `agents-workflow.machine.ts` or `SKILL.md`:

- Re-import the skill in Multica (or re-sync from GitHub).
- Per Multica's skill semantics, **in-flight tasks finish on the old skill version**. Only newly created tasks pick up the new version.
- Plan machine changes around natural boundaries (between features, not mid-feature).

If you're changing the description JSON shape (add/remove fields), bump a version field — not modeled today; add when needed.

## Reading order

If you're new to this setup, read in this order:

1. `skills/agents-workflow-machine/SKILL.md` — the protocol and the state quick-reference.
2. `skills/agents-workflow-machine/agents-workflow.machine.ts` — the canonical machine definition with full `meta.description` per state.
3. `agents/tech-lead.md` — the only agent with non-machine responsibility (bootstrap).
4. The other five agent files — short by design; they're scope + identity + role-specific rules only.
