import { defineLogAreas } from "./define.js";

export const FILE_TRANSFERS_LOG_AREAS = defineLogAreas({
  "file-transfers": {
    description:
      "File transfers between machines: routes, recovery and clean-up. Never paths, addresses, passes or content.",
    events: {
      "hash-worker.failed":
        "The thread that hashes large files failed; the files it was hashing are read again.",
    },
  },
});
