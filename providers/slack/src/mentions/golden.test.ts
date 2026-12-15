import { test } from "node:test";
import { assertGolden, withEnvironment } from "@sourcefed/sdk";
import { SLACK_MENTIONS_GOLDEN } from "./fixtures/golden.ts";
import { slackMentionsSource } from "./monitor.ts";
import { resetSlackApi } from "../poll";

/** The mentions source's transcript: search polls prime silently, then found mentions emit. */
test("the slack-mentions source replays its recorded transcript", async () => {
  await withEnvironment(
    {
      SOURCEFED_SLACK_TOKEN: "xoxb-test",
      SOURCEFED_SLACK_USER_TOKEN: "xoxp-test",
      SOURCEFED_SLACK_SIGNING_SECRET: "test-signing-secret",
      SOURCEFED_SLACK_REQUESTS_PER_MINUTE: undefined,
      SOURCEFED_SLACK_BOT_USER_ID: undefined,
    },
    async () => {
      // The tokens' budgets and cached user lists live in module-level state; a reset
      // starts the replay from the same state the recording started from.
      resetSlackApi();

      await assertGolden(SLACK_MENTIONS_GOLDEN, slackMentionsSource);
    },
  );
});
