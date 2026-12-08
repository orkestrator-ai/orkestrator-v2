/**
 * ui-performance 3002 (IN-6d): the model picker's rows re-render only when
 * their own model or favourite state changes. Rows are counted through a
 * wrapper that uses the real row's comparison.
 */
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { memo, useState, type ComponentProps } from "react";
import type { AgentModel, AgentModelRef } from "@orkestrator/protocol/native-agent";
import * as realRows from "./AgentModelPickerRows";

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
