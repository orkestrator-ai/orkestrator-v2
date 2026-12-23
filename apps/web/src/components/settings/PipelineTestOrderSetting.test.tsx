import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { resolvePipelineTestOrder } from "@orkestrator/protocol/pipeline-test-order";
import { PipelineTestOrderSetting } from "./PipelineTestOrderSetting";

afterEach(cleanup);

describe("PipelineTestOrderSetting", () => {
  test("a project that never chose shows the new order as the one in use", () => {
    render(<PipelineTestOrderSetting value={resolvePipelineTestOrder({})} onChange={() => {}} />);
    const chosen = screen.getByRole("radio", { checked: true });
    expect(chosen.closest("label")!.textContent).toContain("after the fixes (default)");
  });

  test("explains each order beside its choice", () => {
    render(<PipelineTestOrderSetting value="after-fixes" onChange={() => {}} />);
    const text = document.body.textContent ?? "";
    expect(text).toContain("Build, Review, Fix, Test, Verify, PR.");
    expect(text).toContain("Multi Review runs Review, Fix, Test, PR.");
    expect(text).toContain("before each review in build pipelines and Multi Review");
    expect(text).toContain("One already started keeps the order it began with.");
  });

  test("lets the user choose the full validation order", () => {
    const onChange = mock(() => {});
    render(<PipelineTestOrderSetting value="after-fixes" onChange={onChange} />);
    fireEvent.click(screen.getByRole("radio", { name: /Full validation before every review/ }));
    expect(onChange).toHaveBeenCalledWith("before-review");
  });
});
