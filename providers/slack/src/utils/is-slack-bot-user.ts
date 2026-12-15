// The bot's own user id, when the host names it, so its messages never count as mentions.
export function isSlackBotUser(userId: string | undefined): boolean {
  if (!userId) return false;
  const botUserId = process.env.SOURCEFED_SLACK_BOT_USER_ID;
  return botUserId !== undefined && botUserId !== "" && userId === botUserId;
}
