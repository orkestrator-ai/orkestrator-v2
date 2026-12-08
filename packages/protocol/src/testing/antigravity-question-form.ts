/**
 * The `elicitation/create` form Antigravity (agy) sends for its
 * `ask_question` tool, written from the shape agy emits: numbered questions
 * `qN`, a labelled `oneOf` for a single choice, an array of labelled
 * `anyOf` options for a multi-select, and a plain-text `qN_other` field for
 * the "Other" answer. Option `const`s are opaque native ids, never labels.
 *
 * Declared out of numeric order (q10 before q2) on purpose: the card must
 * show q2 first. `mcp-elicitation-form.test.ts`, the ACP bridge's
 * Antigravity elicitation test and `NativeAgentInteractionCard` tests share it.
 */
import {
  AGENT_INTERACTION_CONTRACT_VERSION,
  type AgentInteractionRequest,
} from "../agent-interactions";

export const ANTIGRAVITY_SINGLE_CHOICE_FIELD = {
  type: "string",
  title: "Which database should the service use?",
  oneOf: [
    { const: "db-1", title: "PostgreSQL" },
    { const: "db-2", title: "SQLite" },
  ],
} as const;

export const ANTIGRAVITY_MULTI_CHOICE_FIELD = {
  type: "array",
  title: "Which checks should run before merging?",
  items: {
    anyOf: [
      { const: "chk-1", title: "Type checking" },
      { const: "chk-2", title: "Unit tests" },
      { const: "chk-3", title: "Browser tests" },
    ],
  },
} as const;

export const ANTIGRAVITY_OTHER_FIELD = {
  type: "string",
  title: "Other",
  description: "Optional free-form answer",
} as const;

/** q2 is required so the card's required marker and gate are exercised. */
export const ANTIGRAVITY_QUESTION_FORM_SCHEMA = {
  type: "object",
  properties: {
    q10: ANTIGRAVITY_MULTI_CHOICE_FIELD,
    q10_other: ANTIGRAVITY_OTHER_FIELD,
    q2: ANTIGRAVITY_SINGLE_CHOICE_FIELD,
    q2_other: ANTIGRAVITY_OTHER_FIELD,
  },
  required: ["q2"],
} as const;

/** The `elicitation/create` params agy sends for that form. */
export const ANTIGRAVITY_QUESTION_ELICITATION = {
  mode: "form",
  message: "The agent has 2 questions.",
  requestedSchema: ANTIGRAVITY_QUESTION_FORM_SCHEMA,
} as const;

/** The same form as the backend projects it to the shared interaction card. */
export function antigravityQuestionFormInteraction(): AgentInteractionRequest {
  return {
    version: AGENT_INTERACTION_CONTRACT_VERSION,
    id: "elicitation:fixture",
    provider: "antigravity",
    kind: "mcp-form",
    origin: "interactive-native",
    sessionId: "session-1",
    state: "pending",
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    presentation: {
      title: "The agent needs input",
      body: ANTIGRAVITY_QUESTION_ELICITATION.message,
      questions: [
        {
          id: "mcp-form-content",
          prompt: "Enter a JSON object matching the MCP form schema",
          description: JSON.stringify(ANTIGRAVITY_QUESTION_FORM_SCHEMA),
          required: true,
          multiple: false,
          secret: false,
          allowFreeText: true,
          options: [],
        },
      ],
      confirmLabel: "Continue",
      declineLabel: "Decline",
    },
  };
}
