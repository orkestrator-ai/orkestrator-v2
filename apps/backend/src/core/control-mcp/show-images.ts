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

const INDEX = "index is the picture's place in the images you named, from 0.";
const INSTRUCTION =
  "Put each markdown line, unchanged and on its own line, where the picture belongs in your reply. Open its file with your image viewer before you describe it. Say which pictures were refused and why.";

/**
 * The most an answer may take as text. The Cursor and Pi bridges cut a tool
 * result at 50,000 bytes or characters, which would lose the later pictures
 * and the instruction.
 */
export const MAX_SHOW_IMAGES_RESULT_BYTES = 48_000;
/** How long an echoed path, reason or note may be, tried in order until the answer fits. */
const TEXT_LIMITS = [500, 200, 60] as const;

type Shown = ResultOf<typeof showCoordinatorImagesCommand>;

const start = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")}…`;
/** The end of a path says more than its start. */
const end = (text: string, limit: number) =>
  text.length <= limit ? text : `…${text.slice(-limit).replace(/^[\uDC00-\uDFFF]/, "")}`;

function answer({ images, refused }: Shown) {
  return {
    images,
    refused,
    instruction: images.length > 0 ? `${INSTRUCTION} ${INDEX}` : INDEX,
  };
}

/**
 * The answer within its size: every picture named stays in it, with its whole
 * Markdown or a reason. Echoed texts are shortened first; pictures that still
 * have no room are named again as ones to ask for in another call.
 */
export function boundedShowImagesAnswer(shown: Shown): ReturnType<typeof answer> {
  const fits = (value: Shown) =>
    Buffer.byteLength(JSON.stringify(answer(value))) <= MAX_SHOW_IMAGES_RESULT_BYTES;
  let bounded = shown;
  for (const limit of TEXT_LIMITS) {
    bounded = {
      images: shown.images.map((image) => ({
        ...image,
        path: end(image.path, limit),
        ...(image.note === undefined ? {} : { note: start(image.note, limit) }),
      })),
      refused: shown.refused.map((entry) => ({
        ...entry,
        path: end(entry.path, limit),
        reason: start(entry.reason, limit),
      })),
    };
    if (fits(bounded)) return answer(bounded);
  }
  while (bounded.images.length > 0 && !fits(bounded)) {
    const { index, path } = bounded.images.at(-1)!;
    bounded = {
      images: bounded.images.slice(0, -1),
      refused: [
        ...bounded.refused,
        { index, path, reason: "No room in this answer; name it again in another call." },
      ],
    };
  }
  return answer(bounded);
}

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
      const shown = boundedShowImagesAnswer(
        await invoke<Shown>("show_coordinator_images", {
          scope: {
            projectId: scope.projectId,
            coordinatorId: scope.coordinatorId,
            conversationId: scope.conversationId,
          },
          images,
        }),
      );
      const result = toolResult(shown);
      return shown.images.length > 0 ? result : { ...result, isError: true };
    },
  );
}
