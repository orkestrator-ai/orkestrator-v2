/**
 * Calls `sample` at most once per rendered frame, only while the layout it
 * would read is the one that frame painted. Returns a stop function.
 *
 * `animationClocks` reads the times of the animations that move the layout being
 * sampled, an empty list while none of them runs. A probe that cannot name them
 * leaves it out (see `definePaintedFrames`).
 */
export type EachPaintedFrame = (sample: () => void, animationClocks?: () => number[]) => () => void;

/**
 * Defines `window.__eachPaintedFrame`. Self-contained, so it can be passed to
 * `page.evaluate` or `locator.evaluate` as is; defining it twice is harmless.
 *
 * A sample runs in a task posted from `requestAnimationFrame`, which is after
 * that frame's paint. Being after the paint is not enough: on a busy page the
 * task can be late, and reading geometry then forces a layout no frame
 * rendered. Chromium moves the animation clock forward in such a task, so a
 * running height animation is read ahead of the scroll correction that its
 * next frame makes (flake 1012), and a viewport resize that arrived meanwhile
 * is read before the resize steps and observers of its frame run (flake
 * 10027). Neither is ever on screen. A sample whose animation clock or
 * viewport is no longer its frame's is skipped, so a probe must check that it
 * took some.
 *
 * The document's clock says more than that in WebKit. It moves on for every
 * task that runs once a frame's own work has taken 10 to 20 ms, whether or not
 * any layout followed it, so a busy host lost nearly every sample (flake
 * 10774). A probe that knows which animations move its layout passes their
 * clocks. A late sample then still counts if those clocks stand where its frame
 * left them and neither the page's DOM nor the viewport changed since the frame
 * began. The clocks stand still while a test holds the animations, and while
 * none is running: a slow WebKit page at rest is sampled on that alone.
 */
export function definePaintedFrames(): void {
  const target = window as unknown as { __eachPaintedFrame?: EachPaintedFrame };
  target.__eachPaintedFrame ??= (sample, animationClocks) => {
    const channel = new MessageChannel();
    const viewport = () => `${innerWidth}x${innerHeight}`;
    const rendered = () => `${document.timeline.currentTime} ${viewport()}`;
    const held = () =>
      animationClocks
        ? `${animationClocks()
            .map((time) => time.toFixed(3))
            .join()} ${viewport()}`
        : null;
    let running = true;
    let frame = 0;
    let painted = "";
    let paintedHeld: string | null = null;
    let changed = false;
    const changes = new MutationObserver(() => {
      changed = true;
    });
    if (animationClocks) {
      changes.observe(document, {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      });
    }
    const post = () => {
      painted = rendered();
      paintedHeld = held();
      changed = false;
      channel.port2.postMessage(0);
    };
    channel.port1.onmessage = () => {
      if (!running) return;
      const unmoved = paintedHeld !== null && !changed && held() === paintedHeld;
      if (rendered() === painted || unmoved) sample();
      frame = requestAnimationFrame(post);
    };
    frame = requestAnimationFrame(post);
    return () => {
      running = false;
      cancelAnimationFrame(frame);
      changes.disconnect();
      channel.port1.close();
    };
  };
}
