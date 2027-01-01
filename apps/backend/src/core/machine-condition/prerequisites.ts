import { readdir, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import type {
  MachinePrerequisite,
  PrerequisiteState,
} from "@orkestrator/protocol/contract/domains/nodes";
import { MACHINE_CONDITION_BOUNDS } from "@orkestrator/protocol/contract/domains/nodes/diagnostics-bounds";

import { CommandFailedError, lookUpCommand, runCommand, type CommandLookup } from "../shell.js";
import { remembered } from "./remembered.js";

/**
 * What this machine can run. Each probe is a file lookup or a program's own
 * version question; none starts a graphical program, and a name somebody asks
 * for is only ever looked up, never run.
 */

/** The list every machine answers, in this order. */
export const PREREQUISITES = {
  git: "git",
  docker: "docker",
  buildx: "docker buildx",
  compose: "docker compose",
  display: "display",
  electron: "electron libraries",
  chromium: "chromium libraries",
  firefox: "firefox libraries",
  webkit: "webkit libraries",
  xcodeTools: "xcode command-line tools",
  xcodeSetup: "xcode first-launch setup",
} as const;
const MACOS_ONLY: ReadonlySet<string> = new Set([
  PREREQUISITES.xcodeTools,
  PREREQUISITES.xcodeSetup,
]);
const BUILT_IN: ReadonlySet<string> = new Set(Object.values(PREREQUISITES));

/**
 * What of `names` one read has to ask for, and how many of them go beyond its
 * limit. A machine answers the built-in list unasked, so only the entries that
 * it leaves out where they do not apply are asked for, and those first.
 */
export function namesToLookFor(names: Iterable<string>): { lookFor: string[]; beyond: number } {
  const own = [...new Set(names)].filter((name) => !BUILT_IN.has(name) || MACOS_ONLY.has(name));
  own.sort((left, right) => Number(MACOS_ONLY.has(right)) - Number(MACOS_ONLY.has(left)));
  const lookFor = own.slice(0, MACHINE_CONDITION_BOUNDS.lookFor);
  return { lookFor, beyond: own.length - lookFor.length };
}

const PROBE_TIMEOUT_MS = 4_000;
/** How long one caller waits; a probe may run more than one command. */
const ANSWER_TIMEOUT_MS = 5_000;
const KEEP_PRESENT_MS = 10 * 60_000;
/** Shorter, so that something just installed or started is soon seen. */
const KEEP_OTHER_MS = 60_000;
const MAX_REMEMBERED_NAMES = 128;

/** A plain file name: no folder, no space, no shell character. */
const PLAIN_NAME = /^[A-Za-z0-9_][A-Za-z0-9_+.@-]{0,127}$/;
const LIBRARY_NAME = /\.so(?:\.[\w.]+)?$|\.dylib$/;

/**
 * Shared libraries the engines load from the system, by the name the loader
 * asks for. Only names that the common distributions agree on are listed.
 */
const CHROMIUM = [
  "libasound.so.2",
  "libatk-1.0.so.0",
  "libatk-bridge-2.0.so.0",
  "libatspi.so.0",
  "libcairo.so.2",
  "libcups.so.2",
  "libdbus-1.so.3",
  "libgbm.so.1",
  "libglib-2.0.so.0",
  "libnspr4.so",
  "libnss3.so",
  "libpango-1.0.so.0",
  "libX11.so.6",
  "libxcb.so.1",
  "libXcomposite.so.1",
  "libXdamage.so.1",
  "libXext.so.6",
  "libXfixes.so.3",
  "libxkbcommon.so.0",
  "libXrandr.so.2",
];
const LIBRARIES: Readonly<Record<string, readonly string[]>> = {
  [PREREQUISITES.electron]: [...CHROMIUM, "libgtk-3.so.0"],
  [PREREQUISITES.chromium]: CHROMIUM,
  [PREREQUISITES.firefox]: [
    "libasound.so.2",
    "libcairo.so.2",
    "libdbus-1.so.3",
    "libfontconfig.so.1",
    "libfreetype.so.6",
    "libgdk_pixbuf-2.0.so.0",
    "libgtk-3.so.0",
    "libpango-1.0.so.0",
    "libX11.so.6",
    "libX11-xcb.so.1",
    "libXcomposite.so.1",
    "libXcursor.so.1",
    "libXdamage.so.1",
    "libXfixes.so.3",
    "libXi.so.6",
    "libXrandr.so.2",
  ],
  [PREREQUISITES.webkit]: [
    "libenchant-2.so.2",
    "libepoxy.so.0",
    "libgstreamer-1.0.so.0",
    "libgtk-4.so.1",
    "libharfbuzz-icu.so.0",
    "libhyphen.so.0",
    "libmanette-0.2.so.0",
    "libsecret-1.so.0",
    "libwoff2dec.so.1.0.2",
    "libxslt.so.1",
  ],
};

export interface PrerequisiteProbes {
  platform: NodeJS.Platform;
  arch: string;
  env: NodeJS.ProcessEnv;
  home: string;
  run: (command: string, args: string[]) => Promise<{ stdout: string }>;
  /** Whether a folder of `searchPath` holds this program. */
  lookUp: (name: string, searchPath: string) => Promise<CommandLookup>;
  /** File names in a folder; empty when it is not there. */
  list: (folder: string) => Promise<string[]>;
  exists: (file: string) => Promise<boolean>;
  /** Whether something answers on this socket: a dead server leaves its socket behind. */
  answers: (socket: string) => Promise<boolean>;
  now?: () => number;
  /** How long one caller waits for an entry. */
  answerMs?: number;
}

const systemProbes = (): PrerequisiteProbes => ({
  platform: process.platform,
  arch: process.arch,
  env: process.env,
  home: homedir(),
  run: (command, args) =>
    runCommand(command, args, {
      timeoutMs: PROBE_TIMEOUT_MS,
      maxOutputBytes: 4 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C" },
    }),
  lookUp: (name, searchPath) => lookUpCommand(name, { timeoutMs: PROBE_TIMEOUT_MS, searchPath }),
  list: (folder) => readdir(folder).catch(() => []),
  exists: (file) =>
    stat(file).then(
      () => true,
      () => false,
    ),
  answers: (socket) =>
    new Promise((resolve) => {
      const connection = createConnection(socket);
      const done = (answer: boolean) => {
        connection.destroy();
        resolve(answer);
      };
      connection.setTimeout(1_000, () => done(false));
      connection.once("connect", () => done(true));
      connection.once("error", () => done(false));
    }),
});

const entry = (
  name: string,
  state: PrerequisiteState,
  more: Omit<MachinePrerequisite, "name" | "state"> = {},
): MachinePrerequisite => ({ name, state, ...more });

const versionIn = (text: string): { version?: string } => {
  const version = /\bv?(\d+(?:\.\d+){1,3}[\w.+~-]{0,32})/.exec(text)?.[1];
  return version ? { version } : {};
};

const failed = (error: unknown): CommandFailedError | undefined =>
  error instanceof CommandFailedError ? error : undefined;
const notInstalled = (error: unknown) => failed(error)?.executableMissing === true;
/** It ran and said no, rather than hanging or not starting. */
const refused = (error: unknown) => {
  const failure = failed(error);
  return Boolean(failure && !failure.timedOut && typeof failure.exitCode === "number");
};

export class PrerequisiteReader {
  private readonly probes: PrerequisiteProbes;
  private readonly builtIn: Array<() => Promise<MachinePrerequisite[]>>;
  private readonly named = new Map<string, () => Promise<MachinePrerequisite>>();
  private readonly installedLibraries: () => Promise<ReadonlySet<string> | null>;
  private readonly xcodeFolder: () => Promise<string | false | null>;

  constructor(probes: Partial<PrerequisiteProbes> = {}) {
    this.probes = { ...systemProbes(), ...probes };
    const { now, answerMs = ANSWER_TIMEOUT_MS } = this.probes;
    this.installedLibraries = remembered(() => this.readLibraries(), {
      timeoutMs: answerMs,
      otherwise: null,
      keepMs: () => KEEP_OTHER_MS,
      now,
    });
    this.xcodeFolder = remembered(() => this.readXcodeFolder(), {
      timeoutMs: PROBE_TIMEOUT_MS,
      otherwise: null,
      keepMs: (folder) => (folder ? KEEP_PRESENT_MS : KEEP_OTHER_MS),
      now,
    });
    const P = PREREQUISITES;
    const group = (names: readonly string[], read: () => Promise<MachinePrerequisite[]>) =>
      remembered(read, {
        timeoutMs: answerMs,
        otherwise: names.map((name) => entry(name, "unknown")),
        keepMs: (entries) =>
          entries.every(({ state }) => state === "present") ? KEEP_PRESENT_MS : KEEP_OTHER_MS,
        now,
      });
    this.builtIn = [
      group([P.git], async () => [await this.git()]),
      // One by one: a daemon that hangs does not hide what the client has.
      group([P.docker], async () => [await this.docker()]),
      group([P.buildx], async () => [await this.dockerPlugin(P.buildx, ["buildx", "version"])]),
      group([P.compose], async () => [
        await this.dockerPlugin(P.compose, ["compose", "version", "--short"]),
      ]),
      group([P.display], async () => [await this.display()]),
      group(Object.keys(LIBRARIES), () => this.libraries()),
      ...(this.probes.platform === "darwin"
        ? [
            group([P.xcodeTools], async () => [await this.xcodeTools()]),
            group([P.xcodeSetup], async () => [await this.xcodeSetup()]),
          ]
        : []),
    ];
  }

  /** The built-in list, then `lookFor`. Names of the list may be asked for too. */
  async read(lookFor: readonly string[] = []): Promise<MachinePrerequisite[]> {
    const asked = [...new Set(lookFor)].slice(0, MACHINE_CONDITION_BOUNDS.lookFor);
    const [builtIn, named] = await Promise.all([
      Promise.all(this.builtIn.map((read) => read())),
      Promise.all(asked.filter((name) => !BUILT_IN.has(name)).map((name) => this.byName(name))),
    ]);
    const elsewhere =
      this.probes.platform === "darwin"
        ? []
        : asked
            .filter((name) => MACOS_ONLY.has(name))
            .map((name) => entry(name, "missing", { note: "Only macOS has this." }));
    return [...builtIn.flat(), ...elsewhere, ...named];
  }

  private byName(name: string): Promise<MachinePrerequisite> {
    if (!PLAIN_NAME.test(name)) {
      return Promise.resolve(
        entry(name, "unknown", { note: "Not the plain name of a program or library." }),
      );
    }
    let read = this.named.get(name);
    if (!read) {
      read = remembered(() => this.find(name), {
        timeoutMs: this.probes.answerMs ?? ANSWER_TIMEOUT_MS,
        otherwise: entry(name, "unknown"),
        keepMs: ({ state }) => (state === "present" ? KEEP_PRESENT_MS : KEEP_OTHER_MS),
        now: this.probes.now,
      });
      if (this.named.size >= MAX_REMEMBERED_NAMES)
        this.named.delete(this.named.keys().next().value!);
      this.named.set(name, read);
    }
    return read();
  }

  private async find(name: string): Promise<MachinePrerequisite> {
    if (LIBRARY_NAME.test(name)) return this.library(name);
    // Without the command-line tools, macOS keeps stand-ins for compilers, Git
    // and Python in /usr/bin that only offer to install them.
    const standIns = this.probes.platform === "darwin" && (await this.xcodeFolder()) === false;
    const found = await this.probes.lookUp(name, this.searchPath(standIns));
    if (found === "missing" && standIns && (await this.probes.exists(`/usr/bin/${name}`))) {
      return entry(name, "unknown", {
        note: "In /usr/bin, which may hold only a stand-in while the Xcode command-line tools are missing.",
      });
    }
    return entry(name, found === "found" ? "present" : found === "missing" ? "missing" : "unknown");
  }

  /** PATH, and where tools land that a login shell adds and a service does not see. */
  private searchPath(withoutUsrBin = false): string {
    const { env, home } = this.probes;
    return [
      ...(env.PATH ?? "").split(path.delimiter),
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
      "/opt/homebrew/bin",
      "/snap/bin",
      ...[".local/bin", ".bun/bin", ".cargo/bin", "go/bin", ".local/share/mise/shims"].map(
        (folder) => path.join(home, folder),
      ),
    ]
      .filter((folder) => folder && !(withoutUsrBin && path.resolve(folder) === "/usr/bin"))
      .join(path.delimiter);
  }

  private async git(): Promise<MachinePrerequisite> {
    const name = PREREQUISITES.git;
    if (this.probes.platform === "darwin") {
      // /usr/bin/git is then a stand-in that opens an installer when run.
      const tools = await this.xcodeFolder();
      if (tools === null) return entry(name, "unknown");
      if (tools === false) return this.find(name);
    }
    try {
      return entry(
        name,
        "present",
        versionIn((await this.probes.run("git", ["--version"])).stdout),
      );
    } catch (error) {
      return entry(name, notInstalled(error) ? "missing" : "unknown");
    }
  }

  private async docker(): Promise<MachinePrerequisite> {
    const name = PREREQUISITES.docker;
    try {
      const { stdout } = await this.probes.run("docker", [
        "version",
        "--format",
        "{{.Server.Version}}",
      ]);
      const version = versionIn(stdout);
      return entry(name, version.version ? "present" : "unknown", version);
    } catch (error) {
      if (notInstalled(error)) return entry(name, "missing");
      if (!refused(error)) return entry(name, "unknown");
      return entry(name, "missing", {
        note: "The docker command is installed, but Orkestrator reaches no Docker with it: it is not running, or may not be used.",
      });
    }
  }

  private async dockerPlugin(name: string, args: string[]): Promise<MachinePrerequisite> {
    try {
      return entry(name, "present", versionIn((await this.probes.run("docker", args)).stdout));
    } catch (error) {
      if (notInstalled(error)) return entry(name, "missing");
      const said = failed(error);
      const unknownCommand = /is not a docker command|unknown (?:shorthand )?(?:command|flag)/i;
      const missing = refused(error) && unknownCommand.test(`${said?.stderr}\n${said?.stdout}`);
      return entry(name, missing ? "missing" : "unknown");
    }
  }

  private async display(): Promise<MachinePrerequisite> {
    const name = PREREQUISITES.display;
    const { platform, env, list, answers } = this.probes;
    if (platform === "darwin") {
      try {
        const manager = (await this.probes.run("launchctl", ["managername"])).stdout.trim();
        return manager === "Aqua"
          ? entry(name, "present")
          : entry(name, "missing", {
              note: "Orkestrator runs outside a signed-in desktop session there.",
            });
      } catch {
        return entry(name, "unknown");
      }
    }
    if (platform !== "linux") return entry(name, "unknown");
    const x11 = "/tmp/.X11-unix";
    const runtime = env.XDG_RUNTIME_DIR ?? (process.getuid ? `/run/user/${process.getuid()}` : "");
    const [screens, sessions] = await Promise.all([list(x11), runtime ? list(runtime) : []]);
    const sockets = [
      ...screens.filter((file) => /^X\d+$/.test(file)).map((file) => path.join(x11, file)),
      ...sessions
        .filter((file) => /^wayland-\d+$/.test(file))
        .map((file) => path.join(runtime, file)),
    ].slice(0, 8);
    if ((await Promise.all(sockets.map(answers))).includes(true)) return entry(name, "present");
    // A display on another machine or behind an SSH connection has no socket here.
    if (/^[^:/]+:\d/.test(env.DISPLAY ?? "")) {
      return entry(name, "unknown", { note: "DISPLAY names one that was not tried." });
    }
    const own = (await this.probes.lookUp("xvfb-run", this.searchPath())) === "found";
    return entry(
      name,
      "missing",
      own ? { note: "xvfb-run is installed, so a check can start its own." } : {},
    );
  }

  private async libraries(): Promise<MachinePrerequisite[]> {
    const names = Object.keys(LIBRARIES);
    if (this.probes.platform === "darwin") {
      return names.map((name) =>
        entry(name, "present", { note: "macOS needs none beyond its own." }),
      );
    }
    const installed = await this.installedLibraries();
    if (!installed) return names.map((name) => entry(name, "unknown"));
    return names.map((name) => {
      const missing = LIBRARIES[name]!.filter((library) => !installed.has(library));
      return entry(name, missing.length ? "missing" : "present", missing.length ? { missing } : {});
    });
  }

  private async library(name: string): Promise<MachinePrerequisite> {
    if (this.probes.platform === "darwin") {
      const folders = ["/opt/homebrew/lib", "/usr/local/lib", "/usr/lib"];
      const found = await Promise.all(
        folders.map((folder) => this.probes.exists(path.join(folder, name))),
      );
      // The system's own libraries are in a cache, not in files.
      return found.includes(true)
        ? entry(name, "present")
        : entry(name, "unknown", {
            note: "In no library folder; macOS does not show its own libraries as files.",
          });
    }
    const installed = await this.installedLibraries();
    if (!installed) return entry(name, "unknown");
    const found =
      installed.has(name) ||
      // `libfoo.so` asks for any version of it.
      (name.endsWith(".so") && [...installed].some((library) => library.startsWith(`${name}.`)));
    return entry(name, found ? "present" : "missing");
  }

  /**
   * The loader's own list, for this processor. Null where there is none to ask
   * (musl, NixOS): a folder listing could not tell that something is missing.
   */
  private async readLibraries(): Promise<ReadonlySet<string> | null> {
    if (this.probes.platform !== "linux") return null;
    for (const command of ["/sbin/ldconfig", "/usr/sbin/ldconfig", "ldconfig"]) {
      const output = await this.probes.run(command, ["-p"]).then(
        ({ stdout }) => stdout,
        () => "",
      );
      const wanted = { x64: "x86-64", arm64: "AArch64" }[this.probes.arch];
      const found = new Set<string>();
      for (const line of output.split("\n")) {
        const match = /^\s+(\S+) \(([^)]*)\) => \S/.exec(line);
        if (match && (!wanted || match[2]!.includes(wanted))) found.add(match[1]!);
      }
      if (found.size > 0) return found;
    }
    return null;
  }

  /** The selected developer folder, `false` when none is, null when it did not say. */
  private async readXcodeFolder(): Promise<string | false | null> {
    try {
      // `-p` only prints the path; it never offers to install anything.
      return (await this.probes.run("xcode-select", ["-p"])).stdout.trim() || false;
    } catch (error) {
      return refused(error) ? false : null;
    }
  }

  private async xcodeTools(): Promise<MachinePrerequisite> {
    const folder = await this.xcodeFolder();
    return entry(
      PREREQUISITES.xcodeTools,
      folder === null ? "unknown" : folder ? "present" : "missing",
    );
  }

  private async xcodeSetup(): Promise<MachinePrerequisite> {
    const name = PREREQUISITES.xcodeSetup;
    const folder = await this.xcodeFolder();
    if (folder === null) return entry(name, "unknown");
    if (!folder || !folder.includes(".app/")) {
      return entry(name, "missing", { note: "The full Xcode is not installed or not selected." });
    }
    try {
      await this.probes.run("xcodebuild", ["-checkFirstLaunchStatus"]);
      return entry(name, "present");
    } catch (error) {
      return refused(error)
        ? entry(name, "missing", {
            note: "Xcode's licence or first-launch setup was not accepted there.",
          })
        : entry(name, "unknown");
    }
  }
}
