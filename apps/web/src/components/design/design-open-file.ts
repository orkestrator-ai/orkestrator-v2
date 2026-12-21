import { DESIGN_EXPORT_NAME, DESIGN_EXPORT_PATH_MAX } from "./design-export-path";
import { toast } from "sonner";
import type { CreatableTabType, CreateTabOptions } from "@/contexts/TerminalContext";
import type { DesignV2Api } from "@/lib/design-client";

export const isDesignFilePath = (filePath: string) =>
  filePath.length <= DESIGN_EXPORT_PATH_MAX && DESIGN_EXPORT_NAME.test(filePath);

/**
 * Opens a repository `.orkdes` file in the design canvas. The backend reuses
 * the canvas already made from the same file content, otherwise imports it,
 * so opening a file twice focuses one canvas.
 */
export async function openDesignFile(
  environmentId: string,
  relativePath: string,
  createTab: (type: CreatableTabType, options?: CreateTabOptions) => boolean,
  deps: {
    /** The environment's node's `openFile` (`designApiFor(scope).openFile`, plan item 4007). */
    openFile: DesignV2Api["openFile"];
    reportError?: (message: string) => void;
  },
): Promise<void> {
  const reportError =
    deps.reportError ??
    ((message: string) => toast.error("Could not open design", { description: message }));
  try {
    const { canvasId } = await deps.openFile(environmentId, relativePath);
    if (!createTab("design-canvas", { canvasId, designPlacement: "current" }))
      reportError("The design could not be opened in this layout. Close a tab and try again.");
  } catch (error) {
    // The failure classifier loads only when an open fails (startup closure, WEB-9).
    const message = await import("@/lib/design-failure").then(
      ({ failureOf }) => failureOf(error).message,
      () => (error instanceof Error ? error.message : String(error)),
    );
    reportError(message);
  }
}
