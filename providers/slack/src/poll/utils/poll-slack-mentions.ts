import * as v from "valibot";
import type { SourcePollDeferred } from "@sourcefed/core";
import type { Http } from "@sourcefed/sdk";
import { SlackCursorSchema } from "../../schema.ts";
import { fetchSlackMentionSearch } from "./slack-api.ts";
import { parseSlackMentionReadResult } from "./parse-slack-mention-read-result.ts";
import type {
  SlackCursor,
  SlackEvent,
  SlackMentionsSourceRecord,
} from "../../types";

export type SlackMentionPollRead = {
  events: SlackEvent[];
  cursor: SlackCursor;
  terminal: false;
};

export async function pollSlackMentions(
  http: Http,
  now: () => Date,
  source: SlackMentionsSourceRecord,
  cursorRaw: unknown,
  monitorId: string,
): Promise<SlackMentionPollRead | SourcePollDeferred> {
  // A primed monitor asks only for mentions after the newest it has seen, as a thread
  // poll asks only after its newest reply; a first poll primes silently on the newest page.
  const cursor = v.safeParse(SlackCursorSchema, cursorRaw);
  const primed = cursor.success && cursor.output.primed;
  const after = primed ? cursor.output.latestTs : undefined;
  const result = await fetchSlackMentionSearch(http, now, source.mentions, {
    monitorId,
    first: !primed,
    ...(after ? { after } : {}),
  });
  if ("deferred" in result) return result;

  const parsed = parseSlackMentionReadResult(result, cursorRaw, source, now);
  return { ...parsed, terminal: false };
}
