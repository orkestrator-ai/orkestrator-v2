/**
 * A domain API whose contract module (its Effect schemas and adapters) loads
 * on the first call rather than with the shell (plan item 2003). For domains
 * first paint never calls: the shell keeps the binding's import, and the
 * schemas arrive with the first request.
 *
 * Every method of a domain API returns a promise, so a method here is the
 * same call made once the contract has loaded. Each loader's result is kept
 * for the life of the page, so after the first call every proxy built over
 * the same loader calls `domainApi` synchronously, as an eager binding does:
 * a call issues its request in the same tick, and `domainApi` picks the
 * adapter for the connection generation current at call time. A failure to
 * load the chunk rejects the call and is retried by the next one; a node
 * with no adapter in range rejects the call.
 */
import type { DomainClientDef } from "@orkestrator/protocol/contract/client";
import type { BackendClient } from "@/lib/backend/client";
import { domainApi } from "./domain-api";

type DomainMethod = (...args: unknown[]) => Promise<unknown>;
export type LazyDomainMethods<Api> = {
  [
    Key in keyof Api as Api[Key] extends (...args: never[]) => Promise<unknown> ? Key : never
  ]: Api[Key];
};
/** Any domain: `DomainClientDef`'s own default for its first parameter. */
type AnyDomain = DomainClientDef["domain"];
type AnyClientDef = DomainClientDef<AnyDomain, object>;
type Loader = () => Promise<AnyClientDef>;

const loaded = new WeakMap<Loader, AnyClientDef>();
const loading = new WeakMap<Loader, Promise<AnyClientDef>>();

function loadOnce(load: Loader): Promise<AnyClientDef> {
  let pending = loading.get(load);
  if (!pending) {
    pending = Promise.resolve()
      .then(load)
      .then(
        (def) => {
          loading.delete(load);
          loaded.set(load, def);
          return def;
        },
        (error: unknown) => {
          loading.delete(load);
          throw error;
        },
      );
    loading.set(load, pending);
  }
  return pending;
}

function call(client: BackendClient, def: AnyClientDef, name: string, args: unknown[]) {
  try {
    const method = (domainApi(client, def) as Record<string, unknown>)[name];
    if (typeof method !== "function") throw new TypeError(`No domain command ${name}`);
    return (method as DomainMethod)(...args);
  } catch (error) {
    return Promise.reject(error);
  }
}

export function lazyDomainApi<Api extends object>(
  client: BackendClient,
  load: () => Promise<DomainClientDef<AnyDomain, Api>>,
): LazyDomainMethods<Api> {
  const loader = load as unknown as Loader;
  const methods = new Map<string, DomainMethod>();
  return new Proxy({} as LazyDomainMethods<Api>, {
    get(_target, name) {
      // Not a thenable: an API returned from an async function stays an API.
      if (typeof name !== "string" || name === "then") return undefined;
      let method = methods.get(name);
      if (!method) {
        method = (...args) => {
          const def = loaded.get(loader);
          return def
            ? call(client, def, name, args)
            : loadOnce(loader).then((ready) => call(client, ready, name, args));
        };
        methods.set(name, method);
      }
      return method;
    },
  });
}
