import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { connectionDisplayName, type ConnectionList } from "@orkestrator/protocol/connections";
import { CONNECTIONS_CHANGED_EVENT } from "@/lib/publish-connections";
import { listBrowserConnections, saveConnection } from "./connection";
import { followConnectionProfile } from "./connection-profile";

const ADDRESS = "https://desk.example";
const published: string[] = [];
const onPublished = (event: Event) => {
  const list = (event as CustomEvent<ConnectionList>).detail;
  published.push(connectionDisplayName(list.connections[0]!));
};

function profile(revision: number, displayName: string) {
  return { revision, displayName, colorToken: "teal", updatedAt: "" };
}

function fakeGateway(read: () => Promise<unknown>) {
  const listeners = new Map<string, (payload: never) => void>();
  const invoke = mock(read);
  return {
    invoke,
    listeners,
    emit: (event: string, payload?: unknown) => listeners.get(event)?.(payload as never),
    gateway: {
      invoke,
      listen: (event: string, callback: (payload: never) => void) => {
        listeners.set(event, callback);
        return () => void listeners.delete(event);
      },
    } as unknown as Parameters<typeof followConnectionProfile>[0],
  };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const savedName = () => connectionDisplayName(listBrowserConnections().connections[0]!);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  published.length = 0;
  saveConnection({ address: ADDRESS, token: "gateway-token-123456" });
  window.addEventListener(CONNECTIONS_CHANGED_EVENT, onPublished);
});

afterEach(() => window.removeEventListener(CONNECTIONS_CHANGED_EVENT, onPublished));

test("publishes the machine's name on connect and on each rename", async () => {
  const { gateway, emit } = fakeGateway(async () => profile(1, "Desk"));
  const stop = followConnectionProfile(gateway, ADDRESS);
  await settle();
  emit("backend-profile-changed", profile(2, "Studio"));
  emit("backend-profile-changed", profile(2, "Studio"));
  expect(published).toEqual(["Desk", "Studio"]);
  expect(savedName()).toBe("Studio");
  stop();
});

test("reads again on a new event stream, so a missed rename arrives", async () => {
  let current = profile(1, "Desk");
  const { gateway, emit, invoke } = fakeGateway(async () => current);
  const stop = followConnectionProfile(gateway, ADDRESS);
  await settle();
  current = profile(2, "Studio");
  emit("native-event-stream-connected");
  await settle();
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(published).toEqual(["Desk", "Studio"]);
  stop();
});

test("a slow read never undoes a newer rename", async () => {
  let answer!: (value: unknown) => void;
  const { gateway, emit } = fakeGateway(() => new Promise((resolve) => (answer = resolve)));
  const stop = followConnectionProfile(gateway, ADDRESS);
  emit("backend-profile-changed", profile(2, "Studio"));
  answer(profile(1, "Desk"));
  await settle();
  expect(published).toEqual(["Studio"]);
  stop();
});

test("keeps the hostname for a backend without profiles or with a malformed one", async () => {
  const { gateway, emit } = fakeGateway(async () => {
    throw new Error("Unknown command");
  });
  const stop = followConnectionProfile(gateway, ADDRESS);
  await settle();
  emit("backend-profile-changed", { revision: 1, displayName: 7, colorToken: "teal" });
  expect(published).toEqual([]);
  expect(savedName()).toBe("desk.example");
  stop();
});

test("stopping removes the listeners and ignores a late read", async () => {
  let answer!: (value: unknown) => void;
  const { gateway, listeners } = fakeGateway(() => new Promise((resolve) => (answer = resolve)));
  followConnectionProfile(gateway, ADDRESS)();
  answer(profile(1, "Desk"));
  await settle();
  expect(listeners.size).toBe(0);
  expect(published).toEqual([]);
});
