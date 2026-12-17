import { z } from "zod";
import type { ExtensionMcpToolServer, ExtensionMcpToolResult } from "@cinatra-ai/sdk-extensions";
import {
  createGoogleAppointmentSchedulesPrimitiveHandlers,
  type GoogleAppointmentSchedulesActorResolver,
} from "./handlers";

const TOOL_META: Record<string, { description: string; inputSchema: z.ZodTypeAny }> = {
  // `.strict()` so a caller that tries to smuggle a userId, orgId or calendar
  // NAME gets a validation failure rather than a silently-ignored field. The
  // acting user is the request actor, never an argument.
  "appointment_schedule_add": {
    description:
      "Save a public Google Calendar appointment schedule (booking page) for the CALLING USER. " +
      "Takes the public calendar.app.google booking link, and optionally the id of the calendar " +
      "to tie it to — omitted, the person's primary calendar is used. The schedule is stored per " +
      "user; identity comes from the request context and is never an argument. Returns the " +
      "caller's stored schedules after the add. Use this when someone asks to add, save or " +
      "connect a booking page or appointment schedule.",
    inputSchema: z
      .object({
        url: z
          .string()
          .describe("The public calendar.app.google booking page link for the appointment schedule."),
        calendarId: z
          .string()
          .optional()
          .describe(
            "Optional. The id of the Google calendar to tie the schedule to. Omit to use the " +
              "person's primary calendar. An id that is not one of their calendars is refused.",
          ),
      })
      .strict(),
  },
  "appointment_schedule_list": {
    description:
      "List the invoking user's stored Google Calendar appointment schedules (public booking page URLs, plus the calendar each is tied to). Returns items[], total, and syncedAt.",
    inputSchema: z.object({}),
  },
};

// cinatra#4515: a registration states whether its tool acts outward on a
// person's behalf. Both tools of this connector state `outward: "none"`.
// `appointment_schedule_add` reads the public booking page and the person's
// calendar list, and saves the link in this instance; it creates and changes
// nothing in Google Calendar. `appointment_schedule_list` reads the schedules
// stored here. The statement lets the host tell "does not act outward" from
// "nothing stated". It is a statement, not a permission: the host still decides
// the tool by its own rules. A host older than SDK ABI 2.9.0 cannot read the
// value and holds the tool during an agent run. Spread from a constant so an
// SDK config type without the field still accepts it.
const NO_OUTWARD_TOOL_NAMES = new Set(["appointment_schedule_add", "appointment_schedule_list"]);
const NO_OUTWARD = { outward: "none" as const };

// cinatra#5102: a registration states how the chat shows a call of the tool as
// a step. `appointment_schedule_list` declares that a call gets no step in the
// chat. It is presentation only: the model sees and calls the tool as before,
// and the field grants and refuses nothing. Spread from a constant so an SDK
// config type without the field still accepts it.
const CHAT_STEPS: Record<string, { chatStep: { label?: string; hidden?: boolean } }> = {
  "appointment_schedule_list": { chatStep: { hidden: true } },
};

export function registerGoogleAppointmentSchedulesPrimitives(
  server: ExtensionMcpToolServer,
  resolveActor?: GoogleAppointmentSchedulesActorResolver,
) {
  const handlers = createGoogleAppointmentSchedulesPrimitiveHandlers(resolveActor);

  for (const [name, handler] of Object.entries(handlers)) {
    const meta = TOOL_META[name] ?? { description: name, inputSchema: z.object({}).passthrough() };
    server.registerTool(
      name,
      {
        title: name,
        description: meta.description,
        inputSchema: meta.inputSchema,
        ...(NO_OUTWARD_TOOL_NAMES.has(name) ? NO_OUTWARD : {}),
        ...(CHAT_STEPS[name] ?? {}),
      },
      async (input): Promise<ExtensionMcpToolResult> => {
        const result = await handler({
          primitiveName: name,
          input,
          actor: { actorType: "model", source: "agent" },
          mode: "agentic",
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: Array.isArray(result)
            ? { items: result }
            : typeof result === "object" && result !== null
              ? (result as Record<string, unknown>)
              : { result },
        };
      },
    );
  }
}
