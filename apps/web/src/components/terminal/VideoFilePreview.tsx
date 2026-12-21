import { useEffect, useRef, useState } from "react";
import { VideoOff, Film, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { backendForScope } from "@/lib/backend/scope-backend";
import { mediaStreamFailure } from "@/lib/chat/media-presentation";
import { useNodeScope } from "@/lib/node-scope/providers";
import { videoPlaybackUrl } from "@/lib/video-stream";

interface VideoProps {
  environmentId?: string;
  containerId?: string;
  filePath: string;
  isActive: boolean;
}

function failureMessage(error: unknown) {
  switch (mediaStreamFailure(error)) {
    case "outside-workspace":
    case "denied":
      return "This workspace does not allow access to the video.";
    case "too-large":
      return "The video exceeds the node’s streaming limit.";
    case "unsupported":
      return "The file is not a supported video.";
    default:
      return "Check that the file is available and both nodes are connected and up to date.";
  }
}

export function VideoFilePreview({ environmentId, containerId, filePath, isActive }: VideoProps) {
  const scope = useNodeScope();
  const player = useRef<HTMLVideoElement>(null);
  const position = useRef(0);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string>();
  const [ready, setReady] = useState(false);
  // A source is assigned but its metadata has not loaded. Some browsers defer
  // even a metadata preload until a user gesture, so offer one.
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!isActive) return;
    const video = player.current!;
    const node = backendForScope(scope);
    let disposed = false;
    let generation = 0;
    let streamId: string | undefined;
    let retried = false;
    let resume = false;

    function release(id: string) {
      void node.closeTranscriptMediaStream({ streamId: id }).catch(() => undefined);
    }

    function reset() {
      video.onloadedmetadata = video.onerror = video.ontimeupdate = null;
      if (video.hasAttribute("src")) {
        video.pause();
        video.removeAttribute("src");
        video.load();
      }
      if (streamId) release(streamId);
      streamId = undefined;
    }

    function fail(message: string) {
      reset();
      setReady(false);
      setPending(false);
      setError(message);
    }

    async function open() {
      const current = ++generation;
      reset();
      setReady(false);
      setPending(false);
      setError(undefined);
      if (!environmentId) return fail("Open this file from its workspace.");
      try {
        const stream = await node.openTranscriptMediaStream({
          environmentId,
          path: filePath,
          ...(containerId ? { containerId } : {}),
        });
        if (disposed || generation !== current) return release(stream.streamId);
        streamId = stream.streamId;
        if (!stream.mimeType.startsWith("video/"))
          return fail("The file is not a supported video.");
        const src = await videoPlaybackUrl(scope, stream.url);
        if (disposed || generation !== current) return;
        video.ontimeupdate = () => {
          if (!video.error && video.readyState >= 1) position.current = video.currentTime;
        };
        video.onloadedmetadata = () => {
          if (position.current > 0 && position.current < video.duration)
            video.currentTime = position.current;
          setPending(false);
          setReady(true);
          if (resume) void video.play().catch(() => undefined);
        };
        video.onerror = () => {
          if (video.error?.code === 3) return fail("This device could not decode the video.");
          // Expiry and a disconnected route can both look like an unsupported
          // source to the browser. Re-mint once, never retry in a loop.
          if (!retried) {
            retried = true;
            resume = !video.paused;
            void open();
          } else fail("The stream is unavailable or this device does not support the video codec.");
        };
        video.src = src;
        setPending(true);
      } catch (reason) {
        if (!disposed && generation === current) fail(failureMessage(reason));
      }
    }
    void open();
    let live = scope.client.connection.get() === "live";
    const unsubscribe = scope.client.connection.subscribe((state) => {
      if (!live && state === "live") {
        resume = !video.paused;
        retried = false;
        void open();
      }
      live = state === "live";
    });
    return () => {
      disposed = true;
      unsubscribe();
      reset();
    };
  }, [scope, environmentId, containerId, filePath, isActive, attempt]);

  return (
    <div hidden={!isActive} className="absolute inset-0 bg-background">
      <video
        ref={player}
        controls
        playsInline
        preload="metadata"
        aria-label={filePath}
        className="h-full w-full bg-black object-contain"
        hidden={!ready}
      />
      {error ? (
        <div
          role="alert"
          className="flex h-full flex-col items-center justify-center gap-3 p-5 text-center"
        >
          <VideoOff className="size-7 text-muted-foreground" />
          <p className="text-sm font-medium">Couldn’t play video</p>
          <p className="max-w-sm text-xs text-muted-foreground">{error}</p>
          <Button variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>
            Retry
          </Button>
        </div>
      ) : (
        !ready && (
          <div
            role="status"
            aria-label="Loading video"
            className="relative grid h-full place-items-center overflow-hidden bg-black"
          >
            <Skeleton className="grid aspect-video max-h-full w-full place-items-center rounded-none bg-white/10">
              <Film className="size-8 text-muted-foreground" />
            </Skeleton>
            <Skeleton className="absolute inset-x-4 bottom-4 h-1 bg-white/20" />
            {pending && (
              <Button
                variant="secondary"
                size="sm"
                className="absolute"
                // A gesture starts the fetch where the browser deferred it, and
                // the native player's own controls take over from here.
                onClick={() => {
                  setPending(false);
                  setReady(true);
                  void player.current?.play().catch(() => undefined);
                }}
              >
                <Play />
                Play
              </Button>
            )}
          </div>
        )
      )}
    </div>
  );
}
