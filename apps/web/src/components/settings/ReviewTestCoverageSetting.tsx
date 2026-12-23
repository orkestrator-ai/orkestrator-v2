import {
  REVIEW_TEST_COVERAGE_DESCRIPTIONS,
  REVIEW_TEST_COVERAGE_LABELS,
  REVIEW_TEST_COVERAGE_MODES,
  type ReviewTestCoverageMode,
} from "@orkestrator/protocol/review-test-coverage";
import { cn } from "@/lib/utils";
import { SETTINGS_CARD_CLASS } from "./SettingsPageLayout";

export type SettingChoice<T extends string> = { id: T; label: string; description: string };

const MODE_CHOICES: SettingChoice<ReviewTestCoverageMode>[] = REVIEW_TEST_COVERAGE_MODES.map(
  (id) => ({
    id,
    label: REVIEW_TEST_COVERAGE_LABELS[id],
    description: REVIEW_TEST_COVERAGE_DESCRIPTIONS[id],
  }),
);

/** A titled radio group whose every choice carries its explanation. */
export function SettingChoices<T extends string>({
  name,
  heading,
  description,
  choices,
  value,
  onChange,
  disabled,
}: {
  name: string;
  heading: string;
  description: string;
  choices: SettingChoice<T>[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  const headingId = `${name}-heading`;
  return (
    <div>
      <h3 className="text-sm font-medium text-foreground" id={headingId}>
        {heading}
      </h3>
      <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted-foreground">{description}</p>
      <div
        role="radiogroup"
        aria-labelledby={headingId}
        className={cn(SETTINGS_CARD_CLASS, "mt-3 gap-0 overflow-hidden")}
      >
        {choices.map((choice, index) => (
          <label
            key={choice.id}
            className={cn(
              "flex cursor-pointer items-start gap-3 px-4 py-3.5",
              index > 0 && "border-t border-zinc-800/80",
            )}
          >
            <input
              type="radio"
              name={name}
              value={choice.id}
              aria-label={choice.label}
              aria-describedby={`${name}-${choice.id}-description`}
              checked={value === choice.id}
              disabled={disabled}
              onChange={() => onChange(choice.id)}
              className="mt-1 size-3.5 shrink-0 accent-cyan-500"
            />
            <span className="flex min-w-0 flex-col gap-1">
              <span className="text-sm font-medium text-foreground">{choice.label}</span>
              <span
                id={`${name}-${choice.id}-description`}
                className="text-xs leading-relaxed text-muted-foreground"
              >
                {choice.description}
              </span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

/** How strongly every review asks for tests, for projects without their own choice. */
export function ReviewTestCoverageSetting({
  value,
  onChange,
  disabled,
}: {
  value: ReviewTestCoverageMode;
  onChange: (value: ReviewTestCoverageMode) => void;
  disabled?: boolean;
}) {
  return (
    <SettingChoices
      name="review-test-coverage"
      heading="Test coverage"
      description="How strongly single reviews, Multi Reviews and build pipeline reviews ask for tests. Bugs and security problems are reported the same way in both modes. A project can choose its own in its settings, and a review already running keeps the choice it started with."
      choices={MODE_CHOICES}
      value={value}
      onChange={onChange}
      disabled={disabled}
    />
  );
}

/** A project's own choice; `undefined` follows the app default, shown beside it. */
export function ProjectReviewTestCoverageSetting({
  value,
  appDefault,
  onChange,
  disabled,
}: {
  value: ReviewTestCoverageMode | undefined;
  appDefault: ReviewTestCoverageMode;
  onChange: (value: ReviewTestCoverageMode | undefined) => void;
  disabled?: boolean;
}) {
  return (
    <SettingChoices<ReviewTestCoverageMode | "app-default">
      name="project-review-test-coverage"
      heading="Test coverage"
      description="How strongly reviews of this project ask for tests. Bugs and security problems are reported the same way in both modes. A review already running keeps the choice it started with."
      choices={[
        {
          id: "app-default",
          label: "Use app default",
          description: `Currently ${REVIEW_TEST_COVERAGE_LABELS[appDefault]}. Follows the Review section of app settings.`,
        },
        ...MODE_CHOICES,
      ]}
      value={value ?? "app-default"}
      onChange={(next) => onChange(next === "app-default" ? undefined : next)}
      disabled={disabled}
    />
  );
}
