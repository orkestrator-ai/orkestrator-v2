import {
  BACKEND_PROFILE_CHANGED_EVENT,
  parseBackendProfile,
} from "@orkestrator/protocol/backend-profile";
import { NATIVE_EVENT_STREAM_CONNECTED_EVENT } from "@orkestrator/protocol/gateway-event-stream";
import { publishConnections } from "@/lib/publish-connections";
import { listBrowserConnections, saveConnectionProfile } from "./connection";

type Gateway = Pick<NonNullable<Window["orkestrator"]>, "invoke" | "listen">;

/**
 * Keeps the saved server at `address` labelled with the name its machine
 * publishes. The event is only a hint: every new event stream reads the
 * profile again, so a rename missed while disconnected still arrives. A
 * backend without profiles keeps its hostname. Returns a stop function.
 */
export function followConnectionProfile(gateway: Gateway, address: string): () => void {
  let stopped = false;
  let revision = 0;

  const apply = (value: unknown) => {
    if (stopped) return;
    try {
      const profile = parseBackendProfile(value);
      // A read that was overtaken by a newer event must not undo it.
      if (profile.revision < revision) return;
      revision = profile.revision;
      if (saveConnectionProfile(address, profile)) publishConnections(listBrowserConnections());
    } catch {
      // A malformed profile, or one that cannot be saved, changes nothing.
    }
  };
  const read = () => {
    void gateway.invoke<unknown>("get_backend_profile").then(apply, () => undefined);
  };

  const unlisten = [
    gateway.listen<unknown>(BACKEND_PROFILE_CHANGED_EVENT, apply),
    gateway.listen(NATIVE_EVENT_STREAM_CONNECTED_EVENT, read),
  ];
  read();
  return () => {
    stopped = true;
    for (const stop of unlisten) stop();
  };
}
