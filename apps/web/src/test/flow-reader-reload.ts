import { act } from "react";
import { useFlowReaderStore } from "@/stores/flowReaderStore";

/**
 * What a window reload does to the flow reader store: the in-memory state is
 * gone and the store hydrates again from session storage. Unmount the views
 * first, as a reload would.
 */
export async function reloadFlowReaderStore(): Promise<void> {
  const name = useFlowReaderStore.persist.getOptions().name!;
  const saved = window.sessionStorage.getItem(name);
  await act(async () => {
    useFlowReaderStore.setState({ entries: {} });
    if (saved === null) window.sessionStorage.removeItem(name);
    else window.sessionStorage.setItem(name, saved);
    await useFlowReaderStore.persist.rehydrate();
  });
}
