import type { MonitorEvent } from "@sourcefed/core";
import type { SlackMentionsSourceRecord } from "../../types";

/**
 * Whether a parsed mention is for this monitor: a watched user other than the author is
 * mentioned (naming yourself is not a mention of you), and the author passes its `from`
 * list when it has one.
 */
export function slackMentionMatches(
  source: SlackMentionsSourceRecord,
  event: MonitorEvent,
): boolean {
  const eventSource = event.source as
    { type?: unknown; mentions?: unknown } | null | undefined;
  if (
    !eventSource ||
    eventSource.type !== "slack-mentions" ||
    !Array.isArray(eventSource.mentions)
  )
    return false;
  const author = (event.subject as { author?: unknown } | undefined)?.author;
  const mentioned = eventSource.mentions.filter(
    (id) => typeof id === "string" && source.mentions.includes(id),
  );
  if (mentioned.length === 0) return false;
  if (mentioned.every((id) => id === author)) return false;
  if (!source.from?.length) return true;
  return typeof author === "string" && source.from.includes(author);
}
