import { describe, it, expect } from "vitest";

import { registerGoogleAppointmentSchedulesPrimitives } from "../mcp/registry";

// cinatra#4515: a registration states whether its tool acts outward on a
// person's behalf. `outward: {}` states that it does, `outward: "none"` that it
// does not (it only reads, or changes only this instance's own records), and no
// field states nothing. This test pins what every tool of this connector
// registers, so a new tool, or a changed statement, shows up here.
describe("what each appointment schedule tool states about acting outward (cinatra#4515)", () => {
  function registeredConfigs(): Map<string, Record<string, unknown>> {
    const configs = new Map<string, Record<string, unknown>>();
    const server = {
      registerTool: (name: string, config: Record<string, unknown>) => {
        configs.set(name, config);
      },
    } as unknown as Parameters<typeof registerGoogleAppointmentSchedulesPrimitives>[0];
    registerGoogleAppointmentSchedulesPrimitives(server);
    return configs;
  }

  const UNSTATED = "(nothing stated)";
  function statement(config: Record<string, unknown>): unknown {
    return "outward" in config ? config.outward : UNSTATED;
  }

  it("states exactly: none on both tools, and no other tool is registered", () => {
    const stated = Object.fromEntries(
      [...registeredConfigs()].map(([name, config]) => [name, statement(config)]),
    );
    expect(stated).toEqual({
      appointment_schedule_add: "none",
      appointment_schedule_list: "none",
    });
  });

  it("states the exact text \"none\" on both tools, not another value", () => {
    const configs = registeredConfigs();
    for (const name of ["appointment_schedule_add", "appointment_schedule_list"]) {
      expect(configs.get(name)?.outward).toBe("none");
    }
  });

  it("keeps the chat step of appointment_schedule_list next to its statement", () => {
    const config = registeredConfigs().get("appointment_schedule_list")!;
    expect(config.outward).toBe("none");
    expect(config.chatStep).toEqual({ hidden: true });
  });
});
