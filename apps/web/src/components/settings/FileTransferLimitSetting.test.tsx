import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { invoke as nativeInvoke } from "@/lib/native/backend";
import { configStore, useConfigStore } from "@/stores/configStore";
import { appCommandStore } from "@/test/app-command-store";
import { FileTransferLimitSetting } from "./FileTransferLimitSetting";

const invoke = nativeInvoke as unknown as ReturnType<typeof mock>;
const initialConfig = appCommandStore(configStore).getState().config;

afterEach(() => {
  cleanup();
  appCommandStore(configStore).getState().setConfig(initialConfig);
  invoke.mockImplementation(() => Promise.resolve());
});

function Setting() {
  const limit = useConfigStore((state) => state.config.global.fileTransferLimitMbps);
  return <FileTransferLimitSetting limit={limit} />;
}

test("a limit is saved when the field is left, and cleared by emptying it", async () => {
  const saved: unknown[] = [];
  invoke.mockImplementation(async (command: string, args: { patch: object }) => {
    if (command !== "patch_global_config") return undefined;
    saved.push(args);
    return { ...initialConfig, global: { ...initialConfig.global, ...args.patch } };
  });
  renderInAppCommandScope(<Setting />);
  const field = () => screen.getByLabelText<HTMLInputElement>("Speed limit for this machine");

  fireEvent.change(field(), { target: { value: "1.5" } });
  fireEvent.blur(field());
  expect(screen.getByRole("alert").textContent).toContain("Enter a whole number from 1 to 100,000");
  expect(saved).toEqual([]);

  fireEvent.change(field(), { target: { value: "200" } });
  fireEvent.blur(field());
  await waitFor(() => expect(saved).toEqual([{ patch: { fileTransferLimitMbps: 200 } }]));
  await waitFor(() => expect(field().value).toBe("200"));

  fireEvent.change(field(), { target: { value: "" } });
  fireEvent.blur(field());
  await waitFor(() =>
    expect(saved.at(-1)).toEqual({ patch: {}, unset: ["fileTransferLimitMbps"] }),
  );
});
