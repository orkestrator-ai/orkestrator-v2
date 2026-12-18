import { readFileSync } from "node:fs";
import path from "node:path";

/** Build from the same upstream checksum list the public installer tests use. */
export function releaseBunPins(repositoryRoot: string) {
  const read = (file: string) => readFileSync(path.join(repositoryRoot, file), "utf8");
  const version = /^bun\s*=\s*"(\d+\.\d+\.\d+)"$/m.exec(read("mise.toml"))?.[1];
  if (!version || JSON.parse(read("packages/cli/package.json")).engines?.bun !== `>=${version}`) {
    throw new Error("The standalone engines.bun floor must match the exact mise Bun pin");
  }
  const checksums = read(`tests/fixtures/bun-release/SHASUMS256-${version}.txt`);
  const sha256: Record<string, string> = {};
  const entries = checksums
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/));
  for (const target of [
    "darwin-aarch64",
    "darwin-x64",
    "darwin-x64-baseline",
    "linux-aarch64",
    "linux-x64",
    "linux-x64-baseline",
    "linux-aarch64-musl",
    "linux-x64-musl",
    "linux-x64-musl-baseline",
  ]) {
    const file = `bun-${target}.zip`;
    const matches = entries.filter(([, name]) => name === file);
    const digest = matches[0]?.[0];
    if (matches.length !== 1 || !digest || !/^[a-f0-9]{64}$/.test(digest)) {
      throw new Error(`Missing or ambiguous Bun ${version} checksum for ${file}`);
    }
    sha256[file] = digest;
  }
  return { version, sha256 };
}
