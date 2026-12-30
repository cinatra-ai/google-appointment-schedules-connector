// Unit tests for the agent-facing `appointment_schedule_add` MCP primitive,
// moved here from the host (cinatra#4527). Pins: the tool is registered with
// the exact name, description and STRICT schema; the acting user comes from the
// trusted request actor and never from the tool input; the add is followed by a
// read-back of the stored schedules; the connector bounds its own outbound
// requests (30 s for the whole operation) with an abort signal threaded into
// them; and the connector's own refusals pass through unchanged.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { ExtensionPrimitiveRequest, ExtensionMcpToolServer } from "@cinatra-ai/sdk-extensions";
import type { z } from "zod";

import {
  registerGoogleAppointmentSchedulesConnector,
  _resetGoogleAppointmentSchedulesDepsForTests,
  type GoogleAppointmentSchedulesConnectorDeps,
} from "../deps";
import {
  APPOINTMENT_SCHEDULE_ADD_TIMEOUT_MS,
  APPOINTMENT_SCHEDULE_NO_URL_ERROR,
  APPOINTMENT_SCHEDULE_NO_USER_ERROR,
  addAppointmentScheduleForUser,
  appointmentScheduleAddTimeoutError,
  createGoogleAppointmentSchedulesPrimitiveHandlers,
} from "../mcp/handlers";
import { createGoogleAppointmentSchedulesModule } from "../mcp/module";

type Store = Record<string, unknown>;

const BOOKING_URL = "https://calendar.app.google/abc123";
const PAGE_HTML =
  '<!doctype html><html><head><title>Fallback</title><meta property="og:title" content="Intro call"></head></html>';

const CALENDARS = {
  items: [
    { id: "me@example.com", summary: "Me", primary: true },
    { id: "work@example.com", summary: "Work" },
  ],
};

type ApiFetchOptions = { userId?: string; connectorKey?: string; signal?: AbortSignal };

function stubDeps(
  store: Store,
  apiFetch?: (input: { url: string }, options?: ApiFetchOptions) => Promise<unknown>,
) {
  const apiFetchCalls: { url: string; options?: ApiFetchOptions }[] = [];
  const deps = {
    readConnectorConfigFromDatabase<T>(connectorId: string, fallback: T): T {
      return connectorId in store ? (store[connectorId] as T) : fallback;
    },
    connectorConfigChanger: (connectorId) => (change) => {
      store[connectorId] = change({ ...(store[connectorId] as Record<string, unknown> | undefined) });
    },
    requireSessionUserId: async () => {
      throw new Error("requireSessionUserId is not exercised by the add handler");
    },
    oauth: {
      apiFetch: async (input: { url: string }, options?: ApiFetchOptions) => {
        apiFetchCalls.push({ url: input.url, options });
        return apiFetch ? apiFetch(input, options) : CALENDARS;
      },
    },
  } as unknown as GoogleAppointmentSchedulesConnectorDeps;
  return { deps, apiFetchCalls };
}

/** A fetch that answers the booking page, recording the signal it was given. */
function stubBookingPageFetch() {
  const signals: (AbortSignal | undefined)[] = [];
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    signals.push(init?.signal ?? undefined);
    return new Response(PAGE_HTML, { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { signals, fetchMock };
}

/** A fetch that never answers on its own and, like the real one, rejects once
 *  the signal it was given is aborted. */
function stubHangingFetch() {
  const seen: { signal?: AbortSignal }[] = [];
  const fetchMock = vi.fn(
    (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        seen.push({ signal: init?.signal ?? undefined });
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return { seen, fetchMock };
}

function req(actor: unknown, input: unknown): ExtensionPrimitiveRequest<unknown> {
  return { primitiveName: "appointment_schedule_add", input, actor, mode: "agentic" };
}

const AGENT_ACTOR = { actorType: "model", source: "agent" };
const U1_KEY = "google_appointment_schedules_user:u1";

type Registered = {
  config: { title?: string; description: string; inputSchema: z.ZodTypeAny };
  handler: (input: unknown) => Promise<{
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
  }>;
};

function registerAll(resolveActor?: () => Promise<{ userId?: string }>) {
  const tools = new Map<string, Registered>();
  const server = {
    registerTool: (name: string, config: Registered["config"], handler: Registered["handler"]) => {
      tools.set(name, { config, handler });
    },
  };
  createGoogleAppointmentSchedulesModule({ resolveActor }).registerCapabilities(
    server as unknown as ExtensionMcpToolServer,
  );
  return tools;
}

beforeEach(() => {
  _resetGoogleAppointmentSchedulesDepsForTests();
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("appointment_schedule_add — registration", () => {
  it("is registered next to the list tool with the exact name, description and strict schema", () => {
    const tools = registerAll(async () => ({ userId: "u1" }));
    expect([...tools.keys()].sort()).toEqual(["appointment_schedule_add", "appointment_schedule_list"]);

    const add = tools.get("appointment_schedule_add")!;
    expect(add.config.title).toBe("appointment_schedule_add");
    expect(add.config.description).toBe(
      "Save a public Google Calendar appointment schedule (booking page) for the CALLING USER. " +
        "Takes the public calendar.app.google booking link, and optionally the id of the calendar " +
        "to tie it to — omitted, the person's primary calendar is used. The schedule is stored per " +
        "user; identity comes from the request context and is never an argument. Returns the " +
        "caller's stored schedules after the add. Use this when someone asks to add, save or " +
        "connect a booking page or appointment schedule.",
    );

    const schema = add.config.inputSchema;
    expect(schema.safeParse({ url: BOOKING_URL }).success).toBe(true);
    expect(schema.safeParse({ url: BOOKING_URL, calendarId: "work@example.com" }).success).toBe(true);
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ url: 42 }).success).toBe(false);
  });

  it("refuses an input key that names a user, an org or anything else (strict schema)", () => {
    const schema = registerAll().get("appointment_schedule_add")!.config.inputSchema;
    expect(schema.safeParse({ url: BOOKING_URL, userId: "u2" }).success).toBe(false);
    expect(schema.safeParse({ url: BOOKING_URL, orgId: "o2" }).success).toBe(false);
    expect(schema.safeParse({ url: BOOKING_URL, calendarName: "Work" }).success).toBe(false);
  });

  it("describes the url and calendarId fields to the model", () => {
    const schema = registerAll().get("appointment_schedule_add")!.config.inputSchema as z.ZodObject<{
      url: z.ZodString;
      calendarId: z.ZodOptional<z.ZodString>;
    }>;
    expect(schema.shape.url.description).toBe(
      "The public calendar.app.google booking page link for the appointment schedule.",
    );
    expect(schema.shape.calendarId.description).toBe(
      "Optional. The id of the Google calendar to tie the schedule to. Omit to use the " +
        "person's primary calendar. An id that is not one of their calendars is refused.",
    );
  });
});

describe("appointment_schedule_add — acting user and read-back", () => {
  it("adds for the user the host-injected resolveActor names, then returns the read-back", async () => {
    const store: Store = {};
    const { deps, apiFetchCalls } = stubDeps(store);
    registerGoogleAppointmentSchedulesConnector(deps);
    stubBookingPageFetch();

    const handlers = createGoogleAppointmentSchedulesPrimitiveHandlers(async () => ({ userId: "u1" }));
    const result = await handlers.appointment_schedule_add(req(AGENT_ACTOR, { url: BOOKING_URL }));

    const stored = (store[U1_KEY] as { schedules: { id: string; title: string; calendarId: string }[] }).schedules;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id: "abc123", title: "Intro call", calendarId: "me@example.com" });
    expect(result).toEqual({
      schedules: stored,
      syncedAt: (store[U1_KEY] as { schedulesSyncedAt: string }).schedulesSyncedAt,
    });
    expect(apiFetchCalls[0]?.options?.userId).toBe("u1");
  });

  it("takes the user from request.actor.userId on the in-process path", async () => {
    const store: Store = {};
    registerGoogleAppointmentSchedulesConnector(stubDeps(store).deps);
    stubBookingPageFetch();

    const handlers = createGoogleAppointmentSchedulesPrimitiveHandlers();
    await handlers.appointment_schedule_add(
      req({ actorType: "human", userId: "u1", orgId: "o1" }, { url: BOOKING_URL }),
    );

    expect(Object.keys(store)).toEqual([U1_KEY]);
  });

  it("never takes the user from the tool input", async () => {
    const store: Store = {};
    registerGoogleAppointmentSchedulesConnector(stubDeps(store).deps);
    stubBookingPageFetch();

    const handlers = createGoogleAppointmentSchedulesPrimitiveHandlers(async () => ({ userId: "u1" }));
    await handlers.appointment_schedule_add(
      req(AGENT_ACTOR, { url: BOOKING_URL, userId: "victim", orgId: "o-victim" }),
    );

    expect(Object.keys(store)).toEqual([U1_KEY]);
  });

  it("refuses with the no-user sentence when the call carries no invoking user", async () => {
    const store: Store = {};
    registerGoogleAppointmentSchedulesConnector(stubDeps(store).deps);
    const { fetchMock } = stubBookingPageFetch();

    const handlers = createGoogleAppointmentSchedulesPrimitiveHandlers();
    const result = await handlers.appointment_schedule_add(req(undefined, { url: BOOKING_URL }));

    expect(result).toEqual({ error: APPOINTMENT_SCHEDULE_NO_USER_ERROR });
    expect(APPOINTMENT_SCHEDULE_NO_USER_ERROR).toBe(
      "Appointment schedules are saved per user, and this call carries no invoking user.",
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store).toEqual({});
  });

  it("refuses without writing when the resolver and the request actor disagree", async () => {
    const store: Store = {};
    registerGoogleAppointmentSchedulesConnector(stubDeps(store).deps);
    const { fetchMock } = stubBookingPageFetch();
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const handlers = createGoogleAppointmentSchedulesPrimitiveHandlers(async () => ({ userId: "u1" }));
    const result = await handlers.appointment_schedule_add(
      req({ actorType: "human", userId: "u2" }, { url: BOOKING_URL }),
    );

    expect(result).toEqual({ error: APPOINTMENT_SCHEDULE_NO_USER_ERROR });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store).toEqual({});
  });

  it("refuses with the no-url sentence when the model supplied no booking page URL", async () => {
    const store: Store = {};
    registerGoogleAppointmentSchedulesConnector(stubDeps(store).deps);
    const { fetchMock } = stubBookingPageFetch();

    const handlers = createGoogleAppointmentSchedulesPrimitiveHandlers(async () => ({ userId: "u1" }));
    const result = await handlers.appointment_schedule_add(req(AGENT_ACTOR, { url: "" }));

    expect(result).toEqual({ error: APPOINTMENT_SCHEDULE_NO_URL_ERROR });
    expect(APPOINTMENT_SCHEDULE_NO_URL_ERROR).toBe("A booking page URL is required.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store).toEqual({});
  });

  it("ties the schedule to a supplied calendar id and trims it", async () => {
    const store: Store = {};
    registerGoogleAppointmentSchedulesConnector(stubDeps(store).deps);
    stubBookingPageFetch();

    const handlers = createGoogleAppointmentSchedulesPrimitiveHandlers(async () => ({ userId: "u1" }));
    await handlers.appointment_schedule_add(
      req(AGENT_ACTOR, { url: BOOKING_URL, calendarId: "  work@example.com  " }),
    );

    const stored = (store[U1_KEY] as { schedules: { calendarId: string; calendarSummary: string }[] }).schedules;
    expect(stored[0]).toMatchObject({ calendarId: "work@example.com", calendarSummary: "Work" });
  });

  it("the registered tool answers with the read-back as text and structured content", async () => {
    const store: Store = {};
    registerGoogleAppointmentSchedulesConnector(stubDeps(store).deps);
    stubBookingPageFetch();

    const tools = registerAll(async () => ({ userId: "u1" }));
    const answer = await tools.get("appointment_schedule_add")!.handler({ url: BOOKING_URL });

    expect((answer.structuredContent as { schedules: unknown[] }).schedules).toHaveLength(1);
    expect(JSON.parse(answer.content[0]!.text)).toEqual(answer.structuredContent);
  });
});

describe("appointment_schedule_add — the connector's own refusals pass through unchanged", () => {
  it("an unknown calendar id is refused with the connector's sentence, not the timeout sentence", async () => {
    const store: Store = {};
    registerGoogleAppointmentSchedulesConnector(stubDeps(store).deps);
    stubBookingPageFetch();

    const handlers = createGoogleAppointmentSchedulesPrimitiveHandlers(async () => ({ userId: "u1" }));
    const error = await handlers
      .appointment_schedule_add(req(AGENT_ACTOR, { url: BOOKING_URL, calendarId: "not-real" }))
      .catch((e: unknown) => e as Error);

    expect((error as Error).message).toBe(
      `"not-real" is not one of your Google calendars. Connect Google Calendar and try again, ` +
        `or omit calendarId to use your primary calendar.`,
    );
    expect(store).toEqual({});
  });

  it("a link outside calendar.app.google is refused with the connector's sentence", async () => {
    registerGoogleAppointmentSchedulesConnector(stubDeps({}).deps);
    const { fetchMock } = stubBookingPageFetch();

    const handlers = createGoogleAppointmentSchedulesPrimitiveHandlers(async () => ({ userId: "u1" }));
    await expect(
      handlers.appointment_schedule_add(req(AGENT_ACTOR, { url: "https://evil.example.com/x" })),
    ).rejects.toThrow("Use a public Google Calendar appointment schedule link from calendar.app.google.");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("appointment_schedule_add — the connector bounds its own outbound requests", () => {
  it("the default bound is 30 seconds and its sentence names the bound that was waited", () => {
    expect(APPOINTMENT_SCHEDULE_ADD_TIMEOUT_MS).toBe(30_000);
    expect(appointmentScheduleAddTimeoutError(60)).toContain("within 60 milliseconds");
    expect(appointmentScheduleAddTimeoutError(60)).not.toContain("30 seconds");
    expect(appointmentScheduleAddTimeoutError(APPOINTMENT_SCHEDULE_ADD_TIMEOUT_MS)).toBe(
      "Adding the appointment schedule did not finish within 30 seconds, so we stopped " +
        "waiting for it. It may still have been saved: check the appointment schedules " +
        "list before trying again.",
    );
  });

  it("hands the booking-page request an abort signal and aborts it at the bound, with the named answer", async () => {
    const store: Store = {};
    registerGoogleAppointmentSchedulesConnector(stubDeps(store).deps);
    const { seen } = stubHangingFetch();

    await expect(
      addAppointmentScheduleForUser({
        userId: "u1",
        url: BOOKING_URL,
        calendarId: undefined,
        timeoutMs: 60,
      }),
    ).rejects.toThrow(appointmentScheduleAddTimeoutError(60));

    expect(seen).toHaveLength(1);
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(seen[0]!.signal!.aborted).toBe(true);
    expect(store).toEqual({});
  });

  it("the shipped handler waits 30 seconds for the whole operation", async () => {
    vi.useFakeTimers();
    const store: Store = {};
    registerGoogleAppointmentSchedulesConnector(stubDeps(store).deps);
    const { seen } = stubHangingFetch();

    const handlers = createGoogleAppointmentSchedulesPrimitiveHandlers(async () => ({ userId: "u1" }));
    const settled = handlers
      .appointment_schedule_add(req(AGENT_ACTOR, { url: BOOKING_URL }))
      .catch((e: unknown) => e as Error);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(seen[0]!.signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const error = (await settled) as Error;
    expect(seen[0]!.signal!.aborted).toBe(true);
    expect(error.message).toBe(appointmentScheduleAddTimeoutError(30_000));
    expect(error.message).toContain("within 30 seconds");
    expect(store).toEqual({});
  });

  it("threads the same signal into the calendar-list request and answers at the bound even if that leg ignores it", async () => {
    const store: Store = {};
    // The host's Google request does not honour a signal today: this leg
    // never settles on its own.
    const { deps, apiFetchCalls } = stubDeps(store, () => new Promise<never>(() => {}));
    registerGoogleAppointmentSchedulesConnector(deps);
    const { signals } = stubBookingPageFetch();

    await expect(
      addAppointmentScheduleForUser({
        userId: "u1",
        url: BOOKING_URL,
        calendarId: undefined,
        timeoutMs: 60,
      }),
    ).rejects.toThrow(appointmentScheduleAddTimeoutError(60));

    expect(apiFetchCalls).toHaveLength(1);
    expect(apiFetchCalls[0]!.options?.signal).toBeInstanceOf(AbortSignal);
    expect(apiFetchCalls[0]!.options?.signal).toBe(signals[0]);
    expect(apiFetchCalls[0]!.options?.signal?.aborted).toBe(true);
    expect(store).toEqual({});
  });

  it("writes nothing when the calendar list answers only after the bound passed", async () => {
    const store: Store = {};
    let release: (value: unknown) => void = () => {};
    const { deps, apiFetchCalls } = stubDeps(
      store,
      () => new Promise((resolve) => (release = resolve)),
    );
    registerGoogleAppointmentSchedulesConnector(deps);
    stubBookingPageFetch();

    await expect(
      addAppointmentScheduleForUser({
        userId: "u1",
        url: BOOKING_URL,
        calendarId: undefined,
        timeoutMs: 40,
      }),
    ).rejects.toThrow(appointmentScheduleAddTimeoutError(40));

    expect(apiFetchCalls).toHaveLength(1);
    release(CALENDARS);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store).toEqual({});
  });

  it("a connector error raised before the bound is not replaced by the timeout sentence", async () => {
    registerGoogleAppointmentSchedulesConnector(
      stubDeps({}, async () => {
        throw new Error("Google API request failed.");
      }).deps,
    );
    stubBookingPageFetch();

    // listUserGoogleCalendars degrades a failed request to an empty list, so
    // the connector's own next refusal is what arrives.
    await expect(
      addAppointmentScheduleForUser({ userId: "u1", url: BOOKING_URL, calendarId: undefined }),
    ).rejects.toThrow(/No Google Calendar connection found for this account/);
  });

  it("clears its timer when the add settles in time", async () => {
    vi.useFakeTimers();
    registerGoogleAppointmentSchedulesConnector(stubDeps({}).deps);
    stubBookingPageFetch();

    await addAppointmentScheduleForUser({ userId: "u1", url: BOOKING_URL, calendarId: undefined });

    expect(vi.getTimerCount()).toBe(0);
  });
});
