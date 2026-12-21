/**
 * The machine sign-in shown for a shared container's Grok or Pi refusal says
 * the machine login changed only after a sign-in made here succeeded.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { invoke as nativeInvoke } from "@/lib/native/backend";
import { cleanupNodeScopes, renderInAppCommandScope } from "@/test/render-in-node-scope";
import { MachineAuthRecovery } from "./MachineAuthRecovery";

const nativeInvokeMock = nativeInvoke as ReturnType<typeof mock>;
const CHANGED = /The machine login changed/;

type Progress = Record<string, unknown>;
/** What the machine's sign-in slot reads as, in order; the last answer repeats. */
let reads: Progress[] = [];
let started: Progress = { state: "idle" };

beforeEach(() => {
  reads = [{ state: "idle" }];
  started = { state: "idle" };
  nativeInvokeMock.mockImplementation(async (command: string) => {
    switch (command) {
      case "get_host_provider_login":
        return reads.length > 1 ? reads.shift() : reads[0];
      case "start_host_provider_login":
        return started;
      default:
        return undefined;
    }
  });
});

afterEach(() => {
  cleanupNodeScopes();
  cleanup();
  nativeInvokeMock.mockReset();
  nativeInvokeMock.mockImplementation(() => Promise.resolve());
});

function renderRecovery() {
  return renderInAppCommandScope(
    <MachineAuthRecovery
      platform="grok"
      containerId="container-1"
      error="Grok needs you to sign in again."
    />,
  );
}

describe("MachineAuthRecovery for Grok", () => {
  test("a success the machine already held is not reported as a change", async () => {
    reads = [{ state: "succeeded", operationId: "before-the-refusal", action: "oauth" }];
    renderRecovery();
    await screen.findByRole("button", { name: "Sign in to Grok Build" });
    await waitFor(() =>
      expect(
        nativeInvokeMock.mock.calls.some(([command]) => command === "get_host_provider_login"),
      ).toBe(true),
    );
    // Let the read's answer and the render it causes land.
    await act(async () => {
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    });
    expect(screen.queryByText(CHANGED) === null).toBe(true);
  });

  test("a sign-in that fails reports the failure and no change", async () => {
    renderRecovery();
    const signIn = await screen.findByRole("button", { name: "Sign in to Grok Build" });
    started = {
      state: "pending",
      operationId: "attempt-1",
      action: "oauth",
      url: "https://auth.x.ai/device",
      userCode: "WXYZ-1234",
    };
    reads = [{ state: "failed", operationId: "attempt-1", error: "The sign-in expired." }];
    fireEvent.click(signIn);
    expect(await screen.findByText("The sign-in expired.", {}, { timeout: 3_000 })).toBeTruthy();
    expect(screen.queryByText(CHANGED) === null).toBe(true);
  });

  test("a sign-in that succeeds here reports the change", async () => {
    renderRecovery();
    const signIn = await screen.findByRole("button", { name: "Sign in to Grok Build" });
    started = {
      state: "pending",
      operationId: "attempt-2",
      action: "oauth",
      url: "https://auth.x.ai/device",
      userCode: "WXYZ-1234",
    };
    reads = [{ state: "succeeded", operationId: "attempt-2", action: "oauth" }];
    fireEvent.click(signIn);
    expect(await screen.findByText(CHANGED, {}, { timeout: 3_000 })).toBeTruthy();
  });
});
