import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  hydrateBuildPipeline,
  isBuildPipelineDetailOmitted,
} from "@/lib/build-pipeline-persistence";
import { useNodeScope } from "@/lib/node-scope/providers";
import { createLogger, formatLogError } from "@/lib/logger";
import { cn } from "@/lib/utils";

const pipelineLog = createLogger("web.build-pipeline");
const kanbanLog = createLogger("web.kanban");

/** Mounted while the owning view needs a complete pipeline record. */
export function PipelineDetailStatus({
  pipelineId,
  revision,
  source = "key-information-tab",
  subject = "build pipeline",
  inline = false,
}: {
  pipelineId: string;
  revision?: number;
  source?: "chat-tab" | "review-tab" | "key-information-tab" | "ticket-notes";
  subject?: string;
  inline?: boolean;
}) {
  const scope = useNodeScope();
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<{
    scope: typeof scope;
    pipelineId: string;
    revision: number | undefined;
    attempt: number;
    status: "error" | "missing";
  }>();

  useEffect(() => {
    let cancelled = false;
    const fail = (status: "error" | "missing") => {
      if (!cancelled) setFailure({ scope, pipelineId, revision, attempt, status });
    };
    void hydrateBuildPipeline(pipelineId, undefined, undefined, scope).then(
      (result) => {
        if (!result) fail("missing");
        else if (isBuildPipelineDetailOmitted(result)) fail("error");
      },
      (error: unknown) => {
        if (source === "ticket-notes") {
          kanbanLog.warn("notes.pipeline-read-failed", { error: formatLogError(error) });
        } else {
          pipelineLog.warn("pipeline.hydrate-failed", {
            source,
            pipelineId,
            error: formatLogError(error),
          });
        }
        fail("error");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [scope, pipelineId, revision, attempt, source]);

  const status =
    failure?.scope === scope &&
    failure.pipelineId === pipelineId &&
    failure.revision === revision &&
    failure.attempt === attempt
      ? failure.status
      : "loading";

  return (
    <div
      className={cn(
        "flex items-center justify-center gap-3 text-muted-foreground",
        inline ? "pb-2 text-xs" : "h-full flex-col px-6 text-center text-sm",
      )}
    >
      <p role={status === "error" ? "alert" : "status"}>
        {status === "error"
          ? `Could not load ${subject}.`
          : status === "missing"
            ? "This pipeline is no longer available."
            : `Loading ${subject}…`}
      </p>
      {status === "error" && (
        <Button variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>
          Retry
        </Button>
      )}
    </div>
  );
}
