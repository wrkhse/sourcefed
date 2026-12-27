import { toMonitorEvent } from "@sourcefed/core";
import type { MonitorCreateInput, SourceInput } from "@sourcefed/core";
import { defineSource, type SourceDefinition } from "@sourcefed/sdk";
import type { EmailSourceRecord } from "./types";
import { EmailCursorSchema, EmailSourceSchema } from "./schema.ts";
import { pollEmail, readInbox } from "./poll";

/** An account's unread inbox, read through Ardia, plus the poll the host drives with its own MCP servers and clock. */
export const emailSource: SourceDefinition<EmailSourceRecord> = {
  type: "email",
  schema: EmailSourceSchema,
  cursor: EmailCursorSchema,
  input: {
    description:
      "New unread email in a Gmail or Google Workspace inbox, read through the user's Ardia browser with their sign-ins; Ardia must be running",
    properties: {
      account: {
        type: "string",
        description: "The inbox's address, e.g. you@example.com",
      },
      profile: {
        type: "string",
        description:
          "Ardia profile the account is signed in to; omit for the first profile",
      },
      match: {
        type: "string",
        description:
          "Case-insensitive regex; only emails whose subject, preview or sender match are delivered",
      },
      exclude: {
        type: "string",
        description: "Case-insensitive regex; emails that match are skipped",
      },
    },
    required: ["account"],
  },
  build: (input: MonitorCreateInput): SourceInput => {
    const account = input.account?.trim().toLowerCase();
    if (!account || !/^[^\s@<>]+@[^\s@<>]+$/.test(account))
      return { error: "account must be an email address" };

    for (const [key, pattern] of [
      ["match", input.match],
      ["exclude", input.exclude],
    ] as const) {
      if (!pattern) continue;
      try {
        new RegExp(pattern, "i");
      } catch {
        return { error: `${key} must be a valid regular expression` };
      }
    }

    const source: EmailSourceRecord = { type: "email", account };
    if (input.profile) source.profile = input.profile;
    if (input.match) source.match = input.match;
    if (input.exclude) source.exclude = input.exclude;
    return source;
  },
  key: (source) => `email:${source.account}`,
  label: (source) => source.account,
  detail: (source) => (source.match || source.exclude ? " · filtered" : ""),
  describe: (source) => `Email to ${source.account}`,
  icon: "󰇮",
  poll: async ({ source, cursor, mcp, now }) => {
    const result = await pollEmail(
      source,
      cursor,
      (account, profile) => readInbox(mcp, account, profile),
      now,
    );

    return {
      cursor: result.cursor,
      events: result.events.map((event) => toMonitorEvent(event, source)),
      terminal: result.terminal,
    };
  },
};

/** The monitor the daemon registers. */
export const EmailMonitor = defineSource(emailSource);
