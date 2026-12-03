import { describe, expect, test } from "bun:test";
import {
  addressFindingsPreExistingFailurePolicy,
  addressFindingsRepairsPreExistingEnabled,
  isAddressFindingsPreExistingFailurePolicy,
  recordedAddressFindingsPreExistingFailurePolicy,
} from "./address-findings-pre-existing.js";
import { INHERITED_GLOBAL_SETTING_KEYS } from "./controller-settings.js";
import { RESETTABLE_GLOBAL_SETTING_KEYS } from "./setting-sources.js";

describe("Address Findings pre-existing failure policy", () => {
  test("only an explicit false excuses; a missing or malformed setting repairs", () => {
    expect(
      addressFindingsPreExistingFailurePolicy({ addressFindingsRepairsPreExisting: true }),
    ).toBe("repair");
    expect(
      addressFindingsPreExistingFailurePolicy({ addressFindingsRepairsPreExisting: false }),
    ).toBe("excuse");
    // A config that never changed the switch has no field.
    expect(addressFindingsPreExistingFailurePolicy({})).toBe("repair");
    expect(addressFindingsPreExistingFailurePolicy(undefined)).toBe("repair");
    expect(
      addressFindingsPreExistingFailurePolicy({ addressFindingsRepairsPreExisting: "false" }),
    ).toBe("repair");
    expect(addressFindingsRepairsPreExistingEnabled({})).toBe(true);
    expect(
      addressFindingsRepairsPreExistingEnabled({ addressFindingsRepairsPreExisting: false }),
    ).toBe(false);
  });

  test("a recorded policy reads back, and a record without one is excuse", () => {
    expect(recordedAddressFindingsPreExistingFailurePolicy("repair")).toBe("repair");
    expect(recordedAddressFindingsPreExistingFailurePolicy("excuse")).toBe("excuse");
    expect(recordedAddressFindingsPreExistingFailurePolicy(undefined)).toBe("excuse");
    expect(recordedAddressFindingsPreExistingFailurePolicy("always")).toBe("excuse");
    expect(isAddressFindingsPreExistingFailurePolicy("repair")).toBe(true);
    expect(isAddressFindingsPreExistingFailurePolicy(true)).toBe(false);
  });

  test("the setting is a review preference: inherited from a command node and resettable", () => {
    expect(INHERITED_GLOBAL_SETTING_KEYS).toContain("addressFindingsRepairsPreExisting");
    expect(RESETTABLE_GLOBAL_SETTING_KEYS).toContain("addressFindingsRepairsPreExisting");
  });
});
