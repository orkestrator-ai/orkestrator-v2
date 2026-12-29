import { fatal } from "./errors.js";
import type { SpaceReading } from "./files.js";
import { FREE_SPACE_RESERVE_BYTES, SPACE_CHECK_BYTES } from "./limits.js";

/** Bytes in the unit a person reads. */
export function readableBytes(bytes: number): string {
  const units = ["bytes", "KiB", "MiB", "GiB", "TiB"];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

interface Volume {
  free: number;
  /** Bytes let through since `free` was read. */
  since: number;
  readAt: number;
}

/** What a transfer still writes to one file system. */
export interface SpaceNeed extends SpaceReading {
  remaining: () => number;
}

/**
 * Free space at the destinations of this machine. Transfers into one file
 * system add up, and the reserve stays free whatever they do together.
 */
export class SpaceBook {
  private readonly claims = new Map<string, readonly SpaceNeed[]>();
  private readonly volumes = new Map<string, Volume>();

  constructor(
    private readonly options: { reserve?: number; now?: () => number; checkBytes?: number } = {},
  ) {}

  private get reserve(): number {
    return this.options.reserve ?? FREE_SPACE_RESERVE_BYTES;
  }

  /** Refuses a transfer that does not fit, before any data; else holds its room. */
  claim(id: string, needs: readonly SpaceNeed[]): void {
    for (const { free, volume, remaining } of needs) {
      let promised = 0;
      for (const [other, claims] of this.claims)
        if (other !== id)
          for (const claim of claims) if (claim.volume === volume) promised += claim.remaining();
      const available = Math.max(0, free - this.reserve - promised);
      const needed = remaining();
      if (needed > available)
        throw fatal(
          "insufficient-space",
          `Not enough free space at the destination: this transfer needs ${readableBytes(needed)}, ` +
            `and ${readableBytes(available)} is available. ${readableBytes(this.reserve)} always stays free` +
            `${promised > 0 ? ", and other transfers still need some" : ""}.`,
        );
    }
    this.claims.set(id, needs);
  }

  /** Called before `bytes` are written to `volume`; keeps the reserve while data arrives. */
  async allow(volume: string, bytes: number, read: () => Promise<SpaceReading>): Promise<void> {
    const now = (this.options.now ?? Date.now)();
    const known = this.volumes.get(volume);
    if (
      known &&
      now - known.readAt < 1_000 &&
      known.since + bytes <= (this.options.checkBytes ?? SPACE_CHECK_BYTES) &&
      known.free - known.since - bytes >= this.reserve
    ) {
      known.since += bytes;
      return;
    }
    const { free } = await read();
    if (free - bytes < this.reserve)
      throw fatal(
        "insufficient-space",
        `The destination has only ${readableBytes(free)} free, and ${readableBytes(this.reserve)} ` +
          "always stays free. Make room there and try again; what has arrived is kept.",
      );
    this.volumes.set(volume, { free, since: bytes, readAt: now });
  }

  release(id: string): void {
    this.claims.delete(id);
  }
}
