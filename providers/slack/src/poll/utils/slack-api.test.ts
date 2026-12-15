import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { fetchHttp } from "@sourcefed/sdk";
import { fetchSlackThread, resetSlackApi } from "./slack-api.ts";
import { SlackRateLimiter } from "./slack-limiter.ts";

const realFetch = globalThis.fetch;
const realToken = process.env.SOURCEFED_SLACK_TOKEN;
const realUserToken = process.env.SOURCEFED_SLACK_USER_TOKEN;
let calls: string[] = [];
let authCalls: Array<{ method: string; authorization: string }> = [];
// Every read happens at one instant, so the cached user list is always fresh.
const now = () => new Date("2026-11-18T12:00:00.000Z");

function stubSlack(replies: Record<string, unknown>): void {
  globalThis.fetch = (async (url: string) => {
    const method = String(url).split("/").pop()!;
    calls.push(method);
    return new Response(
      JSON.stringify(replies[method] ?? { ok: false, error: "unknown_method" }),
    );
  }) as typeof fetch;
}

// Like stubSlack, but replies by the token a call carried, and records every call's token.
function stubSlackByToken(
  repliesFor: (authorization: string, method: string) => unknown,
): void {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = String(url).split("/").pop()!;
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    calls.push(method);
    authCalls.push({ method, authorization });
    return new Response(
      JSON.stringify(
        repliesFor(authorization, method) ?? {
          ok: false,
          error: "unknown_method",
        },
      ),
    );
  }) as typeof fetch;
}

beforeEach(() => {
  calls = [];
  authCalls = [];
  resetSlackApi(new SlackRateLimiter({ requestsPerMinute: 20, log: () => {} }));
  process.env.SOURCEFED_SLACK_TOKEN = "xoxb-test";
  delete process.env.SOURCEFED_SLACK_USER_TOKEN;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realToken === undefined) delete process.env.SOURCEFED_SLACK_TOKEN;
  else process.env.SOURCEFED_SLACK_TOKEN = realToken;
  if (realUserToken === undefined)
    delete process.env.SOURCEFED_SLACK_USER_TOKEN;
  else process.env.SOURCEFED_SLACK_USER_TOKEN = realUserToken;
});

test("monitors share one user list instead of fetching it on every poll", async () => {
  stubSlack({
    "conversations.replies": {
      ok: true,
      messages: [{ ts: "1.1", user: "U1", text: "hi" }],
    },
    "users.list": {
      ok: true,
      members: [{ id: "U1", name: "priya", real_name: "Priya Natarajan" }],
    },
  });

  const first = await fetchSlackThread(fetchHttp(), now, "C1", "1.0", {
    monitorId: "m1",
  });
  const second = await fetchSlackThread(fetchHttp(), now, "C2", "2.0", {
    monitorId: "m2",
  });
  assert.ok(!("deferred" in first) && !("deferred" in second));

  assert.deepEqual(second.users, [
    { id: "U1", name: "priya", real_name: "Priya Natarajan" },
  ]);
  assert.equal(first.users, second.users);
  assert.deepEqual(calls, [
    "conversations.replies",
    "users.list",
    "conversations.replies",
  ]);
});

test("a rate-limited user list still returns the messages and holds no thread back", async () => {
  stubSlack({
    "conversations.replies": {
      ok: true,
      messages: [{ ts: "1.1", user: "U1", text: "hi" }],
    },
    "users.list": { ok: false, error: "ratelimited" },
  });

  const result = await fetchSlackThread(fetchHttp(), now, "C1", "1.0", {
    monitorId: "m1",
  });
  assert.ok(!("deferred" in result));
  assert.equal(result.messages.length, 1);
  assert.deepEqual(result.users, []);

  const next = await fetchSlackThread(fetchHttp(), now, "C2", "2.0", {
    monitorId: "m2",
  });
  assert.ok(!("deferred" in next));
  assert.deepEqual(calls, [
    "conversations.replies",
    "users.list",
    "conversations.replies",
  ]);
});

test("a failed read names Slack's error", async () => {
  stubSlack({
    "conversations.replies": { ok: false, error: "not_in_channel" },
  });

  await assert.rejects(
    fetchSlackThread(fetchHttp(), now, "C1", "1.0", { monitorId: "m1" }),
    /slack conversations\.replies failed: not_in_channel/,
  );
});

test("a read the bot cannot make falls back to the user token", async () => {
  for (const error of ["not_in_channel", "channel_not_found"]) {
    calls = [];
    authCalls = [];
    resetSlackApi(
      new SlackRateLimiter({ requestsPerMinute: 20, log: () => {} }),
    );
    process.env.SOURCEFED_SLACK_USER_TOKEN = "xoxp-test";
    stubSlackByToken((authorization, method) => {
      if (method === "conversations.replies")
        return authorization === "Bearer xoxb-test"
          ? { ok: false, error }
          : {
              ok: true,
              messages: [{ ts: "1.1", user: "U1", text: "hi" }],
            };
      if (method === "users.list")
        return authorization === "Bearer xoxp-test"
          ? {
              ok: true,
              members: [
                { id: "U1", name: "priya", real_name: "Priya Natarajan" },
              ],
            }
          : { ok: false, error: "not_in_channel" };
      return undefined;
    });

    const result = await fetchSlackThread(fetchHttp(), now, "C1", "1.0", {
      monitorId: "m1",
    });
    assert.ok(!("deferred" in result), error);
    assert.equal(result.messages.length, 1);
    assert.deepEqual(result.users, [
      { id: "U1", name: "priya", real_name: "Priya Natarajan" },
    ]);
    assert.deepEqual(
      authCalls.map((call) => `${call.authorization} ${call.method}`),
      [
        "Bearer xoxb-test conversations.replies",
        "Bearer xoxp-test conversations.replies",
        "Bearer xoxp-test users.list",
      ],
      error,
    );
  }
});

test("without a user token the bot's error is the read's error, as before", async () => {
  stubSlackByToken((_authorization, method) =>
    method === "conversations.replies"
      ? { ok: false, error: "not_in_channel" }
      : { ok: false, error: "unknown_method" },
  );

  await assert.rejects(
    fetchSlackThread(fetchHttp(), now, "C1", "1.0", { monitorId: "m1" }),
    /slack conversations\.replies failed: not_in_channel/,
  );
  assert.deepEqual(authCalls, [
    {
      method: "conversations.replies",
      authorization: "Bearer xoxb-test",
    },
  ]);
});

test("a successful bot read never touches the user token", async () => {
  process.env.SOURCEFED_SLACK_USER_TOKEN = "xoxp-test";
  stubSlackByToken((_authorization, method) =>
    method === "conversations.replies"
      ? { ok: true, messages: [{ ts: "1.1", user: "U1", text: "hi" }] }
      : {
          ok: true,
          members: [{ id: "U1", name: "priya", real_name: "Priya Natarajan" }],
        },
  );

  const result = await fetchSlackThread(fetchHttp(), now, "C1", "1.0", {
    monitorId: "m1",
  });
  assert.ok(!("deferred" in result));
  assert.deepEqual(authCalls, [
    {
      method: "conversations.replies",
      authorization: "Bearer xoxb-test",
    },
    { method: "users.list", authorization: "Bearer xoxb-test" },
  ]);
});
