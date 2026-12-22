import { defineLogAreas } from "./define.js";

export const UPDATER_LOG_AREAS = defineLogAreas({
  updater: {
    description: "Desktop self-update: electron-updater and updates a remote client requested.",
    events: {
      "channel.following": "Update checks now follow a different release channel.",
      "check-report.failed": "A check's result could not be reported.",
      "check.failed": "An update check failed; the next periodic check retries.",
      "download.failed": "Downloading or staging an update failed.",
      downloaded: "An update finished downloading.",
      "release.not-ready":
        "The newest release has no update files for this platform yet, so the check uses the one before it.",
      "library.message":
        "One line from electron-updater. Error-event echoes and differential-download fallbacks are warnings. Debug output, including the differential download plan, is off by default.",
      "helper-update.settled":
        "An update by a worker's update helper finished, failed or went silent.",
      "helper-update.withdraw-failed":
        "The request file for a worker's update helper could not be removed.",
      "library.file-close-failed": "electron-updater failed to close a differential-download file.",
      "remote.check-failed": "A check a remote client requested failed.",
      "remote.installing": "Installing an update for a remote client.",
      "remote.read-failed": "Update requests could not be read from the Local backend.",
      "remote.relaunch-prepare-failed": "Preparing the relaunch after a remote update failed.",
      "remote.relaunched": "The app relaunched to finish a remote client's update.",
      "remote.report-failed": "An update report could not reach the Local backend.",
      "remote.restart-not-recorded":
        "The backend did not record a restart, so it was not installed.",
      "remote.unavailable": "Updates requested by remote clients are unavailable in this session.",
      "restart-prompt.failed": "The restart prompt for a downloaded update failed.",
      unavailable: "Auto-update could not be set up in this session.",
      "update.failed":
        "electron-updater reported an update error. Transient check failures are warnings.",
      "standalone.restarting": "A standalone backend is restarting into a new version.",
    },
  },
});
