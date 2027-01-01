import { expect, test } from "bun:test";
import { openCodeSignInReach } from "./opencode-sign-in-reach";

test("tells apart methods any browser can finish from ones only OpenCode's machine can", () => {
  for (const label of ["ChatGPT Pro/Plus (headless)", "Login with device code", "Browser code"])
    expect(openCodeSignInReach(label)).toBe("anywhere");
  for (const label of [
    "Codex browser (legacy)",
    "ChatGPT Pro/Plus (browser)",
    "Sign in with ChatGPT",
    "Login with Snowflake (External Browser)",
    "Login with DigitalOcean",
  ])
    expect(openCodeSignInReach(label)).toBe("opencode-machine");
  expect(openCodeSignInReach("Login with GitHub Copilot")).toBe("unknown");
});
