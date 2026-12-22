import { STATIC_PRESENTATION_POLICY } from "@orkestrator/protocol/rich-content-policy";
import { createFrameSlots, type FrameRank } from "./frameSlots";

/**
 * The per-window allocation of static document frames, separate from the
 * executable interactive ones (`interactiveFrameSlots.ts`).
 */
export type StaticFrameRank = FrameRank;

const slots = createFrameSlots(STATIC_PRESENTATION_POLICY.maxFramesPerWindow);
const counters = { framesMounted: 0, framesReloaded: 0, framesFailed: 0 };

export const setStaticFrameClaim = slots.setClaim;
export const staticFrameSlotGranted = slots.granted;
export const useStaticFrameSlot = slots.useSlot;

/** Content-free counters for the performance fixture and tests. */
export function noteStaticFrameEvent(event: keyof typeof counters): void {
  counters[event]++;
}

export function staticFrameSlotStats(): {
  claims: number;
  granted: number;
  framesMounted: number;
  framesReloaded: number;
  framesFailed: number;
} {
  return { ...slots.stats(), ...counters };
}

/** Tests only. */
export function resetStaticFrameSlots(): void {
  counters.framesMounted = 0;
  counters.framesReloaded = 0;
  counters.framesFailed = 0;
  slots.reset();
}
