import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { invoke } from "@/lib/native/backend";
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";
import { VideoFilePreview } from "./VideoFilePreview";

const capability = "x".repeat(43);
const hostedUrl = "https://media.example.org/m/" + capability;
const invokeMock = invoke as unknown as ReturnType<typeof mock>;

afterEach(() => {
  cleanup();
  cleanupNodeScopes();
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

/** A fake node that hands out numbered streams and records which it closed. */
function streamingNode(
  next: (count: number) => unknown = (count) => ({
    mimeType: "video/webm",
    streamId: String(count),
    url: hostedUrl,
  }),
) {
  const closed: string[] = [];
  let opened = 0;
  const client = new FakeNodeClient()
    .respond("transcript_media_open_stream", () => next(++opened))
    .respond("transcript_media_close_stream", (args: Readonly<Record<string, unknown>>) => {
      closed.push(String(args.streamId));
      return null;
    });
  return { client, closed, opened: () => opened };
}

/** happy-dom has no media pipeline: give the element the state a browser would. */
function emulateMedia(player: HTMLVideoElement) {
  const state = { currentTime: 0, paused: true, error: null as { code: number } | null };
  const play = mock(async () => {
    state.paused = false;
  });
  Object.defineProperties(player, {
    duration: { configurable: true, get: () => 60 },
    readyState: { configurable: true, get: () => 1 },
    paused: { configurable: true, get: () => state.paused },
    error: { configurable: true, get: () => state.error },
    currentTime: {
      configurable: true,
      get: () => state.currentTime,
      set: (value: number) => {
        state.currentTime = value;
      },
    },
    play: { configurable: true, value: play },
    pause: { configurable: true, value: () => (state.paused = true) },
    load: { configurable: true, value: () => undefined },
  });
  return { state, play };
}

const props = { environmentId: "env", filePath: "clip.webm" };

test("a pending source offers Play, which reveals the player and starts the fetch", async () => {
  const node = streamingNode();
  renderInNodeScope(<VideoFilePreview {...props} isActive />, { client: node.client });
  const player = screen.getByLabelText("clip.webm") as HTMLVideoElement;
  const media = emulateMedia(player);
  // The browser deferred its metadata preload: nothing arrives on its own.
  const play = await screen.findByRole("button", { name: "Play" });
  expect(player.getAttribute("src")).toBe(hostedUrl);
  expect(player.hidden).toBe(true);
  expect(screen.getByRole("status", { name: "Loading video" })).toBeTruthy();
  fireEvent.click(play);
  expect(media.play).toHaveBeenCalledTimes(1);
  expect(player.hidden).toBe(false);
  expect(player.controls).toBe(true);
  expect(screen.queryByRole("status", { name: "Loading video" }) === null).toBe(true);
});

test("deactivation releases the stream and reactivation resumes at the saved position", async () => {
  const node = streamingNode();
  const view = renderInNodeScope(<VideoFilePreview {...props} isActive />, {
    client: node.client,
  });
  const player = screen.getByLabelText("clip.webm") as HTMLVideoElement;
  const media = emulateMedia(player);
  await waitFor(() => expect(player.getAttribute("src")).toBe(hostedUrl));
  fireEvent.loadedMetadata(player);
  expect(player.hidden).toBe(false);
  media.state.currentTime = 42;
  fireEvent.timeUpdate(player);

  view.rerender(<VideoFilePreview {...props} isActive={false} />);
  await waitFor(() => expect(node.closed).toEqual(["1"]));
  expect(player.hasAttribute("src")).toBe(false);

  media.state.currentTime = 0;
  view.rerender(<VideoFilePreview {...props} isActive />);
  await waitFor(() => expect(node.opened()).toBe(2));
  await waitFor(() => expect(player.getAttribute("src")).toBe(hostedUrl));
  fireEvent.loadedMetadata(player);
  expect(media.state.currentTime).toBe(42);
  view.unmount();
  await waitFor(() => expect(node.closed).toEqual(["1", "2"]));
});

test("a returning connection reopens the stream and keeps playing", async () => {
  const node = streamingNode();
  renderInNodeScope(<VideoFilePreview {...props} isActive />, { client: node.client });
  const player = screen.getByLabelText("clip.webm") as HTMLVideoElement;
  const media = emulateMedia(player);
  await waitFor(() => expect(player.getAttribute("src")).toBe(hostedUrl));
  fireEvent.loadedMetadata(player);
  media.state.paused = false;

  act(() => node.client.connection.set("lapsed"));
  expect(node.opened()).toBe(1);
  act(() => node.client.connection.set("live"));
  await waitFor(() => expect(node.opened()).toBe(2));
  expect(node.closed).toEqual(["1"]);
  await waitFor(() => expect(player.getAttribute("src")).toBe(hostedUrl));
  media.play.mockClear();
  fireEvent.loadedMetadata(player);
  expect(media.play).toHaveBeenCalledTimes(1);
});

test("a reconnect during a pending open releases the late stream and keeps the new one", async () => {
  const first = deferred<unknown>();
  const node = streamingNode((count) =>
    count === 1
      ? first.promise
      : { mimeType: "video/webm", streamId: String(count), url: hostedUrl },
  );
  const view = renderInNodeScope(<VideoFilePreview {...props} isActive />, {
    client: node.client,
  });
  const player = screen.getByLabelText("clip.webm") as HTMLVideoElement;
  emulateMedia(player);
  await waitFor(() => expect(node.opened()).toBe(1));
  act(() => node.client.connection.set("lapsed"));
  act(() => node.client.connection.set("live"));
  await waitFor(() => expect(player.getAttribute("src")).toBe(hostedUrl));
  expect(node.opened()).toBe(2);

  first.resolve({ mimeType: "video/webm", streamId: "1", url: hostedUrl });
  await waitFor(() => expect(node.closed).toEqual(["1"]));
  view.unmount();
  await waitFor(() => expect(node.closed).toEqual(["1", "2"]));
});

test("a stream that completes after unmount is closed", async () => {
  const late = deferred<unknown>();
  const node = streamingNode(() => late.promise);
  const view = renderInNodeScope(<VideoFilePreview {...props} isActive />, {
    client: node.client,
  });
  await waitFor(() => expect(node.opened()).toBe(1));
  view.unmount();
  late.resolve({ mimeType: "video/webm", streamId: "late", url: hostedUrl });
  await waitFor(() => expect(node.closed).toEqual(["late"]));
});

test("a reconnect during leaf alias creation releases the stream it was relaying", async () => {
  const alias = deferred<string>();
  let aliases = 0;
  invokeMock.mockImplementation(async (command: string) => {
    if (command !== "open_node_media_relay") return undefined;
    return ++aliases === 1 ? alias.promise : "b".repeat(43);
  });
  const node = streamingNode((count) => ({
    mimeType: "video/webm",
    streamId: String(count),
    url: "http://127.0.0.1:9999/m/" + capability,
  }));
  renderInNodeScope(<VideoFilePreview {...props} isActive />, {
    client: node.client,
    role: "leaf",
  });
  const player = screen.getByLabelText("clip.webm") as HTMLVideoElement;
  emulateMedia(player);
  await waitFor(() => expect(aliases).toBe(1));
  act(() => node.client.connection.set("lapsed"));
  act(() => node.client.connection.set("live"));
  await waitFor(() => expect(player.getAttribute("src")).toContain("b".repeat(43)));
  expect(node.closed).toEqual(["1"]);
  alias.resolve("a".repeat(43));
  await act(async () => {
    await alias.promise;
  });
  // The stale alias never reaches the player, and stream 2 stays open.
  expect(player.getAttribute("src")).toContain("b".repeat(43));
  expect(node.closed).toEqual(["1"]);
});

test("a decode error fails at once without re-minting the stream", async () => {
  const node = streamingNode();
  renderInNodeScope(<VideoFilePreview {...props} isActive />, { client: node.client });
  const player = screen.getByLabelText("clip.webm") as HTMLVideoElement;
  const media = emulateMedia(player);
  await waitFor(() => expect(player.getAttribute("src")).toBe(hostedUrl));
  media.state.error = { code: 3 };
  fireEvent.error(player);
  expect(await screen.findByText("This device could not decode the video.")).toBeTruthy();
  await waitFor(() => expect(node.closed).toEqual(["1"]));
  expect(node.opened()).toBe(1);
});

test("a stream whose sniffed type is not video is refused and closed", async () => {
  const node = streamingNode((count) => ({
    mimeType: "text/html",
    streamId: String(count),
    url: hostedUrl,
  }));
  renderInNodeScope(<VideoFilePreview {...props} isActive />, { client: node.client });
  expect(await screen.findByText("The file is not a supported video.")).toBeTruthy();
  await waitFor(() => expect(node.closed).toEqual(["1"]));
  const player = screen.getByLabelText("clip.webm") as HTMLVideoElement;
  expect(player.hasAttribute("src")).toBe(false);
});
