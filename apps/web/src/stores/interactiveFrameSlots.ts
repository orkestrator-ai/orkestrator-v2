import { FRONTEND_RENDER_POLICY } from "@orkestrator/protocol/rich-content-policy";
import { createFrameSlots } from "./frameSlots";

/**
 * The per-window allocation of interactive pages running in their transcript
 * rows. They execute authored JavaScript, so fewer run at once than static
 * documents; a row without a slot shows its saved preview.
 */
const slots = createFrameSlots(FRONTEND_RENDER_POLICY.inlineInteractiveFramesPerWindow);

export const useInteractiveFrameSlot = slots.useSlot;
export const nextInteractiveFrameRequest = slots.nextRequest;
export const interactiveFrameSlotStats = slots.stats;
/** Tests only. */
export const resetInteractiveFrameSlots = slots.reset;
