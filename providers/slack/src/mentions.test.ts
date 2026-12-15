import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  InMemoryMonitorStore,
  MonitorRuntime,
  type Monitor,
} from "@sourcefed/core";
import { withEnvironment, type Http } from "@sourcefed/sdk";
import { SlackMentionsMonitor, SlackMonitor } from "./index";
import { pollSlackMentions, resetSlackApi, SlackRateLimiter } from "./poll";
import type { SlackMentionsSourceRecord } from "./types";
import {
  parseSlackMentionWebhook,
  slackMentionMatches,
  slackSignature,
} from "./webhook";
import { slackMentionDeliveryId } from "./webhook/utils/slack-mention-delivery-id.ts";

process.env.SOURCEFED_SLACK_SIGNING_SECRET ??= "test-signing-secret";

const NOW = "2026-11-18T12:00:00.000Z";
const now = () => new Date(NOW);
const OWNER = "U111";
const OTHER = "U222";
const AUTHOR = "U999";

function delivery(event: Record<string, unknown>, eventId = "Ev1") {
  return { type: "event_callback", event_id: eventId, event };
}

function mentionEvent(event: Record<string, unknown>, eventId = "Ev1") {
  return parseSlackMentionWebhook(
    delivery(event, eventId),
    "slack",
    eventId,
    now,
  );
}

const watched: SlackMentionsSourceRecord = {
  type: "slack-mentions",
  mentions: [OWNER],
};

describe("slack-mentions build and key", () => {
  test("normalizes mentions and from to sorted unique user ids", () => {
    assert.deepEqual(
      SlackMentionsMonitor.build({
        mentions: [OTHER, `<@${OWNER}|owner>`, OWNER, " "],
        from: [AUTHOR, AUTHOR],
      }),
      { type: "slack-mentions", mentions: [OWNER, OTHER], from: [AUTHOR] },
    );
  });

  test("omits an empty from list and rejects no mentions", () => {
    assert.deepEqual(
      SlackMentionsMonitor.build({ mentions: [OWNER], from: [] }),
      {
        type: "slack-mentions",
        mentions: [OWNER],
      },
    );
    assert.deepEqual(SlackMentionsMonitor.build({ mentions: [] }), {
      error:
        "mentions must list at least one Slack user ID for a slack-mentions monitor",
    });
    assert.deepEqual(SlackMentionsMonitor.build({}), {
      error:
        "mentions must list at least one Slack user ID for a slack-mentions monitor",
    });
  });

  test("keys by the id sets, stably for the same sets in any order", () => {
    const one = SlackMentionsMonitor.build({ mentions: [OTHER, OWNER] });
    const two = SlackMentionsMonitor.build({ mentions: [OWNER, OTHER] });
    assert.equal(
      SlackMentionsMonitor.key(one as SlackMentionsSourceRecord),
      SlackMentionsMonitor.key(two as SlackMentionsSourceRecord),
    );
    const from = SlackMentionsMonitor.build({
      mentions: [OWNER],
      from: [AUTHOR],
    });
    assert.notEqual(
      SlackMentionsMonitor.key(from as SlackMentionsSourceRecord),
      SlackMentionsMonitor.key(watched),
    );
    assert.equal(SlackMentionsMonitor.key(watched), `slack-mentions:${OWNER}:`);
  });
});

describe("slack-mentions webhook parsing", () => {
  test("emits for an app_mention of the watched user", () => {
    const event = mentionEvent({
      type: "app_mention",
      user: AUTHOR,
      text: `<@${OWNER}> are you around?`,
      ts: "1700000600.000700",
      channel: "C123",
    });

    assert.ok(event);
    assert.deepEqual(event.source, {
      type: "slack-mentions",
      mentions: [OWNER],
    });
    assert.equal(event.id, `mention:C123:1700000600.000700`);
    assert.equal(event.summary, `Slack mention by ${AUTHOR} in C123`);
    assert.match(event.body ?? "", /channel: C123\nts: 1700000600\.000700/);
    assert.match(
      event.body ?? "",
      /permalink-ish: https:\/\/slack\.com\/archives\/C123\/p1700000600000700/,
    );
    assert.match(event.body ?? "", /Slack event: Ev1$/);
    assert.equal(event.actionable, true);
    assert.equal(event.subject?.author, AUTHOR);
    assert.deepEqual(event.subject?.mentioned, [OWNER]);
    assert.equal(slackMentionMatches(watched, event), true);
  });

  test("emits for a message mentioning the owner, in a thread or broadcast", () => {
    for (const extra of [
      {},
      { thread_ts: "1700000000.000100" },
      { subtype: "thread_broadcast" },
      { subtype: "file_share" },
    ]) {
      const event = mentionEvent({
        type: "message",
        user: AUTHOR,
        text: `hi <@${OWNER}>`,
        ts: "1700000600.000700",
        channel: "C123",
        ...extra,
      });
      assert.ok(event, JSON.stringify(extra));
      assert.equal(slackMentionMatches(watched, event), true);
    }
  });

  test("an app_mention and its message event name one delivery", () => {
    const appMention = delivery(
      {
        type: "app_mention",
        user: AUTHOR,
        text: `<@${OWNER}> hi`,
        ts: "1700000600.000700",
        channel: "C123",
      },
      "EvA",
    );
    const message = delivery(
      {
        type: "message",
        user: AUTHOR,
        text: `<@${OWNER}> hi`,
        ts: "1700000600.000700",
        channel: "C123",
      },
      "EvB",
    );
    assert.equal(
      slackMentionDeliveryId(appMention),
      "mention:C123:1700000600.000700",
    );
    assert.equal(
      slackMentionDeliveryId(message),
      slackMentionDeliveryId(appMention),
    );
  });

  test("drops the bot's own messages", () => {
    assert.equal(
      mentionEvent({
        type: "message",
        user: AUTHOR,
        bot_id: "B123",
        text: `<@${OWNER}> deployed`,
        ts: "1700000600.000700",
        channel: "C123",
      }),
      undefined,
    );
  });

  test("drops the bot user itself when the host names it", async () => {
    await withEnvironment({ SOURCEFED_SLACK_BOT_USER_ID: "UBOT" }, async () => {
      assert.equal(
        mentionEvent({
          type: "app_mention",
          user: "UBOT",
          text: `<@${OWNER}> deployed`,
          ts: "1700000600.000700",
          channel: "C123",
        }),
        undefined,
      );
    });
  });

  test("drops edits and deletes", () => {
    for (const subtype of ["message_changed", "message_deleted"]) {
      assert.equal(
        mentionEvent({
          type: "message",
          subtype,
          user: AUTHOR,
          text: `<@${OWNER}> edited`,
          ts: "1700000600.000700",
          channel: "C123",
        }),
        undefined,
        subtype,
      );
    }
  });

  test("ignores text that mentions nobody watched", () => {
    assert.equal(
      mentionEvent({
        type: "message",
        user: AUTHOR,
        text: "no mention here",
        ts: "1700000600.000700",
        channel: "C123",
      }),
      undefined,
    );
    const other = mentionEvent({
      type: "message",
      user: AUTHOR,
      text: `<@${OTHER}> hi`,
      ts: "1700000600.000700",
      channel: "C123",
    });
    assert.ok(other);
    assert.equal(slackMentionMatches(watched, other), false);
  });

  test("the from list admits only its authors", () => {
    const event = mentionEvent({
      type: "message",
      user: AUTHOR,
      text: `<@${OWNER}> hi`,
      ts: "1700000600.000700",
      channel: "C123",
    })!;
    assert.equal(
      slackMentionMatches({ ...watched, from: [AUTHOR] }, event),
      true,
    );
    assert.equal(
      slackMentionMatches({ ...watched, from: [OTHER] }, event),
      false,
    );
    assert.equal(slackMentionMatches(watched, event), true);
  });

  test("a message naming its own author is not a mention of them", () => {
    const selfOnly = mentionEvent({
      type: "message",
      user: OWNER,
      text: `tag <@${OWNER}> in the channel`,
      ts: "1700000600.000700",
      channel: "C123",
    })!;
    assert.equal(slackMentionMatches(watched, selfOnly), false);
    assert.equal(
      slackMentionMatches(
        { type: "slack-mentions", mentions: [OWNER, OTHER] },
        selfOnly,
      ),
      false,
    );

    const selfAndOther = mentionEvent({
      type: "message",
      user: OWNER,
      text: `<@${OWNER}> over to <@${OTHER}>`,
      ts: "1700000600.000700",
      channel: "C123",
    })!;
    assert.equal(
      slackMentionMatches(
        { type: "slack-mentions", mentions: [OWNER, OTHER] },
        selfAndOther,
      ),
      true,
    );
    assert.equal(slackMentionMatches(watched, selfAndOther), false);
  });
});

type SearchMatch = Record<string, unknown>;

function fakeSlackHttp(matchesByQuery: Map<string, SearchMatch[]>): Http {
  const members = [
    { id: AUTHOR, name: "author", real_name: "Ann Author" },
    { id: "U888", name: "other", real_name: "Otto Other" },
  ];
  const http: Http = {
    fetch: async (url, init) => {
      const method = String(url).split("/").pop()!;
      const params = new URLSearchParams(init?.body ?? "");
      if (method === "search.messages") {
        const matches = matchesByQuery.get(params.get("query") ?? "") ?? [];
        return Response.json({
          ok: true,
          messages: {
            total: matches.length,
            pagination: {
              page: 1,
              count: 100,
              total_count: matches.length,
              page_count: 1,
            },
            matches,
          },
        });
      }
      if (method === "users.list")
        return Response.json({
          ok: true,
          members,
          response_metadata: { next_cursor: "" },
        });
      return Response.json({ ok: false, error: "unknown_method" });
    },
    json: async (url, init) => (await http.fetch(url, init)).json(),
  };
  return http;
}

describe("slack-mentions polling", () => {
  const realToken = process.env.SOURCEFED_SLACK_USER_TOKEN;

  beforeEach(() => {
    process.env.SOURCEFED_SLACK_USER_TOKEN = "xoxp-test";
    resetSlackApi(
      new SlackRateLimiter({ requestsPerMinute: 20, log: () => {} }),
    );
  });

  afterEach(() => {
    if (realToken === undefined) delete process.env.SOURCEFED_SLACK_USER_TOKEN;
    else process.env.SOURCEFED_SLACK_USER_TOKEN = realToken;
  });

  const oldMatch: SearchMatch = {
    type: "message",
    user: AUTHOR,
    text: `<@${OWNER}> earlier`,
    ts: "1700000100.000200",
    channel: { id: "C1", name: "general" },
  };
  const newMatch: SearchMatch = {
    type: "message",
    user: AUTHOR,
    text: `<@${OWNER}> new one`,
    ts: "1700000800.000900",
    channel: { id: "C1", name: "general" },
  };

  test("primes silently on the first poll, then emits only new matches", async () => {
    const matches = new Map<string, SearchMatch[]>([
      [`<@${OWNER}>`, [oldMatch]],
    ]);
    const http = fakeSlackHttp(matches);

    const primed = await pollSlackMentions(http, now, watched, undefined, "m1");
    assert.ok(!("deferred" in primed));
    assert.deepEqual(primed.events, []);
    assert.equal(primed.cursor.primed, true);
    assert.deepEqual(primed.cursor.messageIds, ["C1:1700000100.000200"]);
    assert.equal(primed.cursor.latestTs, "1700000100.000200");

    matches.set(`<@${OWNER}>`, [newMatch, oldMatch]);
    const next = await pollSlackMentions(
      http,
      now,
      watched,
      primed.cursor,
      "m1",
    );
    assert.ok(!("deferred" in next));
    assert.equal(next.events.length, 1);
    assert.equal(next.events[0].id, "mention:C1:1700000800.000900");
    assert.equal(next.events[0].summary, "Slack mention by Ann Author in C1");
    assert.match(
      next.events[0].body,
      /permalink-ish: https:\/\/slack\.com\/archives\/C1\/p1700000800000900/,
    );

    const again = await pollSlackMentions(
      http,
      now,
      watched,
      next.cursor,
      "m1",
    );
    assert.ok(!("deferred" in again));
    assert.deepEqual(again.events, []);
  });

  test("applies the from list while polling", async () => {
    const byAuthor = { ...watched, from: ["U888"] };
    const http = fakeSlackHttp(
      new Map([[`<@${OWNER}>`, [newMatch, oldMatch]]]),
    );
    const primed = await pollSlackMentions(
      http,
      now,
      byAuthor,
      undefined,
      "m1",
    );
    assert.ok(!("deferred" in primed));
    const next = await pollSlackMentions(
      http,
      now,
      byAuthor,
      primed.cursor,
      "m1",
    );
    assert.ok(!("deferred" in next));
    assert.deepEqual(next.events, []);
  });

  test("a search match naming only its own author emits nothing", async () => {
    const selfMatch: SearchMatch = {
      type: "message",
      user: OWNER,
      text: `remind <@${OWNER}> later`,
      ts: "1700000800.000900",
      channel: { id: "C1", name: "general" },
    };
    const matches = new Map<string, SearchMatch[]>([
      [`<@${OWNER}>`, [oldMatch]],
    ]);
    const http = fakeSlackHttp(matches);
    const primed = await pollSlackMentions(http, now, watched, undefined, "m1");
    assert.ok(!("deferred" in primed));

    matches.set(`<@${OWNER}>`, [selfMatch, oldMatch]);
    const next = await pollSlackMentions(
      http,
      now,
      watched,
      primed.cursor,
      "m1",
    );
    assert.ok(!("deferred" in next));
    assert.deepEqual(next.events, []);
    assert.equal(next.cursor.latestTs, "1700000800.000900");
  });

  test("reports a missing user token the way other sources report missing credentials", async () => {
    await withEnvironment(
      { SOURCEFED_SLACK_USER_TOKEN: undefined },
      async () => {
        await assert.rejects(
          pollSlackMentions(
            fakeSlackHttp(new Map()),
            now,
            watched,
            undefined,
            "m1",
          ),
          /slack search\.messages failed: SOURCEFED_SLACK_USER_TOKEN is not set/,
        );
      },
    );
  });
});

describe("slack webhook path sharing through the runtime", () => {
  type Delivered = { monitorId: string; type: string; id?: string };

  function runtime() {
    const delivered: Delivered[] = [];
    const sources: Record<string, Monitor<any>> = {
      slack: SlackMonitor,
      "slack-mentions": SlackMentionsMonitor,
    };
    const monitorRuntime = new MonitorRuntime({
      store: new InMemoryMonitorStore(),
      sink: {
        deliver: async ({ monitor, event }) => {
          delivered.push({
            monitorId: monitor.id,
            type: monitor.source.type,
            id: event.id,
          });
          return { ok: true };
        },
      },
      sources,
      sourcesForWebhookPath: (path) =>
        Object.values(sources).filter(
          (source) => source.webhook?.path === path,
        ),
    });
    return { monitorRuntime, delivered };
  }

  async function create(
    monitorRuntime: MonitorRuntime,
    source: { type: string } & Record<string, unknown>,
  ) {
    return (
      await monitorRuntime.service.create({
        name: String(source.type),
        source,
        delivery: "webhook",
        target: { kind: "test", id: "session-1" },
        pollIntervalSec: 60,
      })
    ).monitor;
  }

  async function post(monitorRuntime: MonitorRuntime, payload: unknown) {
    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const request = new Request("http://localhost/webhooks/slack", {
      method: "POST",
      body,
      headers: {
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": slackSignature(
          body,
          timestamp,
          "test-signing-secret",
        ),
      },
    });
    return monitorRuntime.webhook(request);
  }

  async function waitFor(delivered: Delivered[], count: number): Promise<void> {
    for (let i = 0; i < 200 && delivered.length < count; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
  }

  test("one message arriving as app_mention and as message emits once", async () => {
    const { monitorRuntime, delivered } = runtime();
    await create(monitorRuntime, { type: "slack-mentions", mentions: [OWNER] });
    const base = {
      user: AUTHOR,
      text: `<@${OWNER}> hi`,
      ts: "1700000600.000700",
      channel: "C999",
    };

    const first = await post(
      monitorRuntime,
      delivery({ type: "app_mention", ...base }, "EvA"),
    );
    assert.equal(first.status, 202);
    await waitFor(delivered, 1);
    assert.equal(delivered.length, 1);

    const second = await post(
      monitorRuntime,
      delivery({ type: "message", ...base }, "EvB"),
    );
    assert.equal(second.status, 202);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(delivered, [
      {
        monitorId: delivered[0].monitorId,
        type: "slack-mentions",
        id: "mention:C999:1700000600.000700",
      },
    ]);
  });

  test("one delivery feeds a thread monitor and the mentions monitor", async () => {
    const { monitorRuntime, delivered } = runtime();
    await create(monitorRuntime, { type: "slack-mentions", mentions: [OWNER] });
    await create(monitorRuntime, {
      type: "slack",
      channelId: "C999",
      threadTs: "1700000000.000100",
    });

    const response = await post(
      monitorRuntime,
      delivery({
        type: "message",
        user: AUTHOR,
        text: `<@${OWNER}> replying in thread`,
        ts: "1700000600.000700",
        channel: "C999",
        thread_ts: "1700000000.000100",
      }),
    );
    assert.equal(response.status, 202);
    await waitFor(delivered, 2);

    assert.deepEqual(delivered.map((entry) => entry.type).sort(), [
      "slack",
      "slack-mentions",
    ]);
    assert.ok(
      delivered.some((entry) => entry.id === "mention:C999:1700000600.000700"),
    );
    assert.ok(
      delivered.some((entry) => entry.id === "message:1700000600.000700"),
    );
  });

  test("a mentions monitor is heartbeated by a delivery its matches accepts", async () => {
    const { monitorRuntime, delivered } = runtime();
    const monitor = await create(monitorRuntime, {
      type: "slack-mentions",
      mentions: [OWNER, OTHER],
    });

    await post(
      monitorRuntime,
      delivery({
        type: "message",
        user: AUTHOR,
        text: `<@${OWNER}> only one of the watched two`,
        ts: "1700000600.000700",
        channel: "C999",
      }),
    );
    await waitFor(delivered, 1);
    for (let i = 0; i < 200; i += 1) {
      const fresh = await monitorRuntime.service.get(monitor.id);
      if (fresh?.cursors.__webhookHeartbeatAt) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const fresh = await monitorRuntime.service.get(monitor.id);
    assert.ok(fresh?.cursors.__webhookHeartbeatAt);
  });
});
