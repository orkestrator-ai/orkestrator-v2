import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup } from "@testing-library/react";
import * as federation from "@/components/federation/FederationProvider";
import { onGlobalSettingsRequest } from "@/lib/settings-navigation";
import { agentMailStore } from "@/stores/agentMailStore";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  mockToastDismiss,
  mockToastError,
  resetSonnerMocks,
} from "../../../../../tests/mocks/sonner";
import { AGENT_MAIL_FULL_TOAST_ID, AgentMailFullNotice } from "./AgentMailFullNotice";

type ErrorToast = [
  title: string,
  options: {
    id: string;
    description: string;
    duration: number;
    action: { label: string; onClick: (event: { preventDefault: () => void }) => void };
  },
];

const mail = () => appCommandStore(agentMailStore).getState();
/** What the backend's summary says about room, as a change event re-reads it. */
function summary(storeFullSince?: string, revision = 1) {
  act(() =>
    mail().setSummary({ revision, mailboxes: [], ...(storeFullSince ? { storeFullSince } : {}) }),
  );
}

beforeEach(() => {
  resetSonnerMocks();
  mail().clear();
});
afterEach(() => {
  cleanup();
  mock.restore();
  mail().clear();
});

test("says nothing while mail works", () => {
  renderInAppCommandScope(<AgentMailFullNotice />);
  summary();
  expect(mockToastError).not.toHaveBeenCalled();
  expect(mockToastDismiss).not.toHaveBeenCalled();
});

test("shows one lasting alert naming the problem and what to do, however often it is reported", () => {
  renderInAppCommandScope(<AgentMailFullNotice />);
  const since = "2026-01-01T00:00:00.000Z";
  for (let revision = 1; revision <= 5; revision += 1) summary(since, revision);

  expect(mockToastError).toHaveBeenCalledTimes(1);
  const [title, options] = mockToastError.mock.calls[0] as ErrorToast;
  expect(title).toBe("Agent mail is full");
  expect(options.id).toBe(AGENT_MAIL_FULL_TOAST_ID);
  expect(options.duration).toBe(Infinity);
  expect(options.description).toContain("Check that delivery isn't paused");
  expect(options.description).toContain("delete environments you've finished with");
});

test("clears when mail works again, at the same store revision, and returns if it fills anew", () => {
  renderInAppCommandScope(<AgentMailFullNotice />);
  summary("2026-01-01T00:00:00.000Z");
  summary();
  expect(mockToastDismiss).toHaveBeenCalledTimes(1);
  expect(mockToastDismiss).toHaveBeenCalledWith(AGENT_MAIL_FULL_TOAST_ID);
  summary("2026-01-02T00:00:00.000Z");
  expect(mockToastError).toHaveBeenCalledTimes(2);
});

test("clears when messaging is turned off", () => {
  renderInAppCommandScope(<AgentMailFullNotice />);
  summary("2026-01-01T00:00:00.000Z");
  act(() => mail().clear());
  expect(mockToastDismiss).toHaveBeenCalledWith(AGENT_MAIL_FULL_TOAST_ID);
});

test("its action opens the command node's Messaging settings and leaves the alert up", () => {
  renderInAppCommandScope(<AgentMailFullNotice />);
  summary("2026-01-01T00:00:00.000Z");
  const [, { action }] = mockToastError.mock.calls[0] as ErrorToast;
  const opened: unknown[] = [];
  const stop = onGlobalSettingsRequest((...request) => opened.push(request));
  const preventDefault = mock(() => undefined);
  action.onClick({ preventDefault });
  stop();
  expect(opened).toEqual([["messaging", null]]);
  expect(preventDefault).toHaveBeenCalledTimes(1);
});

test("names the machine when several are in view", () => {
  const real = federation.useFederationScope;
  spyOn(federation, "useFederationScope").mockImplementation(() => ({
    ...real(),
    supported: true,
    enabled: true,
    boundMachine: { name: "workshop", colorToken: "teal" },
  }));
  renderInAppCommandScope(<AgentMailFullNotice />);
  summary("2026-01-01T00:00:00.000Z");
  expect(mockToastError.mock.calls[0]?.[0]).toBe("Agent mail is full on workshop (command node)");
});
