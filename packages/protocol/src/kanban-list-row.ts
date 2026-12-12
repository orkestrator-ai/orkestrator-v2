import type { AcceptanceCriterion, TicketSections } from "./ticket-sections.js";

/**
 * A Kanban board row without the ticket's body (network-bytes 2002).
 *
 * The board shows each card's title, a two-line blurb, its labels, its
 * criteria tally and its comment count; the body (the text mirrors, every
 * section in full, the comments) is read per ticket when it is opened
 * (`get_kanban_task`). A board read with `omitBodies` answers these rows,
 * marked `bodyOmitted`. On the repository's synthetic board of 761 tickets of
 * about 7.5 KB each, a row is a few hundred bytes.
 */

/** The longest excerpt a row keeps of one section. */
export const KANBAN_LIST_EXCERPT_CHARS = 280;
/** The longest excerpt a row keeps of one criterion's text or check evidence. */
export const KANBAN_LIST_CRITERION_CHARS = 120;

/** The prose sections a card's blurb is taken from, in order. */
const BLURB_SECTIONS = ["summary", "problem", "context"] as const;

/** `text` cut to `max` characters, with an ellipsis when it was longer. */
export function kanbanExcerpt(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function criterionRow(criterion: AcceptanceCriterion): AcceptanceCriterion {
  return {
    ...criterion,
    text: kanbanExcerpt(criterion.text, KANBAN_LIST_CRITERION_CHARS),
    ...(criterion.check
      ? {
          check: {
            ...criterion.check,
            evidence: kanbanExcerpt(criterion.check.evidence, KANBAN_LIST_CRITERION_CHARS),
          },
        }
      : {}),
  };
}

/**
 * The sections a card reads: its blurb (the first of summary, problem and
 * context it has) as an excerpt, the criteria with short text, and the small
 * structured fields (`checks`, `delivery`) whole. Every other section is left
 * out.
 */
export function kanbanListSections(sections: TicketSections | undefined): TicketSections {
  if (!sections || typeof sections !== "object") return {};
  const row: TicketSections = {};
  const blurb = BLURB_SECTIONS.find((key) => typeof sections[key] === "string");
  if (blurb) row[blurb] = kanbanExcerpt(sections[blurb]!, KANBAN_LIST_EXCERPT_CHARS);
  if (Array.isArray(sections.acceptanceCriteria)) {
    row.acceptanceCriteria = sections.acceptanceCriteria.map(criterionRow);
  }
  if (sections.checks !== undefined) row.checks = sections.checks;
  if (sections.delivery !== undefined) row.delivery = sections.delivery;
  return row;
}

/** The body-free fields a board row of `task` carries. */
export interface KanbanListRowFields {
  description: "";
  acceptanceCriteria: "";
  sections: TicketSections;
  comments: [];
  commentCount: number;
  bodyOmitted: true;
}

/** `task` as a board row without its body (a shallow copy; `task` is untouched). */
export function kanbanTaskListRow<
  T extends { sections?: TicketSections; comments?: readonly unknown[] },
>(task: T): Omit<T, keyof KanbanListRowFields> & KanbanListRowFields {
  return {
    ...task,
    description: "",
    acceptanceCriteria: "",
    sections: kanbanListSections(task.sections),
    comments: [],
    commentCount: Array.isArray(task.comments) ? task.comments.length : 0,
    bodyOmitted: true,
  };
}
