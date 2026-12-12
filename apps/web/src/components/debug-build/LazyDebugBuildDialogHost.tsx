import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { useDebugBuildStore } from "@/stores/debugBuildStore";

const DebugBuildDialogHost = lazyWithPreload(
  async () => (await import("./DebugBuildDialog")).DebugBuildDialogHost,
);

export function LazyDebugBuildDialogHost() {
  const open = useDebugBuildStore((state) => state.open);
  return (
    <LazyDialogSlot
      open={open}
      label="Loading debug build…"
      isLoading={DebugBuildDialogHost.isLoading}
      onCancel={() => useDebugBuildStore.getState().close()}
    >
      <DebugBuildDialogHost />
    </LazyDialogSlot>
  );
}
