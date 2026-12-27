import { PollSourceError } from "@sourcefed/core";
import { McpError, type Mcp } from "@sourcefed/sdk";

// Ardia's name for its first profile, so a read never depends on the window in front.
const DEFAULT_PROFILE = "default";
// Under the host's own limit for a call, so Ardia still gets to close the tab.
const SCRIPT_TIMEOUT_MS = 40_000;
const ANSWER = /sourcefed:([^\s:]*):end/;

/** Read the account's unread-inbox feed in a background Ardia tab, with the profile's sign-ins. */
export async function readInbox(
  mcp: Mcp,
  account: string,
  profile?: string,
): Promise<string> {
  let text: string;
  try {
    text = await mcp.call("ardia", "browser_repl", {
      code: inboxScript(account, profile ?? DEFAULT_PROFILE),
      full: true,
      timeoutMs: SCRIPT_TIMEOUT_MS,
    });
  } catch (error) {
    throw ardiaFailure(error, account, profile);
  }

  const answer = text.match(ANSWER)?.[1];
  if (answer === undefined)
    throw new PollSourceError("Ardia's answer was not the expected shape");
  return decodeURIComponent(answer);
}

// The tab is held by its own id: the session's current tab can belong to another read. The feed
// is encoded because it carries strangers' text, which must not be able to end the answer early.
function inboxScript(account: string, profile: string): string {
  // Gmail opens the first signed-in account when the @ is escaped.
  const user = encodeURIComponent(account).replace("%40", "@");
  const url = `https://mail.google.com/mail/u/${user}/feed/atom`;
  return `{
  const opened = await browse("open", ${JSON.stringify(url)}, "--profile", ${JSON.stringify(profile)}, "--lean");
  const page = await attachTab(opened.data.tabId);
  try {
    log("sourcefed:" + await page.evaluate(async () => {
      const response = await fetch(location.href);
      return encodeURIComponent((await response.text()).toWellFormed());
    }) + ":end");
  } finally {
    await closeTab(page);
  }
}`;
}

// Ardia quotes the page back at us, so its words choose a fixed description and are never shown.
// Anything that is not a failed call is a bug and passes through.
function ardiaFailure(
  error: unknown,
  account: string,
  profile: string | undefined,
): unknown {
  if (!(error instanceof McpError)) return error;

  switch (error.failure) {
    case "start":
      return new PollSourceError(`Ardia could not start (${error.command})`);
    case "timeout":
      return new PollSourceError(
        `Ardia did not answer in ${(error.timeoutMs ?? 0) / 1000} s`,
      );
    case "tool":
      if (/ERR_INVALID_AUTH_CREDENTIALS/.test(error.detail))
        return new PollSourceError(`sign in to ${account} in Ardia`);
      if (/tab id when opening in profile/.test(error.detail))
        return new PollSourceError(
          `Ardia has no profile named ${profile ?? DEFAULT_PROFILE}`,
        );
      if (/running Ardia|isn't running/.test(error.detail))
        return new PollSourceError("Ardia is not running");
      return new PollSourceError(`Ardia could not read ${account}'s inbox`);
    default:
      return new PollSourceError(`Ardia failed to answer (${error.failure})`);
  }
}
