import type { GoldenFixture } from "@sourcefed/sdk";

/** The slack-mentions source's recorded transcript: search priming, a found mention, and webhook deliveries. */
export const SLACK_MENTIONS_GOLDEN: GoldenFixture = {
  provider: "slack-mentions",
  recordedFrom: "slack-mentions introduction",
  base: "https://slack.com/api",
  cases: [
    {
      name: "mentions-priming",
      now: "2026-11-18T12:10:00.000Z",
      build: {
        name: "mentions",
        sourceType: "slack-mentions",
        mentions: ["U1", "U2"],
      },
      cursor: null,
      replies: [
        {
          body: {
            ok: true,
            messages: {
              total: 1,
              pagination: {
                page: 1,
                count: 100,
                total_count: 1,
                page_count: 1,
              },
              matches: [
                {
                  type: "message",
                  user: "U9",
                  text: "<@U1> earlier",
                  ts: "1700000100.000200",
                  channel: { id: "C1", name: "general" },
                },
              ],
            },
          },
        },
        {
          body: {
            ok: true,
            messages: {
              total: 1,
              pagination: {
                page: 1,
                count: 100,
                total_count: 1,
                page_count: 1,
              },
              matches: [
                {
                  type: "message",
                  user: "U8",
                  text: "<@U2> hi",
                  ts: "1700000200.000300",
                  channel: { id: "C2", name: "random" },
                },
              ],
            },
          },
        },
        {
          body: {
            ok: true,
            members: [
              { id: "U9", name: "nine", real_name: "Nina Nine" },
              { id: "U8", name: "eight", real_name: "Ed Eight" },
            ],
            response_metadata: { next_cursor: "" },
          },
        },
      ],
      requests: [
        {
          method: "POST",
          url: "https://slack.com/api/search.messages",
          headers: {
            authorization: "«redacted»",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "query=%3C%40U1%3E&sort=timestamp&sort_dir=desc&count=100&page=1",
        },
        {
          method: "POST",
          url: "https://slack.com/api/search.messages",
          headers: {
            authorization: "«redacted»",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "query=%3C%40U2%3E&sort=timestamp&sort_dir=desc&count=100&page=1",
        },
        {
          method: "POST",
          url: "https://slack.com/api/users.list",
          headers: {
            authorization: "«redacted»",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "limit=200",
        },
      ],
      source: {
        type: "slack-mentions",
        mentions: ["U1", "U2"],
      },
      key: "slack-mentions:U1,U2:",
      label: "U1, U2",
      detail: "",
      describe: "Slack mentions of U1, U2",
      icon: "󰒱",
      schema: {
        description:
          "Every workspace Slack message mentioning the given users, read-only, never replies. Give mentions (Slack user IDs), and optionally from (only these authors trigger)",
        properties: {
          mentions: {
            type: "array",
            items: { type: "string", minLength: 1 },
            minItems: 1,
            description: "Slack user IDs to watch for mentions of",
          },
          from: {
            type: "array",
            items: { type: "string", minLength: 1 },
            description:
              "Only messages by these Slack user IDs trigger; omitted means anyone",
          },
        },
        required: ["mentions"],
      },
      events: [],
      cursorAfter: {
        primed: true,
        messageIds: ["C1:1700000100.000200", "C2:1700000200.000300"],
        latestTs: "1700000200.000300",
      },
      terminal: false,
    },
    {
      name: "mention-found",
      now: "2026-11-18T12:11:00.000Z",
      build: {
        name: "mentions",
        sourceType: "slack-mentions",
        mentions: ["U1"],
        from: ["U9"],
      },
      cursor: {
        primed: true,
        messageIds: ["C1:1700000100.000200"],
        latestTs: "1700000100.000200",
      },
      replies: [
        {
          body: {
            ok: true,
            messages: {
              total: 1,
              pagination: {
                page: 1,
                count: 100,
                total_count: 1,
                page_count: 1,
              },
              matches: [
                {
                  type: "message",
                  user: "U9",
                  text: "<@U1> new one",
                  ts: "1700000800.000900",
                  thread_ts: "1700000100.000200",
                  channel: { id: "C1", name: "general" },
                },
              ],
            },
          },
        },
      ],
      // No users.list request: the priming case's list is still cached for this token,
      // and Nina Nine is named from it, as the slack golden thread-reply case does.
      requests: [
        {
          method: "POST",
          url: "https://slack.com/api/search.messages",
          headers: {
            authorization: "«redacted»",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "query=%3C%40U1%3E&sort=timestamp&sort_dir=desc&count=100&page=1",
        },
      ],
      source: {
        type: "slack-mentions",
        mentions: ["U1"],
        from: ["U9"],
      },
      key: "slack-mentions:U1:U9",
      label: "U1",
      detail: " from U9",
      describe: "Slack mentions of U1 from U9",
      icon: "󰒱",
      schema: {
        description:
          "Every workspace Slack message mentioning the given users, read-only, never replies. Give mentions (Slack user IDs), and optionally from (only these authors trigger)",
        properties: {
          mentions: {
            type: "array",
            items: { type: "string", minLength: 1 },
            minItems: 1,
            description: "Slack user IDs to watch for mentions of",
          },
          from: {
            type: "array",
            items: { type: "string", minLength: 1 },
            description:
              "Only messages by these Slack user IDs trigger; omitted means anyone",
          },
        },
        required: ["mentions"],
      },
      events: [
        {
          source: {
            type: "slack-mentions",
            mentions: ["U1"],
            from: ["U9"],
          },
          kind: "message",
          id: "mention:C1:1700000800.000900",
          at: "2023-11-14T22:26:40.000Z",
          summary: "Slack mention by Nina Nine in C1",
          body: "<@U1> new one\n\nchannel: C1\nts: 1700000800.000900\nthread_ts: 1700000100.000200\npermalink-ish: https://slack.com/archives/C1/p1700000800000900",
          actionable: true,
          subject: {
            type: "slack-message",
            key: "C1:1700000800.000900",
            channel: "C1",
            ts: "1700000800.000900",
            thread_ts: "1700000100.000200",
            author: "U9",
            mentioned: ["U1"],
            url: "https://slack.com/archives/C1/p1700000800000900",
          },
        },
      ],
      cursorAfter: {
        primed: true,
        messageIds: ["C1:1700000100.000200", "C1:1700000800.000900"],
        latestTs: "1700000800.000900",
      },
      terminal: false,
    },
  ],
  webhook: {
    path: "/webhooks/slack",
    preferred: true,
    acknowledgeBeforeDelivery: true,
    configured: true,
    cases: [
      {
        name: "app-mention",
        now: "2026-11-18T12:10:00.000Z",
        headers: {
          "x-slack-request-timestamp": "1795003800",
          "x-slack-signature":
            "v0=a7972d64a3af50953d88e31e69bfb2f27ca0ba1639fa022928104d737a127f9f",
        },
        body: '{"type":"event_callback","event_id":"EvM1","event":{"type":"app_mention","user":"U9","text":"<@U1> are you around?","ts":"1700000600.000700","channel":"C123","event_ts":"1700000600.000700"}}',
        cursor: null,
        verified: true,
        challenge: null,
        deliveryId: "mention:C123:1700000600.000700",
        eventName: "slack",
        event: {
          source: { type: "slack-mentions", mentions: ["U1"] },
          kind: "message",
          id: "mention:C123:1700000600.000700",
          at: "2023-11-14T22:23:20.000Z",
          summary: "Slack mention by U9 in C123",
          body: "<@U1> are you around?\n\nchannel: C123\nts: 1700000600.000700\npermalink-ish: https://slack.com/archives/C123/p1700000600000700\nSlack event: EvM1",
          actionable: true,
          subject: {
            type: "slack-message",
            key: "C123:1700000600.000700",
            channel: "C123",
            ts: "1700000600.000700",
            author: "U9",
            mentioned: ["U1"],
            url: "https://slack.com/archives/C123/p1700000600000700",
          },
        },
        cursorAfter: {
          primed: true,
          messageIds: ["C123:1700000600.000700"],
          latestTs: "1700000600.000700",
        },
      },
      {
        name: "thread-message-mention",
        now: "2026-11-18T12:11:00.000Z",
        headers: {
          "x-slack-request-timestamp": "1795003860",
          "x-slack-signature":
            "v0=f56e191b260588cf847bf6fd7afd1b436838645be2531ed1b1f8b89d31277dd2",
        },
        body: '{"type":"event_callback","event_id":"EvM2","event":{"type":"message","channel":"C123","thread_ts":"1700000000.000100","ts":"1700000700.000800","event_ts":"1700000700.000800","user":"U8","text":"<@U2> in thread"}}',
        cursor: {
          primed: true,
          messageIds: ["C123:1700000600.000700"],
          latestTs: "1700000600.000700",
        },
        verified: true,
        challenge: null,
        deliveryId: "mention:C123:1700000700.000800",
        eventName: "slack",
        event: {
          source: { type: "slack-mentions", mentions: ["U2"] },
          kind: "message",
          id: "mention:C123:1700000700.000800",
          at: "2023-11-14T22:25:00.000Z",
          summary: "Slack mention by U8 in C123",
          body: "<@U2> in thread\n\nchannel: C123\nts: 1700000700.000800\nthread_ts: 1700000000.000100\npermalink-ish: https://slack.com/archives/C123/p1700000700000800\nSlack event: EvM2",
          actionable: true,
          subject: {
            type: "slack-message",
            key: "C123:1700000700.000800",
            channel: "C123",
            ts: "1700000700.000800",
            thread_ts: "1700000000.000100",
            author: "U8",
            mentioned: ["U2"],
            url: "https://slack.com/archives/C123/p1700000700000800",
          },
        },
        cursorAfter: {
          primed: true,
          messageIds: ["C123:1700000600.000700", "C123:1700000700.000800"],
          latestTs: "1700000700.000800",
        },
      },
    ],
  },
};
