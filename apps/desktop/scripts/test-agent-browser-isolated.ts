import { installFatalRejectionGuard } from "@orkestrator/protocol/fatal-rejections";
import {
  isolatedProfileArguments,
  resolveBrowserSpecs,
  runIsolatedBrowser,
  splitSpecArguments,
} from "./dev/isolated-browser.js";
import { SUPERVISED_FLAG, ownerAbortSignal, runUnderSupervisor } from "./dev/owner-supervisor.js";

installFatalRejectionGuard({ label: "[isolated-browser]" });

const args = process.argv.slice(2);
const supervised = args[0] === SUPERVISED_FLAG;
if (supervised) args.shift();
const design = args[0] === "--design";
const docker = args[0] === "--docker";
// The names of specs to run, for the browser suite only. Every flag is forwarded
// to the profile's `dev:test`. Both are validated up front, so a typo fails
// before a profile is created.
let specs: string[];
let profileArgs: string[];
let repeatEach: number | undefined;
try {
  ({ specs, profileArgs, repeatEach } = splitSpecArguments(
    args.slice(design || docker ? 1 : 0).filter((argument) => argument !== "--"),
  ));
  if (specs.length > 0 && (design || docker))
    throw new Error(`Only the browser suite takes spec names; got ${specs.join(", ")}`);
  resolveBrowserSpecs(specs);
  isolatedProfileArguments(profileArgs);
} catch (error) {
  console.error(
    `${error instanceof Error ? error.message : error}\nUsage: test-agent-browser-isolated.ts [<spec>… [--repeat-each <n>] | --design | --docker] [--credential-source <name>]… [--agent-platforms <list>] [--no-agent-credentials] [--no-host-seed | --host-seed] [--use-dev-worktree-folder] [--headless]`,
  );
  process.exit(1);
}

if (supervised) {
  const owner = ownerAbortSignal();
  try {
    process.exitCode = await runIsolatedBrowser({
      design,
      docker,
      specs,
      repeatEach,
      profileArgs,
      signal: owner.signal,
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Isolated browser validation failed");
    process.exitCode = 1;
  } finally {
    owner.release();
  }
} else {
  process.exitCode = await runUnderSupervisor(import.meta.filename, args);
}
