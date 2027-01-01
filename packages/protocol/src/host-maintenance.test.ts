import { expect, test } from "bun:test";
import {
  hostUpdateChannelOfVersion,
  hostUpdateChannelsReceived,
  isHostVersion,
} from "./host-maintenance.js";

test("isHostVersion accepts release names only", () => {
  expect(isHostVersion("2.22.0")).toBe(true);
  expect(isHostVersion("2.22.0-rc.1")).toBe(true);
  expect(isHostVersion("v2.22.0")).toBe(false);
  expect(isHostVersion("latest")).toBe(false);
});

test("a release's channel comes from its version suffix", () => {
  expect(hostUpdateChannelOfVersion("2.23.0")).toBe("stable");
  expect(hostUpdateChannelOfVersion("v2.23.0")).toBe("stable");
  expect(hostUpdateChannelOfVersion("2.23.0-beta")).toBe("beta");
  expect(hostUpdateChannelOfVersion("2.23.0-beta.2")).toBe("beta");
  expect(hostUpdateChannelOfVersion("v2.24.0-alpha")).toBe("unstable");
  expect(hostUpdateChannelOfVersion("2.24.0-alpha.3")).toBe("unstable");
  for (const version of ["2.23.0-rc.1", "2.23.0-unstable", "2.23.0-beta-2", "2.23", "beta"]) {
    expect(hostUpdateChannelOfVersion(version)).toBeNull();
  }
});

test("a channel receives its own releases and every more stable channel's", () => {
  expect(hostUpdateChannelsReceived("stable")).toEqual(["stable"]);
  expect(hostUpdateChannelsReceived("beta")).toEqual(["stable", "beta"]);
  expect(hostUpdateChannelsReceived("unstable")).toEqual(["stable", "beta", "unstable"]);
});
