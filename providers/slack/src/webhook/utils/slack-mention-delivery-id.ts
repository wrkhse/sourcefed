/**
 * One Slack message, one delivery id, however Slack splits it into events: an app_mention
 * and its message event, and a delivery per subscription, all name the same channel and ts.
 */
export function slackMentionDeliveryId(payload: any): string | undefined {
  const event = payload?.event;
  if (typeof event?.channel === "string" && typeof event?.ts === "string")
    return `mention:${event.channel}:${event.ts}`;
  return typeof payload?.event_id === "string" ? payload.event_id : undefined;
}
