import { PollSourceError } from "@sourcefed/core";
import type { EmailCursor, EmailEvent, EmailSourceRecord } from "../../types";
import { emailEvents } from "./email-events.ts";
import { parseFeed } from "./parse-feed.ts";

/** Answers the Atom feed of an account's unread inbox. */
export type InboxReader = (
  account: string,
  profile?: string,
) => Promise<string>;

export async function pollEmail(
  source: EmailSourceRecord,
  cursorRaw: unknown,
  readFeed: InboxReader,
  now: () => Date,
): Promise<{ events: EmailEvent[]; cursor: EmailCursor; terminal: false }> {
  const { owner, emails } = parseFeed(
    await readFeed(source.account, source.profile),
  );

  // Gmail opens another signed-in account when the one asked for is not signed in.
  if (owner?.toLowerCase() !== source.account)
    throw new PollSourceError(
      `Ardia opened ${owner ?? "an unnamed inbox"} instead of ${source.account}; sign in to it in Ardia, or set the profile it is signed in to`,
    );

  return { ...emailEvents(source, emails, cursorRaw, now), terminal: false };
}
