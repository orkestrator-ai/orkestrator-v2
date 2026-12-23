import { useState } from "react";
import { FederationProvider } from "../../apps/web/src/components/federation/FederationProvider";
import { RepositorySettings } from "../../apps/web/src/components/settings/RepositorySettings";
import type { Project } from "../../apps/web/src/types";

const PROJECT: Project = {
  id: "project-1",
  name: "Invoices",
  gitUrl: "https://example.test/acme/invoices.git",
  localPath: "/work/invoices",
  addedAt: "2026-10-26T09:00:00.000Z",
  order: 0,
};

/** Project settings for a project that never chose when its builds run tests. */
export function ProjectReviewSettingsFixture() {
  useState(() => {
    window.orkestrator = {
      ...window.orkestrator!,
      listen: () => () => {},
      invoke: async <T,>(command: string) =>
        (command === "get_settings_save"
          ? { installationId: "node", namespace: "fixture", operation: null }
          : undefined) as T,
    };
    return true;
  });
  return (
    <FederationProvider>
      <RepositorySettings project={PROJECT} open onOpenChange={() => {}} />
    </FederationProvider>
  );
}
