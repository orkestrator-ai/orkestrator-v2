import { expect, test } from "bun:test";
import { machineInitials } from "./machine-initials";

test("a hyphenated name takes one letter of the first part and two of the second", () => {
  expect(machineInitials("orchard-hq")).toBe("OHQ");
  expect(machineInitials("orchard-glen")).toBe("OGL");
  expect(machineInitials("ro_wan")).toBe("RWA");
});

test("three or more parts take one letter of each of the first three", () => {
  expect(machineInitials("dev-box-eu-west")).toBe("DBE");
});

test("a name ending in a digit takes two letters plus the digit", () => {
  expect(machineInitials("birch2")).toBe("BI2");
  expect(machineInitials("lab3")).toBe("LA3");
  expect(machineInitials("node12")).toBe("N12");
});

test("otherwise its first three letters, upper case", () => {
  expect(machineInitials("mill")).toBe("MIL");
  expect(machineInitials("rowan")).toBe("ROW");
  expect(machineInitials("birch")).toBe("BIR");
  expect(machineInitials("pi")).toBe("PI");
});

test("a name of digits only or with no usable characters still gives a label", () => {
  expect(machineInitials("1234")).toBe("123");
  expect(machineInitials("--")).toBe("?");
  expect(machineInitials("")).toBe("?");
});
