import { ModelRuntime } from "./pi-sdk.js";

/** Private, single-operation child. Replies contain only browser instructions.
 * Keys and pasted codes come from the pipe, never argv or the environment. */
export async function settingsLogin(
  providerId: string,
  action: string,
  runtime: Pick<ModelRuntime, "login" | "logout">,
  read: () => Promise<string>,
  write: (text: string) => void,
): Promise<void> {
  if (action === "logout") {
    await runtime.logout(providerId);
    return;
  }
  if (action !== "oauth" && action !== "api-key") throw new Error("Invalid method.");
  const send = (prompt: object) => write("ORK_LOGIN " + JSON.stringify(prompt) + "\n");
  await runtime.login(providerId, action === "oauth" ? "oauth" : "api_key", {
    async prompt(prompt) {
      if (prompt.type === "select" && action === "oauth") {
        const method = prompt.options.find((option) =>
          ["device_code", "device-code", "copy_code"].includes(option.id),
        );
        if (method) return method.id;
      }
      if (prompt.type === "text" && providerId === "github-copilot" && action === "oauth")
        return "";
      if (
        (prompt.type === "secret" && action === "api-key") ||
        (prompt.type === "manual_code" && action === "oauth")
      )
        return read();
      throw new Error("Unsupported sign-in step.");
    },
    notify(event) {
      if (event.type === "device_code")
        send({ url: event.verificationUri, userCode: event.userCode });
      if (event.type === "auth_url") send({ url: event.url, needsCode: true });
    },
  });
}

export async function runSettingsLogin(providerId: string, action: string) {
  const runtime = await ModelRuntime.create({ allowModelNetwork: false });
  await settingsLogin(
    providerId,
    action,
    runtime,
    async () => {
      let input = "";
      for await (const chunk of process.stdin) {
        input += chunk.toString();
        if (input.length > 8193) throw new Error("Input too large.");
        if (input.includes("\n")) return input.trim();
      }
      throw new Error("Missing sign-in input.");
    },
    (line) => process.stdout.write(line),
  );
}
