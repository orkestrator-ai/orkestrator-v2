import { defineLogAreas } from "./define.js";

export const FILE_TRANSFERS_LOG_AREAS = defineLogAreas({
  "file-transfers": {
    description:
      "File transfers between machines: routes, recovery and clean-up. Never paths, addresses, passes or content.",
    events: {
      "container.garbled-answer":
        "The helper in a container answered with something that is no frame; it is started again.",
      "hash-worker.failed":
        "The thread that hashes large files failed; the files it was hashing are read again.",
      "route.changed":
        "A running transfer went from a direct route to the relay or back (`to`); no address or name.",
      "route.refused":
        "An address answered as another machine or with a certificate that was not accepted; that route was not used.",
      "transfer.finished":
        "A transfer ended; its status, route and failure code only, never files, machines or addresses.",
      "transfer.loop-failed": "A transfer stopped being followed by a mistake in this program.",
      "transfer.notify-failed":
        "The conversation could not be told a transfer ended; it is told after the next start.",
      "sweep.failed":
        "What unfinished transfers left could not be cleaned up; the next pass, an hour later, retries.",
      "sweep.removed": "Unfinished transfers nobody continued in time were removed.",
    },
  },
});
