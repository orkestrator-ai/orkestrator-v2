import { CONTRACT_LOG_AREAS } from "./contract.js";
import { ENVIRONMENT_LOG_AREAS } from "./environment.js";
import { LOGGING_LOG_AREAS } from "./logging.js";
import { PUSH_LOG_AREAS } from "./push.js";
import { TERMINAL_LOG_AREAS } from "./terminal.js";
import { WEB_APP_LOG_AREAS } from "./web-app.js";
import { WEB_BUILD_PIPELINE_LOG_AREAS } from "./web-build-pipeline.js";
import { WEB_CHAT_LOG_AREAS } from "./web-chat.js";
import { WEB_CLAUDE_TMUX_LOG_AREAS } from "./web-claude-tmux.js";
import { WEB_DESIGN_LOG_AREAS } from "./web-design.js";
import { WEB_ENVIRONMENT_LOG_AREAS } from "./web-environment.js";
import { WEB_FILES_LOG_AREAS } from "./web-files.js";
import { WEB_GITHUB_LOG_AREAS } from "./web-github.js";
import { WEB_KANBAN_LOG_AREAS } from "./web-kanban.js";
import { WEB_PANE_LAYOUT_LOG_AREAS } from "./web-pane-layout.js";
import { WEB_SETTINGS_LOG_AREAS } from "./web-settings.js";
import { WEB_SHELL_LOG_AREAS } from "./web-shell.js";
import { WEB_SYNC_LOG_AREAS } from "./web-sync.js";

/**
 * The areas the renderer logs to (docs/architecture/logging.md, "The
 * renderer"): every `web.*` area (`web.push` lives in `push.ts`), the shared
 * `terminal`, `terminal.setup`, `contract` and `environment` areas, and `logging` for the logger's own
 * count of entries it could not hold. `apps/web/src/lib/logger.ts` registers
 * them after first paint and types `createLogger` to exactly these, so a
 * renderer module cannot name an area that would not be registered. The same
 * domain files make up `LOG_VOCABULARY`; `log-vocabulary.test.ts` holds this
 * list to them.
 */
export const RENDERER_LOG_VOCABULARY = {
  ...CONTRACT_LOG_AREAS,
  ...ENVIRONMENT_LOG_AREAS,
  ...LOGGING_LOG_AREAS,
  ...PUSH_LOG_AREAS,
  ...TERMINAL_LOG_AREAS,
  ...WEB_APP_LOG_AREAS,
  ...WEB_BUILD_PIPELINE_LOG_AREAS,
  ...WEB_CHAT_LOG_AREAS,
  ...WEB_CLAUDE_TMUX_LOG_AREAS,
  ...WEB_DESIGN_LOG_AREAS,
  ...WEB_ENVIRONMENT_LOG_AREAS,
  ...WEB_FILES_LOG_AREAS,
  ...WEB_GITHUB_LOG_AREAS,
  ...WEB_KANBAN_LOG_AREAS,
  ...WEB_PANE_LAYOUT_LOG_AREAS,
  ...WEB_SETTINGS_LOG_AREAS,
  ...WEB_SHELL_LOG_AREAS,
  ...WEB_SYNC_LOG_AREAS,
} as const;

export type RendererLogArea = keyof typeof RENDERER_LOG_VOCABULARY;
