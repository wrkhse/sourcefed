import { toMonitorEvent } from "@sourcefed/core";
import type { MonitorCreateInput, SourceInput } from "@sourcefed/core";
import { defineSource, type SourceDefinition } from "@sourcefed/sdk";
import type { SlackMentionsSourceRecord } from "../types";
import { SlackCursorSchema, SlackMentionsSourceSchema } from "../schema.ts";
import { normalizeUserIds } from "../utils";
import { pollSlackMentions } from "../poll";
import {
  parseSlackMentionWebhook,
  slackMentionMatches,
  validSlackSignature,
} from "../webhook";
import { slackMentionDeliveryId } from "../webhook/utils/slack-mention-delivery-id.ts";
import { updateSlackMentionCursor } from "../webhook/utils/update-slack-mention-cursor.ts";

function sorted(source: SlackMentionsSourceRecord): SlackMentionsSourceRecord {
  return {
    ...source,
    mentions: [...source.mentions].sort(),
    ...(source.from?.length ? { from: [...source.from].sort() } : {}),
  };
}

/**
 * Every workspace message mentioning the watched users, as data, plus the search poll and
 * the shared Slack webhook the host drives with its own http and clock. Search needs a user
 * token; the webhook needs only the signing secret both Slack sources share.
 */
export const slackMentionsSource: SourceDefinition<SlackMentionsSourceRecord> =
  {
    type: "slack-mentions",
    schema: SlackMentionsSourceSchema,
    cursor: SlackCursorSchema,
    input: {
      description:
        "Every workspace Slack message mentioning the given users, read-only, never replies. Give mentions (Slack user IDs), and optionally from (only these authors trigger)",
      properties: {
        mentions: {
          type: "array",
          items: { type: "string", minLength: 1 },
          minItems: 1,
          description: "Slack user IDs to watch for mentions of",
        },
        from: {
          type: "array",
          items: { type: "string", minLength: 1 },
          description:
            "Only messages by these Slack user IDs trigger; omitted means anyone",
        },
      },
      required: ["mentions"],
    },
    build: (input: MonitorCreateInput): SourceInput => {
      const mentions = normalizeUserIds(input.mentions);
      if (mentions.length === 0)
        return {
          error:
            "mentions must list at least one Slack user ID for a slack-mentions monitor",
        };
      const from = normalizeUserIds(input.from);
      return {
        type: "slack-mentions",
        mentions,
        ...(from.length > 0 ? { from } : {}),
      };
    },
    key: (source) => {
      const watched = sorted(source);
      return `slack-mentions:${watched.mentions.join(",")}:${watched.from?.join(",") ?? ""}`;
    },
    label: (source) => sorted(source).mentions.join(", "),
    detail: (source) => {
      const from = sorted(source).from;
      return from?.length ? ` from ${from.join(", ")}` : "";
    },
    describe: (source) => {
      const watched = sorted(source);
      return `Slack mentions of ${watched.mentions.join(", ")}${watched.from?.length ? ` from ${watched.from.join(", ")}` : ""}`;
    },
    icon: "󰒱",
    poll: async ({ source, cursor, monitorId, http, now }) => {
      const result = await pollSlackMentions(
        http,
        now,
        source,
        cursor,
        monitorId,
      );
      if ("deferred" in result) return result;

      return {
        cursor: result.cursor,
        events: result.events.map((event) => toMonitorEvent(event, source)),
        terminal: result.terminal,
      };
    },
    webhook: {
      path: "/webhooks/slack",
      preferred: true,
      configured: () => Boolean(process.env.SOURCEFED_SLACK_SIGNING_SECRET),
      verify: (body, request, now) => validSlackSignature(body, request, now),
      acknowledgeBeforeDelivery: true,
      challenge: (payload: any) => {
        if (payload.type === "url_verification" && payload.challenge)
          return { challenge: payload.challenge };
        return undefined;
      },
      // One message keeps one delivery id however Slack splits or repeats it, so the
      // daemon's per-monitor delivery record dedupes it by channel and ts, not event_id.
      deliveryId: (_request: Request, payload: unknown) =>
        slackMentionDeliveryId(payload),
      eventName: () => "slack",
      parse: parseSlackMentionWebhook,
      matches: (source: unknown, event) =>
        slackMentionMatches(source as SlackMentionsSourceRecord, event),
      updateCursor: updateSlackMentionCursor,
    },
  };

/** The monitor the daemon registers. */
export const SlackMentionsMonitor = defineSource(slackMentionsSource);
