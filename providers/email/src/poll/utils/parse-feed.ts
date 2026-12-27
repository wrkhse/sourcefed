import { PollSourceError } from "@sourcefed/core";
import type { Email } from "../../types";

// Mail previews are padded with zero-width and joiner characters.
const INVISIBLE =
  /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u3164\uFEFF]/g;
const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** The inbox's owner, as the feed's title names it, and its emails in the feed's order. */
export function parseFeed(xml: string): {
  owner: string | undefined;
  emails: Email[];
} {
  if (!/<feed[\s>]/i.test(xml))
    throw new PollSourceError(
      "Ardia did not get a mail feed; sign in to the account in Ardia",
    );

  const [head = ""] = xml.split(/<entry[\s>]/i, 1);
  return {
    owner: clean(child(head, "title"))?.match(/[^\s<>]+@[^\s<>]+/)?.[0],
    emails: elements(xml, "entry")
      .map(parseEntry)
      .filter((email): email is Email => email !== undefined),
  };
}

function parseEntry(block: string): Email | undefined {
  const id = clean(child(block, "id"));
  if (!id) return undefined;

  const email: Email = { id, subject: clean(child(block, "title")) ?? "" };
  const preview = clean(child(block, "summary"));
  const from = parseAuthor(child(block, "author") ?? "");
  const link = block.match(/<link\b[^>]*?\bhref\s*=\s*["']([^"']*)["']/i)?.[1];
  const at = Date.parse(
    clean(child(block, "issued") ?? child(block, "modified")) ?? "",
  );
  if (preview) email.preview = preview;
  if (from) email.from = from;
  if (link) email.link = decodeEntities(link);
  if (!Number.isNaN(at)) email.at = new Date(at).toISOString();
  return email;
}

function parseAuthor(author: string): string | undefined {
  const name = clean(child(author, "name"));
  const address = clean(child(author, "email"));
  if (name && address) return `${name} <${address}>`;
  return name ?? address;
}

function elements(xml: string, tag: string): string[] {
  const pattern = new RegExp(
    `<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`,
    "gi",
  );
  return [...xml.matchAll(pattern)].map((match) => match[1] ?? "");
}

function child(xml: string, tag: string): string | undefined {
  return elements(xml, tag)[0];
}

function clean(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const text = decodeEntities(value)
    .replace(INVISIBLE, "")
    .replace(/\s+/g, " ")
    .trim();
  return text || undefined;
}

function decodeEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (entity, name: string) => {
      if (name[0] === "#") {
        const code =
          name[1]?.toLowerCase() === "x"
            ? Number.parseInt(name.slice(2), 16)
            : Number.parseInt(name.slice(1), 10);
        return Number.isFinite(code) && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : entity;
      }
      return ENTITIES[name.toLowerCase()] ?? entity;
    },
  );
}
