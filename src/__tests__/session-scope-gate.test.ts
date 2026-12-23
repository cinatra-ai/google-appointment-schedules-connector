/**
 * Security proof: this connector ships NO server action. Its surface is
 * declarative and every mutation is a NAMED ACTION that the host dispatches,
 * after it has resolved and authorized the actor. The handler-side invariant is
 * therefore SELF-SCOPING: each action that touches per-user state resolves the
 * session user first (`await requireUserId(ctx)`) and never accepts a user id
 * from the action input. A `"use server"` export here would be a new, unreviewed
 * boundary, so its absence is pinned.
 *
 * Where it runs: this repository's own CI skips its tests (it declares host
 * packages as optional peers), and the host's extension suites run them at the
 * commit the host pins.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function sliceBalancedBlock(source: string, openBraceIndex: number): string {
  let depth = 0;
  for (let i = openBraceIndex; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(openBraceIndex + 1, i);
    }
  }
  throw new Error("unbalanced block");
}

/**
 * The body of the `handler:` arrow registered for a schema-config named action
 * (`ctx.ui.registerAction({ id: "<actionId>", handler: async (...) => { … } })`).
 */
function extractNamedActionHandlerBody(source: string, actionId: string): string {
  const idMarker = `id: "${actionId}"`;
  const idAt = source.indexOf(idMarker);
  if (idAt === -1) throw new Error(`named action ${actionId} not found`);
  const handlerAt = source.indexOf("handler:", idAt);
  if (handlerAt === -1) throw new Error(`named action ${actionId} has no handler`);
  return sliceBalancedBlock(source, source.indexOf("{", source.indexOf("=>", handlerAt)));
}

function firstExecutableStatement(body: string): string {
  let s = body;
  for (;;) {
    const before = s;
    s = s.replace(/^\s+/, "");
    if (s.startsWith("//")) {
      const nl = s.indexOf("\n");
      s = nl === -1 ? "" : s.slice(nl + 1);
    } else if (s.startsWith("/*")) {
      const end = s.indexOf("*/");
      s = end === -1 ? "" : s.slice(end + 2);
    }
    if (s === before) break;
  }
  return s;
}

const SOURCE = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "register.ts"),
  "utf-8",
);

describe("appointment-schedule named actions — host-dispatched, session-self-scoped", () => {
  // Every action that reads or writes a user's stored schedules (or their
  // account-scoped calendar list). `bookingPageGuideReady` is deliberately
  // excluded: it is the Help tab's always-ready probe and touches no state.
  const PER_USER_ACTIONS = [
    "listAppointmentSchedules",
    "deleteAppointmentSchedule",
    "listCalendars",
    "addSchedule",
  ];

  for (const actionId of PER_USER_ACTIONS) {
    it(`${actionId}: resolves the session user FIRST (self-scoping, never from input)`, () => {
      const body = extractNamedActionHandlerBody(SOURCE, actionId);
      expect(firstExecutableStatement(body).startsWith("const userId = await requireUserId(ctx);")).toBe(
        true,
      );
    });
  }

  it("the connector ships NO server action (its whole surface is host-dispatched)", () => {
    expect(SOURCE.includes('"use server"')).toBe(false);
    expect(/export async function \w+Action\b/.test(SOURCE)).toBe(false);
  });

  it("the add path carries calendarId from input but the user id from the session", () => {
    const body = extractNamedActionHandlerBody(SOURCE, "addSchedule");
    // The session-resolved `userId` is the FIRST argument of the store call…
    expect(body).toContain("addUserGoogleAppointmentSchedule(userId, url,");
    // …while `calendarId` is the only per-call selection the payload supplies.
    expect(body).toMatch(/calendarId/);
    // No user identity is ever read off the action payload.
    expect(body).not.toMatch(/\b\w+\s*\??\.\s*_?userId\b/);
  });
});
