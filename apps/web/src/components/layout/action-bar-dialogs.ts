import { lazyWithPreload } from "@/components/lazy-with-preload";

// Plan item 2003: the launch dialogs (and the model picker they share) load on
// first open, not with the toolbar. The startup idle list preloads them from
// here, so they stay apart from the toolbar's own on-demand code.
export const ACTION_BAR_DIALOGS = {
  review: lazyWithPreload(
    async () => (await import("@/components/review/ReviewLaunchDialog")).ReviewLaunchDialog,
  ),
  multiReview: lazyWithPreload(
    async () =>
      (await import("@/components/review/MultiReviewLaunchDialog")).MultiReviewLaunchDialog,
  ),
  agent: lazyWithPreload(
    async () => (await import("@/components/launch/AgentLaunchDialog")).AgentLaunchDialog,
  ),
  merge: lazyWithPreload(async () => (await import("./MergePrDialog")).MergePrDialog),
};
