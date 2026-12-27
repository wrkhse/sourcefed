import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { McpError, type Mcp } from "@sourcefed/sdk";
import type { EmailSourceRecord } from "./types";
import { EmailMonitor } from "./index";
import { emailEvents, parseFeed, pollEmail, readInbox } from "./poll";

const source: EmailSourceRecord = { type: "email", account: "me@example.com" };
const now = () => new Date("2026-11-18T12:00:00.000Z");

const feed = (entries = "", owner = "me@example.com"): string =>
  `<?xml version="1.0" encoding="UTF-8"?><feed version="0.3" xmlns="http://purl.org/atom/ns#"><title>Gmail - Inbox for ${owner}</title>${entries}</feed>`;

const entry = (
  id: string,
  title: string,
  name = "Ali from HiringCafe",
  email = "ali@hiring.cafe",
): string =>
  `<entry><title>${title}</title><summary>Last night \u200c\u200b\u200dyour agent found jobs&amp;more</summary><link rel="alternate" href="https://mail.google.com/mail/u/0?account_id=a@b.c&amp;message_id=${id}&amp;view=conv" type="text/html"/><modified>2026-11-06T09:41:00Z</modified><issued>2026-11-06T09:40:00Z</issued><id>tag:gmail.google.com,2004:${id}</id><author><name>${name}</name><email>${email}</email></author></entry>`;

const emails = (entries: string) => parseFeed(feed(entries)).emails;

describe("email monitor source", () => {
  test("builds a source with its optional profile and filters", () => {
    assert.deepEqual(
      EmailMonitor.build({
        account: " Me@Example.com ",
        profile: "Work",
        match: "interview",
        exclude: "newsletter",
      }),
      {
        type: "email",
        account: "me@example.com",
        profile: "Work",
        match: "interview",
        exclude: "newsletter",
      },
    );
  });

  test("rejects a missing or malformed account and a broken pattern", () => {
    const error = "account must be an email address";
    assert.deepEqual(EmailMonitor.build({}), { error });
    assert.deepEqual(EmailMonitor.build({ account: "me" }), { error });
    assert.deepEqual(
      EmailMonitor.build({ account: "me@example.com", match: "(" }),
      { error: "match must be a valid regular expression" },
    );
  });

  test("validates stored sources and polls", () => {
    assert.deepEqual(EmailMonitor.validateSource(source), source);
    assert.equal(EmailMonitor.initialDelivery(source), "poll");
    assert.equal(EmailMonitor.describe(source), "Email to me@example.com");
  });
});

describe("feed parsing", () => {
  test("reads the owner and each email", () => {
    assert.deepEqual(
      parseFeed(feed(entry("1a2b", "114 new jobs &lt;for you&gt;"))),
      {
        owner: "me@example.com",
        emails: [
          {
            id: "tag:gmail.google.com,2004:1a2b",
            subject: "114 new jobs <for you>",
            preview: "Last night your agent found jobs&more",
            from: "Ali from HiringCafe <ali@hiring.cafe>",
            link: "https://mail.google.com/mail/u/0?account_id=a@b.c&message_id=1a2b&view=conv",
            at: "2026-11-06T09:40:00.000Z",
          },
        ],
      },
    );
  });

  test("never takes the owner from an email's own text", () => {
    const untitled = feed(entry("1", "Hi you@example.com")).replace(
      /<title>Gmail.*?<\/title>/,
      "",
    );
    assert.equal(parseFeed(untitled).owner, undefined);
  });

  test("reads an empty inbox and refuses a page that is not a feed", () => {
    assert.deepEqual(emails(""), []);
    assert.throws(
      () => parseFeed("<html><body>Sign in</body></html>"),
      /did not get a mail feed; sign in/,
    );
  });
});

describe("email cursor", () => {
  test("primes what is already there and reports only later emails", () => {
    const first = emailEvents(
      source,
      emails(entry("1", "Old")),
      undefined,
      now,
    );
    assert.equal(first.events.length, 0);
    assert.deepEqual(first.cursor, {
      primed: true,
      seenIds: ["tag:gmail.google.com,2004:1"],
    });

    const second = emailEvents(
      source,
      emails(entry("2", "New") + entry("1", "Old")),
      first.cursor,
      now,
    );
    assert.equal(second.events.length, 1);
    assert.partialDeepStrictEqual(second.events[0], {
      kind: "email",
      id: "email:tag:gmail.google.com,2004:2",
      at: "2026-11-06T09:40:00.000Z",
      summary: "Email from Ali from HiringCafe <ali@hiring.cafe>: New",
      actionable: true,
    });
    assert.match(second.events[0]?.body ?? "", /message_id=2/);

    const third = emailEvents(
      source,
      emails(entry("2", "New")),
      second.cursor,
      now,
    );
    assert.equal(third.events.length, 0);
  });

  test("stamps an undated email with the clock it is given", () => {
    const result = emailEvents(
      source,
      [{ id: "undated", subject: "" }],
      { primed: true, seenIds: [] },
      now,
    );
    assert.partialDeepStrictEqual(result.events, [
      { at: "2026-11-18T12:00:00.000Z", summary: "Email: (no subject)" },
    ]);
  });

  test("keeps only emails that match and do not match the exclusion", () => {
    const result = emailEvents(
      { ...source, match: "interview|assessment", exclude: "webinar" },
      emails(
        entry("a", "Interview for Staff SE", "Postman", "talent@postman.com") +
          entry("b", "Interview prep webinar", "Naukri", "info@naukri.com") +
          entry("c", "Your weekly digest", "Medium", "noreply@medium.com"),
      ),
      { primed: true, seenIds: [] },
      now,
    );
    assert.deepEqual(
      result.events.map((event) => event.id),
      ["email:tag:gmail.google.com,2004:a"],
    );
    assert.equal(result.cursor.seenIds.length, 3);
  });
});

describe("polling", () => {
  test("asks for the source's account and profile", async () => {
    const asked: unknown[] = [];
    const result = await pollEmail(
      { ...source, profile: "Work" },
      undefined,
      async (...args) => {
        asked.push(args);
        return feed(entry("1", "Hello"));
      },
      now,
    );
    assert.deepEqual(asked, [["me@example.com", "Work"]]);
    assert.equal(result.cursor.primed, true);
    assert.equal(result.terminal, false);
  });

  test("refuses another account's inbox", async () => {
    await assert.rejects(
      pollEmail(
        source,
        undefined,
        async () => feed(entry("1", "Private"), "other@example.com"),
        now,
      ),
      /opened other@example\.com instead of me@example\.com; sign in/,
    );
  });
});

type Tab = { tabId: string };

/** Runs the script the source sends against a stand-in for Ardia's own globals. */
function fakeArdia(body: string) {
  const opened: unknown[][] = [];
  const closed: Tab[] = [];
  const mcp: Mcp = {
    async call(server, tool, args) {
      assert.deepEqual([server, tool], ["ardia", "browser_repl"]);
      const lines: string[] = [];
      const run = new Function(
        "browse",
        "attachTab",
        "closeTab",
        "log",
        "fetch",
        "location",
        `return (async () => { ${String(args.code)} })()`,
      );
      await run(
        async (...command: unknown[]) => {
          opened.push(command);
          return { data: { tabId: "t7" } };
        },
        async (tabId: string) => ({
          tabId,
          evaluate: (read: () => Promise<string>) => read(),
        }),
        async (tab: Tab) => closed.push(tab),
        (line: string) => lines.push(line),
        async () => {
          if (body === "offline") throw new Error("offline");
          return { text: async () => body };
        },
        { href: "https://mail.google.com/" },
      );
      return `<page-data nonce="1">\n${lines.join("\n")}\n</page-data>\n→ tip: read more`;
    },
  };
  return { mcp, opened, closed };
}

const failing = (error: Error): Mcp => ({ call: () => Promise.reject(error) });

describe("reading through Ardia", () => {
  test("opens the account's feed in the profile, answers it whole and closes its tab", async () => {
    const body = feed(entry("1", "é </page-data> :end \ud83d"));
    const ardia = fakeArdia(body);

    assert.equal(
      await readInbox(ardia.mcp, "me+x@example.com", 'My "Work"'),
      body.toWellFormed(),
    );
    assert.deepEqual(ardia.opened, [
      [
        "open",
        "https://mail.google.com/mail/u/me%2Bx@example.com/feed/atom",
        "--profile",
        'My "Work"',
        "--lean",
      ],
    ]);
    assert.deepEqual(
      ardia.closed.map((tab) => tab.tabId),
      ["t7"],
    );
  });

  test("names the first profile when none is given, and closes the tab of a failed read", async () => {
    const ardia = fakeArdia("offline");
    await assert.rejects(readInbox(ardia.mcp, "me@example.com"), /offline/);
    assert.equal(ardia.opened[0]?.[3], "default");
    assert.equal(ardia.closed.length, 1);
  });

  test("turns Ardia's failures into fixed descriptions", async () => {
    const tool = (detail: string) => new McpError("tool", "failed", { detail });
    const cases: [McpError, string][] = [
      [
        tool("Navigation failed: net::ERR_INVALID_AUTH_CREDENTIALS"),
        "sign in to me@example.com in Ardia",
      ],
      [
        tool("Ardia didn't return a tab id when opening in profile Nope"),
        "Ardia has no profile named Nope",
      ],
      [
        tool("--profile needs a running Ardia with control enabled"),
        "Ardia is not running",
      ],
      [
        tool("a private subject"),
        "Ardia could not read me@example.com's inbox",
      ],
      [
        new McpError("start", "x", { command: "/bin/ardia" }),
        "Ardia could not start (/bin/ardia)",
      ],
      [
        new McpError("timeout", "x", { timeoutMs: 45_000 }),
        "Ardia did not answer in 45 s",
      ],
      [new McpError("exit", "x"), "Ardia failed to answer (exit)"],
    ];
    for (const [error, message] of cases)
      await assert.rejects(
        readInbox(failing(error), "me@example.com", "Nope"),
        {
          message,
        },
      );
  });

  test("refuses an answer without the feed, and passes a bug through", async () => {
    await assert.rejects(
      readInbox({ call: async () => "no tab" }, "me@example.com"),
      /not the expected shape/,
    );
    const bug = new Error("no MCP server named ardia");
    await assert.rejects(readInbox(failing(bug), "me@example.com"), bug);
  });
});
