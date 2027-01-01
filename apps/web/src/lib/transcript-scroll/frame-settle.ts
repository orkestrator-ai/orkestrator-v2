/**
 * Runs `settle` after every callback of the current animation frame, and before
 * that frame is painted.
 *
 * The transcript corrects a shrink of new rows before paint; Virtuoso then
 * measures those rows in a frame it requests from its own resize delivery, and
 * compensates for the same shrink again. The controller orders its frame after
 * that one by re-requesting it from its own delivery, but that holds only while
 * observers are delivered in the order they were created. WebKit delivers them
 * in the order they first observed something, and the controller observes the
 * scroller before the list mounts: its frame ran first, and the second
 * compensation was on screen for a frame (246 px, flake 10971).
 *
 * An element newly observed inside a frame is delivered after that frame's
 * callbacks and before its paint in both engines, whatever else ran.
 */
export class FrameSettle {
  private readonly observer: ResizeObserver;

  constructor(settle: () => void) {
    this.observer = new ResizeObserver(() => {
      this.observer.disconnect();
      settle();
    });
  }

  /** Call inside an animation frame, with an element that has a box. */
  request(element: Element): void {
    this.observer.disconnect();
    this.observer.observe(element);
  }

  dispose(): void {
    this.observer.disconnect();
  }
}
