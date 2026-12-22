import { isRemoteShellTool } from "@orkestrator/protocol/remote-shell-redaction";

/**
 * Finds the code-mode cells that called `remote_shell`, so their rows keep
 * neither their source nor their output.
 *
 * A cell can build a tool's name at run time, so its source does not have to
 * name the call. What always does is the rollout's `McpToolCall` record, which
 * Codex writes after the cell's own call record and before the output the cell
 * can print from it. That record does not say which cell made the call, so
 * every cell that was running is treated as a caller: an ordinary cell that
 * ran beside one loses its text, which is the safe way to be wrong.
 *
 * A cell that outlives its first output ("Script running with cell ID N")
 * keeps running until a `wait` call reports its end. Its later output arrives
 * on that `wait` call, which is hidden as well.
 */
const RUNNING_CELL = /^\s*Script running with cell ID (\S+)/;
/** Ended shell cells whose id is remembered, for a repeated `wait` on one. */
const MAX_ENDED_CELLS = 256;

interface RunningCell<Slot> {
  slot: Slot;
  /** Set once the cell yielded; `wait` names it. */
  cellId?: string;
  shell: boolean;
}

export class ShellCells<Slot> {
  private readonly running = new Map<string, RunningCell<Slot>>();
  private readonly endedShellCells = new Set<string>();

  /** A cell started; `slot` is where its row is. */
  opened(callId: string, slot: Slot): void {
    this.running.set(callId, { slot, shell: false });
  }

  /** The cell's own output: its end, or the notice that it goes on running. */
  answered(callId: string, output: string): void {
    const cell = this.running.get(callId);
    if (!cell) return;
    const cellId = RUNNING_CELL.exec(output)?.[1];
    if (cellId) cell.cellId = cellId;
    else this.running.delete(callId);
  }

  /** `remote_shell` was called from a cell: the rows to hide. */
  called(): Slot[] {
    const slots: Slot[] = [];
    for (const cell of this.running.values()) {
      cell.shell = true;
      slots.push(cell.slot);
    }
    return slots;
  }

  /**
   * Whether the output of this call can repeat shell content because it is a
   * `wait` for a cell that called the shell. Also notes that such a cell ended.
   */
  waited(toolName: unknown, toolArgs: unknown, output: string): boolean {
    const waited = (toolArgs as { cell_id?: unknown } | null | undefined)?.cell_id;
    if (toolName !== "wait" || waited === undefined) return false;
    const cellId = String(waited);
    let shell = this.endedShellCells.has(cellId);
    for (const [callId, cell] of this.running) {
      if (cell.cellId !== cellId) continue;
      shell ||= cell.shell;
      if (RUNNING_CELL.test(output)) continue;
      this.running.delete(callId);
      if (!cell.shell) continue;
      if (this.endedShellCells.size >= MAX_ENDED_CELLS) {
        const oldest = this.endedShellCells.values().next();
        if (!oldest.done) this.endedShellCells.delete(oldest.value);
      }
      this.endedShellCells.add(cellId);
    }
    return shell;
  }

  /** A turn ended: a cell that never answered was stopped with it. */
  turnEnded(): void {
    for (const [callId, cell] of this.running)
      if (cell.cellId === undefined) this.running.delete(callId);
  }
}

/** Whether a rollout `item_completed` item is a call of the shell tool. */
export function isShellCallRecord(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const { type, server, tool } = item as Record<string, unknown>;
  return type === "McpToolCall" && isRemoteShellTool(tool, { mcpServerName: server });
}
