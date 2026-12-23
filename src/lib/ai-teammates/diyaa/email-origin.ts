/**
 * Client-safe: a Diyaa draft's email row carries `metadata.diyaaSuggestionId`.
 * Such a row is resent only from its draft card, where the owner and
 * do-not-email checks live, never from the generic retry button.
 */
export function isDiyaaDraftEmail(metadata: unknown): boolean {
  const id = (metadata as { diyaaSuggestionId?: unknown } | null | undefined)?.diyaaSuggestionId;
  return typeof id === 'string' && id.length > 0;
}
