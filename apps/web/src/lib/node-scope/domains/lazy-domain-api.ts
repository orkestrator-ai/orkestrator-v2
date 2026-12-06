/**
 * A domain API whose contract module (its Effect schemas and adapters) loads
 * on the first call rather than with the shell (plan item 2003). For domains
 * first paint never calls: the shell keeps the binding's import, and the
 * schemas arrive with the first request.
 *
 * Every method of a domain API returns a promise, so a method here is the
 * same call made after `load()` settles: `domainApi` picks the adapter for
 * the connection generation current at that moment, as an eager binding
 * would at call time. A failure to load the chunk, or a node with no adapter
 * in range, rejects the call.
 */
import type { DomainClientDef } from "@orkestrator/protocol/contract/client";
import type { BackendClient } from "@/lib/backend/client";
import { domainApi } from "./domain-api";

type DomainMethod = (...args: unknown[]) => Promise<unknown>;
/** Any domain: `DomainClientDef`'s own default for its first parameter. */
type AnyDomain = DomainClientDef["domain"];

export function lazyDomainApi<Api extends object>(
  client: BackendClient,
  load: () => Promise<DomainClientDef<AnyDomain, Api>>,
): Api {
  const methods = new Map<string, DomainMethod>();
  return new Proxy({} as Api, {
    get(_target, name) {
      // Not a thenable: an API returned from an async function stays an API.
      if (typeof name !== "string" || name === "then") return undefined;
      let method = methods.get(name);
      if (!method) {
        method = async (...args) => {
          const api = domainApi(client, await load()) as unknown as Record<string, DomainMethod>;
          const call = api[name];
          if (typeof call !== "function") throw new TypeError(`No domain command ${name}`);
          return call(...args);
        };
        methods.set(name, method);
      }
      return method;
    },
  });
}
