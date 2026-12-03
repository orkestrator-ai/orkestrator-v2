import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { newSessionState } from "./agent-session.js";
import { dialogUIContext, resolveDialog } from "./extension-dialogs.js";
import {
  denyAllApprovals,
  publicApprovals,
  publicInteractions,
  resolveApproval,
} from "./interactions.js";
import { sessionIsBlocked, type SessionState } from "./state.js";

/** Pi's headless context, as far as the routed dialogs read it. */
function headless(): ExtensionUIContext {
  return {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    notify: () => undefined,
    get theme() {
      return "headless-theme";
    },
  } as unknown as ExtensionUIContext;
}

const states: SessionState[] = [];
function session(policy?: SessionState["policy"]): { state: SessionState; ui: ExtensionUIContext } {
  const state = newSessionState(undefined, policy);
  states.push(state);
  return { state, ui: dialogUIContext(state, headless()) };
}

afterEach(() => {
  for (const state of states.splice(0)) denyAllApprovals(state, "test over");
});

function interactions(state: SessionState): Array<Record<string, unknown>> {
  return publicInteractions(state).interactions as Array<Record<string, unknown>>;
}

function approvals(state: SessionState): Array<Record<string, unknown>> {
  return publicApprovals(state).approvals as Array<Record<string, unknown>>;
}

describe("extension dialogs by blockedKind", () => {
  test("a confirm marked permission (its default) raises an approval card, approved as true", async () => {
    const { state, ui } = session();
    const answer = ui.confirm("Delete the branch?", "This cannot be undone.");
    const [card] = approvals(state);
    expect(card).toMatchObject({
      kind: "permission",
      title: "Delete the branch?",
      reason: "This cannot be undone.",
    });
    expect(interactions(state)).toEqual([]);
    expect(sessionIsBlocked(state)).toBe(true);
    expect(resolveApproval(state, String(card!.approvalId), "allow")).toBe(true);
    expect(await answer).toBe(true);
    expect(sessionIsBlocked(state)).toBe(false);
  });

  test("a confirm marked question raises a Yes/No question card", async () => {
    const { state, ui } = session();
    const answer = ui.confirm("Ship it?", "Tests are green", { blockedKind: "question" });
    expect(approvals(state)).toEqual([]);
    const [card] = interactions(state);
    expect(card).toMatchObject({
      kind: "question",
      blockedKind: "question",
      isBlocking: true,
      message: "Tests are green",
      questions: [
        { id: "answer", question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] },
      ],
    });
    resolveDialog(state, String(card!.interactionId), {
      action: "accept",
      answers: { answer: ["Yes"] },
    });
    expect(await answer).toBe(true);
  });

  test("a select is a question offering its choices; only an offered choice answers", async () => {
    const { state, ui } = session();
    const picked = ui.select("Which target?", ["staging", "production"]);
    const [card] = interactions(state);
    expect(card).toMatchObject({
      kind: "question",
      questions: [
        {
          options: [
            { label: "staging", value: "0" },
            { label: "production", value: "1" },
          ],
        },
      ],
    });
    resolveDialog(state, String(card!.interactionId), {
      action: "accept",
      answers: { answer: ["1"] },
    });
    expect(await picked).toBe("production");

    const forged = ui.select("Which target?", ["staging"]);
    const [next] = interactions(state);
    resolveDialog(state, String(next!.interactionId), {
      action: "accept",
      answers: { answer: ["rm -rf"] },
    });
    expect(await forged).toBeUndefined();
  });

  test("select resolves duplicate bounded labels by the offered value", async () => {
    const { state, ui } = session();
    const prefix = "x".repeat(255);
    const picked = ui.select("Which target?", [prefix + " first", prefix + " second"]);
    const [card] = interactions(state);
    expect(card).toMatchObject({
      questions: [
        {
          options: [
            { label: prefix + "…", value: "0" },
            { label: prefix + "…", value: "1" },
          ],
        },
      ],
    });
    resolveDialog(state, String(card!.interactionId), {
      action: "accept",
      answers: { answer: ["1"] },
    });
    expect(await picked).toBe(prefix + " second");
  });

  test("an input marked auth is a secret free-text sign-in question", async () => {
    const { state, ui } = session();
    const key = ui.input("API key", "Paste the key", { blockedKind: "auth" });
    const [card] = interactions(state);
    expect(card).toMatchObject({
      blockedKind: "auth",
      message: "Paste the key",
      questions: [{ header: "Sign-in requested", options: [], isSecret: true }],
    });
    resolveDialog(state, String(card!.interactionId), {
      action: "accept",
      answers: { answer: ["sk-fixture"] },
    });
    expect(await key).toBe("sk-fixture");
  });

  test("a decline, a turn ending and an abort all answer nothing", async () => {
    const { state, ui } = session();
    const declined = ui.input("Name?");
    resolveDialog(state, String(interactions(state)[0]!.interactionId), { action: "decline" });
    expect(await declined).toBeUndefined();

    const confirm = ui.confirm("Proceed?", "");
    const select = ui.select("Pick", ["a"]);
    denyAllApprovals(state, "The turn ended before this tool call was approved.");
    expect(await confirm).toBe(false);
    expect(await select).toBeUndefined();
    expect(sessionIsBlocked(state)).toBe(false);

    const controller = new AbortController();
    const aborted = ui.input("Name?", undefined, { signal: controller.signal });
    controller.abort();
    expect(await aborted).toBeUndefined();
    expect(interactions(state)).toEqual([]);
  });

  test("a session whose policy denies approvals keeps Pi's headless answer at once", async () => {
    const { state, ui } = session({
      id: "graph-node",
      sandbox: "provider",
      approvals: "deny",
      projectResources: false,
      networkAccess: "full",
    });
    expect(await ui.confirm("Proceed?", "")).toBe(false);
    expect(await ui.select("Pick", ["a"])).toBeUndefined();
    expect(approvals(state)).toEqual([]);
    expect(interactions(state)).toEqual([]);
  });

  test("every other UI member keeps the headless behaviour, getters included", () => {
    const { ui } = session();
    expect(ui.theme as unknown).toBe("headless-theme");
    expect(ui.notify("hello")).toBeUndefined();
  });
});
