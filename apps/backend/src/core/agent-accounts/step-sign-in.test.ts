import { describe, expect, test } from "bun:test";
import type {
  AgentAccountSummary,
  AgentSessionAccount,
} from "@orkestrator/protocol/agent-accounts";
import { readStepSignIn, stepSignInReader } from "./step-sign-in.js";

const account = (id: string, signedIn: boolean): AgentAccountSummary => ({
  id,
  platform: "claude",
  label: id,
  isDefault: false,
  isActive: false,
  signedIn,
  identity: {},
});

function deps(
  session: AgentSessionAccount | null,
  options: { busy?: boolean; stamp?: string } = {},
) {
  return {
    session: async () => session,
    stamp: async (_platform: string, id: string) => `${id}:${options.stamp ?? "1"}`,
    busy: () => options.busy ?? false,
  };
}

describe("readStepSignIn", () => {
  test("tells the login a step ran on from the one its next turn gets", async () => {
    const session: AgentSessionAccount = {
      platform: "claude",
      source: "account",
      account: account("first", false),
      pendingActive: account("second", true),
      running: true,
    };
    const before = (await readStepSignIn(deps(session), "env", "claude"))!;
    expect(before).toMatchObject({ signedIn: true, busy: false });
    expect(before.next).not.toBe(before.ranOn);
    expect(JSON.stringify(before)).not.toContain("first");
    // Once the bridge moved, its own login is the one that was next.
    const after = await readStepSignIn(
      deps({
        platform: "claude",
        source: "account",
        account: account("second", true),
        running: true,
      }),
      "env",
      "claude",
    );
    expect(after!.ranOn).toBe(before.next);
  });

  test("the same account signed in again is another login", async () => {
    const session: AgentSessionAccount = {
      platform: "claude",
      source: "account",
      account: account("first", true),
      running: false,
    };
    const old = await readStepSignIn(deps(session), "env", "claude");
    const renewed = await readStepSignIn(deps(session, { stamp: "2" }), "env", "claude");
    expect(renewed!.next).not.toBe(old!.ranOn);
  });

  test("only the account's own renewal is another login, not another account's", async () => {
    const stamps = new Map<string | undefined, number>([
      ["first", 1],
      ["second", 1],
      [undefined, 1],
    ]);
    const asked: Array<string | undefined> = [];
    const on = (id: string) =>
      stepSignInReader({
        session: async () => ({
          platform: "claude",
          source: "account",
          account: account(id, true),
          running: false,
        }),
        busy: () => false,
        loginStamp: async (_platform, accountId) => {
          asked.push(accountId);
          return stamps.get(accountId) ?? null;
        },
      })("env", "claude");
    const first = (await on("first"))!.next;
    const own = (await on("default"))!.next;
    stamps.set("second", 2);
    expect((await on("first"))!.next).toBe(first);
    expect((await on("default"))!.next).toBe(own);
    stamps.set("first", 2);
    expect((await on("first"))!.next).not.toBe(first);
    stamps.set(undefined, 2);
    expect((await on("default"))!.next).not.toBe(own);
    // The machine's own account is asked for without an id.
    expect(asked).toContain(undefined);
    expect(asked).not.toContain("default");
  });

  test("a bridge that other work uses keeps its login; a stopped one holds nothing", async () => {
    const session: AgentSessionAccount = {
      platform: "claude",
      source: "account",
      account: account("first", true),
      running: true,
    };
    expect((await readStepSignIn(deps(session, { busy: true }), "env", "claude"))!.busy).toBe(true);
    expect(
      (await readStepSignIn(deps({ ...session, running: false }, { busy: true }), "env", "claude"))!
        .busy,
    ).toBe(false);
  });

  test("is not this machine's to answer for another platform or a container's own login", async () => {
    const own: AgentSessionAccount = { platform: "claude", source: "container", running: true };
    expect(await readStepSignIn(deps(own), "env", "claude")).toBeNull();
    expect(await readStepSignIn(deps(own), "env", "grok")).toBeNull();
    expect(await readStepSignIn(deps(null), "env", "codex")).toBeNull();
  });
});
