/**
 * Multi-agent development workflow — XState v5 state machine.
 *
 * SCOPE
 * -----
 * One machine instance per DEVELOPMENT sub-issue. Conceptually created when
 * the Tech Lead @-mentions a dev agent on the dev sub-issue (initial state:
 * Coding). Spans Coding → Review → (loop or escalate) → QA-handoff →
 * Testing → Closing → Done. The QA sub-issue is created mid-flow and the
 * same machine instance continues against it, with `context.activeIssueId`
 * switching from the dev sub-issue to the QA sub-issue at the handoff.
 *
 * The PARENT feature issue is NOT modeled here — the Tech Lead tracks it
 * outside the machine ("are all sub-issues done?"). Each dev sub-issue runs
 * its own machine instance.
 *
 * CONTRACT (read by every agent)
 * ------------------------------
 * The machine is a contract, not a runtime. Multica does not execute it.
 * Agents persist `currentState` and the rest of `context` in the active
 * issue's description JSON. On each turn an agent must:
 *
 *   1. Read the description JSON of the active issue.
 *   2. Look up `currentState` in this machine and read its `meta` block.
 *   3. Resolve `meta.agent` (substitute any `{token}` from context) and
 *      verify it matches the agent's own handle. If not, abort — the agent
 *      was woken in error.
 *   4. Set the active issue's Multica status to `meta.ticketStatus` if it
 *      isn't already, and self-assign if the agent isn't already assigned.
 *   5. Execute the work described in `meta.description`.
 *   6. Pick the event from `meta.emits` that matches the outcome.
 *   7. Resolve the target state using this file's transitions + guards +
 *      the current context (some events are guarded on `reviewRound`).
 *   8. Apply the transition's `assign` actions to the JSON
 *      (e.g. incrementing `reviewRound`, switching `activeIssueId`).
 *   9. Write `currentState = <target state name>` into the description JSON
 *      BEFORE @-mentioning anyone.
 *  10. @-mention the target state's resolved `meta.agent`. Multica will
 *      wake them up; they repeat from step 1.
 *
 * The Multica trigger semantics (assignment vs @-mention) are encoded in
 * `meta.triggerType`. Both are real Multica wake-up paths — see
 * https://multica.ai/docs/assigning-issues and
 * https://multica.ai/docs/mentioning-agents.
 *
 * Any deviation from this contract is a workflow violation. Agents must not
 * invent transitions that are not declared here.
 */

import { setup, assign } from 'xstate';

// =============================================================================
// Types
// =============================================================================

export type Discipline = 'frontend' | 'backend';

export interface WorkflowContext {
  /**
   * 'frontend' or 'backend' — decides which dev agent acts in Coding /
   * AddressingReview. Resolved into `meta.agent` via the `{discipline}`
   * template token.
   */
  discipline: Discipline;

  /** PR URL once the dev opens it. Null until the first transition out of Coding. */
  prUrl: string | null;

  /** Branch name once the dev opens the PR. Null until the first transition out of Coding. */
  branch: string | null;

  /**
   * Number of completed review-rejection rounds. Starts at 0; incremented
   * by the machine on each CHANGES_REQUESTED that routes to AddressingReview.
   * When `reviewRound >= 5`, CHANGES_REQUESTED routes to Escalated instead.
   */
  reviewRound: number;

  /** Multica issue ID of the parent feature issue. */
  parentIssueId: string;

  /** Multica issue ID the currently-active agent should operate on. */
  activeIssueId: string;

  /** Multica issue ID of the dev sub-issue this machine instance was created for. */
  devSubIssueId: string;

  /** Multica issue ID of the QA sub-issue. Null until QA-handoff or escalation. */
  qaSubIssueId: string | null;

  /**
   * Name of the state the machine was in before transitioning to Blocked.
   * Informational only — Blocked has exactly one outgoing transition
   * (→ Escalated), so this is not used to choose a return target.
   */
  previousState: string | null;
}

export type WorkflowEvent =
  /** Dev finished initial implementation and opened the PR. */
  | { type: 'CODE_IMPLEMENTED'; prUrl: string; branch: string }
  /** Reviewer requested changes. Routed by `reviewRound`: <5 → AddressingReview, ≥5 → Escalated. */
  | { type: 'CHANGES_REQUESTED' }
  /** Reviewer approved the PR. */
  | { type: 'REVIEW_APPROVED' }
  /** Dev pushed the requested changes to the same branch. */
  | { type: 'CHANGES_PUSHED' }
  /** Tech Lead created the QA sub-issue and assigned it to @qa. */
  | { type: 'QA_ISSUE_CREATED'; qaSubIssueId: string }
  /** Senior fullstack fixed everything, merged the PR, AND created/reused the QA sub-issue. */
  | { type: 'MERGED_BY_SENIOR'; qaSubIssueId: string }
  /** QA passed — all tests green, CI green, QA's test PR merged. */
  | { type: 'QA_PASSED' }
  /** QA found pre-existing test failures unrelated to the PR. */
  | { type: 'TESTS_BLOCKED' }
  /** Dev (Coding or AddressingReview) hit an unrecoverable block. */
  | { type: 'BLOCK' }
  /** Tech Lead acknowledged a Blocked issue and pinged @senior-fullstack. */
  | { type: 'UNBLOCK_INITIATED' }
  /** Tech Lead confirmed all work is done; closes parent if all sub-issues are done. */
  | { type: 'ALL_DONE' };

/**
 * Standard meta shape every state declares so agents can read their
 * instructions deterministically.
 */
export interface StateMeta {
  /** What the active issue's Multica status MUST be while this state is current. */
  ticketStatus: 'in_progress' | 'in_review' | 'blocked' | 'done';

  /**
   * Agent handle expected to wake up and act. May contain a single
   * `{contextField}` template token to be substituted from context
   * (e.g. `'@{discipline}'` resolves to `'@frontend'` or `'@backend'`).
   */
  agent: string;

  /**
   * How this agent expects to be woken up by Multica.
   *  - 'assignment' → the agent is set as the issue's assignee
   *  - 'mention'    → the agent is @-mentioned in a comment
   * See https://multica.ai/docs/assigning-issues vs
   *     https://multica.ai/docs/mentioning-agents
   */
  triggerType: 'assignment' | 'mention';

  /** Plain-language behavior the agent must execute while in this state. */
  description: string;

  /** Events this state may emit when the agent finishes its work. */
  emits: WorkflowEvent['type'][];
}

// =============================================================================
// Machine
// =============================================================================

export const machine = setup({
  types: {
    context: {} as WorkflowContext,
    events: {} as WorkflowEvent,
    input: {} as {
      discipline: Discipline;
      parentIssueId: string;
      devSubIssueId: string;
    },
  },
  guards: {
    /** Escalate when 5 review rounds have already been done. */
    reviewLimitReached: ({ context }) => context.reviewRound >= 5,
    /** Allow another addressing round when fewer than 5 have been done. */
    underReviewLimit: ({ context }) => context.reviewRound < 5,
  },
  actions: {
    incrementReviewRound: assign({
      reviewRound: ({ context }) => context.reviewRound + 1,
    }),

    setPRInfo: assign({
      prUrl: ({ event }) =>
        event.type === 'CODE_IMPLEMENTED' ? event.prUrl : null,
      branch: ({ event }) =>
        event.type === 'CODE_IMPLEMENTED' ? event.branch : null,
    }),

    /**
     * Switch the active Multica issue to the QA sub-issue. Used on
     * AwaitingQAHandoff → Testing and Escalated → Testing. Both event types
     * carry `qaSubIssueId` in their payload.
     */
    switchToQAIssue: assign({
      qaSubIssueId: ({ context, event }) =>
        event.type === 'QA_ISSUE_CREATED' || event.type === 'MERGED_BY_SENIOR'
          ? event.qaSubIssueId
          : context.qaSubIssueId,
      activeIssueId: ({ context, event }) =>
        event.type === 'QA_ISSUE_CREATED' || event.type === 'MERGED_BY_SENIOR'
          ? event.qaSubIssueId
          : context.activeIssueId,
    }),

    /**
     * Switch the active Multica issue back to the dev sub-issue. Used when
     * leaving Blocked. If the block originated in Testing, `activeIssueId`
     * was the QA sub-issue and Senior needs to operate on the dev PR.
     */
    switchToDevSubIssue: assign({
      activeIssueId: ({ context }) => context.devSubIssueId,
    }),

    /** Three flavors so the previousState string is statically known per origin. */
    rememberPreviousAsCoding: assign({
      previousState: () => 'Coding',
    }),
    rememberPreviousAsAddressingReview: assign({
      previousState: () => 'AddressingReview',
    }),
    rememberPreviousAsTesting: assign({
      previousState: () => 'Testing',
    }),
  },
}).createMachine({
  id: 'agents-workflow',
  initial: 'Coding',
  context: ({ input }) => ({
    discipline: input.discipline,
    prUrl: null,
    branch: null,
    reviewRound: 0,
    parentIssueId: input.parentIssueId,
    activeIssueId: input.devSubIssueId,
    devSubIssueId: input.devSubIssueId,
    qaSubIssueId: null,
    previousState: null,
  }),
  states: {
    // -----------------------------------------------------------------------
    // Coding — first implementation pass by the dev agent.
    // -----------------------------------------------------------------------
    Coding: {
      meta: {
        ticketStatus: 'in_progress',
        agent: '@{discipline}',
        triggerType: 'mention',
        description: [
          'Self-assign the dev sub-issue and set status to in_progress.',
          'Run `git pull` on main to fetch the latest changes.',
          'Implement the feature/fix per the issue acceptance criteria, following the coding-workflow skill (commits, tests, lint).',
          'Open a Pull Request against main.',
          'Update the dev sub-issue description JSON: { prUrl, branch, reviewRound: 0, currentState: "Reviewing", discipline, parentIssueId, devSubIssueId, activeIssueId: devSubIssueId, qaSubIssueId: null, previousState: null }.',
          'Set the dev sub-issue status to in_review.',
          'Comment on the dev sub-issue: "PR opened: <url>. @code-reviewer please review." and @-mention @code-reviewer.',
          'Emit CODE_IMPLEMENTED with { prUrl, branch }.',
          'On unrecoverable failure, emit BLOCK instead.',
        ].join(' '),
        emits: ['CODE_IMPLEMENTED', 'BLOCK'],
      } satisfies StateMeta,
      on: {
        CODE_IMPLEMENTED: {
          target: 'Reviewing',
          actions: 'setPRInfo',
        },
        BLOCK: {
          target: 'Blocked',
          actions: 'rememberPreviousAsCoding',
        },
      },
    },

    // -----------------------------------------------------------------------
    // Reviewing — code-reviewer reviews the PR.
    // -----------------------------------------------------------------------
    Reviewing: {
      meta: {
        ticketStatus: 'in_review',
        agent: '@code-reviewer',
        triggerType: 'mention',
        description: [
          'Self-assign the dev sub-issue. Keep status at in_review.',
          'Read the PR diff via `gh pr diff <number>`.',
          'Review for: correctness, edge cases, security, code style, test coverage, performance.',
          'Decide: approve or request changes.',
          'IF APPROVE: post `gh pr review <n> --approve` (or comment "approved" if same gh user). Update the description JSON: currentState = "AwaitingQAHandoff". Comment on the dev sub-issue: "code review complete. @tech-lead check." and @-mention @tech-lead. Emit REVIEW_APPROVED.',
          'IF REQUEST CHANGES: post `gh pr review <n> --request-changes --body "<summary>"` (or comment if same gh user). The machine routes by reviewRound: < 5 → AddressingReview (and increments reviewRound), >= 5 → Escalated. Resolve the target state and read its meta.agent BEFORE writing the JSON. Update the description JSON: currentState = <target>, reviewRound = <new value if incremented, else unchanged>. Comment "Changes requested (round N). See PR review comments." and @-mention the target state\'s meta.agent (either @{discipline} or @senior-fullstack). Emit CHANGES_REQUESTED.',
          'You do NOT merge PRs at any point.',
        ].join(' '),
        emits: ['REVIEW_APPROVED', 'CHANGES_REQUESTED'],
      } satisfies StateMeta,
      on: {
        REVIEW_APPROVED: {
          target: 'AwaitingQAHandoff',
        },
        CHANGES_REQUESTED: [
          {
            target: 'Escalated',
            guard: 'reviewLimitReached',
          },
          {
            target: 'AddressingReview',
            guard: 'underReviewLimit',
            actions: 'incrementReviewRound',
          },
        ],
      },
    },

    // -----------------------------------------------------------------------
    // AddressingReview — dev agent fixes review feedback on the same branch.
    // -----------------------------------------------------------------------
    AddressingReview: {
      meta: {
        ticketStatus: 'in_progress',
        agent: '@{discipline}',
        triggerType: 'mention',
        description: [
          'Self-assign the dev sub-issue and set status to in_progress.',
          'Read the review comments on the PR.',
          'Use a git worktree on the SAME branch — never create a new branch.',
          'Address ALL requested changes following the coding-workflow skill (commits, tests, lint).',
          'Push to the same branch.',
          'context.reviewRound was already incremented by the machine when CHANGES_REQUESTED fired; the issue description JSON should already reflect the new value. Verify and correct if needed.',
          'Update the description JSON: currentState = "Reviewing".',
          'Set status to in_review.',
          'Comment on the dev sub-issue: "Changes addressed (round N) @code-reviewer ready for re-review." and @-mention @code-reviewer.',
          'Emit CHANGES_PUSHED.',
          'On unrecoverable failure, emit BLOCK instead.',
        ].join(' '),
        emits: ['CHANGES_PUSHED', 'BLOCK'],
      } satisfies StateMeta,
      on: {
        CHANGES_PUSHED: {
          target: 'Reviewing',
        },
        BLOCK: {
          target: 'Blocked',
          actions: 'rememberPreviousAsAddressingReview',
        },
      },
    },

    // -----------------------------------------------------------------------
    // AwaitingQAHandoff — Tech Lead merges the dev PR and creates the QA sub-issue.
    // -----------------------------------------------------------------------
    AwaitingQAHandoff: {
      meta: {
        ticketStatus: 'in_review',
        agent: '@tech-lead',
        triggerType: 'mention',
        description: [
          'Verify CI is green on the PR via `gh pr checks <n>`.',
          'Merge the PR if it isn\'t already merged: `gh pr merge <pr> --squash`. DO NOT delete the branch — QA needs it.',
          'Create a new QA sub-issue under the parent feature issue.',
          'In the QA sub-issue description include: PR URL, branch name, what changed, what to test, AND the workflow JSON: { currentState: "Testing", discipline, reviewRound, prUrl, branch, parentIssueId, devSubIssueId, activeIssueId: <new qa sub-issue id>, qaSubIssueId: <new qa sub-issue id>, previousState: null }.',
          'Assign the QA sub-issue to @qa. The assignment itself wakes QA — DO NOT @-mention @qa anywhere.',
          'Mark the dev sub-issue as done.',
          'Emit QA_ISSUE_CREATED with { qaSubIssueId } — this switches activeIssueId to the new QA sub-issue.',
          'You do NOT spawn subagents. You do NOT write code.',
        ].join(' '),
        emits: ['QA_ISSUE_CREATED'],
      } satisfies StateMeta,
      on: {
        QA_ISSUE_CREATED: {
          target: 'Testing',
          actions: 'switchToQAIssue',
        },
      },
    },

    // -----------------------------------------------------------------------
    // Escalated — senior-fullstack fixes everything, merges directly, creates QA.
    // -----------------------------------------------------------------------
    Escalated: {
      meta: {
        ticketStatus: 'in_progress',
        agent: '@senior-fullstack',
        triggerType: 'mention',
        description: [
          'Self-assign the dev sub-issue and set status to in_progress.',
          'Read the full comment history to understand the unresolved issues.',
          'Run `git pull` on main.',
          'Use a git worktree on the SAME branch — never create a new branch. Fix ALL remaining issues following the coding-workflow skill.',
          'Run the full test suite — ensure everything passes. Run coverage — ensure no regressions.',
          'Push fixes and merge the PR DIRECTLY: `gh pr merge <number> --squash --delete-branch`.',
          'Ensure an active QA sub-issue exists: if context.qaSubIssueId is non-null (Testing → Blocked → Escalated path), REUSE that sub-issue — re-open it if needed and update its description. Otherwise create a new QA sub-issue under the parent feature issue.',
          'In the QA sub-issue description include: PR URL, branch name (note: branch was deleted), what was changed, what to test, AND the workflow JSON: { currentState: "Testing", discipline, reviewRound, prUrl, branch, parentIssueId, devSubIssueId, activeIssueId: <qa sub-issue id>, qaSubIssueId: <qa sub-issue id>, previousState: null }.',
          'Assign the QA sub-issue to @qa. The assignment itself wakes QA — DO NOT @-mention @qa.',
          'Mark the dev sub-issue as done with a summary of what you fixed.',
          'Comment on the dev sub-issue: "All fixed. All tests passing. CI green. @tech-lead check." and @-mention @tech-lead.',
          'Emit MERGED_BY_SENIOR with { qaSubIssueId } — switches activeIssueId to the QA sub-issue.',
          'You do NOT request another review. You fix and merge.',
        ].join(' '),
        emits: ['MERGED_BY_SENIOR'],
      } satisfies StateMeta,
      on: {
        MERGED_BY_SENIOR: {
          target: 'Testing',
          actions: 'switchToQAIssue',
        },
      },
    },

    // -----------------------------------------------------------------------
    // Testing — QA writes/runs tests on the QA sub-issue.
    // -----------------------------------------------------------------------
    Testing: {
      meta: {
        ticketStatus: 'in_progress',
        agent: '@qa',
        triggerType: 'assignment',
        description: [
          'On wake-up via assignment, status auto-moves to in_progress (Multica behavior). Self-assign if not already.',
          'Read the QA sub-issue description for PR URL, branch, what changed, what to test.',
          'Run `git pull` on main.',
          'Use a git worktree (do not work on main) following the coding-workflow skill.',
          'IF discipline is "frontend": write Playwright E2E tests in tests/e2e/ — or extend if they exist and add missing cases.',
          'IF discipline is "backend": write integration tests in the appropriate directory — or extend if they exist and check coverage.',
          'Run the full test suite (unit + integration + E2E).',
          'IF pre-existing tests fail (failures unrelated to the PR): set the QA sub-issue status to blocked, comment on the QA sub-issue describing the failures, @-mention @tech-lead, update the description JSON: currentState = "Blocked", previousState = "Testing". Emit TESTS_BLOCKED.',
          'IF all tests pass: commit your test additions, push to a fresh branch, open a NEW PR for the test commits, verify CI green via `gh pr checks <n> --watch`, merge the test PR with `gh pr merge <pr> --squash` (do not delete branch). Note: the dev PR has already been merged earlier in the workflow — do NOT try to re-merge it. Comment on the QA sub-issue: "QA complete. All tests passing. CI green." with a brief summary. Update the description JSON: currentState = "Closing". Mark the QA sub-issue done. Comment on the dev sub-issue (or parent) and @-mention @tech-lead. Emit QA_PASSED.',
          'You NEVER merge the dev PR yourself.',
        ].join(' '),
        emits: ['QA_PASSED', 'TESTS_BLOCKED'],
      } satisfies StateMeta,
      on: {
        QA_PASSED: {
          target: 'Closing',
        },
        TESTS_BLOCKED: {
          target: 'Blocked',
          actions: 'rememberPreviousAsTesting',
        },
      },
    },

    // -----------------------------------------------------------------------
    // Blocked — Tech Lead triages and pings senior-fullstack. Single exit.
    // -----------------------------------------------------------------------
    Blocked: {
      meta: {
        ticketStatus: 'blocked',
        agent: '@tech-lead',
        triggerType: 'mention',
        description: [
          'Read the active issue and the comment that flagged the block.',
          'Comment on the active issue and @-mention @senior-fullstack to take over and unblock.',
          'Update the description JSON: currentState = "Escalated", activeIssueId = devSubIssueId (Senior operates on the dev sub-issue, even when the block originated in Testing).',
          'Emit UNBLOCK_INITIATED.',
          'You do NOT route back to the previous state on your own. Blocked has exactly one outgoing transition (→ Escalated). context.previousState is informational so Senior knows where the block originated.',
        ].join(' '),
        emits: ['UNBLOCK_INITIATED'],
      } satisfies StateMeta,
      on: {
        UNBLOCK_INITIATED: {
          target: 'Escalated',
          actions: 'switchToDevSubIssue',
        },
      },
    },

    // -----------------------------------------------------------------------
    // Closing — Tech Lead does the final close.
    // -----------------------------------------------------------------------
    Closing: {
      meta: {
        ticketStatus: 'in_review',
        agent: '@tech-lead',
        triggerType: 'mention',
        description: [
          'You were woken by @qa with QA complete.',
          'Verify CI is green on any PR associated with the feature.',
          'Merge any still-open PR with `gh pr merge <pr> --squash` (do not delete the branch).',
          'Mark the QA sub-issue as done if not already.',
          'Mark the dev sub-issue as done if not already.',
          'Update the description JSON of both sub-issues: currentState = "Done".',
          'Check whether all sub-issues under the parent feature issue are done. If yes, mark the parent feature issue as done.',
          'Emit ALL_DONE.',
        ].join(' '),
        emits: ['ALL_DONE'],
      } satisfies StateMeta,
      on: {
        ALL_DONE: {
          target: 'Done',
        },
      },
    },

    // -----------------------------------------------------------------------
    // Done — terminal.
    // -----------------------------------------------------------------------
    Done: {
      type: 'final',
      meta: {
        ticketStatus: 'done',
        agent: 'none',
        triggerType: 'mention',
        description:
          'Terminal. The dev sub-issue and the QA sub-issue are both closed. The parent feature issue is closed if all its sub-issues are done. No agent acts here.',
        emits: [],
      } satisfies StateMeta,
    },
  },
});

// =============================================================================
// Helpers — for agents reading the machine.
// =============================================================================

export type StateName = keyof typeof machine.config.states;

/**
 * Substitute `{contextField}` tokens inside an agent string using the
 * provided context. Only `{discipline}` is currently used.
 */
export function resolveAgent(agentTemplate: string, context: WorkflowContext): string {
  return agentTemplate.replace(/\{(\w+)\}/g, (_, key) => {
    const value = (context as Record<string, unknown>)[key];
    return value === undefined || value === null ? `{${key}}` : String(value);
  });
}

/** Get the meta block for a given state name. */
export function getStateMeta(stateName: StateName): StateMeta {
  const state = machine.config.states?.[stateName];
  if (!state || !('meta' in state) || !state.meta) {
    throw new Error(`No meta found for state "${String(stateName)}"`);
  }
  return state.meta as StateMeta;
}
