import * as v from "valibot";
import { SlackCursorSchema } from "../../schema.ts";
import type {
  SlackCursor,
  SlackEvent,
  SlackMentionsSourceRecord,
  SlackReadResult,
} from "../../types";
import {
  isSlackBotUser,
  mentionedUserIds,
  messageAt,
  messageTimestamp,
  slackPermalink,
} from "../../utils";

function channelIdOf(message: {
  channel?: string | { id?: string };
  channel_id?: string;
}): string | undefined {
  if (typeof message.channel === "string") return message.channel;
  if (typeof message.channel?.id === "string") return message.channel.id;
  return message.channel_id;
}

/**
 * Search matches as mentions events: only watched mentions by allowed authors, once per
 * message however many watched users it mentions, and only once the monitor is primed.
 */
export function parseSlackMentionReadResult(
  result: SlackReadResult,
  cursorRaw: unknown,
  source: SlackMentionsSourceRecord,
  now: () => Date,
): { events: SlackEvent[]; cursor: SlackCursor } {
  const parsedCursor = v.safeParse(SlackCursorSchema, cursorRaw);
  let previous: Partial<SlackCursor> = {};
  if (parsedCursor.success) previous = parsedCursor.output;
  const cursor: SlackCursor = {
    primed: previous.primed ?? false,
    messageIds: previous.messageIds ?? [],
    latestTs: previous.latestTs,
  };
  const users = new Map(
    (result.users ?? []).map((user) => [
      user.id,
      user.real_name ?? user.name ?? user.id ?? "someone",
    ]),
  );

  const seen = new Set<string>();
  const messages = (result.messages ?? []).filter((message) => {
    if (!message.ts || !channelIdOf(message)) return false;
    const key = `${channelIdOf(message)}:${message.ts}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const watched = (message: (typeof messages)[number]): boolean => {
    if (message.bot_id || message.subtype === "bot_message") return false;
    if (isSlackBotUser(message.user)) return false;
    const mentioned = mentionedUserIds(message.text).filter((id) =>
      source.mentions.includes(id),
    );
    // Naming yourself is not a mention of you, only of the others you name.
    if (mentioned.length === 0 || mentioned.every((id) => id === message.user))
      return false;
    if (source.from?.length && !source.from.includes(message.user ?? ""))
      return false;
    return true;
  };

  let events: SlackEvent[] = [];
  if (cursor.primed) {
    events = messages
      .filter((message) => {
        const key = `${channelIdOf(message)}:${message.ts}`;
        if (cursor.messageIds.includes(key)) return false;
        if (!cursor.latestTs) return true;
        return messageTimestamp(message.ts) > messageTimestamp(cursor.latestTs);
      })
      .filter(watched)
      .map((message) => {
        const channelId = channelIdOf(message)!;
        let text = "[message without text]";
        if (message.text?.trim()) text = message.text.trim();
        let author = users.get(message.user) ?? message.username;
        if (!author) author = message.user;
        if (!author) author = "someone";
        const permalink = slackPermalink(channelId, message.ts!);
        return {
          kind: "message",
          id: `mention:${channelId}:${message.ts}`,
          at: messageAt(message.ts, now),
          summary: `Slack mention by ${author} in ${channelId}`,
          body:
            `${text}\n\nchannel: ${channelId}\nts: ${message.ts}` +
            `${message.thread_ts ? `\nthread_ts: ${message.thread_ts}` : ""}` +
            `\npermalink-ish: ${permalink}`,
          actionable: true,
          subject: {
            type: "slack-message",
            key: `${channelId}:${message.ts}`,
            channel: channelId,
            ts: message.ts!,
            ...(message.thread_ts ? { thread_ts: message.thread_ts } : {}),
            author: message.user ?? author,
            mentioned: mentionedUserIds(message.text),
            url: permalink,
          },
        };
      });
  }

  cursor.primed = true;
  cursor.messageIds = [
    ...new Set([
      ...cursor.messageIds,
      ...messages.map((message) => `${channelIdOf(message)}:${message.ts}`),
    ]),
  ].slice(-500);
  let latestTs = cursor.latestTs;
  for (const message of messages) {
    if (messageTimestamp(message.ts) > messageTimestamp(latestTs))
      latestTs = message.ts;
  }
  cursor.latestTs = latestTs;
  return { events, cursor };
}
