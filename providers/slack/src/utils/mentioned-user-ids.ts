// Slack writes a mention as <@U123>, or <@U123|label> when it carries a display name.
export function mentionedUserIds(text: string | undefined): string[] {
  if (!text) return [];
  const ids = new Set<string>();
  for (const match of text.matchAll(/<@([A-Za-z0-9]+)(?:\|[^>]*)?>/g))
    ids.add(match[1]);
  return [...ids].sort();
}
