import { useState } from "react";
import type { CoordinatorStandingInstruction } from "@orkestrator/protocol/coordinator-standing-instruction";
import type { StandingWakeNotice } from "@orkestrator/protocol/coordinator-standing-wake";
import { CoordinatorStandingInstructionStrip } from "../../apps/web/src/components/projects/CoordinatorStandingInstruction";

/**
 * The strip above a main coordinator's transcript. The app has one theme
 * (dark), so there is no light variant. `?ended` shows an instruction whose end
 * time passed, `?condition` one with an end in words, `?stopped` one whose
 * coordinator is no longer woken and `?needs-user` one that waits for the user.
 * Clear removes it, as the backend does for the user's clear.
 */
const savedAt = "2027-01-01T00:10:00.000Z";

function fixtureInstruction(params: URLSearchParams): CoordinatorStandingInstruction {
  const base: CoordinatorStandingInstruction = {
    id: "instruction-1",
    text: "Build all the tickets in the backlog tonight. Get as much done as you can, and leave the merges to me.",
    summary: "Work through the backlog overnight",
    savedAt,
    sourceTurnStartedAt: savedAt,
  };
  if (params.has("ended")) {
    const hour = 3_600_000;
    return {
      ...base,
      savedAt: new Date(Date.now() - 7 * hour).toISOString(),
      endsAt: new Date(Date.now() - hour).toISOString(),
    };
  }
  if (params.has("condition")) return { ...base, endsWhen: "every ticket on the board is merged" };
  return { ...base, endsAt: new Date(Date.now() + 6 * 3_600_000).toISOString() };
}

function fixtureNotice(params: URLSearchParams): StandingWakeNotice | undefined {
  const at = new Date(Date.now() - 20 * 60_000).toISOString();
  if (params.has("stopped")) return { kind: "stopped", at, reason: "no-new-work", wakes: 3 };
  if (params.has("needs-user"))
    return {
      kind: "needs-user",
      at,
      text: "Five pull requests are ready to merge, and ticket 12 needs your choice between the two layouts.",
    };
  return undefined;
}

export function CoordinatorStandingInstructionFixture() {
  const params = new URLSearchParams(window.location.search);
  const [instruction, setInstruction] = useState<CoordinatorStandingInstruction | null>(() =>
    fixtureInstruction(params),
  );
  return (
    <main className="flex min-h-screen flex-col bg-background text-foreground">
      {instruction ? (
        <CoordinatorStandingInstructionStrip
          instruction={instruction}
          notice={fixtureNotice(params)}
          busy={false}
          onClear={() => setInstruction(null)}
        />
      ) : null}
      <p className="p-3 text-sm text-muted-foreground">Coordinator transcript</p>
    </main>
  );
}
