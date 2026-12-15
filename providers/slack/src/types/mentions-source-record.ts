export type SlackMentionsSourceRecord = {
  type: "slack-mentions";
  mentions: string[];
  from?: string[];
};
