/**
 * Git config that starts no background maintenance. A commit or a push starts
 * it detached, and its `objects/maintenance.lock` comes and goes while a
 * fixture is being copied or removed, which fails the copy with ENOENT (flake
 * 9936). `isolate-git-config.ts` puts it in every suite's global config; a
 * fixture that replaces that file adds it to its own.
 */
export const GIT_MAINTENANCE_OFF_CONFIG = "[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n";
