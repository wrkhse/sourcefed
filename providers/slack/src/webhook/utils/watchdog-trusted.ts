import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

// The daemon stamps where a request connected from; only a loopback connection can be
// the local watchdog's replay.
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function trustSecret(): string | undefined {
  const file =
    process.env.SOURCEFED_WATCHDOG_TRUST_FILE ??
    path.join(homedir(), ".config", "watchdog", "sourcefed-trust");
  try {
    const secret = readFileSync(file, "utf8").trim();
    return secret || undefined;
  } catch {
    return undefined;
  }
}

/**
 * A delivery replayed by the local watchdog, hours after Slack sent it: a loopback
 * connection carrying `X-Watchdog-Trusted`, the hex HMAC-SHA256 of the raw body keyed by
 * the trust-file secret. Anything else is not trusted here and falls through to Slack's
 * own signature and freshness check.
 */
export function watchdogTrusted(body: string, request: Request): boolean {
  const header = request.headers.get("x-watchdog-trusted");
  if (!header) return false;
  if (!LOOPBACK.has(request.headers.get("x-sourcefed-remote-address") ?? ""))
    return false;
  const secret = trustSecret();
  if (!secret) return false;
  const expected = createHmac("sha256", secret).update(body).digest("hex");
  const actual = Buffer.from(header.trim().toLowerCase());
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}
