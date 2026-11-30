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
