import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  discardSignIn,
  forgetIdentity,
  IDENTITY_MESSAGES,
  pairingSaved,
  prepareIdentity,
  recordPairing,
  savedSignIn,
  saveSshChoice,
  signInStatus,
  tailscaleDirectory,
  tailscaleStateFile,
  UNSAVED_MARKER,
} from "./identity.js";

const KEY = `privkey:${"ab".repeat(32)}`;
const encode = (value: unknown) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64");
/** The shape tailscaled 1.x writes after a sign-in. Every key is made up. */
const login = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    _machinekey: encode(KEY),
    _profiles: encode({ "0a1b": { ID: "0a1b", Key: "profile-0a1b" } }),
    "_current-profile": encode("profile-0a1b"),
    "profile-0a1b": encode({ Config: { PrivateNodeKey: KEY }, RunSSH: true }),
    ...overrides,
  });

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function volume() {
  const root = mkdtempSync(path.join(tmpdir(), "ork-worker-identity-"));
  directories.push(root);
  const state = path.join(root, ".ork-worker");
  let boots = 0;
  /** A new container: the volume stays, the runtime directory is new. */
  const boot = () => {
    const runtime = path.join(root, `run-${boots++}`);
    mkdirSync(runtime, { mode: 0o700 });
    const paths = { state, runtime };
    const prepared = prepareIdentity(paths);
    const { token } = JSON.parse(readFileSync(path.join(runtime, "gateway-auth.json"), "utf8"));
    return {
      ...prepared,
      paths,
      token: token as string,
      unsaved: readdirSync(runtime).includes(UNSAVED_MARKER),
    };
  };
  /** A worker that signed in and paired. */
  const established = () => {
    const first = boot();
    writeFileSync(tailscaleStateFile(state), login(), { mode: 0o600 });
    recordPairing(first.token, state);
    return first;
  };
  return { root, state, boot, established, auth: path.join(state, "gateway-auth.json") };
}

const mode = (file: string) => lstatSync(file).mode & 0o777;

describe("a worker's saved identity", () => {
  test("a new container on the same volume keeps the token and the sign-in, all private", () => {
    const { state, boot, established, auth } = volume();
    const first = established();
    expect(first.messages).toEqual([
      IDENTITY_MESSAGES.signInMissing,
      IDENTITY_MESSAGES.pairingMissing,
    ]);
    expect(first.token).toMatch(/^orkworker_[\w-]{43}$/);
    for (let restart = 0; restart < 2; restart++) {
      const next = boot();
      expect(next).toMatchObject({
        token: first.token,
        signIn: "login",
        messages: [],
        unsaved: false,
      });
      expect(pairingSaved(next.paths)).toBe(true);
      expect(mode(path.join(next.paths.runtime, "gateway-auth.json"))).toBe(0o600);
    }
    expect(readFileSync(tailscaleStateFile(state), "utf8")).toBe(login());
    for (const directory of [state, tailscaleDirectory(state)]) expect(mode(directory)).toBe(0o700);
    for (const file of [auth, path.join(state, "paired"), tailscaleStateFile(state)])
      expect(mode(file)).toBe(0o600);
    // The note about pairing is no second copy of the credential.
    expect(readFileSync(path.join(state, "paired"), "utf8")).not.toContain(first.token);
  });

  test("a token nobody redeemed still needs pairing", () => {
    const { boot, state } = volume();
    const first = boot();
    expect(pairingSaved(first.paths)).toBe(false);
    recordPairing("orkworker_" + "x".repeat(43), state);
    const second = boot();
    expect(second.token).toBe(first.token);
    expect(pairingSaved(second.paths)).toBe(false);
    expect(second.messages).toContain(IDENTITY_MESSAGES.pairingMissing);
  });

  const outside = (root: string, contents: string) => {
    const file = path.join(root, "outside");
    writeFileSync(file, contents, { mode: 0o600 });
    return file;
  };
  const replaceFile: Record<string, (file: string, root: string) => void> = {
    "a symbolic link": (file, root) => {
      const target = outside(root, readFileSync(file, "utf8"));
      rmSync(file);
      symlinkSync(target, file);
    },
    "a hard link": (file, root) => linkSync(file, path.join(root, "second-name")),
    "readable by the group": (file) => chmodSync(file, 0o640),
    "readable by others": (file) => chmodSync(file, 0o604),
    "a directory": (file) => {
      rmSync(file);
      mkdirSync(file, { mode: 0o700 });
    },
    truncated: (file) => writeFileSync(file, readFileSync(file, "utf8").slice(0, 25)),
    garbage: (file) => writeFileSync(file, "\0\x01 secret-canary"),
  };
  for (const [name, damage] of Object.entries(replaceFile)) {
    test(`a saved token that is ${name} is replaced, and the sign-in stays`, () => {
      const { root, boot, established, auth } = volume();
      const first = established();
      damage(auth, root);
      const next = boot();
      expect(next.token).not.toBe(first.token);
      expect(next.messages).toEqual([IDENTITY_MESSAGES.pairingUnusable]);
      expect(next.signIn).toBe("login");
      expect(pairingSaved(next.paths)).toBe(false);
      expect(lstatSync(auth).isFile()).toBe(true);
      expect(mode(auth)).toBe(0o600);
      expect(boot().token).toBe(next.token);
      // Whatever a link pointed at is not the worker's to change.
      if (name === "a symbolic link")
        expect(readFileSync(path.join(root, "outside"), "utf8")).toContain(first.token);
    });

    test(`a saved sign-in that is ${name} is removed, and the pairing stays`, () => {
      const { root, state, boot, established } = volume();
      const first = established();
      damage(tailscaleStateFile(state), root);
      const next = boot();
      expect(next).toMatchObject({
        token: first.token,
        signIn: "none",
        messages: [IDENTITY_MESSAGES.signInUnusable],
        unsaved: false,
      });
      expect(readdirSync(tailscaleDirectory(state))).toEqual([]);
      expect(pairingSaved(next.paths)).toBe(true);
    });
  }

  test("an unsafe directory is replaced as a whole", () => {
    for (const damage of ["mode", "link"] as const) {
      const { root, state, boot, established } = volume();
      const first = established();
      if (damage === "mode") chmodSync(state, 0o755);
      else {
        const elsewhere = path.join(root, "elsewhere");
        mkdirSync(elsewhere, { mode: 0o700 });
        writeFileSync(
          path.join(elsewhere, "gateway-auth.json"),
          readFileSync(path.join(state, "gateway-auth.json")),
          { mode: 0o600 },
        );
        rmSync(state, { recursive: true });
        symlinkSync(elsewhere, state);
      }
      const next = boot();
      expect(next.token).not.toBe(first.token);
      expect(next.messages).toEqual([
        IDENTITY_MESSAGES.signInUnusable,
        IDENTITY_MESSAGES.pairingUnusable,
      ]);
      expect(lstatSync(state).isDirectory()).toBe(true);
      expect(mode(state)).toBe(0o700);
      if (damage === "link")
        expect(readdirSync(path.join(root, "elsewhere"))).toEqual(["gateway-auth.json"]);
    }
  });

  test("a link planted beside the Tailscale state discards that state", () => {
    const { root, state, boot, established } = volume();
    established();
    symlinkSync(root, path.join(tailscaleDirectory(state), "certs"));
    expect(boot()).toMatchObject({ signIn: "none", messages: [IDENTITY_MESSAGES.signInUnusable] });
    expect(readdirSync(tailscaleDirectory(state))).toEqual([]);
  });

  test("a volume that cannot be written still gets a worker, for this boot only", () => {
    if (process.getuid?.() === 0) return;
    const { root, state } = volume();
    const runtime = path.join(root, "run");
    const home = path.join(root, "home");
    mkdirSync(runtime, { mode: 0o700 });
    mkdirSync(home, { mode: 0o500 });
    const prepared = prepareIdentity({ state: path.join(home, ".ork-worker"), runtime });
    expect(prepared.signIn).toBe("none");
    expect(prepared.messages[0]).toBe(IDENTITY_MESSAGES.unsaved);
    expect(readdirSync(runtime).sort()).toEqual(["gateway-auth.json", UNSAVED_MARKER].sort());
    expect(() => lstatSync(state)).toThrow();
  });

  test("a second supervisor in one runtime directory fails", () => {
    const { boot } = volume();
    const { paths } = boot();
    expect(() => prepareIdentity(paths)).toThrow();
  });

  test("reset leaves nothing, and a rejected sign-in goes alone", () => {
    const { state, boot, established } = volume();
    const first = established();
    expect(discardSignIn(state)).toBe(true);
    expect(boot()).toMatchObject({ token: first.token, signIn: "none" });
    expect(forgetIdentity(state)).toBe(true);
    expect(() => lstatSync(state)).toThrow();
    expect(forgetIdentity(state)).toBe(true);
    expect(boot().token).not.toBe(first.token);
  });

  const savedPreferences = (state: string) => {
    const file = JSON.parse(readFileSync(tailscaleStateFile(state), "utf8"));
    return Buffer.from(file["profile-0a1b"], "base64").toString();
  };

  test("the SSH choice reaches the saved sign-in without a daemon, and changes nothing else", () => {
    const { state, boot, established } = volume();
    const first = established();
    // A 64-bit ID, and a name that looks like the preference.
    const preferences = (ssh: string) =>
      `{"Hostname":"\\"RunSSH\\":true",${ssh}"Config":{"PrivateNodeKey":"${KEY}","UserProfile":{"ID":9223372036854775807}}}`;
    const save = (ssh: string) =>
      writeFileSync(
        tailscaleStateFile(state),
        login({ "profile-0a1b": encode(preferences(ssh)), "profile-gone": null }),
        { mode: 0o600 },
      );
    save('"RunSSH": true,');
    expect(saveSshChoice(false, state)).toBe(true);
    expect(savedPreferences(state)).toBe(preferences('"RunSSH":false,'));
    expect(mode(tailscaleStateFile(state))).toBe(0o600);
    expect(boot()).toMatchObject({ token: first.token, signIn: "login", messages: [] });
    expect(saveSshChoice(true, state)).toBe(true);
    expect(savedPreferences(state)).toBe(preferences('"RunSSH":true,'));
    save("");
    expect(saveSshChoice(false, state)).toBe(true);
    expect(savedPreferences(state)).toStartWith('{"RunSSH":false,');
    expect(readdirSync(tailscaleDirectory(state))).toEqual(["tailscaled.state"]);
  });

  test("an SSH choice needs no sign-in, and fails when it cannot be saved", () => {
    const { state, boot, established } = volume();
    expect(saveSshChoice(false, state)).toBe(true);
    boot();
    expect(saveSshChoice(false, state)).toBe(true);
    expect(readdirSync(tailscaleDirectory(state))).toEqual([]);
    established();
    // The next boot discards this one, whatever it says about SSH.
    writeFileSync(tailscaleStateFile(state), "garbage", { mode: 0o600 });
    expect(saveSshChoice(false, state)).toBe(true);
    expect(readFileSync(tailscaleStateFile(state), "utf8")).toBe("garbage");
    if (process.getuid?.() === 0) return;
    writeFileSync(tailscaleStateFile(state), login(), { mode: 0o600 });
    chmodSync(tailscaleDirectory(state), 0o500);
    expect(saveSshChoice(false, state)).toBe(false);
    chmodSync(tailscaleDirectory(state), 0o700);
    expect(JSON.parse(savedPreferences(state)).RunSSH).toBe(true);
  });

  test("recording a pairing without a private directory writes nothing", () => {
    const { root, state } = volume();
    recordPairing("orkworker_" + "x".repeat(43), state);
    expect(readdirSync(root)).toEqual([]);
  });
});

describe("Tailscale's own state", () => {
  test("tells a sign-in, a fresh daemon and damage apart", () => {
    expect(savedSignIn(login())).toBe("login");
    expect(savedSignIn(login({ "_some-later-key": encode("x") }))).toBe("login");
    // A cleared key. tailscaled 1.104.7 reads null like an absent key.
    expect(savedSignIn(login({ "profile-9c9c": null }))).toBe("login");
    expect(savedSignIn(login({ "_current-profile": null }))).toBe("none");
    expect(savedSignIn(login({ "profile-0a1b": null }))).toBe("none");
    for (const none of ["", "{}", JSON.stringify({ _machinekey: encode(KEY) })])
      expect(savedSignIn(none)).toBe("none");
    // Signed out: the profile stays, with an empty node key.
    const signedOut = encode({ Config: { PrivateNodeKey: `privkey:${"0".repeat(64)}` } });
    expect(savedSignIn(login({ "profile-0a1b": signedOut }))).toBe("none");
    for (const damaged of [
      "[]",
      "null",
      login().slice(0, -9),
      login({ _machinekey: encode("privkey:zz") }),
      login({ _machinekey: "not base64!" }),
      login({ _machinekey: 7 }),
      login({ "profile-9c9c": 7 }),
      login({ _profiles: encode("{") }),
      login({ "profile-0a1b": encode("{") }),
      login({ "profile-0a1b": undefined }),
    ])
      expect(savedSignIn(damaged)).toBe("damaged");
  });

  test("only a definite answer from the daemon decides", () => {
    expect(signInStatus({ BackendState: "Running" })).toBe("saved");
    expect(signInStatus({ BackendState: "NeedsLogin" })).toBe("needed");
    for (const undecided of [{ BackendState: "NoState" }, { BackendState: "Starting" }, null, "x"])
      expect(signInStatus(undecided)).toBeNull();
  });
});
