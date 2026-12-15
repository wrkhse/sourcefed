import type { MonitorEvent } from "@sourcefed/core";
import type { SlackMentionsSourceRecord } from "../../types";

/**
 * Whether a parsed mention is for this monitor: a watched user is mentioned, and the
 * author passes its `from` list when it has one.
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
  if (
    !eventSource.mentions.some(
      (id) => typeof id === "string" && source.mentions.includes(id),
    )
  )
    return false;
  if (!source.from?.length) return true;
  const author = (event.subject as { author?: unknown } | undefined)?.author;
  return typeof author === "string" && source.from.includes(author);
}
