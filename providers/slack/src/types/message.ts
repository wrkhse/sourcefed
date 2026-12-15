export interface SlackMessage {
  ts?: string;
  thread_ts?: string;
  user?: string;
  username?: string;
  text?: string;
  channel?: string | { id?: string };
  channel_id?: string;
  bot_id?: string;
  subtype?: string;
}
