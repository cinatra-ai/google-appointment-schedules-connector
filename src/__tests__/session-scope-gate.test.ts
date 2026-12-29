/**
 * Security proof, by behaviour: every named action that touches a person's
 * appointment schedules or calendar list works for the SESSION user only.
 *
 * The test activates the connector with a fake host that records every call on
 * a host port (the network included), takes each handler from what
 * `register(ctx)` REGISTERED, and calls it with an input that names ANOTHER
 * user. For each handler:
 *   - nobody is signed in: the handler rejects and the session read is the only
 *     recorded call (so it also comes first and is awaited);
 *   - the session cannot be read: the same;
 *   - somebody is signed in: the store or calendar call IS reached, for the
 *     session user, and the other user's id reaches no port at all.
 *
 * `bookingPageGuideReady` is left out on purpose: it is the Help tab's
 * always-ready probe and touches no state.
 *
 * Where it runs: this repository's own CI skips its tests (it declares host
 * packages as optional peers), and the host's extension suites run them at the
 * commit the host pins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _resetGoogleAppointmentSchedulesDepsForTests } from "../deps";
import * as registerModule from "../register";

const SESSION_USER = "session-user";
const OTHER_USER = "other-user";
const SESSION_STORE = `google_appointment_schedules_user:${SESSION_USER}`;
const SAVED = {
  id: "saved",
  title: "Intro call",
  bookingPageUrl: "https://calendar.app.google/saved",
  calendarId: "primary@example.com",
  calendarSummary: "Primary",
};

type Handler = (input: unknown) => Promise<unknown>;

/** Every call on a host port, in order. */
let calls: Array<{ port: string; args: unknown[] }> = [];
const callsOf = (port: string) => calls.filter((call) => call.port === port);

/** A host port method that records its call before it answers. */
function recording(port: string, answer: (...args: never[]) => unknown) {
  return (...args: unknown[]) => {
    calls.push({ port, args });
    return answer(...(args as never[]));
  };
}

/** Activate the connector on the fake host and return the registered handler. */
function registeredHandler(actionId: string, session: () => unknown): Handler {
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": {
      read: recording("store.read", () => ({ schedules: [SAVED] })),
      // Recorded with the row the change makes, so the tests see what is stored.
      update: (id: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
        recording("store.update", () => {})(id, change({ schedules: [SAVED] }));
      },
    },
    "@cinatra-ai/host:google-oauth": {
      apiFetch: recording("google.apiFetch", async () => ({
        items: [
          { id: "primary@example.com", summary: "Primary", primary: true },
          { id: "team@example.com", summary: "Team" },
        ],
      })),
    },
  };
  const actions: Array<{ id: string; handler: Handler }> = [];
  registerModule.register({
    capabilities: {
      registerProvider: () => {},
      resolveProviders: (capability: string) =>
        services[capability] ? [{ packageName: "host", impl: services[capability] }] : [],
    },
    authSession: {
      getActor: recording("session.getActor", async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return session();
      }),
    },
    ui: { registerAction: (action: { id: string; handler: Handler }) => actions.push(action) },
  } as unknown as Parameters<typeof registerModule.register>[0]);

  const matches = actions.filter((action) => action.id === actionId);
  expect(matches, `"${actionId}" is registered exactly once`).toHaveLength(1);
  calls = [];
  return matches[0]!.handler;
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    recording("network.fetch", async () => new Response("<title>Team call</title>")),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  _resetGoogleAppointmentSchedulesDepsForTests();
});

const PER_USER_ACTIONS = [
  { actionId: "listAppointmentSchedules", input: {}, reaches: "store.read" },
  { actionId: "deleteAppointmentSchedule", input: { id: "saved" }, reaches: "store.update" },
  { actionId: "listCalendars", input: {}, reaches: "google.apiFetch" },
  {
    actionId: "addSchedule",
    input: { bookingPageUrl: "https://calendar.app.google/new", calendarId: "team@example.com" },
    reaches: "store.update",
  },
];

describe.each(PER_USER_ACTIONS)("$actionId works for the session user only", ({ actionId, input, reaches }) => {
  const foreignInput = { ...input, userId: OTHER_USER };

  it("rejects and touches nothing when nobody is signed in", async () => {
    const handler = registeredHandler(actionId, () => null);
    await expect(handler(foreignInput)).rejects.toThrow(/no authenticated session user/);
    expect(calls).toEqual([{ port: "session.getActor", args: [] }]);
  });

  it("rejects and touches nothing when the session cannot be read", async () => {
    const handler = registeredHandler(actionId, () => {
      throw new Error("session unavailable");
    });
    await expect(handler(foreignInput)).rejects.toThrow("session unavailable");
    expect(calls).toEqual([{ port: "session.getActor", args: [] }]);
  });

  it("acts for the session user, never for the user the input names", async () => {
    const handler = registeredHandler(actionId, () => ({ userId: SESSION_USER }));
    await handler(foreignInput);
    expect(calls[0]).toEqual({ port: "session.getActor", args: [] });
    expect(callsOf(reaches)).not.toHaveLength(0);
    for (const call of [...callsOf("store.read"), ...callsOf("store.update")]) {
      expect(call.args[0]).toBe(SESSION_STORE);
    }
    for (const call of callsOf("google.apiFetch")) {
      expect(call.args[1]).toMatchObject({ userId: SESSION_USER });
    }
    expect(JSON.stringify(calls)).not.toContain(OTHER_USER);
  });
});

describe("the appointment-schedules action surface", () => {
  it("addSchedule stores the calendar the person chose", async () => {
    const handler = registeredHandler("addSchedule", () => ({ userId: SESSION_USER }));
    await expect(
      handler({
        bookingPageUrl: "https://calendar.app.google/new",
        calendarId: "team@example.com",
      }),
    ).resolves.toEqual({ banner: "saved" });
    expect(callsOf("store.update").at(-1)?.args).toEqual([
      SESSION_STORE,
      expect.objectContaining({
        schedules: expect.arrayContaining([
          expect.objectContaining({
            bookingPageUrl: "https://calendar.app.google/new",
            calendarId: "team@example.com",
          }),
        ]),
      }),
    ]);
  });

  it("the registering module exports no server action, only register", () => {
    expect(Object.keys(registerModule)).toEqual(["register"]);
  });
});
