import type { ExtensionPrimitiveRequest } from "@cinatra-ai/sdk-extensions";
import { addUserGoogleAppointmentSchedule, getStoredGoogleAppointmentSchedules } from "../index";

const PACKAGE_NAME = "@cinatra-ai/google-appointment-schedules-connector";

/**
 * Resolves the TRUSTED human subject `{ userId }` for the current invocation.
 * The host injects this on the manifest-discovered MCP-module path (it reads
 * the request/run context store — the MCP transport carries no actor).
 * Mirrors google-calendar-connector / email-connector / social-media-connector's
 * `resolveActor`; the host passes the SAME resolver uniformly to every
 * connector module factory.
 */
export type GoogleAppointmentSchedulesActorResolver = () => Promise<{ userId?: string; orgId?: string }>;

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

// Appointment schedules are stored PER USER
// (`google_appointment_schedules_user:<id>`), so the agent-facing tool must
// read the INVOKING user's store. The trusted actor arrives by one of two
// host wiring paths:
//   - MCP-module path: the host-injected `resolveActor()` (the synthesized
//     primitive request carries no userId there);
//   - in-process primitive path (agents passthrough): the host builds a
//     trusted `request.actor` (PrimitiveActorContext with `userId`) from the
//     run row.
// `actor` is a TRUSTED host value (NOT agent-supplied `input`), so there is no
// spoofing surface. If BOTH ever supply a userId and they DISAGREE, refuse to
// guess (fail closed) rather than risk reading another user's schedules.
async function resolveInvokingUserId(
  request: ExtensionPrimitiveRequest<unknown>,
  resolveActor?: GoogleAppointmentSchedulesActorResolver,
): Promise<{ userId?: string; deny: boolean }> {
  const injected = nonEmpty((await resolveActor?.())?.userId);
  const onRequest = nonEmpty(
    (request.actor as { userId?: string } | null | undefined)?.userId,
  );
  if (injected && onRequest && injected !== onRequest) {
    console.warn(
      `${PACKAGE_NAME}: conflicting invoking-user ids from the actor resolver and the ` +
        `request actor — refusing to guess; returning no schedules.`,
    );
    return { deny: true };
  }
  return { userId: injected ?? onRequest, deny: false };
}

/** The refusal returned when the call carries no trusted invoking human. */
export const APPOINTMENT_SCHEDULE_NO_USER_ERROR =
  "Appointment schedules are saved per user, and this call carries no invoking user.";

/** The refusal returned when the model supplied no booking page URL. */
export const APPOINTMENT_SCHEDULE_NO_URL_ERROR = "A booking page URL is required.";

/**
 * The bound on ONE add, read-back included.
 *
 * The connector's own setup screen reaches `addUserGoogleAppointmentSchedule`
 * through the host's ui-action dispatch, which runs the handler inside the
 * host's time-limited outbound scope. The MCP tool road does not enter that
 * scope, so this tool bounds its own outbound requests: one abort signal for
 * the whole operation, handed to every request the add makes.
 */
export const APPOINTMENT_SCHEDULE_ADD_TIMEOUT_MS = 30_000;

/**
 * The answer when the add does not finish within the bound, phrased for the
 * bound THAT RUN ACTUALLY WAITED. It says the add MAY have been saved: the
 * request is aborted here, but the host's Google request cannot be, so telling
 * somebody to simply try again could write twice.
 */
export function appointmentScheduleAddTimeoutError(timeoutMs: number): string {
  const waited =
    timeoutMs >= 1000
      ? `${Math.round(timeoutMs / 1000)} seconds`
      : `${Math.round(timeoutMs)} milliseconds`;
  return (
    `Adding the appointment schedule did not finish within ${waited}, so we stopped ` +
    "waiting for it. It may still have been saved: check the appointment schedules " +
    "list before trying again."
  );
}

/**
 * Add one appointment schedule for the TRUSTED invoking user and return that
 * user's stored schedules (the read-back).
 *
 * `userId` is resolved by the CALLER from the trusted request actor and is
 * never read from the tool input. `calendarId` is optional: omitted, the
 * account's primary calendar is used; supplied, it is validated against a
 * fresh account-scoped calendar list.
 *
 * The bound is an abort signal threaded into the requests the add makes (the
 * booking-page fetches and the calendar-list request), so they are stopped, not
 * left running. The answer itself also waits on the signal: the host's Google
 * request takes no signal today, and without that a stuck leg could keep the
 * tool from answering. The connector's own error is rethrown exactly as it was
 * raised; only the bound gets a sentence written here.
 */
export async function addAppointmentScheduleForUser(args: {
  userId: string | undefined;
  url: unknown;
  calendarId: unknown;
  /** The bound to wait; defaults to `APPOINTMENT_SCHEDULE_ADD_TIMEOUT_MS`. */
  timeoutMs?: number;
}): Promise<unknown> {
  const url = typeof args.url === "string" ? args.url : "";
  if (!url) return { error: APPOINTMENT_SCHEDULE_NO_URL_ERROR };
  if (!nonEmpty(args.userId)) return { error: APPOINTMENT_SCHEDULE_NO_USER_ERROR };
  const userId = args.userId as string;
  const rawCalendarId = typeof args.calendarId === "string" ? args.calendarId.trim() : "";
  const timeoutMs = args.timeoutMs ?? APPOINTMENT_SCHEDULE_ADD_TIMEOUT_MS;

  const controller = new AbortController();
  const { signal } = controller;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error(appointmentScheduleAddTimeoutError(timeoutMs)));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  // The race below may leave this promise unobserved; it must never surface
  // as an unhandled rejection.
  aborted.catch(() => {});
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const operation = (async () => {
    await addUserGoogleAppointmentSchedule(
      userId,
      url,
      rawCalendarId.length > 0 ? rawCalendarId : undefined,
      { signal },
    );
    return getStoredGoogleAppointmentSchedules(userId);
  })();
  // An abort rejects the operation's own legs too; that rejection is the
  // timeout, answered above, never a second error.
  operation.catch(() => {});

  try {
    return await Promise.race([operation, aborted]);
  } catch (error) {
    // The bound passed while the add was still running: the answer is the
    // timeout sentence, whichever leg noticed first.
    if (signal.aborted) throw new Error(appointmentScheduleAddTimeoutError(timeoutMs));
    throw error;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export function createGoogleAppointmentSchedulesPrimitiveHandlers(
  resolveActor?: GoogleAppointmentSchedulesActorResolver,
) {
  return {
    "appointment_schedule_add": async (request: ExtensionPrimitiveRequest<unknown>) => {
      // The user is the trusted request actor, never `input`.
      const { userId, deny } = await resolveInvokingUserId(request, resolveActor);
      const input = (request.input ?? {}) as { url?: unknown; calendarId?: unknown };
      return addAppointmentScheduleForUser({
        userId: deny ? undefined : userId,
        url: input.url,
        calendarId: input.calendarId,
      });
    },
    "appointment_schedule_list": async (request: ExtensionPrimitiveRequest<unknown>) => {
      const { userId, deny } = await resolveInvokingUserId(request, resolveActor);
      if (deny || !userId) {
        return {
          items: [] as {
            title: string;
            bookingPageUrl: string;
            calendarId: string;
            calendarSummary: string;
          }[],
          total: 0,
          syncedAt: null,
        };
      }
      const { schedules, syncedAt } = getStoredGoogleAppointmentSchedules(userId);
      return {
        items: schedules.map((s) => ({
          title: s.title,
          bookingPageUrl: s.bookingPageUrl,
          calendarId: s.calendarId,
          calendarSummary: s.calendarSummary,
        })),
        total: schedules.length,
        syncedAt: syncedAt ?? null,
      };
    },
  } as const;
}
