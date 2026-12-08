import { describe, it, expect } from "vitest";

import { registerGoogleAppointmentSchedulesPrimitives } from "../mcp/registry";

// cinatra#5102: a registration declares how the chat shows a call of the tool
// as a step. `appointment_schedule_list` declares that a call gets no step in
// the chat, and no other tool of this connector declares a chat step.
describe("appointment_schedule_list declares its chat step (cinatra#5102)", () => {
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

  it("registers appointment_schedule_list with chatStep { hidden: true }", () => {
    const config = registeredConfigs().get("appointment_schedule_list");
    expect(config).toBeDefined();
    expect(config!.chatStep).toEqual({ hidden: true });
  });

  it("declares a chat step on appointment_schedule_list only", () => {
    const declared = [...registeredConfigs()]
      .filter(([, config]) => "chatStep" in config)
      .map(([name]) => name);
    expect(declared).toEqual(["appointment_schedule_list"]);
  });
});
