import { expect, test } from "bun:test";
import { emptyPortalLayout } from "@orkestrator/protocol/portal-layout";
import type { BackendId } from "@orkestrator/protocol/federation";
import { createFileMention, serializeMentionsForLLM } from "@/hooks/useFileMentions";
import type { Environment, Project } from "@/types";
import { homeMentionSearch } from "./home-mentions";

test("every matching project is reachable alongside files even when the file limit is one", () => {
  const projects = Array.from(
    { length: 35 },
    (_, order) =>
      ({
        id: String(order),
        name: "Tools",
        order,
      }) as Project,
  );
  const environments = [
    { id: "worker", name: "Build", projectId: "34", branch: "fix/preview" },
    { id: "removed", name: "Build", projectId: "33" },
    { id: "orphan", name: "Build", projectId: "missing" },
  ] as Environment[];
  const file = { filename: "Tools", relativePath: "src/Tools" };
  const search = homeMentionSearch(
    (query) => (query === "Tools" ? [file] : []),
    emptyPortalLayout(),
    "bk_local" as BackendId,
    "Studio",
    [],
    [],
    projects,
    environments,
    new Set(["removed"]),
  );
  const rows = search("Tools", 1);
  expect(rows).toHaveLength(37);
  expect(rows[34]?.project?.key).toBe('["bk_local","project","34"]');
  expect(rows[35]?.environment?.id).toBe("worker");
  expect(rows[36]).toEqual(file);
  expect(search("PREVIEW")).toEqual([rows[35]!]);

  // A typed token, two selected projects with the same name, and a file.
  expect(serializeMentionsForLLM("@Tools @Tools", [createFileMention(rows[0]!)])).toBe(
    "@Tools @Tools",
  );
  const mentions = [0, 34, 36].map((index, i) => ({
    ...createFileMention(rows[index]!),
    start: (i + 1) * 7,
  }));
  expect(serializeMentionsForLLM("@Tools @Tools @Tools @Tools", structuredClone(mentions))).toBe(
    '@Tools @Tools (Orkestrator project; project key: ["bk_local","project","0"]; machines: Studio (node id: bk_local)) ' +
      '@Tools (Orkestrator project; project key: ["bk_local","project","34"]; machines: Studio (node id: bk_local)) [@Tools](src/Tools)',
  );
  expect(serializeMentionsForLLM("@Build", [{ ...createFileMention(rows[35]!), start: 0 }])).toBe(
    '@Build (Orkestrator environment in project Tools; project key: ["bk_local","project","34"]; environment id: worker; node id: bk_local; branch: fix/preview)',
  );
});
