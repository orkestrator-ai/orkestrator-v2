import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { GitHubDeliverySnapshot } from "@orkestrator/protocol/contract/domains/docker";
import * as backend from "@/lib/backend";
import { AccountMachineProvider } from "./account-machine";
import { GitHubDeliveryStatus } from "./GitHubDeliveryStatus";

afterEach(() => {
  cleanup();
  mock.restore();
});

function snapshot(
  overrides: Partial<NonNullable<GitHubDeliverySnapshot["operation"]>> = {},
): GitHubDeliverySnapshot {
  return {
    installationId: "owner",
    operation: {
      operationId: "delivery",
      revision: 4,
      state: "partial",
      stage: "waiting",
      actions: ["retry"],
      updated: 1,
      total: 2,
      results: [
        { environmentId: "env-a", state: "updated" },
        { environmentId: "env-b", state: "failed" },
      ],
      ...overrides,
    },
  };
}

function mount(saving = false) {
  const tree = (value: boolean) => (
    <AccountMachineProvider value={{ machine: "other", name: "Selected" }}>
      <GitHubDeliveryStatus saving={value} />
    </AccountMachineProvider>
  );
  const view = render(tree(saving));
  return { ...view, setSaving: (value: boolean) => view.rerender(tree(value)) };
}

test("pages through more than one page of containers on the selected machine", async () => {
  const results = Array.from({ length: 30 }, (_, i) => ({
    environmentId: `env-${i}`,
    state: "updated" as const,
  }));
  const read = spyOn(backend, "getGithubDelivery").mockImplementation(async (offset) =>
    snapshot({
      state: "succeeded",
      stage: "complete",
      actions: [],
      updated: 30,
      total: 30,
      results: results.slice(offset, offset + 25),
    }),
  );
  mount();
  fireEvent.click(await screen.findByText("Container details"));
  expect(screen.getByText("env-24")).toBeTruthy();
  expect(screen.queryByText("Previous containers") === null).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Next containers" }));
  await screen.findByText("env-29");
  expect(read).toHaveBeenCalledWith(25, "other");
  expect(screen.queryByText("env-0") === null).toBe(true);
  expect(screen.queryByRole("button", { name: "Next containers" }) === null).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Previous containers" }));
  await screen.findByText("env-0");
});

test("a retry the owner accepts, refuses or never confirms reports each outcome", async () => {
  spyOn(backend, "getGithubDelivery").mockResolvedValue(snapshot());
  const retry = spyOn(backend, "retryGithubDelivery").mockResolvedValue(true);
  mount();
  const button = await screen.findByRole("button", { name: "Retry outstanding updates" });
  fireEvent.click(button);
  await waitFor(() =>
    expect(retry).toHaveBeenCalledWith(
      { installationId: "owner", operationId: "delivery", revision: 4 },
      "other",
    ),
  );
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
  expect(screen.queryByText(/Retry unconfirmed/) === null).toBe(true);

  retry.mockResolvedValueOnce(false);
  fireEvent.click(button);
  await screen.findByText(/Retry unconfirmed/);

  retry.mockRejectedValueOnce(new Error("reply lost"));
  fireEvent.click(screen.getByRole("button", { name: "Retry outstanding updates" }));
  await waitFor(() => expect(retry).toHaveBeenCalledTimes(3));
  await screen.findByText(/Retry unconfirmed/);
});

test("an unreadable status is shown as stale and recovers on the next read", async () => {
  const read = spyOn(backend, "getGithubDelivery").mockRejectedValueOnce(new Error("offline"));
  read.mockResolvedValue(snapshot());
  const view = mount();
  await screen.findByText(/Container update status unavailable/);
  view.setSaving(true);
  view.setSaving(false);
  await screen.findByText("Settings saved. 1 of 2 containers updated.");
  expect(screen.queryByText(/Container update status unavailable/) === null).toBe(true);
});
