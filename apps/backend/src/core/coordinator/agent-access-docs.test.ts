import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  AGENT_ABILITIES,
  AGENT_KINDS,
  AGENT_KIND_NAMES,
  AGENT_MESSAGE_RULES,
  USER_ONLY,
  agentKindHas,
} from "./agent-access.js";

const DOC = path.resolve(import.meta.dir, "../../../../../docs/architecture/agent-messaging.md");

/** The table under "Who can message whom", from the same description Orkestrator is told. */
function table(): string {
  const scopes = {
    any: "",
    "same-project": " in the same project",
    "other-project": " in another project",
  };
  const rows = AGENT_KINDS.map((kind) => {
    const messages = AGENT_MESSAGE_RULES[kind].map(({ to, scope, can, startsTurn, how }) => {
      const names = to.map((other) => AGENT_KIND_NAMES[other]).join(", ");
      const possible = can === "sometimes" ? "sometimes" : "yes";
      const wakes = startsTurn === "unless-off" ? "yes, unless off for its tab" : startsTurn;
      return `**${names}**${scopes[scope]}: ${possible}; starts a turn: ${wakes}. ${how}`;
    });
    const can = AGENT_ABILITIES.filter((ability) => agentKindHas(kind, ability)).map(
      ({ label, environment }) =>
        kind === "pipeline-agent" && environment === "some-steps" ? `${label} (some steps)` : label,
    );
    return `| ${AGENT_KIND_NAMES[kind]} | ${messages.join("<br>") || "Nobody"} | ${can.join("; ")} |`;
  });
  return [
    "| Agent | Can message | Can do |",
    "| --- | --- | --- |",
    ...rows,
    `| Only the user | Any conversation, by typing in it | ${USER_ONLY.map(({ label }) => label).join("; ")} |`,
  ].join("\n");
}

test("the documented table is the one Orkestrator is told", async () => {
  // Paste the expected text into the document when this fails.
  expect(await readFile(DOC, "utf8")).toContain(table());
});
