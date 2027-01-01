/** How many environments one machine deletes at once, whichever requests asked for them. */
const DELETIONS_PER_MACHINE = 4;

/**
 * Turns to delete on a machine, shared by every approved request on this node.
 * Machines never wait for each other. A deletion gives its turn back when it
 * has ended, or early when its machine is out of reach.
 */
export class DeletionTurns {
  private readonly taken = new Map<string, number>();
  private waiting: Array<{ nodeId: string; start: () => void }> = [];

  /** Resolves with the way to give the turn back (safe to repeat), or with null once `stop` fires. */
  take(nodeId: string, stop?: AbortSignal): Promise<(() => void) | null> {
    return new Promise((resolve) => {
      if (stop?.aborted) return resolve(null);
      const cancel = () => {
        this.waiting = this.waiting.filter((entry) => entry !== turn);
        resolve(null);
      };
      const turn = {
        nodeId,
        start: () => {
          stop?.removeEventListener("abort", cancel);
          this.count(nodeId, 1);
          let held = true;
          resolve(() => {
            if (!held) return;
            held = false;
            this.count(nodeId, -1);
            this.startNext();
          });
        },
      };
      stop?.addEventListener("abort", cancel, { once: true });
      this.waiting.push(turn);
      this.startNext();
    });
  }

  private count(nodeId: string, change: number): void {
    const next = (this.taken.get(nodeId) ?? 0) + change;
    if (next > 0) this.taken.set(nodeId, next);
    else this.taken.delete(nodeId);
  }

  private startNext(): void {
    for (const turn of Array.from(this.waiting)) {
      if ((this.taken.get(turn.nodeId) ?? 0) >= DELETIONS_PER_MACHINE) continue;
      this.waiting = this.waiting.filter((entry) => entry !== turn);
      turn.start();
    }
  }
}
