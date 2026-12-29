import { expect, mock, test } from "bun:test";
import { clientEnvironmentFixture } from "@/test/environments-results";
import type { Environment } from "@/types";
import { clearUnreadSessions, markEnvironmentRead, type UnreadOwner } from "./unread-clearing";

const T1 = "2026-12-22T10:00:00.000Z";
const T2 = "2026-12-22T11:00:00.000Z";
const T3 = "2026-12-22T12:00:00.000Z";

type Entry = NonNullable<Environment["unreadSessionEntries"]>[number];
const failed = (sessionKey: string, activityAt: string): Entry => ({
  sessionKey,
  reason: "agent_failed",
  activityAt,
});

/** The backend's rules for `set_environment_unread`, which refuses a stale token. */
function owner(fields: Partial<Environment>, beforeWrite?: (record: Environment) => void) {
  let record = clientEnvironmentFixture({ id: "env-1", hasUnreadWork: true, ...fields });
  const setEnvironmentUnread = mock<UnreadOwner["setEnvironmentUnread"]>(
    async (_id, _unread, token, sessionKeys) => {
      const interrupt = beforeWrite;
      beforeWrite = undefined;
      record = { ...record };
      interrupt?.(record);
      if (token !== undefined && token !== (record.lastActivityAt ?? null)) return record;
      let sessions = record.unreadSessionEntries ?? [];
      let reason = record.unreadEnvironmentReason;
      if (token === undefined && sessionKeys === undefined) {
        sessions = [];
        reason = undefined;
        record.unreadSessionOverflow = undefined;
      } else {
        sessions = sessions.filter(({ sessionKey }) => !sessionKeys?.includes(sessionKey));
        if (!sessionKeys?.length) reason = undefined;
      }
      record.unreadSessionEntries = sessions;
      record.unreadEnvironmentReason = reason;
      record.hasUnreadWork = !!sessions.length || !!reason || !!record.unreadSessionOverflow;
      return record;
    },
  );
  return {
    setEnvironmentUnread,
    getEnvironment: async () => record,
    left: () => ({
      unread: record.hasUnreadWork,
      sessions: (record.unreadSessionEntries ?? []).map(({ sessionKey }) => sessionKey),
      environment: record.unreadEnvironmentReason,
    }),
  };
}
const nothing = { unread: false, sessions: [], environment: undefined };

test("marking as read clears every session and the environment's own work", async () => {
  const machine = owner({
    lastActivityAt: T2,
    unreadSessionEntries: [failed("a", T1), failed("b", T2)],
    unreadEnvironmentReason: "marked_unread",
  });
  await markEnvironmentRead(machine, "env-1", T2);
  expect(machine.left()).toEqual(nothing);
});

test("a failure recorded after the menu opened stays unread, also while the clear is sent", async () => {
  const seenBefore = owner({
    lastActivityAt: T3,
    unreadSessionEntries: [failed("a", T1), failed("new", T3)],
    unreadEnvironmentReason: "agent_failed",
    unreadEnvironmentFailureAt: T3,
  });
  await markEnvironmentRead(seenBefore, "env-1", T2);
  expect(seenBefore.left()).toEqual({
    unread: true,
    sessions: ["new"],
    environment: "agent_failed",
  });

  const racing = owner(
    {
      lastActivityAt: T2,
      unreadSessionEntries: [failed("a", T1)],
      unreadEnvironmentReason: "agent_failed",
      unreadEnvironmentFailureAt: T1,
    },
    (record) => {
      record.lastActivityAt = T3;
      record.unreadSessionEntries = [failed("a", T1), failed("new", T3)];
    },
  );
  await markEnvironmentRead(racing, "env-1", T2);
  // What the user saw is still cleared, by a second write with the new token.
  expect(racing.left()).toEqual({ unread: true, sessions: ["new"], environment: undefined });
});

test("activity that never settles is left after a few attempts", async () => {
  let tick = 0;
  const record = clientEnvironmentFixture({
    id: "env-1",
    hasUnreadWork: true,
    lastActivityAt: T1,
    unreadSessionEntries: [failed("a", T1)],
  });
  const setEnvironmentUnread = mock(async () => ({ ...record, lastActivityAt: `${++tick}` }));
  await markEnvironmentRead(
    { getEnvironment: async () => record, setEnvironmentUnread },
    "env-1",
    T1,
  );
  expect(setEnvironmentUnread.mock.calls.length).toBeLessThan(6);
});

test("work past the bound on sessions stays unread, with a failure that arrives meanwhile", async () => {
  const machine = owner(
    {
      unreadSessionOverflow: true,
      lastActivityAt: T2,
      unreadSessionEntries: [failed("a", T1)],
    },
    (record) => {
      record.lastActivityAt = T3;
      record.unreadSessionEntries = [failed("a", T1), failed("new", T3)];
    },
  );
  await markEnvironmentRead(machine, "env-1", T2);
  expect(machine.left()).toMatchObject({ unread: true, sessions: ["new"] });

  const settled = owner({
    unreadSessionOverflow: true,
    lastActivityAt: T2,
    unreadSessionEntries: [failed("a", T1)],
  });
  await markEnvironmentRead(settled, "env-1", T2);
  expect(settled.left()).toMatchObject({ unread: true, sessions: [] });
  // Without a token a write clears whatever is there when it lands.
  for (const { setEnvironmentUnread } of [machine, settled])
    for (const [, , token] of setEnvironmentUnread.mock.calls) expect(token).toBeDefined();
});

test("a record that names only sessions, or is gone or read, is handled", async () => {
  const older = owner({ lastActivityAt: T1, unreadSessionKeys: ["a"] });
  await markEnvironmentRead(older, "env-1", T1);
  expect(older.setEnvironmentUnread.mock.calls[0]).toEqual(["env-1", false, T1, ["a"]]);
  const read = owner({ hasUnreadWork: false });
  await markEnvironmentRead(read, "env-1", T1);
  expect(read.setEnvironmentUnread).not.toHaveBeenCalled();
  expect(
    await markEnvironmentRead({ ...read, getEnvironment: async () => null }, "env-1", T1),
  ).toBeNull();
});

test("a closed tab's failure is cleared alone, and not a newer one in the same session", async () => {
  const machine = owner({
    lastActivityAt: T2,
    unreadSessionEntries: [failed("a", T1), failed("b", T1), failed("c", T2)],
    unreadEnvironmentReason: "agent_failed",
  });
  await clearUnreadSessions(machine, "env-1", [
    { sessionKey: "a", at: T1 },
    { sessionKey: "c", at: T1 },
    { sessionKey: "missing" },
  ]);
  expect(machine.left()).toEqual({
    unread: true,
    sessions: ["b", "c"],
    environment: "agent_failed",
  });
});
