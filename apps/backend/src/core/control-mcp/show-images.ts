import type { McpServer } from "@modelcontextprotocol/server";
import type { ResultOf } from "@orkestrator/protocol/contract/command";
import type { showCoordinatorImagesCommand } from "@orkestrator/protocol/contract/domains/coordinator";
import { SHOW_IMAGES_TOOL_NAME } from "@orkestrator/protocol/coordinator";
import { Schema } from "effect";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { MAX_SHOWN_PICTURES_PER_CALL } from "../shown-pictures.js";
import { describe, list, str, strictObject, toolInput } from "../tool-schema.js";
import type { CoordinatorControlScope } from "./tools.js";
import { nodeIdField, toolResult } from "./tool-support.js";

/**
 * `show_images`: pictures a coordinator puts into its reply. One tool for a
 * project's coordinators, main and side, and for Orkestrator, whose home
 * server registers it with a project key instead of its own project
 * (docs/architecture/coordinator.md, "Showing pictures").
 */

export const SHOW_IMAGES_TOOL_CAPABILITIES: ReadonlyArray<readonly [string, string]> = [
  [SHOW_IMAGES_TOOL_NAME, "discovery"],
];

const INSTRUCTION =
  "Put each markdown line, unchanged and on its own line, where the picture belongs in your reply. Open its file with your image viewer before you describe it. Say which pictures were refused and why.";

export function registerShowImagesTool(
  server: McpServer,
  invoke: ControlMcpInvoker,
  scope: Pick<CoordinatorControlScope, "projectId" | "coordinatorId" | "conversationId">,
  options: { home?: boolean } = {},
): void {
  const image = strictObject({
    path: describe(
      str({ min: 1, max: 4096 }),
      options.home
        ? "In that project or environment, or under ~ here."
        : "In that environment, else in the checkout, or under ~ here.",
    ),
    environmentId: Schema.optionalKey(str({ min: 1, max: 200 })),
    nodeId: options.home ? Schema.optionalKey(str({ min: 1, max: 200 })) : nodeIdField,
    ...(options.home
      ? {
          project: Schema.optionalKey(
            describe(
              str({ min: 1, max: 4096 }),
              "Key from list_visible_projects, for a file in its checkout.",
            ),
          ),
        }
      : {}),
    alt: Schema.optionalKey(str({ min: 1, max: 200 })),
  });
  server.registerTool(
    SHOW_IMAGES_TOOL_NAME,
    {
      description:
        "Copy PNG, JPEG, GIF or WebP files into this conversation and get the Markdown that shows them.",
      inputSchema: toolInput(
        strictObject({ images: list(image, { min: 1, max: MAX_SHOWN_PICTURES_PER_CALL }) }),
      ),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ images }) => {
      const shown = await invoke<ResultOf<typeof showCoordinatorImagesCommand>>(
        "show_coordinator_images",
        {
          scope: {
            projectId: scope.projectId,
            coordinatorId: scope.coordinatorId,
            conversationId: scope.conversationId,
          },
          images,
        },
      );
      const result = toolResult({
        ...shown,
        ...(shown.images.length > 0 ? { instruction: INSTRUCTION } : {}),
      });
      return shown.images.length > 0 ? result : { ...result, isError: true };
    },
  );
}
