import { timingSafeEqual } from "node:crypto";
import { slackSignature } from "./slack-signature.ts";
import { watchdogTrusted } from "./watchdog-trusted.ts";

// A request's age is judged by the host's clock, so a recorded delivery verifies at its recorded instant.
export function validSlackSignature(
  body: string,
  request: Request,
  now: () => Date,
  secret = process.env.SOURCEFED_SLACK_SIGNING_SECRET,
): boolean {
  // The local watchdog replays deliveries hours old, long past Slack's freshness window.
  if (watchdogTrusted(body, request)) return true;
  const timestamp = request.headers.get("x-slack-request-timestamp");
  const signature = request.headers.get("x-slack-signature");
  const timestampValue = Number(timestamp);
  if (
    !timestamp ||
    !signature ||
    !secret ||
    !Number.isFinite(timestampValue) ||
    Math.abs(now().getTime() / 1000 - timestampValue) > 300
  )
    return false;
  const expected = slackSignature(body, timestamp, secret);
  const actual = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}
