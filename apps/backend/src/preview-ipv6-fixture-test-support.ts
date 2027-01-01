import { randomInt } from "node:crypto";
import { createServer } from "node:net";

import { isAddressInUseError, retryOnAddressInUse } from "@orkestrator/protocol/testing/ports";

import { startPreviewFixture } from "../../../test-fixtures/preview-app/server.ts";

type PreviewFixture = Awaited<ReturnType<typeof startPreviewFixture>>;

/**
 * A fixture on `::1` whose port number nothing serves on `127.0.0.1`, or why
 * this host has no IPv6 loopback.
 *
 * `auto` asks 127.0.0.1 first. The system hands out ephemeral ports for each
 * address on its own, so a port it chose for `::1` can at any time also become
 * another process's on 127.0.0.1, and the preview then shows that process. This
 * takes a number below the ephemeral ranges of Linux (32768) and macOS (49152),
 * which no other `listen(0)` can get.
 */
export async function startIpv6OnlyFixture(
  marker: string,
): Promise<
  { fixture: PreviewFixture; unavailable: null } | { fixture: null; unavailable: string }
> {
  try {
    const fixture = await retryOnAddressInUse(
      async () => {
        const port = 20_000 + randomInt(10_000);
        await new Promise<void>((resolve, reject) => {
          const probe = createServer();
          probe.once("error", reject);
          probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
        });
        return startPreviewFixture({ marker, host: "::1", port });
      },
      { attempts: 20 },
    );
    return { fixture, unavailable: null };
  } catch (error) {
    // The tests skip without IPv6, which a taken port must not look like.
    if (isAddressInUseError(error)) throw error;
    return {
      fixture: null,
      unavailable: `no IPv6 loopback: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
