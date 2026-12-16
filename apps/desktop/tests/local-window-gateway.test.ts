import { describe, expect, test } from "bun:test";
import {
  createLocalWindowGateway,
  type LocalWindowGatewayClient,
} from "../electron/local-window-gateway";

/** A client on one origin, suspended or not, refusing its retired origins. */
function client(origin: string, state: { suspended?: boolean; retired?: string[] } = {}) {
  const directPath = (url: URL) =>
    url.pathname === "/__orkestrator/invoke" || url.pathname === "/__orkestrator/events";
  return {
    origin,
    directTransportAuthorization: (value: string) => {
      const url = new URL(value);
      return !state.suspended && url.origin === origin && directPath(url)
        ? `Bearer ${origin}`
        : null;
    },
    directTransportBlocked: (value: string) => {
      const url = new URL(value);
      if (!directPath(url)) return false;
      if (url.origin === origin) return state.suspended === true;
      return (state.retired ?? []).includes(url.origin);
    },
  } satisfies LocalWindowGatewayClient;
}

function harness() {
  const clients: {
    attached: LocalWindowGatewayClient | null;
    current: LocalWindowGatewayClient | null;
  } = { attached: null, current: null };
  const gateway = createLocalWindowGateway({
    attached: () => clients.attached,
    current: () => clients.current,
  });
  return { clients, gateway };
}

const OLD = "http://127.0.0.1:48001";
const NEW = "http://127.0.0.1:48002";

describe("local window gateway", () => {
  test("a Local document is handed the current client's origin, a remote one none", () => {
    const { clients, gateway } = harness();
    expect(gateway.baseUrl("local")).toBeUndefined();
    // A service still reconnecting at load: the document gets its origin anyway.
    clients.current = client(OLD, { suspended: true });
    expect(gateway.baseUrl("local")).toBe(OLD);
    expect(gateway.baseUrl("remote:desk")).toBeUndefined();
  });

  test("only the attached client authorizes; until then a reconnecting client's origin is cancelled", () => {
    const { clients, gateway } = harness();
    const reconnecting = client(OLD, { suspended: true });
    clients.current = reconnecting;
    const invoke = `${OLD}/__orkestrator/invoke`;
    expect(gateway.authorization(invoke)).toBeNull();
    // Held to the client it was handed the origin from, before `backend` is set.
    expect(gateway.blocked(invoke)).toBe(true);

    // Recovered and attached: the same document's requests now go out with the bearer.
    const recovered = client(OLD);
    clients.current = recovered;
    clients.attached = recovered;
    expect(gateway.blocked(invoke)).toBe(false);
    expect(gateway.authorization(invoke)).toBe(`Bearer ${OLD}`);
  });

  test("the attached client's retired origins are cancelled; other paths are never", () => {
    const { clients, gateway } = harness();
    const moved = client(NEW, { retired: [OLD] });
    clients.attached = moved;
    clients.current = moved;
    expect(gateway.blocked(`${OLD}/__orkestrator/invoke`)).toBe(true);
    expect(gateway.blocked(`${OLD}/__orkestrator/events`)).toBe(true);
    expect(gateway.authorization(`${OLD}/__orkestrator/invoke`)).toBeNull();
    expect(gateway.blocked(`${OLD}/__orkestrator/files/a.png`)).toBe(false);
    expect(gateway.blocked(`${NEW}/__orkestrator/invoke`)).toBe(false);
    expect(gateway.authorization(`${NEW}/__orkestrator/invoke`)).toBe(`Bearer ${NEW}`);
    expect(gateway.baseUrl("local")).toBe(NEW);
  });

  test("no client at all hands out nothing and cancels nothing", () => {
    const { gateway } = harness();
    expect(gateway.authorization(`${OLD}/__orkestrator/invoke`)).toBeNull();
    expect(gateway.blocked(`${OLD}/__orkestrator/invoke`)).toBe(false);
  });
});
