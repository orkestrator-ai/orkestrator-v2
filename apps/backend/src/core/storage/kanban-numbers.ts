/** One sequence per local project, independent of card order and sync revisions. */
export interface TicketSequence {
  projectId: string;
  stub: string;
  last: number;
}

function projectStub(name: string): string {
  const word =
    name
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .match(/[a-z][a-z0-9]*/)?.[0] ?? "task";
  return word.length > 6 ? word.slice(0, 3) : word;
}

export function nextTicketNumber(
  sequences: TicketSequence[],
  projectId: string,
  projectName: () => string,
): string {
  let sequence = sequences.find((entry) => entry.projectId === projectId);
  if (!sequence) {
    const base = projectStub(projectName());
    let stub = base;
    for (let suffix = 2; sequences.some((entry) => entry.stub === stub); suffix++) {
      stub = base + suffix;
    }
    sequence = { projectId, stub, last: 0 };
    sequences.push(sequence);
  }
  if (
    !Number.isSafeInteger(sequence.last) ||
    sequence.last < 0 ||
    sequence.last >= Number.MAX_SAFE_INTEGER
  ) {
    throw new Error("Invalid Kanban ticket counter");
  }
  sequence.last++;
  return `${sequence.stub}-${sequence.last}`;
}
