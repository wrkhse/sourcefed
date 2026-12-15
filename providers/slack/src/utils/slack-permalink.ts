// A message's permalink as Slack's archives URLs write it: the timestamp without its dot.
export function slackPermalink(channelId: string, ts: string): string {
  return `https://slack.com/archives/${channelId}/p${ts.replace(".", "")}`;
}
