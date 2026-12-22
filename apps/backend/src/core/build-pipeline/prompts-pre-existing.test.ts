/**
 * The "Address Findings also fixes pre-existing test failures" setting
 * (`address-findings-pre-existing.ts`) as the prompt builders see it.
 *
 * With the `excuse` policy (the switch turned off, and every run recorded
 * without a policy) each Address Findings and Verify prompt must stay
 * byte-for-byte what it was before the setting existed. The digests below
 * were taken from the builders as they were before the setting was added,
 * and updated on 2026-12-03 when the validation report guide gained its
 * `outcome` and test counts, and on 2026-12-07 when the pipeline Address
 * guidance gained the rule that only the pull request stage opens a pull
 * request, and on 2026-12-22 when the rerun rule gained its exception for a
 * command that stopped early; change them only when the excuse-path text is
 * meant to change.
 */
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { ReviewPackageReference } from "@orkestrator/protocol/review-workflow";
import type { StructuredReviewReport } from "@orkestrator/protocol/structured-review";
import {
  addressFindingsReportPrompt,
  addressFindingsValidationGuidance,
  addressFindingsValidationInstruction,
  MULTI_REVIEW_ADDRESS_FINDINGS_VALIDATION_REPORTING,
  multiReviewAddressFindingsValidationInstruction,
  VERIFICATION_PRE_EXISTING_REPAIR_RULE,
  verificationFailureInstruction,
  verificationTaskPrompt,
} from "./prompts.js";

const reviewPackage: ReviewPackageReference = {
  kind: "file",
  id: "package-1",
  round: 1,
  preparedAt: "2026-07-29T09:00:00.000Z",
  targetBranch: "release",
  baseRef: "base-sha",
  headRef: "validated-sha",
  filePath: ".orkestrator/review/package-1.json",
  sha256: "abc",
  bytes: 10,
  changedFileCount: 2,
  limitations: [],
};

const checks = [{ command: "bun test", status: "failed" }];

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Each builder, called with the policy arguments given (none, or one policy). */
const builders: Array<{
  name: string;
  digest: string;
  build: (...policy: ["excuse" | "repair"] | []) => string;
}> = [
  {
    name: "pipeline Address instruction",
    digest: "5a7fa8cfaf0b665ab14b53b6b7bb505255d5b558375e1fddd9dad63cd28f6c1d",
    build: (...policy) => addressFindingsValidationInstruction(reviewPackage, "release", ...policy),
  },
  {
    name: "pipeline Address instruction without a package",
    digest: "19199dfbbf552549e76b5665c405c453f185a509ab411445ace0d468dcc8db3e",
    build: (...policy) => addressFindingsValidationInstruction(undefined, "release", ...policy),
  },
  {
    name: "graph Address node guidance",
    digest: "68187d18cbfc73a31da19c2b0c8845b8999c12d02c133a2bc3b51e23fbb34942",
    build: (...policy) => addressFindingsValidationGuidance(reviewPackage, "release", ...policy),
  },
  {
    name: "Multi Review instruction with the rerun rule",
    digest: "5b4d78121b9c9e387e66afffd7bb7e3083ed4bcfcc8f9a17f1abdaea8c7b803d",
    build: (...policy) =>
      multiReviewAddressFindingsValidationInstruction(
        reviewPackage,
        "release",
        true,
        undefined,
        ...policy,
      ),
  },
  {
    name: "Multi Review instruction with verified checks",
    digest: "5e8ab13f5381d71f4e482ba83d899417415312c8be00467c1c69c5a57a4fed44",
    build: (...policy) =>
      multiReviewAddressFindingsValidationInstruction(
        reviewPackage,
        "release",
        false,
        checks,
        ...policy,
      ),
  },
  {
    name: "Verify recorded-failure rule",
    digest: "99b1cd41268eaa88202a743aee7fef14b613a2b970b7a9f565e0ffbf2fb0305f",
    build: (...policy) => verificationFailureInstruction("release", ...policy),
  },
];

describe("pre-existing failure policy: excuse (switch off, or a run recorded without a policy)", () => {
  for (const { name, digest, build } of builders) {
    test(`${name} is byte-for-byte today's text, omitted or explicit`, () => {
      expect(sha256(build())).toBe(digest);
      expect(build("excuse")).toBe(build());
    });
  }

  test("no excuse-path prompt mentions the pre-existing repair rule", () => {
    for (const { build } of builders) {
      expect(build()).not.toContain("**Pre-existing failures**");
      expect(build()).not.toContain("**Pre-existing repairs**");
      expect(build()).not.toContain("Pre-existing repair:");
    }
  });
});

describe("pre-existing failure policy: repair", () => {
  test("the pipeline Address instruction repairs pre-existing failures in their own commits", () => {
    const off = addressFindingsValidationInstruction(reviewPackage, "release");
    const on = addressFindingsValidationInstruction(reviewPackage, "release", "repair");
    const rule = on.slice(on.indexOf("**Pre-existing failures**"));
    // Today's rule is kept whole, so flaky, unrelated and undetermined
    // failures keep their handling; the new rule follows it.
    expect(on).toContain("Fix every recorded failure that relates to the ticket");
    expect(on.indexOf("Do not change unrelated code or tests to hide a failure.")).toBeLessThan(
      on.indexOf("**Pre-existing failures**"),
    );
    expect(rule).toContain("labels `pre-existing`");
    expect(rule).toContain("Commit each pre-existing repair on its own");
    expect(rule).toContain("separate from this branch's own fixes");
    expect(rule).toContain("already present on origin/release");
    expect(rule).toContain("then rerun only the repaired check");
    expect(rule).toContain("never weaken, skip or delete the test");
    expect(rule).toContain(
      "If the ticket explicitly requires a flaky-test repair, fix its root cause under the ticket rule above.",
    );
    expect(rule).toContain(
      "For any other failure labelled `flaky`, leave the code and test intact and record it in the repository's flaky-test register",
    );
    expect(rule).toContain("Failures labelled `unrelated` or `undetermined` keep the rule above.");
    expect(rule).toContain("its own `notes` entry beginning `Pre-existing repair:`");
    // Only the rule is added: the rest of the off-path text is unchanged.
    expect(on.replace(`\n\n${rule.split("\n\n")[0]}`, "")).toBe(off);
  });

  test("the opt-in recognizes all three base evidence reasons in triage-only packages", () => {
    // A file reference does not carry validationReport, so the prompt must tell
    // the agent how to interpret the older sealed evidence it will read.
    const rule = addressFindingsValidationGuidance(reviewPackage, "release", "repair");
    expect(rule).toContain(
      "a package without `validationReport`, any of the failure triage reasons `failed-on-merge-base`, `failed-on-target-ci` or `failed-on-same-base`",
    );
  });

  test("the graph Address node's guidance carries the same rule", () => {
    const guidance = addressFindingsValidationGuidance(reviewPackage, "release", "repair");
    expect(guidance).toContain("**Pre-existing failures**");
    expect(guidance).toContain("`Pre-existing repair:`");
  });

  test("without recorded validation there is nothing labelled pre-existing to repair", () => {
    expect(addressFindingsValidationInstruction(undefined, "release", "repair")).toBe(
      addressFindingsValidationInstruction(undefined, "release"),
    );
    expect(multiReviewAddressFindingsValidationInstruction(undefined, "main", true)).toBe("");
    expect(
      multiReviewAddressFindingsValidationInstruction(undefined, "main", true, undefined, "repair"),
    ).toBe("");
  });

  test("Multi Review's instruction lists pre-existing repairs separately in its summary", () => {
    const on = multiReviewAddressFindingsValidationInstruction(
      reviewPackage,
      "release",
      false,
      checks,
      "repair",
    );
    const rule = on.slice(on.indexOf("**Pre-existing failures**"));
    expect(rule).toContain("unrelated to this branch's changes");
    expect(rule).toContain(
      "If a flaky failure is related to this branch's changes, fix its root cause",
    );
    expect(rule).toContain("For any other failure labelled `flaky`");
    expect(rule).toContain(
      "In your final summary, list each pre-existing repair separately from this branch's own fixes",
    );
    expect(rule).not.toContain("ticket");
    // The summary reporting rule still closes the instruction.
    expect(on.endsWith(MULTI_REVIEW_ADDRESS_FINDINGS_VALIDATION_REPORTING)).toBe(true);
  });

  test("the rule reaches the full Address Findings prompt", () => {
    const prompt = addressFindingsReportPrompt(
      { issues: [], testCoverageGaps: [] } as unknown as StructuredReviewReport,
      multiReviewAddressFindingsValidationInstruction(
        reviewPackage,
        "release",
        false,
        undefined,
        "repair",
      ),
    );
    expect(prompt).toContain("**Pre-existing failures**");
  });

  test("Verify counts a repaired pre-existing failure as repaired and a left one as before", () => {
    const off = verificationFailureInstruction("main");
    const on = verificationFailureInstruction("main", "repair");
    expect(on).toBe(`${off}\n\n${VERIFICATION_PRE_EXISTING_REPAIR_RULE}`);
    expect(VERIFICATION_PRE_EXISTING_REPAIR_RULE).toContain(
      "Count a pre-existing failure as repaired when a commit after the recorded validation headRef plausibly repairs it",
    );
    expect(VERIFICATION_PRE_EXISTING_REPAIR_RULE).toContain(
      "A pre-existing failure it left follows the rule above for its verdict.",
    );

    const task = {
      title: "t",
      description: "d",
      acceptanceCriteria: "",
      comments: [],
      images: [],
    };
    const verify = (addressFindingsPreExisting?: "excuse" | "repair") =>
      verificationTaskPrompt({
        task,
        reviewPackage,
        notes: "",
        targetBranch: "main",
        ...(addressFindingsPreExisting ? { addressFindingsPreExisting } : {}),
      });
    expect(verify("repair")).toContain(VERIFICATION_PRE_EXISTING_REPAIR_RULE);
    expect(verify("excuse")).toBe(verify());
    expect(verify()).not.toContain(VERIFICATION_PRE_EXISTING_REPAIR_RULE);
  });
});
