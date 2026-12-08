import { afterEach, describe, expect, test } from "bun:test";
import { cleanup } from "@testing-library/react";
import type { ReactNode } from "react";
import { DockerAvailabilityProvider } from "@/contexts/DockerAvailabilityContext";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import type { Environment } from "@/types";
import { useEnvironmentDisplayActivity } from "./useEnvironmentDisplayActivity";

const container = {
  id: "env",
  projectId: "project",
  name: "feature",
  branch: "feature",
  containerId: "container",
  status: "running",
  environmentType: "containerized",
  createdAt: "2026-12-07T00:00:00Z",
  networkAccessMode: "restricted",
  order: 0,
} as Environment;

function isRunning(docker: { available: boolean; ready: boolean }): boolean {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <DockerAvailabilityProvider available={docker.available} ready={docker.ready}>
      {children}
    </DockerAvailabilityProvider>
  );
  const { result } = renderHookInAppCommandScope(() => useEnvironmentDisplayActivity(container), {
    wrapper,
  });
  return result.current.isRunning;
}

describe("useEnvironmentDisplayActivity's running gate (UI-performance item 2002)", () => {
  afterEach(() => cleanup());

  test("a running container stays running while Docker's first answer is pending", () => {
    expect(isRunning({ available: false, ready: false })).toBe(true);
  });

  test("Docker known to be down still shows it stopped; available shows it running", () => {
    expect(isRunning({ available: false, ready: true })).toBe(false);
    expect(isRunning({ available: true, ready: true })).toBe(true);
  });
});
