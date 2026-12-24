import {
  DEFAULT_PIPELINE_TEST_ORDER,
  PIPELINE_TEST_ORDER_DESCRIPTIONS,
  PIPELINE_TEST_ORDER_LABELS,
  PIPELINE_TEST_ORDERS,
  type PipelineTestOrder,
} from "@orkestrator/protocol/pipeline-test-order";
import { SettingChoices, type SettingChoice } from "./ReviewTestCoverageSetting";

const ORDER_CHOICES: SettingChoice<PipelineTestOrder>[] = PIPELINE_TEST_ORDERS.map((id) => ({
  id,
  label: `${PIPELINE_TEST_ORDER_LABELS[id]}${id === DEFAULT_PIPELINE_TEST_ORDER ? " (default)" : ""}`,
  description: PIPELINE_TEST_ORDER_DESCRIPTIONS[id],
}));

/** When this project's build pipelines and Multi Reviews run their tests. */
export function PipelineTestOrderSetting({
  value,
  onChange,
  disabled,
}: {
  value: PipelineTestOrder;
  onChange: (value: PipelineTestOrder) => void;
  disabled?: boolean;
}) {
  return (
    <SettingChoices
      name="project-pipeline-test-order"
      heading="Build pipeline and Multi Review tests"
      description="When build pipelines and Multi Reviews of this project run tests. One already started keeps the order it began with."
      choices={ORDER_CHOICES}
      value={value}
      onChange={onChange}
      disabled={disabled}
    />
  );
}
