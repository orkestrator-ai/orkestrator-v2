import { describe, expect, test } from "bun:test";
import type { LinearMachineTarget } from "@/components/linear/linear-machines";
import { projectMachineOptions } from "./project-machine-options";

function target(
  nodeId: string | null,
  name: string,
  extra: Partial<LinearMachineTarget> = {},
): LinearMachineTarget {
  return {
    key: `node:${nodeId ?? "command"}`,
    machine: nodeId,
    nodeId,
    name,
    projectId: `${name}-project`,
    current: false,
    available: true,
    hasCheckout: true,
    ...extra,
  };
}

describe("projectMachineOptions", () => {
  test("keeps the order its targets arrive in, which is the machine tiles'", () => {
    const targets = ["leaf-b", "command", "leaf-a"].map((id) =>
      target(id, id, { current: id === "leaf-a" }),
    );
    const options = projectMachineOptions(targets, "command");
    expect(options.map((option) => option.connectionId)).toEqual(["leaf-b", "command", "leaf-a"]);
    expect(options.find((option) => option.current)?.connectionId).toBe("leaf-a");
  });

  test("opens the command node's copy when its id is not known yet", () => {
    const [option] = projectMachineOptions(
      [target(null, "mini", { machine: null })],
      "command-scope",
    );
    expect(option).toMatchObject({ connectionId: "command-scope", projectId: "mini-project" });
  });

  test("keeps the colour and availability of each machine", () => {
    const options = projectMachineOptions(
      [
        target("command", "mini", { current: true, colorToken: "teal" }),
        target("leaf", "laptop", { available: false }),
      ],
      "command",
    );
    expect(options).toEqual([
      expect.objectContaining({ name: "mini", colorToken: "teal", available: true, current: true }),
      expect.objectContaining({ name: "laptop", available: false, current: false }),
    ]);
    expect("colorToken" in options[1]!).toBe(false);
  });
});
