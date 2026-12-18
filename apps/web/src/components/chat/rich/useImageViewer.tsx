import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Scan, ZoomIn, ZoomOut } from "lucide-react";
import { cn } from "@/lib/utils";
import { clamp, panOffset, STEP, wheelGesture, zoomedScale } from "./media-gallery-zoom";

type Zoom = { mode: "fit" } | { mode: "free"; scale: number; x: number; y: number };

function fitScaleFor(
  stage: Pick<HTMLDivElement, "clientWidth" | "clientHeight"> | null,
  width: number,
  height: number,
) {
  return stage && width > 0 && height > 0
    ? Math.min(1, stage.clientWidth / width, stage.clientHeight / height) || 1
    : 1;
}

/** Shared image controls and surface. The host owns the source, errors and keyboard focus. */
export function useImageViewer({
  active,
  src,
  title,
  onError,
  fallback,
  stageClassName,
  imageKey,
}: {
  active: boolean;
  src: string | null | undefined;
  title: string;
  onError: () => void;
  fallback?: ReactNode;
  stageClassName?: string;
  imageKey?: number;
}) {
  const [zoom, setZoom] = useState<Zoom>({ mode: "fit" });
  const [natural, setNatural] = useState<{ width: number; height: number; fit: number } | null>(
    null,
  );
  const stageRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const reset = () => {
    setZoom({ mode: "fit" });
    setNatural(null);
    drag.current = null;
  };

  // A pane may resize or first become visible after its image loads. Keep
  // toolbar steps and the percentage relative to the current fitted image.
  useEffect(() => {
    const stage = stageRef.current;
    if (!active || !stage || typeof ResizeObserver === "undefined") return;
    const resize = () => {
      const { clientWidth, clientHeight } = stage;
      if (!clientWidth || !clientHeight) return;
      setNatural((current) => {
        if (!current) return null;
        const fit = fitScaleFor({ clientWidth, clientHeight }, current.width, current.height);
        return current.fit === fit ? current : { ...current, fit };
      });
    };
    const observer = new ResizeObserver(resize);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [active]);
  const fitScale = natural?.fit ?? 1;

  const currentScale = zoom.mode === "fit" ? fitScale : zoom.scale;
  const setScale = (scale: number) => {
    const stage = stageRef.current;
    if (!natural || !stage) return;
    const next = clamp(scale, fitScale);
    setZoom({
      mode: "free",
      scale: next,
      x: (stage.clientWidth - natural.width * next) / 2,
      y: (stage.clientHeight - natural.height * next) / 2,
    });
  };

  useEffect(() => {
    const stage = stageRef.current;
    if (!active || !stage || !natural || !natural.width || !natural.height) return;

    const move = (clientX: number, clientY: number, factor: number, dx = 0, dy = 0) => {
      const { left, top, width, height } = stage.getBoundingClientRect();
      const anchorX = clientX - left;
      const anchorY = clientY - top;
      // Fit follows the current window, which may have resized since load.
      const fit = Math.min(1, width / natural.width, height / natural.height);
      if (fit <= 0) return;
      setZoom((previous) => {
        const start =
          previous.mode === "free"
            ? previous
            : {
                scale: fit,
                x: (width - natural.width * fit) / 2,
                y: (height - natural.height * fit) / 2,
              };
        const scale = zoomedScale(start.scale, factor, fit);
        const ratio = scale / start.scale;
        // Keep the same image point under the cursor, even at the zoom limits.
        const x = anchorX + (start.x - anchorX) * ratio - dx;
        const y = anchorY + (start.y - anchorY) * ratio - dy;
        return {
          mode: "free",
          scale,
          x: panOffset(x, natural.width * scale, width),
          y: panOffset(y, natural.height * scale, height),
        };
      });
    };

    // Chromium delivers trackpad pinch as Ctrl+wheel. React's passive wheel
    // listener cannot prevent page zoom or scrolling the transcript underneath.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const gesture = wheelGesture(event, { width: stage.clientWidth, height: stage.clientHeight });
      if (gesture?.kind === "zoom") move(event.clientX, event.clientY, gesture.factor);
      else if (gesture) move(event.clientX, event.clientY, 1, gesture.dx, gesture.dy);
    };
    // Safari reports cumulative scale from the beginning of each pinch.
    let lastScale = 1;
    const onGestureStart = (event: Event) => {
      event.preventDefault();
      lastScale = 1;
    };
    const onGestureChange = (event: Event) => {
      event.preventDefault();
      const { scale, clientX, clientY } = event as MouseEvent & { scale: number };
      if (!Number.isFinite(scale) || scale <= 0) return;
      move(clientX, clientY, scale / lastScale);
      lastScale = scale;
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    stage.addEventListener("gesturestart", onGestureStart);
    stage.addEventListener("gesturechange", onGestureChange);
    return () => {
      stage.removeEventListener("wheel", onWheel);
      stage.removeEventListener("gesturestart", onGestureStart);
      stage.removeEventListener("gesturechange", onGestureChange);
    };
  }, [active, natural]);

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (!active) return;
    switch (event.key) {
      case "+":
      case "=":
        setScale(currentScale * STEP);
        break;
      case "-":
        setScale(currentScale / STEP);
        break;
      case "0":
        setZoom({ mode: "fit" });
        break;
      case "1":
        setScale(1);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  // Pointer drags apply each movement as a delta, so a wheel or pinch that
  // arrives while the button is held keeps its own change of position.
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (zoom.mode !== "free" || event.button !== 0) return;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    const dx = event.clientX - active.x;
    const dy = event.clientY - active.y;
    active.x = event.clientX;
    active.y = event.clientY;
    if (!dx && !dy) return;
    setZoom((previous) =>
      previous.mode === "free" ? { ...previous, x: previous.x + dx, y: previous.y + dy } : previous,
    );
  };

  const stageImageStyle =
    zoom.mode === "free" && natural
      ? {
          width: natural.width * zoom.scale,
          height: natural.height * zoom.scale,
          transform: `translate(${zoom.x}px, ${zoom.y}px)`,
        }
      : undefined;

  const controls = (
    <>
      <GalleryButton
        label="Zoom out"
        disabled={!natural}
        onClick={() => setScale(currentScale / STEP)}
      >
        <ZoomOut />
      </GalleryButton>
      <GalleryButton
        label="Zoom in"
        disabled={!natural}
        onClick={() => setScale(currentScale * STEP)}
      >
        <ZoomIn />
      </GalleryButton>
      <GalleryButton
        label="Fit to window"
        disabled={!natural}
        pressed={zoom.mode === "fit"}
        onClick={() => setZoom({ mode: "fit" })}
      >
        <Scan />
      </GalleryButton>
      <GalleryButton label="Original size" disabled={!natural} onClick={() => setScale(1)}>
        <span className="text-[11px] font-semibold">1:1</span>
      </GalleryButton>
    </>
  );

  const stage = (
    <div
      ref={stageRef}
      className={cn(
        "relative min-h-0 flex-1 overflow-hidden touch-none",
        stageClassName,
        zoom.mode === "fit"
          ? "flex items-center justify-center"
          : "cursor-grab active:cursor-grabbing",
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
    >
      {src ? (
        <img
          key={imageKey}
          src={src}
          alt={title}
          draggable={false}
          referrerPolicy="no-referrer"
          onLoad={(event) => {
            const width = event.currentTarget.naturalWidth;
            const height = event.currentTarget.naturalHeight;
            const stage = stageRef.current;
            const fit = fitScaleFor(stage, width, height);
            setNatural({ width, height, fit });
          }}
          onError={onError}
          className={cn(
            "select-none",
            zoom.mode === "fit"
              ? "max-h-full max-w-full object-contain"
              : "absolute left-0 top-0 max-w-none",
          )}
          style={stageImageStyle}
        />
      ) : (
        fallback
      )}
    </div>
  );

  return { controls, stage, onKeyDown, reset, natural, currentScale };
}

export function GalleryButton({
  label,
  onClick,
  disabled,
  pressed,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex h-8 min-w-8 items-center justify-center rounded px-1.5 text-muted-foreground outline-none hover:bg-elevated hover:text-foreground focus-hairline disabled:opacity-40 [&_svg]:size-4",
        pressed && "bg-elevated text-foreground",
      )}
    >
      {children}
    </button>
  );
}
