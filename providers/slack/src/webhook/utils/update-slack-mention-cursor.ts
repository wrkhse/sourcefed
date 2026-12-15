import * as v from "valibot";
import type { MonitorEvent } from "@sourcefed/core";
import { SlackCursorSchema } from "../../schema.ts";
import type { SlackCursor } from "../../types";
import { messageTimestamp } from "../../utils";

export function updateSlackMentionCursor(
  event: MonitorEvent,
  cursorRaw: unknown,
): SlackCursor {
  const parsed = v.safeParse(SlackCursorSchema, cursorRaw);
  let cursor: SlackCursor = {
    primed: false,
    messageIds: [],
    latestTs: undefined,
  };
  if (parsed.success) cursor = parsed.output;
  if (event.id?.startsWith("mention:")) {
    const messageId = event.id.slice("mention:".length);
    if (!cursor.messageIds.includes(messageId))
      cursor.messageIds.push(messageId);
    const ts = messageId.slice(messageId.lastIndexOf(":") + 1);
    if (messageTimestamp(ts) > messageTimestamp(cursor.latestTs))
      cursor.latestTs = ts;
  }
  cursor.primed = true;
  return cursor;
}
