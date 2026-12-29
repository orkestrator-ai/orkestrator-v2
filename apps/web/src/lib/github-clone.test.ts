import { expect, test } from "bun:test";
import { hostFolderName } from "./github-clone";

test.each([
  ["/srv/projects/meadow", "meadow"],
  ["/srv/projects/meadow/ ", "meadow"],
  ["C:\\projects\\meadow", "meadow"],
  ["C:/projects/meadow/", "meadow"],
  ["~/meadow", "meadow"],
])("%s names the folder %s", (path, name) => {
  expect(hostFolderName(path)).toBe(name);
});

test.each(["", "/", "C:/", "C:\\", "c:", "~", "~/", ".", "/srv/.."])(
  "%p names no folder",
  (path) => {
    expect(hostFolderName(path)).toBeNull();
  },
);
