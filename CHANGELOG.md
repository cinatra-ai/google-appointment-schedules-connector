# Changelog

All notable changes to this project are documented here, derived from the
project's merged pull request and release-tag history.

## Unreleased

- Fixed: a save of one schedule keeps the schedules beside it as they are stored at that moment. This needs a Cinatra version whose settings service has `update`.
- Changed: The connector now reports its own connection state to the host.
- Changed: `cinatra/logo.svg` is now the current Google Calendar mark.
- Initial scaffold via `cinatra create-extension connector` + the org hygiene
  workflow set.
- Extract the appointment-schedule store, the `calendar.app.google` booking-page
  allowlist, and the og-scrape enrichment from `@cinatra-ai/google-calendar-connector`
  into this connector, with a per-entry Google Calendar selection and a
  declarative `schema-config` setup surface (record list, booking-page URL,
  live calendar picker, "Add schedule" action, and a Help tab carrying the
  booking-page prose).
- Add the `appointment_schedule_list` MCP tool and move the `chat-user-context`
  + `appointment-schedules` capability providers over with unchanged ids/shapes.
- Declare a required runtime dependency on `@cinatra-ai/google-calendar-connector`.
- Declare a required runtime dependency on `@cinatra-ai/google-oauth-connector`.
- The appointment-schedule row badge now NAMES its calendar: the record-list
  badge opts in to the host DSL's `showsValue`, so it renders the row's stored
  `calendarSummary` (the calendar's own name) instead of the static word
  "Calendar", which stays as the badge's accessible qualifier.
- Add the `appointment_schedule_add` MCP tool, moved from the
  host with the same name, strict input schema, description and behaviour: the
  user comes from the request actor, the add is followed by a read-back, and the
  tool bounds its own outbound requests with one abort signal (30 seconds).
