/**
 * One mounted session view's discovery reads (network-bytes 2011): at most one
 * in flight, and the per-section tokens that let the backend leave out the
 * sections the view already holds.
 *
 * A mount used to issue a discovery read per refresh, thirteen answers in a
 * second (ten of them whole snapshots), and a 1.1 KB runtime change resent the
 * whole 25 KB view. A read that would start while another is in flight joins
 * it instead. If a cause arrived after the joined read started (a
 * {@link NativeDiscoveryReadSchedule.markDue}) or a joiner asked for a forced
 * read, exactly one trailing read follows it, so no cause goes unread.
 */
import type {
  NativeAgentDiscoverySection,
  NativeAgentDiscoverySectionTokens,
} from "@orkestrator/protocol/native-agent";
import type { NativeDiscoveryReadSchedule } from "@/lib/native-session-read-policy";

/** Section tokens and the whole-view token they were issued with. */
export interface NativeDiscoverySectionTokensHeld {
  token: string;
  sections: NativeAgentDiscoverySectionTokens;
}

/** One discovery read in flight. */
export interface NativeDiscoveryFlight {
  readonly startCauses: number;
  forcedJoiner: boolean;
  joined: number;
}

export class NativeDiscoveryReads {
  private flight: NativeDiscoveryFlight | null = null;
  private held: NativeDiscoverySectionTokensHeld | undefined;

  constructor(held?: NativeDiscoverySectionTokensHeld) {
    this.held = held;
  }

  /**
   * Start a read, or join the one in flight and return `null`. A forced joiner
   * is owed a forced trailing read.
   */
  start(schedule: NativeDiscoveryReadSchedule, forced: boolean): NativeDiscoveryFlight | null {
    if (this.flight) {
      this.flight.joined += 1;
      if (forced) this.flight.forcedJoiner = true;
      return null;
    }
    this.flight = { startCauses: schedule.causeCount(), forcedJoiner: false, joined: 0 };
    return this.flight;
  }

  /**
   * The read settled. Returns whether a trailing read is owed: a cause arrived
   * after it started, or a joiner asked for a forced read.
   */
  settle(flight: NativeDiscoveryFlight, schedule: NativeDiscoveryReadSchedule): boolean {
    if (this.flight === flight) this.flight = null;
    return flight.forcedJoiner || schedule.causeCount() !== flight.startCauses;
  }

  /**
   * A view reset onto another session's cache: take its tokens and stop
   * joining the read in flight, which was for the view before. That read's
   * answer is still checked on arrival.
   */
  restore(held: NativeDiscoverySectionTokensHeld | undefined): void {
    this.held = held;
    this.flight = null;
  }

  /** The tokens to send with `discoveryToken`, or none when they belong to another view. */
  tokensFor(discoveryToken: string | undefined): NativeAgentDiscoverySectionTokens {
    return discoveryToken !== undefined && this.held?.token === discoveryToken
      ? this.held.sections
      : {};
  }

  /** The tokens held for `discoveryToken`, if any. */
  heldFor(discoveryToken: string | undefined): NativeDiscoverySectionTokensHeld | undefined {
    return discoveryToken !== undefined && this.held?.token === discoveryToken
      ? this.held
      : undefined;
  }

  remember(token: string, sections: NativeAgentDiscoverySectionTokens): void {
    this.held = { token, sections: pickSections(sections) };
  }

  forget(): void {
    this.held = undefined;
  }
}

const SECTIONS: readonly NativeAgentDiscoverySection[] = ["models", "commands", "mcp", "runtime"];

/** A bounded copy: only the four known sections, whatever the answer held. */
function pickSections(sections: NativeAgentDiscoverySectionTokens) {
  const copy: NativeAgentDiscoverySectionTokens = {};
  for (const section of SECTIONS) {
    const token = sections[section];
    if (typeof token === "string") copy[section] = token;
  }
  return copy;
}
