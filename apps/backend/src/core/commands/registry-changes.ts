import { getReviewIfChanged, updateReview, sendReview } from "./diff-review.js";
import {
  getDiffReviewCommand,
  updateDiffReviewCommand,
  sendDiffReviewCommand,
} from "@orkestrator/protocol/contract/domains/git";
/**
 * `changes_*` commands: the read and command API of backend change tracking
 * (docs/architecture/change-tracking.md#client-contract).
 *
 * Every answer is a backend-prepared DTO. Arguments are validated and
 * bounded here; identifiers are resolved by the service into ledger records,
 * never trusted as paths.
 */

import {
  CHANGE_TRACKING_PROTOCOL_CAPABILITY,
  parseChangeResourceKey,
  type ChangeTrackingCapabilities,
  type ChangesApplyRestoreResult,
  type ChangesGetDiffResult,
  type ChangesGetFilesResult,
  type ChangesGetHandoffResult,
  type ChangesGetHistoryResult,
  type ChangesPrepareRestoreResult,
  type ChangesRefreshResult,
  type ChangesResolveLiveDetailResult,
  type ChangesStageHunkResult,
  type ChangeViewResult,
} from "@orkestrator/protocol/change-resources";
import type { AnyCommandDef } from "@orkestrator/protocol/contract/command";
import {
  changesApplyRestoreCommand,
  changesGetCapabilitiesCommand,
  changesGetDiagnosticsCommand,
  changesGetDiffCommand,
  changesGetFilesCommand,
  changesGetHandoffCommand,
  changesGetHistoryCommand,
  changesGetThreadCommand,
  changesGetToolPresentationsCommand,
  changesGetViewCommand,
  changesMeasureLegacyPayloadCommand,
  changesPrepareRestoreCommand,
  changesRefreshCommand,
  changesResolveLiveDetailCommand,
  changesStageHunkCommand,
} from "@orkestrator/protocol/contract/domains/git";
import type { CommandContext } from "./context.js";
import { ASYNC_HANDLER } from "./registry-async-decode.js";
import type { CommandRegistrar, DefinedCommandHandler } from "./registry-types.js";
import { measureLegacyPayload, type ChangeTrackingService } from "../change-tracking/index.js";

const MAX_ID = 512;

function text(value: unknown, field: string, max = MAX_ID): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function optionalText(value: unknown, field: string, max = MAX_ID): string | undefined {
  return value === undefined || value === null ? undefined : text(value, field, max);
}

function optionalInteger(
  value: unknown,
  field: string,
  max = Number.MAX_SAFE_INTEGER,
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > max) {
    throw new Error(`${field} must be a nonnegative integer`);
  }
  return value as number;
}

function stringList(value: unknown, field: string, maxItems: number): string[] {
  if (!Array.isArray(value) || value.length > maxItems) throw new Error(`${field} must be a list`);
  return value.map((item, index) => text(item, `${field}[${index}]`));
}

function tracking(context: CommandContext): ChangeTrackingService {
  const service = context.runtime.changeTracking;
  if (!service) throw new Error("Change tracking is unavailable in this backend");
  return service;
}

/**
 * Registers each `git` changes command with its definition (plan item 7006).
 * Every handler is `async`, so an argument the definition refuses is still a
 * rejection (`ASYNC_HANDLER`). The handlers keep their own bounds and text.
 */
export function registerChangeCommands(registerCommand: CommandRegistrar): void {
  const register = <C extends AnyCommandDef>(def: C, handler: DefinedCommandHandler<C>) =>
    registerCommand(def, handler, ASYNC_HANDLER);
  register(getDiffReviewCommand, async (args, ctx) => getReviewIfChanged(ctx, args));
  register(updateDiffReviewCommand, async (args, ctx) => updateReview(ctx, args));
  register(sendDiffReviewCommand, async (args, ctx) => sendReview(ctx, args));
  register(changesGetViewCommand, async (args, context, invocation): Promise<ChangeViewResult> => {
    // A caller that went away (a batch that handed this read back) needs no
    // further step. A scan already running is shared, so it is left to finish.
    const signal = invocation?.signal;
    const resourceKey = text(args.resourceKey, "resourceKey", 1_024);
    const parts = parseChangeResourceKey(resourceKey);
    if (
      parts?.scope === "environment-net" &&
      !context.runtime.diffStats.service.isTracked(parts.ownerId)
    ) {
      // Arm the environment's scan owner on first demand. A full reconcile
      // reloads every environment, so an already-tracked read skips it.
      await context.runtime.diffStats.sync(context);
      signal?.throwIfAborted();
    }
    // Git source-control scopes are computed on first demand.
    await tracking(context).ensureResource(resourceKey);
    signal?.throwIfAborted();
    return tracking(context).getView({
      resourceKey,
      knownGeneration: optionalText(args.knownGeneration, "knownGeneration", 128),
      knownRevision: optionalInteger(args.knownRevision, "knownRevision"),
      pageSize: optionalInteger(args.pageSize, "pageSize", 200),
    });
  });

  register(changesGetFilesCommand, async (args, context): Promise<ChangesGetFilesResult> => {
    return tracking(context).projections.files(
      text(args.resourceKey, "resourceKey", 1_024),
      text(args.snapshotToken, "snapshotToken", 1_024),
      optionalText(args.cursor, "cursor", 4_096) ?? null,
      optionalInteger(args.pageSize, "pageSize", 200) ?? 200,
    );
  });

  register(changesGetToolPresentationsCommand, async (args, context) => {
    return tracking(context).getToolPresentations({
      environmentId: text(args.environmentId, "environmentId"),
      provider: text(args.provider, "provider", 64),
      conversationId: text(args.conversationId, "conversationId"),
      callIds: stringList(args.callIds, "callIds", 500),
    });
  });

  register(changesGetHistoryCommand, async (args, context): Promise<ChangesGetHistoryResult> => {
    return tracking(context).getHistory({
      newestFirst: true,
      environmentId: text(args.environmentId, "environmentId"),
      logicalSessionKey: text(args.logicalSessionKey, "logicalSessionKey"),
      cursor: optionalText(args.cursor, "cursor", 64) ?? null,
      pageSize: optionalInteger(args.pageSize, "pageSize", 200),
    });
  });

  register(changesGetThreadCommand, async (args, context) => {
    return tracking(context).threadResource(
      text(args.environmentId, "environmentId"),
      text(args.logicalSessionKey, "logicalSessionKey"),
    );
  });

  register(
    changesResolveLiveDetailCommand,
    async (args, context): Promise<ChangesResolveLiveDetailResult> => {
      const resourceKey = text(args.resourceKey, "resourceKey", 1_024);
      const scope = parseChangeResourceKey(resourceKey)?.scope;
      // The index scopes are read fresh: their rows (and the index side the
      // identity binds) must reflect the index now, not the last recompute.
      if (scope === "staged" || scope === "unstaged") {
        await tracking(context).ensureResource(resourceKey);
      }
      return tracking(context).diffBodies.resolveLiveDetail({
        resourceKey,
        revision: optionalInteger(args.revision, "revision"),
        rowId: optionalText(args.rowId, "rowId"),
        pathId: optionalText(args.pathId, "pathId", 8_192),
        path: optionalText(args.path, "path", 4_096),
      });
    },
  );

  register(changesGetDiffCommand, async (args, context): Promise<ChangesGetDiffResult> => {
    const display =
      args.display && typeof args.display === "object"
        ? (args.display as Record<string, unknown>)
        : {};
    const whitespace = display.whitespace === "ignore-for-view" ? "ignore-for-view" : "preserve";
    return tracking(context).diffBodies.getDiff({
      diffIdentityId: text(args.diffIdentityId, "diffIdentityId"),
      cursor: optionalText(args.cursor, "cursor", 32) ?? null,
      display: {
        whitespace,
        ...(optionalInteger(display.contextLines, "contextLines", 20) !== undefined
          ? { contextLines: display.contextLines as number }
          : {}),
      },
    });
  });

  register(changesRefreshCommand, async (args, context): Promise<ChangesRefreshResult> => {
    const resourceKey = text(args.resourceKey, "resourceKey", 1_024);
    if (parseChangeResourceKey(resourceKey)?.scope === "environment-net") {
      await context.runtime.diffStats.sync(context);
    }
    return tracking(context).refresh({ resourceKey });
  });

  register(changesGetHandoffCommand, async (args, context): Promise<ChangesGetHandoffResult> => {
    const result = tracking(context).handoff.serialize(
      stringList(args.measurementIds, "measurementIds", 200),
      optionalInteger(args.maxCharacters, "maxCharacters", 200_000) ?? 8_000,
    );
    return { kind: "handoff", ...result };
  });

  register(
    changesPrepareRestoreCommand,
    async (args, context): Promise<ChangesPrepareRestoreResult> => {
      return tracking(context).restore.prepare({
        measurementId: text(args.measurementId, "measurementId"),
        ...(args.pathIds !== undefined
          ? { pathIds: stringList(args.pathIds, "pathIds", 2_000) }
          : {}),
      });
    },
  );

  register(
    changesApplyRestoreCommand,
    async (args, context): Promise<ChangesApplyRestoreResult> => {
      return tracking(context).restore.apply({
        actionToken: text(args.actionToken, "actionToken"),
        idempotencyKey: text(args.idempotencyKey, "idempotencyKey", 128),
      });
    },
  );

  register(changesStageHunkCommand, async (args, context): Promise<ChangesStageHunkResult> => {
    const action = text(args.action, "action", 16);
    if (action !== "stage" && action !== "unstage") {
      throw new Error("action must be stage or unstage");
    }
    const hunk =
      args.hunk && typeof args.hunk === "object" ? (args.hunk as Record<string, unknown>) : null;
    if (!hunk) throw new Error("hunk must be an object");
    const field = (name: string) => {
      const value = optionalInteger(hunk[name], `hunk.${name}`, 100_000_000);
      if (value === undefined) throw new Error(`hunk.${name} must be a nonnegative integer`);
      return value;
    };
    return tracking(context).hunkStaging.apply({
      diffIdentityId: text(args.diffIdentityId, "diffIdentityId"),
      action,
      hunk: {
        index: field("index"),
        oldStart: field("oldStart"),
        oldLines: field("oldLines"),
        newStart: field("newStart"),
        newLines: field("newLines"),
      },
    });
  });

  register(changesGetDiagnosticsCommand, async (_args, context) => tracking(context).diagnostics());

  register(
    changesGetCapabilitiesCommand,
    async (_args, context): Promise<ChangeTrackingCapabilities> => {
      const policy = tracking(context).policies.policy;
      return {
        capability: CHANGE_TRACKING_PROTOCOL_CAPABILITY,
        policyVersion: policy.version,
        history: true,
        restore: policy.restoreEnabled,
        gitScopes: true,
        operationVolume: true,
        strictCheckpoints: policy.strictCheckpoints,
        hunkStaging: true,
      };
    },
  );

  // Compatibility: measure a legacy transcript tool payload on the backend so
  // clients never count lines themselves. Not persisted.
  register(changesMeasureLegacyPayloadCommand, async (args) => {
    // Sides may legitimately be empty strings (an empty file).
    const side = (value: unknown, field: string): string | undefined => {
      if (value === undefined || value === null) return undefined;
      if (typeof value !== "string" || value.length > 16 * 1024 * 1024)
        throw new Error(`${field} must be a string`);
      return value;
    };
    return measureLegacyPayload({
      toolName: optionalText(args.toolName, "toolName", 128),
      filePath: optionalText(args.filePath, "filePath", 4_096),
      before: side(args.before, "before"),
      after: side(args.after, "after"),
      diff: side(args.diff, "diff"),
      additions: optionalInteger(args.additions, "additions"),
      deletions: optionalInteger(args.deletions, "deletions"),
    });
  });
}
