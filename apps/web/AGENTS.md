# Renderer

These rules apply to `apps/web`: React 19, TypeScript, Tailwind CSS v4,
shadcn/ui and Zustand. The root [`AGENTS.md`](../../AGENTS.md) still applies,
including its background work invariants: a mounted component is never the only
owner of background state.

## Key files

| File                                                     | Purpose                     |
| -------------------------------------------------------- | --------------------------- |
| `apps/web/src/components/terminal/TerminalContainer.tsx` | xterm.js integration        |
| `apps/web/src/components/native-agent/AgentNativeTab.tsx` | Shared Native Mode chat   |
| `apps/web/src/stores/agentModelCatalogStore.ts`          | Model catalogues per agent platform |
| `apps/web/src/stores/nativeAgentProjectionStore.ts`      | Native agent projections for every native platform (Claude, Codex, OpenCode, Cursor, Grok, Pi) |
| `apps/web/src/lib/native/backend.ts`                     | Native IPC command wrapper  |

## UI components

This project uses **shadcn/ui** components. When adding new UI:
1. Check if a shadcn/ui component exists first
2. Components are in `apps/web/src/components/ui/`
3. Follow existing patterns in the codebase
4. Use Tailwind CSS v4 for styling

### Loading states

While a view waits for data, show, in this order of preference:

1. **The last known content**, kept until the read replaces it (the Kanban
   board's cached cards). If the read fails, keep it and say it may be out of
   date.
2. **A skeleton shaped like the content** (`components/ui/skeleton.tsx`),
   sized like what replaces it so nothing jumps. Label the region
   (`role="status"` and an `aria-label`), not each block.
3. **A spinner or progress label only for an action in progress**, and only
   once it has lasted past a short delay: `useDelayedFlag(active, { delayMs,
   minVisibleMs })` (`hooks/useDelayedFlag.ts`) keeps a fast action from
   flashing it and a shown one from vanishing after one frame.

Never show a view's "nothing here" state ("No projects yet", "Drop tasks
here") until a load has answered with nothing: a store's first state is
"not loaded", not "empty".

## State management

- **Zustand** for global state (`apps/web/src/stores/`)
- **React Context** for component-tree state (`apps/web/src/contexts/`)
- Stores use `Map<string, T>` pattern for per-environment/per-session state
- Per-node stores are node-scope instances (`defineScopedStore`,
  `scopedStoreHook`), one per node the window works with; window stores stay
  ordinary zustand stores (listed in `tests/source-guards/window-stores.ts`).
  A scoped store's hook has no `getState`/`setState`/`subscribe` statics and
  throws outside a `NodeScopeProvider` in development and tests: name the
  scope (`scope.store(def)`, `useNodeScope()`) instead. Follow
  [`docs/development/node-scopes.md`](../../docs/development/node-scopes.md).
