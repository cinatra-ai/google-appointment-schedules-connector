// A save of one appointment schedule keeps the schedules beside it as they are
// stored at that moment, also when they change while the save waits for Google.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _resetGoogleAppointmentSchedulesDepsForTests } from "../deps";
import {
  addUserGoogleAppointmentSchedule,
  deleteUserGoogleAppointmentSchedule,
  getStoredGoogleAppointmentSchedules,
} from "../index";
import { register } from "../register";

type Row = Record<string, unknown>;

const schedule = (id: string, title: string) => ({
  id,
  title,
  bookingPageUrl: `https://calendar.app.google/${id}`,
  calendarId: "primary",
  calendarSummary: "Primary",
});
const ONE = schedule("one", "B one");
const TWO = schedule("two", "A two");

let stored: Row;
/** What this process read earlier; reads answer it, a change works on what is stored. */
let read: Row;
let meanwhile: (() => void) | undefined;

const write = vi.fn((_key: string, value: Row) => {
  stored = JSON.parse(JSON.stringify(value)) as Row;
});
const update = vi.fn((_key: string, change: (now: Row) => Row) => {
  // The host may run a change again when the row changed meanwhile.
  change(structuredClone(read));
  stored = JSON.parse(JSON.stringify(change(structuredClone(stored)))) as Row;
});
const askCalendar = vi.fn(async () => ({ items: [{ id: "primary", summary: "Primary", primary: true }] }));
const fetchPage = vi.fn(async () => {
  meanwhile?.();
  return new Response("<title>C new</title>");
});

function activate(settings: Row) {
  const services: Row = {
    "@cinatra-ai/host:connector-config": { read: () => structuredClone(read), ...settings },
    "@cinatra-ai/host:google-oauth": {
      apiFetch: askCalendar,
    },
  };
  register({
    capabilities: {
      registerProvider: () => {},
      resolveProviders: (id: string) => (services[id] ? [{ packageName: "host", impl: services[id] }] : []),
    },
    authSession: { getActor: async () => ({ userId: "u1" }) },
    ui: { registerAction: () => {} },
  } as unknown as Parameters<typeof register>[0]);
}

beforeEach(() => {
  meanwhile = undefined;
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchPage);
  read = { schedules: [ONE] };
  stored = structuredClone(read);
  activate({ write, update });
});
afterEach(() => {
  vi.unstubAllGlobals();
  _resetGoogleAppointmentSchedulesDepsForTests();
});

describe("saving one appointment schedule", () => {
  it("adding a schedule keeps a schedule that is stored during the save", async () => {
    meanwhile = () => {
      stored = { schedules: [TWO, ONE] };
    };
    const added = await addUserGoogleAppointmentSchedule("u1", "https://calendar.app.google/new");
    expect(stored.schedules).toEqual([TWO, ONE, JSON.parse(JSON.stringify(added))]);
  });

  it("removing a schedule keeps the other schedules as they are stored", () => {
    stored = { schedules: [TWO, ONE] };
    deleteUserGoogleAppointmentSchedule("u1", "one");
    expect(stored.schedules).toEqual([TWO]);
  });

  it("reading the schedules stores nothing", () => {
    read = { schedules: [ONE, { ...TWO, bookingPageUrl: "https://other.example/two" }] };
    stored = { schedules: [TWO, ONE] };
    expect(getStoredGoogleAppointmentSchedules("u1").schedules).toEqual([ONE]);
    expect(stored).toEqual({ schedules: [TWO, ONE] });
    expect(update).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("a host that cannot change one schedule gets an error before anything is changed", async () => {
    activate({ write });
    await expect(addUserGoogleAppointmentSchedule("u1", "https://calendar.app.google/new")).rejects.toThrow("not saved");
    expect(() => deleteUserGoogleAppointmentSchedule("u1", "one")).toThrow("not saved");
    expect(fetchPage).not.toHaveBeenCalled();
    expect(askCalendar).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });
});
