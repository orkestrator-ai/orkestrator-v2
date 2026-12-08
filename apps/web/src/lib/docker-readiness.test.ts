import { beforeEach, describe, expect, test } from "bun:test";
import { mockToastWarning } from "../../../../tests/mocks/sonner";
import {
  DOCKER_CHECK_FAILED_TITLE,
  DOCKER_PENDING_TITLE,
  dockerContextNotReadyState,
  dockerNotReadyState,
  warnDockerNotReady,
} from "./docker-readiness";

describe("Docker readiness for actions (UI-performance item 2002)", () => {
  beforeEach(() => mockToastWarning.mockClear());

  test("an unknown answer is 'pending', a negative one 'unavailable', a positive one ready", () => {
    expect(dockerNotReadyState(null)).toBe("pending");
    expect(dockerNotReadyState(false)).toBe("unavailable");
    expect(dockerNotReadyState(true)).toBeNull();
    expect(dockerContextNotReadyState(false, false)).toBe("pending");
    expect(dockerContextNotReadyState(false, true)).toBe("unavailable");
    expect(dockerContextNotReadyState(true, false)).toBeNull();
  });

  test("a failed probe tells the user to retry the check", () => {
    const state = dockerNotReadyState(null, true);
    expect(state).toBe("check-failed");
    expect(dockerContextNotReadyState(false, true, true)).toBe(state);
    warnDockerNotReady("check-failed", "Start Docker first.");
    expect(mockToastWarning).toHaveBeenCalledWith(DOCKER_CHECK_FAILED_TITLE, {
      description: "Check Docker again, then retry this action.",
    });
  });

  test("a pending answer says 'not yet'; an unavailable one keeps the action's advice", () => {
    warnDockerNotReady("pending", "Start Docker first.");
    expect(mockToastWarning).toHaveBeenLastCalledWith(DOCKER_PENDING_TITLE, {
      description: "Try again in a moment, once Docker has answered.",
    });
    warnDockerNotReady("unavailable", "Start Docker first.");
    expect(mockToastWarning).toHaveBeenLastCalledWith("Docker is not running", {
      description: "Start Docker first.",
    });
  });
});
