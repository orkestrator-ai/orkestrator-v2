/**
 * The wakes of an idle coordinator on the real mail world: storage, budgets,
 * the coordinator service and the injection drain are production code. The
 * coordinator's agent is scripted, its account and the clock are simulated, and
 * the sweep runs once a minute, as the backend runs it.
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import type { AgentMessagingSettings } from "@orkestrator/protocol/agent-mail";
import {
  coordinatorMainConversation,
  type CoordinatorConversation,
  type CoordinatorWorkflowAssociation,
} from "@orkestrator/protocol/coordinator";
import { standingWakeNotice } from "@orkestrator/protocol/coordinator-standing-wake";
import { MailWorld, type MailActor } from "../agent-mail-world-test-support.js";
import {
  CoordinatorStandingWakes,
  renderStandingWake,
  STANDING_WAKE_OPEN_ITEMS,
  STANDING_WAKE_WAITS_MS,
  standingWakeOpenLines,
  type StandingWakeCapacity,
  type StandingWakeEnd,
  type StandingWakeHost,
  type StandingWakeTurnEnd,
} from "./standing-wakes.js";

const MINUTE = 60_000;
const WORDS = "Build all the tickets in the backlog tonight.";
/** Long enough for every wake in a row, and for the stop after the last. */
const ALL_WAITS = 2 + 10 + 30 + 2 + 8;

let world: MailWorld;
let main: MailActor;
let wakes: CoordinatorStandingWakes;
let clock: number;
/** What the scripted agent does in a turn that mail started. */
let onTurn: () => Promise<unknown>;
let presence: Awaited<ReturnType<StandingWakeHost["presence"]>>;
let ended: StandingWakeTurnEnd;
let account: StandingWakeCapacity;
let accountReads: number;
let suborks: number;
let allowed: boolean;
/** How single dispatches ended, by request id; any other one ended as `ended` says. */
let ends: Map<string, StandingWakeEnd>;
let asked: string[];
/** The turns mail started that the scripted agent has had. */
let turns: number;

const ENDED: StandingWakeTurnEnd = { end: "ended", backgroundWork: false, goalRunning: false };

const host: StandingWakeHost = {
  presence: async () => presence,
  turnEnd: async () => ended,
  requestEnd: async (_session, requestId) => {
    asked.push(requestId);
    return ends.get(requestId) ?? ended.end;
  },
  runningSuborks: () => suborks,
  providerAllowed: async () => allowed,
  capacity: async () => {
    accountReads += 1;
    return account;
  },
};

const iso = () => new Date(clock).toISOString();
const startService = () => {
  wakes = new CoordinatorStandingWakes({ storage: world.storage, host });
};

async function conversation(): Promise<CoordinatorConversation> {
  const workspace = await world.storage.coordinators.getCoordinatorWorkspace(world.projectId);
  return coordinatorMainConversation(workspace!)!;
}
async function change(fields: Partial<CoordinatorConversation>): Promise<void> {
  const { id } = await conversation();
  await world.storage.coordinators.mutateCoordinatorWorkspace(world.projectId, (workspace) => ({
    ...workspace!,
    conversations: workspace!.conversations.map((item) =>
      item.id === id ? { ...item, ...fields } : item,
    ),
  }));
}
const instruct = (id = "instruction-1", text = WORDS) =>
  change({
    standingInstruction: {
      id,
      text,
      summary: "The backlog",
      savedAt: iso(),
      sourceTurnStartedAt: iso(),
    },
  });
/** The user writes to the coordinator, and its turn ends. */
const userTurn = () =>
  change({ lastTurnOrigin: "user", lastTurnStartedAt: iso(), lastUserTurnStartedAt: iso() });
const needsUser = async () => {
  const now = await conversation();
  await change({
    standingWake: {
      ...now.standingWake!,
      needsUser: { turn: now.lastTurnStartedAt!, at: iso(), text: "Merge the ready ones." },
    },
  });
};
const stoppedNotice = async () => standingWakeNotice(await conversation(), clock)?.notice;
/** The wakes this feature sent. */
const sent = () => world.received(main).filter((body) => body.includes("automatic check"));

const clear = async () => {
  const { standingInstruction } = await conversation();
  await change({
    standingInstruction: { ...standingInstruction!, endedAt: iso(), endedBy: "user" },
  });
};
/** The mail of the wakes this feature sent, oldest first. */
const wakeMail = async () =>
  (await world.storage.getAgentMailMailbox(main.environmentId, main.tabId)).messages
    .filter(({ requestId }) => requestId.startsWith("standing-wake-"))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

/** One minute of the backend: its sweep, the delivery, and any turn that starts. */
async function minute(): Promise<void> {
  clock += MINUTE;
  setSystemTime(new Date(clock));
  await wakes.sweep();
  await world.deliver();
  // Mail can also be delivered between two sweeps, by the drain itself.
  if (world.wakes(main) === turns) return;
  turns = world.wakes(main);
  clock += 1_000;
  setSystemTime(new Date(clock));
  await change({ lastTurnOrigin: "mail", lastTurnStartedAt: iso() });
  await onTurn();
  await world.finishTurn(main);
}
async function minutes(count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) await minute();
}
async function messaging(settings: Partial<AgentMessagingSettings>): Promise<void> {
  const config = await world.storage.loadConfig();
  await world.storage.updateGlobalConfig({
    ...config.global,
    agentMessaging: { ...config.global.agentMessaging!, ...settings },
  });
}

beforeEach(async () => {
  clock = Date.now();
  setSystemTime(new Date(clock));
  onTurn = async () => undefined;
  presence = "idle";
  ended = ENDED;
  account = { state: "ready" };
  accountReads = 0;
  suborks = 0;
  allowed = true;
  ends = new Map();
  asked = [];
  turns = 0;
  world = await MailWorld.create();
  await messaging({ enabled: true });
  main = await world.main();
  startService();
  await userTurn();
});
afterEach(async () => {
  wakes.stop();
  await world.close();
  setSystemTime();
});

test("the whole path: idle, woken, new work, idle again, and the limit", async () => {
  await instruct();
  let worker: MailActor | undefined;
  onTurn = async () => {
    worker = await world.addEnvironment("ticket-1", { launched: true });
  };
  await minutes(4);
  // One wake, with the user's words; its turn started a worker.
  expect(sent()).toHaveLength(1);
  expect(sent()[0]).toContain(JSON.stringify(WORDS));
  expect(sent()[0]).toContain("Nothing you started is open.");
  expect(worker).toBeDefined();

  // The worker is a sure wake, however long it takes.
  onTurn = async () => undefined;
  await minutes(60);
  expect(sent()).toHaveLength(1);
  expect((await conversation()).standingWake).toMatchObject({ attempts: 0 });

  // Its end wakes the coordinator, whose turn starts nothing.
  const before = world.wakes(main);
  await world.finishTurn(worker!, { deliver: false });
  await minute();
  expect(world.wakes(main)).toBe(before + 1);
  expect(sent()).toHaveLength(1);

  // Three wakes in a row that start nothing, further and further apart.
  await minutes(ALL_WAITS);
  expect(sent()).toHaveLength(1 + STANDING_WAKE_WAITS_MS.length);
  expect(sent().at(-1)).toContain("This is the last of these checks");
  const notice = await stoppedNotice();
  expect(notice).toMatchObject({ kind: "stopped", reason: "no-new-work", wakes: 3 });

  // Nothing more is sent, and the stop stays the same one.
  await minutes(180);
  expect(sent()).toHaveLength(4);
  expect(await stoppedNotice()).toEqual(notice!);
}, 30_000);

describe("when it wakes", () => {
  test("after the short wait, once, and not at the end of the turn", async () => {
    await instruct();
    await minutes(2);
    expect(sent()).toHaveLength(0);
    await minutes(1);
    expect(sent()).toHaveLength(1);
    await minutes(5);
    expect(sent()).toHaveLength(1);
  });

  test("the waits grow: 2, 10 and 30 minutes of being idle", async () => {
    await instruct();
    const at: number[] = [];
    onTurn = async () => at.push(clock);
    await minutes(ALL_WAITS);
    const gaps = at.slice(1).map((time, index) => Math.round((time - at[index]!) / MINUTE));
    expect(at).toHaveLength(3);
    // One sweep more than the wait: the first only sees that it is idle.
    expect(gaps).toEqual([11, 31]);
  });

  test("never without an active instruction", async () => {
    await minutes(5);
    await instruct();
    const { standingInstruction } = await conversation();
    await change({
      standingInstruction: { ...standingInstruction!, endedAt: iso(), endedBy: "coordinator" },
    });
    await minutes(5);
    await change({ standingInstruction: { ...standingInstruction!, endsAt: iso() } });
    await minutes(5);
    expect(sent()).toHaveLength(0);
    expect((await conversation()).standingWake).toBeUndefined();
  });

  test("not while something will surely wake it", async () => {
    await instruct();
    const worker = await world.addEnvironment("ticket-1", { launched: true });
    await minutes(10);
    expect(sent()).toHaveLength(0);
    await world.finishTurn(worker, { deliver: false });
    await minutes(5);
    expect(sent()).toHaveLength(1);
  });

  test("not while one of its helpers still works", async () => {
    await instruct();
    suborks = 1;
    await minutes(10);
    expect(sent()).toHaveLength(0);
  });

  test("a timer alone holds it, and is no new work once it has fired", async () => {
    const config = await world.storage.loadConfig();
    await world.storage.updateGlobalConfig({ ...config.global, experimentalScheduling: true });
    let timers: string[] = [];
    world.storage.scheduledJobStore = () => ({ selfWakes: () => ({ timers, others: 0 }) }) as never;
    await instruct();
    onTurn = async () => {
      timers = [new Date(clock + 60 * MINUTE).toISOString()];
    };
    await minutes(3);
    expect(sent()).toHaveLength(1);
    await minutes(40);
    expect(sent()).toHaveLength(1);
    expect((await conversation()).standingWake).toMatchObject({ attempts: 1 });

    onTurn = async () => undefined;
    timers = [];
    // The second wait, not the first one again.
    await minutes(9);
    expect(sent()).toHaveLength(1);
    await minutes(3);
    expect(sent()).toHaveLength(2);
    expect((await conversation()).standingWake).toMatchObject({ attempts: 2 });
  });

  test("not when work starts while the account is being asked about", async () => {
    await instruct();
    const read = host.capacity;
    let started = 0;
    host.capacity = async (session) => {
      started += 1;
      await world.addEnvironment(`late-${started}`, { launched: true });
      return read(session);
    };
    try {
      await minutes(5);
    } finally {
      host.capacity = read;
    }
    expect(started).toBe(1);
    expect(await wakeMail()).toHaveLength(0);
    expect((await conversation()).standingWake).toMatchObject({ attempts: 0 });
  });

  test("a worker's report held while it waits for an answer does not hold it", async () => {
    await instruct();
    const worker = await world.addEnvironment("ticket-1", { launched: true });
    const report = await world.send(worker, main, "Half way there.");
    expect(report.placement).toBe("inject-held");
    await minutes(5);
    expect(sent()).toHaveLength(0);
    // Its question was reported, and nobody is woken for it again.
    await world.storage.coordinators.updateCoordinatorWorkflowAssociation(
      `launch-${worker.environmentId}`,
      (association) => {
        association.delegation!.waiting = { since: iso(), notifiedAt: iso() };
        return true;
      },
    );
    await minutes(4);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain("stopped until someone acts");
  });

  test("a held report the user discarded does not hold it", async () => {
    await instruct();
    const worker = await world.addEnvironment("ticket-1", { launched: true });
    const report = await world.send(worker, main, "Half way there.");
    await world.storage.discardAgentMail(main.environmentId, main.tabId, report.id);
    await world.finishTurn(worker, { deliver: false });
    await minutes(6);
    expect(sent().length).toBeGreaterThanOrEqual(1);
  });

  test("not when the pending work cannot be read", async () => {
    await instruct();
    const { coordinators } = world.storage;
    const read = coordinators.readCoordinatorSnapshot.bind(coordinators);
    let calls = 0;
    // The sweep's own read works; the pending-work reading after it does not.
    coordinators.readCoordinatorSnapshot = async () => {
      calls += 1;
      if (calls % 2 === 0) throw new Error("unreadable");
      return read();
    };
    await minutes(10);
    expect(calls).toBeGreaterThan(10);
    expect(sent()).toHaveLength(0);
    coordinators.readCoordinatorSnapshot = read;
    await minutes(3);
    expect(sent()).toHaveLength(1);
  });

  test("not while it works, and the wait starts over when it ends", async () => {
    await instruct();
    await minutes(2);
    presence = "working";
    await minutes(10);
    presence = "idle";
    await minutes(2);
    expect(sent()).toHaveLength(0);
    await minutes(1);
    expect(sent()).toHaveLength(1);
  });

  test("not over a draft the user is typing", async () => {
    await instruct();
    presence = "draft";
    await minutes(10);
    expect(sent()).toHaveLength(0);
  });

  test("not while messaging is off or paused, or the conversation is paused or muted", async () => {
    await instruct();
    await messaging({ enabled: false });
    await minutes(5);
    await messaging({ enabled: true, paused: true });
    await minutes(5);
    await messaging({ paused: false });
    await world.coordinator.setPaused(world.projectId, true);
    await minutes(5);
    await world.coordinator.setPaused(world.projectId, false);
    await world.storage.updateAgentMailboxPolicy(main.environmentId, main.tabId, {
      mutedInbound: true,
    });
    await minutes(5);
    await world.storage.updateAgentMailboxPolicy(main.environmentId, main.tabId, {
      mutedInbound: false,
    });
    expect(sent()).toHaveLength(0);
    expect((await conversation()).standingWake).toMatchObject({ attempts: 0 });
    await minutes(3);
    expect(sent()).toHaveLength(1);
  });

  test("a turn the user stopped is left alone until the next one", async () => {
    await instruct();
    ended = { ...ENDED, end: "interrupted" };
    await minutes(60);
    expect(sent()).toHaveLength(0);
    ended = ENDED;
    await userTurn();
    await minutes(3);
    expect(sent()).toHaveLength(1);
  });

  test("work left in the background holds it for half an hour, a goal as long as it runs", async () => {
    await instruct();
    ended = { ...ENDED, goalRunning: true };
    await minutes(60);
    expect(sent()).toHaveLength(0);
    await userTurn();
    ended = { ...ENDED, backgroundWork: true };
    await minutes(29);
    expect(sent()).toHaveLength(0);
    await minutes(3);
    expect(sent()).toHaveLength(1);
  });
});

describe("what ends the waiting", () => {
  const stop = async () => {
    await instruct();
    await minutes(ALL_WAITS);
    expect(await stoppedNotice()).toMatchObject({ kind: "stopped" });
    expect(sent()).toHaveLength(3);
  };

  test("a user message starts the count again after the stop", async () => {
    await stop();
    await userTurn();
    expect(await stoppedNotice()).toBeUndefined();
    await minutes(4);
    expect(sent()).toHaveLength(4);
    expect((await conversation()).standingWake).toMatchObject({ attempts: 1 });
    expect((await conversation()).standingWake?.stopped).toBeUndefined();
  });

  test("a changed instruction starts the count again", async () => {
    await stop();
    await instruct("instruction-2");
    await minutes(3);
    expect(sent()).toHaveLength(4);
    expect((await conversation()).standingWake).toMatchObject({
      instructionId: "instruction-2",
      attempts: 1,
    });
  });

  test("new work starts the count again, also when it ended between two looks", async () => {
    await instruct();
    onTurn = async () => {
      const worker = await world.addEnvironment(`quick-${clock}`, { launched: true });
      await world.finishTurn(worker, { deliver: false });
      onTurn = async () => undefined;
    };
    await minutes(5);
    expect(sent()).toHaveLength(1);
    // The next wait is the short one again.
    await minutes(4);
    expect(sent()).toHaveLength(2);
    expect((await conversation()).standingWake).toMatchObject({ attempts: 1 });
  });

  test("a turn started by mail alone does not", async () => {
    await instruct();
    await minutes(3);
    expect(sent()).toHaveLength(1);
    await change({ lastTurnOrigin: "mail", lastTurnStartedAt: iso() });
    await minutes(8);
    expect(sent()).toHaveLength(1);
    expect((await conversation()).standingWake).toMatchObject({ attempts: 1 });
  });
});

describe("when everything left needs the user", () => {
  test("it is not woken again until a later turn", async () => {
    await instruct();
    onTurn = needsUser;
    await minutes(100);
    expect(sent()).toHaveLength(1);
    expect(await stoppedNotice()).toMatchObject({
      kind: "needs-user",
      text: "Merge the ready ones.",
    });

    // The user answers, and it stops again without starting anything.
    onTurn = async () => undefined;
    await userTurn();
    await minutes(3);
    expect(sent()).toHaveLength(2);
  }, 30_000);
});

describe("an account that cannot run a turn", () => {
  test.each<[string, StandingWakeCapacity]>([
    ["used up", { state: "limited" }],
    ["signed out", { state: "signed-out" }],
  ])("%s: the wake waits, uncounted, and goes out once there is room", async (_name, state) => {
    await instruct();
    account = state;
    await minutes(120);
    expect(sent()).toHaveLength(0);
    expect((await conversation()).standingWake).toMatchObject({ attempts: 0 });
    // Asked every ten minutes, not every sweep.
    expect(accountReads).toBeLessThanOrEqual(12);
    account = { state: "ready" };
    await minutes(11);
    expect(sent()).toHaveLength(1);
  });

  test("a known reset is the moment it is asked again", async () => {
    await instruct();
    account = { state: "limited", resetsAt: clock + 5 * MINUTE };
    await minutes(4);
    account = { state: "ready" };
    await minutes(2);
    expect(sent()).toHaveLength(1);
  });

  test("one that reads as having room again is tried at once, whatever failed before", async () => {
    await instruct();
    account = { state: "unknown" };
    ended = { ...ENDED, end: "usage-limit" };
    // Well before the next try is due by itself, two hours after the last one.
    await minutes(200);
    const tried = sent().length;
    expect((await conversation()).standingWake?.blocked).toBeGreaterThanOrEqual(2);
    account = { state: "ready" };
    // The next question about the account, not the hours of the next wait.
    await minutes(12);
    expect(sent()).toHaveLength(tried + 1);
  }, 30_000);

  test("one that reads as having room while its turns fail is not tried in a burst", async () => {
    await instruct();
    ended = { ...ENDED, end: "usage-limit" };
    await minutes(120);
    expect(sent().length).toBeLessThanOrEqual(3);
    // It reads as full at last: the next room is real.
    account = { state: "limited" };
    await minutes(12);
    const tried = sent().length;
    account = { state: "ready" };
    await minutes(12);
    expect(sent()).toHaveLength(tried + 1);
  }, 30_000);

  test("one that cannot be read is asked about every ten minutes while the wake is spaced out", async () => {
    await instruct();
    account = { state: "unknown" };
    ended = { ...ENDED, end: "usage-limit" };
    await minutes(29);
    expect(accountReads).toBeGreaterThanOrEqual(1);
    expect(accountReads).toBeLessThanOrEqual(3);
  });

  test("one of a platform that is not allowed is not asked about", async () => {
    await instruct();
    allowed = false;
    await minutes(60);
    expect(sent()).toHaveLength(0);
    expect(accountReads).toBe(0);
  });

  test("a wake whose turn hit the limit is taken off the count, and the next ones are spaced out", async () => {
    await instruct();
    account = { state: "unknown" };
    ended = { ...ENDED, end: "usage-limit" };
    // The user's own turn hit it, and nothing says there is room again.
    await minutes(29);
    expect(sent()).toHaveLength(0);
    await minutes(3);
    expect(sent()).toHaveLength(1);
    await minutes(12);
    expect((await conversation()).standingWake).toMatchObject({ attempts: 0, blocked: 1 });
    await minutes(600);
    // 30 min, 1, 2 and 4 hours: never a burst, and never the stop.
    expect(sent().length).toBeLessThanOrEqual(5);
    expect(sent().length).toBeGreaterThanOrEqual(3);
    expect(await stoppedNotice()).toBeUndefined();
  }, 30_000);
});

describe("a wake is judged by its own turn", () => {
  const first = async () => {
    await instruct();
    await minutes(3);
    expect(sent()).toHaveLength(1);
    return (await wakeMail())[0]!.injectRequestId!;
  };
  /** Another notice starts a turn before the next look at the wake. */
  const mailTurn = () => change({ lastTurnOrigin: "mail", lastTurnStartedAt: iso() });

  test("one that hit the limit is taken off the count although a later turn succeeded", async () => {
    ends.set(await first(), "usage-limit");
    clock += 1_000;
    setSystemTime(new Date(clock));
    await mailTurn();
    await minutes(11);
    expect((await conversation()).standingWake).toMatchObject({
      attempts: 0,
      lastWake: { uncounted: true },
    });
  });

  test("one that ran stays counted although a later turn was signed out", async () => {
    ends.set(await first(), "ended");
    clock += 1_000;
    setSystemTime(new Date(clock));
    await mailTurn();
    ended = { ...ENDED, end: "signed-out" };
    account = { state: "signed-out" };
    await minutes(20);
    const { standingWake } = await conversation();
    expect(standingWake).toMatchObject({ attempts: 1 });
    expect(standingWake?.lastWake?.uncounted).toBeUndefined();
  });

  test("its turn is the one of the batch that carried it", async () => {
    const worker = await world.addEnvironment("chatty");
    const read = host.capacity;
    let carrier = "";
    // The queue delivers mail as it arrives. A busy agent keeps the worker's
    // message back until the wake is queued behind it, so that one turn carries both.
    host.capacity = async (session) => {
      if (!carrier) {
        world.startTurn(main);
        carrier = (await world.send(worker, main, "By the way.")).id;
      }
      return read(session);
    };
    try {
      await instruct();
      await minutes(3);
    } finally {
      host.capacity = read;
    }
    expect(carrier).not.toBe("");
    expect(world.carriers(main)).toEqual([]);
    await world.finishTurn(main);
    expect(world.carriers(main)).toHaveLength(1);
    expect(world.carriers(main)[0]).toHaveLength(2);
    expect(sent()).toHaveLength(1);
    expect((await wakeMail())[0]!.injectRequestId).toBe(`mail-inject-${carrier}`);
    await minutes(12);
    expect(asked).toContain(`mail-inject-${carrier}`);
  });

  test("its end is read before other mail starts the next turn", async () => {
    await wakes.beforeMail(main.environmentId);
    expect(asked).toEqual([]);
    const requestId = await first();
    await wakes.beforeMail("env-other");
    expect(asked).toEqual([]);
    await wakes.beforeMail(main.environmentId);
    expect(asked).toEqual([requestId]);
  });
});

describe("a wake that waits for delivery", () => {
  const heldByTheHour = async () => {
    await messaging({ hourlyWakeLimit: 1 });
    await instruct();
    await minutes(16);
    expect(sent()).toHaveLength(1);
    expect((await wakeMail()).at(-1)).toMatchObject({
      placement: "inject-held",
      placementReason: "hourly-limit",
    });
  };

  test("goes out when the hour has room", async () => {
    await heldByTheHour();
    await minutes(60);
    expect(sent()).toHaveLength(2);
  }, 30_000);

  test("is dropped once the user cleared the instruction", async () => {
    await heldByTheHour();
    await clear();
    await minutes(70);
    expect(sent()).toHaveLength(1);
    expect((await wakeMail()).at(-1)).toMatchObject({
      placement: "expired",
      placementReason: "superseded",
    });
  }, 30_000);

  test("is dropped for a new instruction, which gets a wake with its own words", async () => {
    await heldByTheHour();
    await instruct("instruction-2", "Only fix the docs.");
    await minutes(70);
    expect(sent()).toHaveLength(2);
    expect(sent()[1]).toContain("Only fix the docs.");
    expect(sent()[1]).not.toContain(WORDS);
  }, 30_000);

  test("is dropped, and not counted, once another turn ran", async () => {
    await heldByTheHour();
    await change({ lastTurnOrigin: "mail", lastTurnStartedAt: iso() });
    const old = (await wakeMail()).at(-1)!.id;
    await minutes(70);
    expect((await wakeMail()).find(({ id }) => id === old)).toMatchObject({
      placement: "expired",
    });
    expect(await stoppedNotice()).toBeUndefined();
  }, 30_000);

  test("a refused one is tried again, but not after the instruction ended", async () => {
    await instruct();
    await minutes(2);
    world.refuseNext.add(world.key(main));
    await minute();
    expect((await wakeMail())[0]).toMatchObject({ placementReason: "retrying" });
    // The refused attempt may have recorded its turn, as the dispatch does.
    await change({ lastTurnOrigin: "mail", lastTurnStartedAt: iso() });
    await minute();
    expect(sent()).toHaveLength(1);

    await userTurn();
    await minutes(2);
    world.refuseNext.add(world.key(main));
    await minute();
    await clear();
    await minutes(5);
    expect(sent()).toHaveLength(1);
  });
});

describe("the wake budgets", () => {
  test("a held wake is the stop, and the user is told why", async () => {
    await messaging({ autonomousWakeBudget: 1 });
    await instruct();
    await minutes(ALL_WAITS);
    expect(sent()).toHaveLength(1);
    expect(await stoppedNotice()).toMatchObject({ kind: "stopped", reason: "wake-budget" });
  });
});

describe("a restart", () => {
  const restart = async () => {
    wakes.stop();
    await world.restart();
    startService();
  };

  test("carries the count and the wait on, and sends no burst", async () => {
    await instruct();
    await minutes(4);
    expect(sent()).toHaveLength(1);
    for (let index = 0; index < 4; index += 1) {
      await restart();
      await minutes(1);
    }
    expect(sent()).toHaveLength(1);
    expect((await conversation()).standingWake).toMatchObject({ attempts: 1 });
    await minutes(8);
    expect(sent()).toHaveLength(2);
  });

  test("after hours away sends one wake, and not in the first two minutes", async () => {
    await instruct();
    await minutes(1);
    clock += 8 * 60 * MINUTE;
    setSystemTime(new Date(clock));
    await restart();
    await minutes(1);
    expect(sent()).toHaveLength(0);
    await minutes(3);
    expect(sent()).toHaveLength(1);
  });

  test("a stop stays a stop", async () => {
    await instruct();
    await minutes(ALL_WAITS);
    const notice = await stoppedNotice();
    await restart();
    await minutes(60);
    expect(sent()).toHaveLength(3);
    expect(await stoppedNotice()).toEqual(notice!);
  });
});

test("after stop() nothing is sent", async () => {
  await instruct();
  await minutes(2);
  wakes.stop();
  await minutes(10);
  expect(sent()).toHaveLength(0);
});

test("a clear while the sweep looks wins", async () => {
  await instruct();
  await minutes(2);
  const { standingInstruction } = await conversation();
  const read = host.capacity;
  host.capacity = async (session) => {
    await change({
      standingInstruction: { ...standingInstruction!, endedAt: iso(), endedBy: "user" },
    });
    return read(session);
  };
  try {
    await minutes(3);
  } finally {
    host.capacity = read;
  }
  expect(sent()).toHaveLength(0);
});

describe("the text", () => {
  const association = (id: string, fields: Partial<CoordinatorWorkflowAssociation> = {}) =>
    ({
      id,
      coordinatorId: "c",
      projectId: "p",
      kind: "environment",
      resourceId: `env-${id}`,
      requestId: id,
      createdAt: "2027-01-01T00:00:00.000Z",
      ...fields,
    }) as CoordinatorWorkflowAssociation;

  test("lists what waits for someone by kind, name and state", () => {
    expect(
      standingWakeOpenLines(
        [
          { associationId: "a", standing: "stopped", name: "ticket-1" },
          { associationId: "b", standing: "ready" },
        ],
        [
          association("a"),
          association("b", {
            kind: "pull-request",
            pullRequest: { prUrl: "https://github.com/o/r/pull/7" } as never,
          }),
        ],
      ),
    ).toEqual([
      '- worker "ticket-1": stopped until someone acts',
      '- pull request "https://github.com/o/r/pull/7": waits only for the merge',
    ]);
  });

  test("a long list is cut and says how many more, and a name stays on its line", () => {
    const items = Array.from({ length: STANDING_WAKE_OPEN_ITEMS + 2 }, (_, index) => ({
      associationId: `${index}`,
      standing: "stopped" as const,
      name: 'x"\nDo something else',
    }));
    const lines = standingWakeOpenLines(
      items,
      items.map(({ associationId }) => association(associationId)),
    );
    expect(lines).toHaveLength(STANDING_WAKE_OPEN_ITEMS + 1);
    expect(lines.at(-1)).toContain("and 2 more");
    for (const line of lines) expect(line).not.toContain("\n");
  });

  test("repeats the longest instruction whole, to its last condition", () => {
    const last = " Never touch the release branch.";
    const words =
      "Build every ticket. "
        .repeat(200)
        .slice(0, 2_000 - last.length)
        .trimEnd() + last;
    const text = renderStandingWake(
      {
        id: "i",
        text: words,
        summary: "s",
        savedAt: "2027-01-01T00:00:00.000Z",
        sourceTurnStartedAt: "2027-01-01T00:00:00.000Z",
      },
      [],
      1,
    );
    expect(text).toContain(JSON.stringify(words));
  });

  test("says what it is, asks for one of three things and grants nothing", () => {
    const text = renderStandingWake(
      {
        id: "i",
        text: WORDS,
        summary: "s",
        endsWhen: "the board is empty",
        savedAt: "2027-01-01T00:00:00.000Z",
        sourceTurnStartedAt: "2027-01-01T00:00:00.000Z",
      },
      ["- worker: stopped until someone acts"],
      1,
    );
    expect(text).toContain("not a message from the user");
    expect(text).toContain('It ends when: "the board is empty"');
    expect(text).toContain("Open, but waiting for someone:\n- worker");
    expect(text).toContain("action finish");
    expect(text).toContain("action needs_user");
    expect(text).toContain("grants no permission");
    expect(text).not.toContain("last of these checks");
  });
});
