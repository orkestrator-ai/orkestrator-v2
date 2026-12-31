import { defineLogAreas } from "./define.js";

export const WEB_ENVIRONMENT_LOG_AREAS = defineLogAreas({
  "web.environment": {
    description: "Environment lifecycle and dialogs as the renderer drives them.",
    events: {
      "open.complete": "One environment visit and its visible panes.",
      "transcript.changes": "Cumulative push and poll transcript discoveries for a visible pane.",
      "start.called": "The renderer was asked to start an environment.",
      "start.unknown-environment": "A start was requested for an id the store does not hold.",
      "start.snapshot-read": "An environment's state as its start began.",
      "start.status-set": "The environment was marked as creating before the backend call.",
      "start.background-requested": "A start is being handed to the backend to run in background.",
      "start.backend-requested": "A foreground start call to the backend is being made.",
      "start.backend-completed": "The backend finished a foreground start.",
      "start.environment-refreshed": "An environment was read back after a foreground start.",
      "start.worktree-missing": "A local environment started with no worktree path.",
      "start.failed": "Starting an environment from the renderer failed.",
      "stop.called": "The renderer was asked to stop an environment.",
      "stop.status-set": "The environment's status was set while stopping it.",
      "stop.backend-requested": "A stop call to the backend is being made.",
      "stop.backend-completed": "The backend finished a stop.",
      "stop.sessions-disconnecting": "A stopped environment's sessions are being disconnected.",
      "stop.sessions-disconnected": "A stopped environment's sessions were disconnected.",
      "stop.failed": "Stopping an environment from the renderer failed.",
      "restart.failed": "Restarting an environment from the renderer failed.",
      "status-sync.failed": "An environment's status could not be synced from the backend.",
      "list.refresh-failed": "A background refresh of a project's environments failed.",
      "recovery-copies.read-failed":
        "Container settings could not read an environment's recovery copies; they are read again after a wait, up to a limit.",
      "recovery-copies.sizes-failed":
        "Container settings listed an environment's recovery copies but could not read their sizes.",
      "setup-snapshot.reconcile-failed": "An environment's setup state could not be reconciled.",
      "rename.listen-failed": "The environment-renamed listener could not be registered.",
      "rename.received": "An environment-renamed event arrived.",
      "rename.pr-state-cleared": "A rename changed the branch, so stale PR state was cleared.",
      "unread.clear-failed": "An environment's unread work could not be cleared on the backend.",
      "unread.message-failed":
        "The code for the message on opening an environment with unread work did not load.",
      "unread.mark-read-failed": "Marking an environment as read from its menu failed.",
      "failure.open-failed": "Finding the tab, build or review of an unread failure failed.",
      "create.completed":
        "The dialog removed the pending row before startup. durationMs covers the wait including creation (createMs) and any follow-up settings request (setupMs). Compare with environment create.persisted on the node.",
      "create.failed": "Creating an environment from the dialog failed.",
      "launch-base.unavailable":
        "The create dialog could not read the base branch's tip; the environment resolves its base when it starts.",
      "create.port-mappings-invalid": "Creation was refused: a port is not between 1 and 65535.",
      "create.attachment-read-failed": "A file dropped on the create dialog could not be read.",
      "create.build-intent-save-failed":
        "The create dialog could not save the project's last Build choice; the environment was created.",
      "auto-start.failed": "A background start after creating an environment was rejected.",
      "models.pi-seed-failed": "The create dialog could not seed the Pi model catalogue.",
      "models.hydrate-failed":
        "The create dialog could not reload its machine's saved model catalogues.",
      "models.opencode-cache-load-failed":
        "The create dialog could not read cached OpenCode models.",
      "github-credential.check-failed": "The GitHub credential check before creating failed.",
      "feature-build.start-failed": "Starting a pipeline environment from the dialog failed.",
      "settings.extensions-load-failed": "The settings dialog could not load extensions.",
      "settings.container-reset-failed": "The settings dialog could not reset the container.",
      "settings.save-failed": "The settings dialog could not save.",
      "domains.test-failed": "Testing whether network whitelist domains resolve failed.",
    },
  },
  "web.sidebar": {
    description: "The project and environment sidebar.",
    events: {
      "reorder.persist-failed": "A sidebar reorder could not be saved.",
      "fork.failed": "Forking an environment from the sidebar failed.",
      "auto-start.started": "Selecting an unstarted local environment is starting it.",
      "auto-start.failed": "Starting a local environment on selection failed.",
      "environment.stop-failed": "Stopping a selected environment failed.",
      "environment.restart-failed": "Restarting a selected environment failed.",
      "environment.delete-failed": "Deleting an environment from the sidebar failed.",
      "environments.load-failed": "A project's environments could not be loaded for the sidebar.",
      "project.add-failed": "Adding a project from the sidebar failed.",
      "project.create-failed": "Creating a project from scratch failed.",
      "project.delete-failed": "Deleting a project from the sidebar failed.",
      "folder.project-remove-failed": "A project could not be removed from its folder.",
      "folder.rename-failed": "A project folder could not be renamed.",
      "folder.ungroup-failed": "A project folder could not be removed.",
      "folder.sort-failed": "A project folder could not be sorted.",
      "view-settings.sync-failed":
        "The sort menu's choices could not be read from or saved to the command node.",
    },
  },
  "web.command-palette": {
    description:
      "The Cmd/Ctrl-K command palette: content-free activation, unavailable-command and no-result counts.",
    events: {
      "session.closed":
        "The palette closed: what was activated (a static command ID or result kind), the time from opening, and how many queries found nothing.",
      "command.unavailable":
        "An unavailable command was chosen: its static ID and the category of the missing prerequisite.",
      "command.revalidation-failed":
        "A confirmed command's frozen target no longer allowed it, so it was not run.",
    },
  },
  "web.docker": {
    description: "The Docker settings view.",
    events: {
      "data.load-failed": "Container or image data could not be loaded.",
      "container.stop-failed": "Stopping a container from Docker settings failed.",
      "container.delete-failed": "Deleting a container from Docker settings failed.",
      "container.reattach-failed": "Reattaching a container to a project failed.",
    },
  },
  "web.project": {
    description: "Adding a project from the renderer.",
    events: {
      "directory-picker.failed": "The directory picker could not be opened.",
      "git-remote.read-failed": "A chosen directory's git remote could not be read.",
    },
  },
});
