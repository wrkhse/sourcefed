import type { MonitorEvent } from "@sourcefed/core";
import {
  isSlackBotUser,
  mentionedUserIds,
  messageAt,
  slackPermalink,
} from "../../utils";

// An edit or a deletion arrives as its own subtype, and a bot's own messages carry a bot_id.
const MESSAGE_SUBTYPES = new Set(["thread_broadcast", "file_share"]);

/**
 * A workspace message mentioning someone, as a `slack-mentions` event. Which monitors it is
 * for is the source's `matches` predicate's call, since the mention, its author and its
 * place travel on the event.
 */
export function parseSlackMentionWebhook(
  payload: any,
  _eventName: string,
  deliveryId: string,
  now: () => Date,
): MonitorEvent | undefined {
  if (payload?.type !== "event_callback") return undefined;
  const event = payload.event;
  const isAppMention = event?.type === "app_mention";
  const isMessage =
    event?.type === "message" &&
    (event.subtype === undefined || MESSAGE_SUBTYPES.has(event.subtype));
  if (!isAppMention && !isMessage) return undefined;

  const channelId: string | undefined = event.channel;
  const ts: string | undefined = event.ts;
  if (!channelId || !ts) return undefined;
  if (event.bot_id) return undefined;

  const authorId: string | undefined =
    typeof event.user === "string" ? event.user : undefined;
  if (isSlackBotUser(authorId)) return undefined;

  const mentioned = mentionedUserIds(event.text);
  if (mentioned.length === 0) return undefined;

  let text = "[message without text]";
  if (event.text?.trim()) text = event.text.trim();
  let author = event.username;
  if (!author) author = authorId;
  if (!author) author = "someone";
  const threadTs: string | undefined = event.thread_ts;
  const permalink = slackPermalink(channelId, ts);
  const slackEventId =
    typeof payload.event_id === "string" ? payload.event_id : deliveryId;

  return {
    source: { type: "slack-mentions", mentions: mentioned },
    kind: "message",
    id: `mention:${channelId}:${ts}`,
    at: messageAt(ts, now),
    summary: `Slack mention by ${author} in ${channelId}`,
    body:
      `${text}\n\nchannel: ${channelId}\nts: ${ts}` +
      `${threadTs ? `\nthread_ts: ${threadTs}` : ""}` +
      `\npermalink-ish: ${permalink}\nSlack event: ${slackEventId}`,
    actionable: true,
    subject: {
      type: "slack-message",
      key: `${channelId}:${ts}`,
      channel: channelId,
      ts,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      author: authorId ?? author,
      mentioned,
      url: permalink,
    },
  };
}
