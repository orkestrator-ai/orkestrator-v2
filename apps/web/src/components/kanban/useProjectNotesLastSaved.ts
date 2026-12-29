import { useEffect, useMemo, useState } from "react";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import type { ProjectNotesHistory } from "@orkestrator/protocol/project-notes";
import * as backend from "@/lib/backend";
import { backendApiForScope } from "@/lib/backend/client";
import { createKanbanApi } from "@/lib/backend/kanban";
import { createLogger, formatLogError } from "@/lib/logger";
import { useNodeScope } from "@/lib/node-scope/providers";

const log = createLogger("web.kanban");

/**
 * Who saved the notes on screen, when and where, or null while that is not
 * known: notes never saved, an older machine without the command, a failed
 * read, or an answer about another revision than the one shown.
 */
export function useProjectNotesLastSaved(
  projectId: string,
  revision: number,
  ready: boolean,
): ProjectNotesHistory["current"] | null {
  const scope = useNodeScope();
  const api = useMemo(
    () =>
      backendApiForScope(scope, createKanbanApi, {
        listProjectNotesVersions: backend.listProjectNotesVersions,
      }),
    [scope],
  );
  const [answer, setAnswer] = useState<{
    projectId: string;
    current: ProjectNotesHistory["current"];
  } | null>(null);
  useEffect(() => {
    if (!ready || revision === 0) return;
    let live = true;
    const load = async () => {
      try {
        const { current } = await api.listProjectNotesVersions(projectId);
        if (live) setAnswer({ projectId, current });
      } catch (cause) {
        if (incompatibility(cause, "list_project_notes_versions")?.code === "unknown-command") {
          return;
        }
        log.warn("notes.history-failed", {
          projectId,
          action: "last-saved",
          error: formatLogError(cause),
        });
      }
    };
    void load();
    return () => {
      live = false;
    };
  }, [api, projectId, ready, revision]);
  return ready && answer?.projectId === projectId && answer.current.revision === revision
    ? answer.current
    : null;
}
