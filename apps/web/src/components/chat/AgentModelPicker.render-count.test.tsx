/**
 * ui-performance 3002 (IN-6d): the model picker's rows re-render only when
 * their own model or favourite state changes. Rows are counted through a
 * wrapper that uses the real row's comparison.
 */
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { memo, useState, type ComponentProps } from "react";
import type { AgentModel, AgentModelRef } from "@orkestrator/protocol/native-agent";
import * as realSortable from "@dnd-kit/sortable";
import * as realRows from "./AgentModelPickerRows";

const realSortableSnapshot = { ...realSortable };
const useRealSortable = realSortable.useSortable;
const sortableRenders = new Map<string, number>();
mock.module("@dnd-kit/sortable", () => ({
  ...realSortableSnapshot,
  useSortable: (args: Parameters<typeof useRealSortable>[0]) => {
    const id = String(args.id);
    sortableRenders.set(id, (sortableRenders.get(id) ?? 0) + 1);
    return useRealSortable(args);
  },
}));

const realRowsSnapshot = { ...realRows };
const RealModelRow = realRows.ModelRow;
const renders = new Map<string, number>();

mock.module("./AgentModelPickerRows", () => ({
  ...realRowsSnapshot,
  ModelRow: memo(
    function CountedModelRow(props: ComponentProps<typeof RealModelRow>) {
      renders.set(props.model.id, (renders.get(props.model.id) ?? 0) + 1);
      return <RealModelRow {...props} />;
    },
    (RealModelRow as unknown as { compare: (a: object, b: object) => boolean }).compare,
  ),
}));

afterAll(() => {
  mock.module("./AgentModelPickerRows", () => realRowsSnapshot);
  mock.module("@dnd-kit/sortable", () => realSortableSnapshot);
});

const { AgentModelPicker } = await import("./AgentModelPicker");

const models: AgentModel[] = Array.from({ length: 6 }, (_, index) => ({
  platform: "codex" as const,
  id: `model-${index + 1}`,
  label: `Model ${index + 1}`,
  description: `Model ${index + 1} description`,
}));

afterEach(() => {
  cleanup();
  renders.clear();
  sortableRenders.clear();
});

function Picker() {
  const [favorites, setFavorites] = useState<AgentModelRef[]>([]);
  return (
    <AgentModelPicker
      models={models}
      selectedModelId="model-1"
      selectedModelLabel="Model 1"
      selectedPlatform="codex"
      onModelChange={() => {}}
      reasoningOptions={[]}
      favorites={favorites}
      // A fresh handler on every render, as most callers pass.
      onToggleFavorite={(model) =>
        setFavorites((current) =>
          current.some((favorite) => favorite.modelId === model.id)
            ? current.filter((favorite) => favorite.modelId !== model.id)
            : [...current, { platform: model.platform, modelId: model.id }],
        )
      }
    />
  );
}

function openPicker() {
  fireEvent.pointerDown(screen.getByTitle("Choose model"));
}

test("starring one model re-renders only its row", () => {
  render(<Picker />);
  openPicker();
  expect(screen.getByText("Model 6")).toBeTruthy();
  renders.clear();

  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "Add Model 3 to favorites" }));
  });

  expect(Object.fromEntries(renders)).toEqual({ "model-3": 1 });
  expect(screen.getByRole("button", { name: "Remove Model 3 from favorites" })).toBeTruthy();
});

test("narrowing the search re-renders none of the rows that stay", () => {
  render(<Picker />);
  openPicker();
  expect(screen.getByText("Model 6")).toBeTruthy();
  renders.clear();

  act(() => {
    fireEvent.change(screen.getByPlaceholderText("Search models..."), {
      target: { value: "Model 1" },
    });
  });

  expect(screen.queryByText("Model 6") === null).toBe(true);
  expect(renders.size).toBe(0);
});

test("refreshing one favorite only renders its sortable wrapper", () => {
  const favorites = models.slice(0, 3).map(({ platform, id }) => ({ platform, modelId: id }));
  const picker = (catalog: AgentModel[], order = favorites) => (
    <AgentModelPicker
      models={catalog}
      selectedModelId="model-1"
      selectedModelLabel="Model 1"
      selectedPlatform="codex"
      onModelChange={() => {}}
      reasoningOptions={[]}
      favorites={order.map((favorite) => ({ ...favorite }))}
      onReorderFavorites={() => {}}
    />
  );
  const view = render(picker(models));
  openPicker();
  expect([...sortableRenders.keys()]).toEqual(["codex:model-1", "codex:model-2", "codex:model-3"]);
  sortableRenders.clear();

  const refreshed = models.map((model) =>
    model.id === "model-2" ? { ...model, label: "Updated Model 2" } : { ...model },
  );
  view.rerender(picker(refreshed));

  expect(screen.getByText("Updated Model 2")).toBeTruthy();
  expect(Object.fromEntries(sortableRenders)).toEqual({ "codex:model-2": 1 });

  view.rerender(picker(refreshed, favorites.toReversed()));
  expect(
    screen
      .getAllByRole("menuitemradio")
      .slice(0, 3)
      .map((row) => row.textContent),
  ).toEqual(["Model 3Codex", "Updated Model 2Codex", "Model 1Codex"]);
});
