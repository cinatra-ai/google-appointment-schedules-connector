// serverEntry `register(ctx)` — capability + schema-config named-action
// registration shape (cinatra-ai/cinatra#2367 S1).
//
// Pins:
//   - the registered capabilities and connector readiness;
//   - the schema-config named-action id set the declared `cinatra.configSchema`
//     references (listAppointmentSchedules, deleteAppointmentSchedule,
//     listCalendars, addSchedule, bookingPageGuideReady);
//   - `listCalendars` returns an EMPTY successful result when the invoking
//     user has no Google connection (item 4), never a thrown error;
//   - `addSchedule` refuses an invalid calendarId without throwing across the
//     action boundary (returns an error banner instead);
//   - registration-only activation (no host-service I/O at register time).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { register } from "../register";
import type { googleAppointmentSchedulesReadinessProvider } from "../index";
import { PRIMARY_CALENDAR_OPTION_LABEL, PRIMARY_CALENDAR_OPTION_VALUE } from "../index";
import { _resetGoogleAppointmentSchedulesDepsForTests } from "../deps";

type RegisteredProvider = { packageName: string; impl: unknown };
type UiAction = { id: string; handler: (input: unknown) => Promise<unknown> };

function makeCtx(services: Record<string, unknown>, actorUserId: string | undefined = "u1") {
  const uiActions: UiAction[] = [];
  const registered = new Map<string, RegisteredProvider[]>();
  const ctx = {
    capabilities: {
      registerProvider: (capability: string, provider: RegisteredProvider) => {
        const list = registered.get(capability) ?? [];
        list.push(provider);
        registered.set(capability, list);
      },
      resolveProviders: (capability: string): RegisteredProvider[] => {
        const svc = services[capability];
        return svc ? [{ packageName: "host", impl: svc }] : [];
      },
    },
    ui: {
      registerAction: (action: UiAction) => {
        uiActions.push(action);
      },
    },
    authSession: {
      getActor: vi.fn(async () => (actorUserId ? { userId: actorUserId } : null)),
    },
  };
  return { ctx: ctx as unknown as Parameters<typeof register>[0], uiActions, registered };
}

function hostConfigService(store: Record<string, unknown> = {}) {
  return {
    read: vi.fn((id: string, fallback: unknown) => (id in store ? store[id] : fallback)),
    update: vi.fn((id: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
      store[id] = change({ ...(store[id] as Record<string, unknown> | undefined) });
    }),
  };
}

function hostOAuthService(calendars: Array<{ id: string; summary?: string; primary?: boolean }> | null) {
  return {
    apiFetch: vi.fn(async () => {
      if (calendars === null) throw new Error("no saved connection");
      return { items: calendars };
    }),
  };
}

beforeEach(() => {
  _resetGoogleAppointmentSchedulesDepsForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("register(ctx) — capability registration", () => {
  it("registers the capabilities without reading settings at activation", () => {
    const configRead = vi.fn();
    const { ctx, registered } = makeCtx({
      "@cinatra-ai/host:connector-config": { read: configRead, write: vi.fn() },
      "@cinatra-ai/host:google-oauth": hostOAuthService([]),
    });
    register(ctx);
    expect([...registered.keys()].sort()).toEqual([
      "appointment-schedules",
      "chat-user-context",
      "connector-readiness",
    ]);
    expect(configRead).not.toHaveBeenCalled();
  });
});

describe("register(ctx) — connector-readiness", () => {
  function registerReadiness(config = hostConfigService()) {
    const { ctx, registered } = makeCtx({ "@cinatra-ai/host:connector-config": config });
    register(ctx);
    const provider = registered.get("connector-readiness")![0] as typeof googleAppointmentSchedulesReadinessProvider;
    return provider.impl;
  }

  it("reports disconnected without saved schedules", () => {
    expect(registerReadiness().read({ userId: "u1" })).toStrictEqual({ connected: false });
  });

  it("reports connected with label 1 for one saved schedule", () => {
    const config = hostConfigService({
      "google_appointment_schedules_user:u1": {
        schedules: [{ bookingPageUrl: "https://calendar.app.google/abc123" }],
      },
    });
    expect(registerReadiness(config).read({ userId: "u1" })).toStrictEqual({
      connected: true,
      connectedLabel: "1",
    });
  });

  it("reports disconnected without reading settings when there is no user", () => {
    const config = hostConfigService();
    expect(registerReadiness(config).read({ userId: null })).toStrictEqual({ connected: false });
    expect(config.read).not.toHaveBeenCalled();
  });
});

describe("register(ctx) — schema-config named actions", () => {
  it("registers exactly the five actions the declared configSchema references", () => {
    const { ctx, uiActions } = makeCtx({
      "@cinatra-ai/host:connector-config": hostConfigService(),
      "@cinatra-ai/host:google-oauth": hostOAuthService([]),
    });
    register(ctx);
    expect(uiActions.map((a) => a.id).sort()).toEqual([
      "addSchedule",
      "bookingPageGuideReady",
      "deleteAppointmentSchedule",
      "listAppointmentSchedules",
      "listCalendars",
    ]);
  });

  it("listAppointmentSchedules returns the invoking user's saved schedules", async () => {
    const store = {
      "google_appointment_schedules_user:u1": {
        schedules: [
          {
            id: "a1",
            title: "Intro call",
            bookingPageUrl: "https://calendar.app.google/abc123",
            calendarId: "primary",
            calendarSummary: "marcus@example.com",
          },
        ],
      },
    };
    const { ctx, uiActions } = makeCtx({
      "@cinatra-ai/host:connector-config": hostConfigService(store),
      "@cinatra-ai/host:google-oauth": hostOAuthService([]),
    });
    register(ctx);
    const list = uiActions.find((a) => a.id === "listAppointmentSchedules")!;
    const out = (await list.handler(undefined)) as { items: unknown[] };
    expect(out.items).toHaveLength(1);
  });

  it("listCalendars returns an EMPTY successful result when there is no Google connection (never throws)", async () => {
    const { ctx, uiActions } = makeCtx({
      "@cinatra-ai/host:connector-config": hostConfigService(),
      "@cinatra-ai/host:google-oauth": hostOAuthService(null),
    });
    register(ctx);
    const listCalendars = uiActions.find((a) => a.id === "listCalendars")!;
    await expect(listCalendars.handler(undefined)).resolves.toEqual({ options: [] });
  });

  it("listCalendars projects the live calendar list to { value, label } options", async () => {
    const { ctx, uiActions } = makeCtx({
      "@cinatra-ai/host:connector-config": hostConfigService(),
      "@cinatra-ai/host:google-oauth": hostOAuthService([
        { id: "primary", summary: "marcus@example.com", primary: true },
        { id: "work", summary: "Work" },
      ]),
    });
    register(ctx);
    const listCalendars = uiActions.find((a) => a.id === "listCalendars")!;
    const out = (await listCalendars.handler(undefined)) as { options: { value: string; label: string }[] };
    expect(out.options).toEqual([
      { value: PRIMARY_CALENDAR_OPTION_VALUE, label: PRIMARY_CALENDAR_OPTION_LABEL },
      { value: "primary", label: "marcus@example.com" },
      { value: "work", label: "Work" },
    ]);
  });

  it("addSchedule returns an error banner (not a thrown error) for an invalid calendarId", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("<html><head><title>x</title></head></html>", { status: 200 }) as unknown as Response,
    );
    const { ctx, uiActions } = makeCtx({
      "@cinatra-ai/host:connector-config": hostConfigService(),
      "@cinatra-ai/host:google-oauth": hostOAuthService([{ id: "primary", summary: "me", primary: true }]),
    });
    register(ctx);
    const addSchedule = uiActions.find((a) => a.id === "addSchedule")!;
    const out = (await addSchedule.handler({
      bookingPageUrl: "https://calendar.app.google/abc",
      calendarId: "not-real",
    })) as { banner: string };
    expect(out.banner).toBe("error");
  });


  // cinatra-ai/google-appointment-schedules-connector#10 — the Calendar field's
  // own text promises an unset state ("Leave unset to use your primary
  // calendar") that the picker could not reach: the option list held only the
  // account's calendars, and the host selects the FIRST option when nothing is
  // saved. The list therefore carries an explicit primary-calendar row FIRST,
  // with a NON-EMPTY marker value (the host drops empty-valued options), and
  // the add road maps that marker onto an omitted calendar id.
  it("listCalendars offers the primary-calendar entry as the FIRST option, above the account's calendars", async () => {
    const { ctx, uiActions } = makeCtx({
      "@cinatra-ai/host:connector-config": hostConfigService(),
      "@cinatra-ai/host:google-oauth": hostOAuthService([
        { id: "cal-primary", summary: "marcus@example.com", primary: true },
        { id: "work", summary: "Work" },
      ]),
    });
    register(ctx);
    const listCalendars = uiActions.find((a) => a.id === "listCalendars")!;
    const out = (await listCalendars.handler(undefined)) as { options: { value: string; label: string }[] };
    // A non-empty marker value: an empty-valued option is dropped before it
    // ever reaches the person, and the marker must not read as a calendar id.
    expect(PRIMARY_CALENDAR_OPTION_VALUE).not.toBe("");
    expect(out.options[0]).toEqual({
      value: PRIMARY_CALENDAR_OPTION_VALUE,
      label: PRIMARY_CALENDAR_OPTION_LABEL,
    });
    expect(out.options.slice(1)).toEqual([
      { value: "cal-primary", label: "marcus@example.com" },
      { value: "work", label: "Work" },
    ]);
  });

  it("addSchedule treats the primary-calendar entry EXACTLY as an omitted calendarId (primary resolves server-side)", async () => {
    // A fresh Response per call: a body reads once, and this case adds twice.
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response("<html><head><title>Intro call</title></head></html>", {
          status: 200,
        }) as unknown as Response,
    );
    const calendars = [
      { id: "cal-primary", summary: "marcus@example.com", primary: true },
      { id: "work", summary: "Work" },
    ];

    const withMarkerStore: Record<string, unknown> = {};
    const withMarker = makeCtx({
      "@cinatra-ai/host:connector-config": hostConfigService(withMarkerStore),
      "@cinatra-ai/host:google-oauth": hostOAuthService(calendars),
    });
    register(withMarker.ctx);
    const addWithMarker = withMarker.uiActions.find((a) => a.id === "addSchedule")!;
    const markerBanner = (await addWithMarker.handler({
      bookingPageUrl: "https://calendar.app.google/abc",
      calendarId: PRIMARY_CALENDAR_OPTION_VALUE,
    })) as { banner: string };
    expect(markerBanner.banner).toBe("saved");

    _resetGoogleAppointmentSchedulesDepsForTests();
    const omittedStore: Record<string, unknown> = {};
    const omitted = makeCtx({
      "@cinatra-ai/host:connector-config": hostConfigService(omittedStore),
      "@cinatra-ai/host:google-oauth": hostOAuthService(calendars),
    });
    register(omitted.ctx);
    const addOmitted = omitted.uiActions.find((a) => a.id === "addSchedule")!;
    const omittedBanner = (await addOmitted.handler({
      bookingPageUrl: "https://calendar.app.google/abc",
    })) as { banner: string };
    expect(omittedBanner.banner).toBe("saved");

    const read = (store: Record<string, unknown>) =>
      (store["google_appointment_schedules_user:u1"] as {
        schedules: Array<{ calendarId: string; calendarSummary: string }>;
      }).schedules[0];
    const stored = read(withMarkerStore);
    // The marker is never stored: the resolved primary calendar is.
    expect(stored.calendarId).toBe("cal-primary");
    expect(stored.calendarSummary).toBe("marcus@example.com");
    expect(stored.calendarId).toBe(read(omittedStore).calendarId);
    expect(stored.calendarSummary).toBe(read(omittedStore).calendarSummary);
  });

  it("addSchedule still pins a real calendar id unchanged", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("<html><head><title>Intro call</title></head></html>", { status: 200 }) as unknown as Response,
    );
    const store: Record<string, unknown> = {};
    const { ctx, uiActions } = makeCtx({
      "@cinatra-ai/host:connector-config": hostConfigService(store),
      "@cinatra-ai/host:google-oauth": hostOAuthService([
        { id: "cal-primary", summary: "marcus@example.com", primary: true },
        { id: "work", summary: "Work" },
      ]),
    });
    register(ctx);
    const addSchedule = uiActions.find((a) => a.id === "addSchedule")!;
    const out = (await addSchedule.handler({
      bookingPageUrl: "https://calendar.app.google/abc",
      calendarId: "work",
    })) as { banner: string };
    expect(out.banner).toBe("saved");
    const stored = (store["google_appointment_schedules_user:u1"] as {
      schedules: Array<{ calendarId: string; calendarSummary: string }>;
    }).schedules[0];
    expect(stored.calendarId).toBe("work");
    expect(stored.calendarSummary).toBe("Work");
  });

  it("bookingPageGuideReady is always ready (the Help tab's probe)", async () => {
    const { ctx, uiActions } = makeCtx({
      "@cinatra-ai/host:connector-config": hostConfigService(),
      "@cinatra-ai/host:google-oauth": hostOAuthService([]),
    });
    register(ctx);
    const probe = uiActions.find((a) => a.id === "bookingPageGuideReady")!;
    await expect(probe.handler(undefined)).resolves.toEqual({ ready: true });
  });
});
