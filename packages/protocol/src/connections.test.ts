import { describe, expect, test } from "bun:test";
import {
  DESKTOP_CONNECTION_FAILED_CODE,
  DESKTOP_CONNECTION_STARTING_CODE,
  desktopConnectionStartupState,
  expandTailscaleMachineName,
} from "./connections.js";

describe("expandTailscaleMachineName", () => {
  test("reuses the first known ts.net suffix for a bare machine name", () => {
    expect(
      expandTailscaleMachineName("workstation", [
        "https://laptop.bagrid-gobline.ts.net",
        "https://other.second-tailnet.ts.net",
      ]),
    ).toBe("workstation.bagrid-gobline.ts.net");
  });

  test("leaves complete addresses, localhost, and unknown bare names alone", () => {
    expect(expandTailscaleMachineName("https://desk.example", ["https://a.tailnet.ts.net"])).toBe(
      "https://desk.example",
    );
    expect(expandTailscaleMachineName("localhost", ["https://a.tailnet.ts.net"])).toBe("localhost");
    expect(expandTailscaleMachineName("workstation", [])).toBe("workstation");
  });
});

describe("desktopConnectionStartupState", () => {
  test("reads the code from main's error as Electron carries it across invoke", () => {
    const carried = (code: string) =>
      new Error(
        `Error invoking remote method 'orkestrator:connections:list': Error: [${code}] Orkestrator is starting.`,
      );
    expect(desktopConnectionStartupState(carried(DESKTOP_CONNECTION_STARTING_CODE))).toBe(
      "starting",
    );
    expect(desktopConnectionStartupState(carried(DESKTOP_CONNECTION_FAILED_CODE))).toBe("failed");
  });

  test("any other error is not a startup answer", () => {
    expect(desktopConnectionStartupState(new Error("backend stopped"))).toBeNull();
    expect(desktopConnectionStartupState(undefined)).toBeNull();
    expect(desktopConnectionStartupState({ message: "[desktop-connection-starting]" })).toBeNull();
  });
});
