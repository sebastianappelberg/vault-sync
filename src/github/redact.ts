/**
 * Removes credentials and signed URLs from text that might be shown or shared,
 * such as error messages and response bodies.
 */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 6) out = out.split(secret).join("[key]");
  return out
    .replace(/\b(?:github_pat|gh[pousr])_[A-Za-z0-9_]{10,}/g, "[key]")
    .replace(/(authorization["']?\s*[:=]\s*["']?)(?:bearer\s+|token\s+|basic\s+)?[^\s"',}]+/gi, "$1[key]")
    .replace(/\b(bearer|token)\s+(?!\[key\])[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [key]")
    .replace(/(https?:\/\/[^\s?#"'<>]+)\?[^\s"'<>)]*/g, "$1?[query removed]");
}

/** Redacts, then shortens, so a cut can never leave a fragment of a key the redaction would have caught. */
export function safeText(text: string, secrets: readonly string[], max: number): string {
  const clean = redact(text, secrets);
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}
