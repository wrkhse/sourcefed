import * as v from "valibot";
import { EmailCursorSchema } from "../../schema.ts";
import type {
  Email,
  EmailCursor,
  EmailEvent,
  EmailSourceRecord,
} from "../../types";

// The feed lists only the newest unread mail; remember enough that one dropping
// off and coming back (a mail marked unread again) is not new.
const SEEN_LIMIT = 1000;

export function emailEvents(
  source: EmailSourceRecord,
  emails: Email[],
  cursorRaw: unknown,
  now: () => Date,
): { events: EmailEvent[]; cursor: EmailCursor } {
  const parsedCursor = v.safeParse(EmailCursorSchema, cursorRaw);
  const previous: EmailCursor = parsedCursor.success
    ? parsedCursor.output
    : { primed: false, seenIds: [] };

  let events: EmailEvent[] = [];
  if (previous.primed) {
    const seen = new Set(previous.seenIds);
    const match = source.match ? new RegExp(source.match, "i") : undefined;
    const exclude = source.exclude
      ? new RegExp(source.exclude, "i")
      : undefined;
    events = emails
      .filter((email) => !seen.has(email.id))
      .filter((email) => {
        const text = [email.subject, email.preview, email.from]
          .filter(Boolean)
          .join("\n");
        if (match && !match.test(text)) return false;
        if (exclude && exclude.test(text)) return false;
        return true;
      })
      .sort((left, right) =>
        left.at && right.at ? left.at.localeCompare(right.at) : 0,
      )
      .map((email) => emailEvent(email, now));
  }

  const seenIds = [
    ...new Set([...previous.seenIds, ...emails.map((email) => email.id)]),
  ].slice(-SEEN_LIMIT);
  return { events, cursor: { primed: true, seenIds } };
}

// An undated email is stamped by the host's clock, so a replayed poll keeps its own instant.
function emailEvent(email: Email, now: () => Date): EmailEvent {
  const subject = email.subject || "(no subject)";
  return {
    kind: "email",
    id: `email:${email.id}`,
    at: email.at ?? now().toISOString(),
    summary: email.from
      ? `Email from ${email.from}: ${subject}`
      : `Email: ${subject}`,
    body: [email.preview, email.link].filter(Boolean).join("\n\n") || undefined,
    actionable: true,
  };
}
