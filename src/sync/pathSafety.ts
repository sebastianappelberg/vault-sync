// eslint-disable-next-line no-control-regex -- control characters are refused on purpose
export const UNSAFE_SEGMENT_CHARS = /[<>:"\\|?*\x00-\x1f\uFFFD]/;
export const STANDARD_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
export const WINDOWS_RESERVED_NAME = /^(?:conin\$|conout\$|com[¹²³\d]|lpt[¹²³\d]|con|prn|aux|nul) *(?:\.|$)/i;

export interface PathSafetyOptions {
  rejectDotPrefix?: boolean;
  edgeRule?: "trim" | "windows";
  reserved?: "standard" | "windows";
  requireUtf8RoundTrip?: boolean;
}

export function isSafeSegment(
  part: string,
  options: Omit<PathSafetyOptions, "requireUtf8RoundTrip"> = {},
): boolean {
  const { rejectDotPrefix = false, edgeRule = "trim", reserved = "standard" } = options;
  if (!part) return false;
  if (rejectDotPrefix && part.startsWith(".")) return false;
  if (edgeRule === "trim") {
    if (part.trim() !== part || part.endsWith(".")) return false;
  } else if (/[. ]$/.test(part)) {
    return false;
  }
  if (UNSAFE_SEGMENT_CHARS.test(part)) return false;
  const reservedPattern = reserved === "windows" ? WINDOWS_RESERVED_NAME : STANDARD_RESERVED_NAME;
  return !reservedPattern.test(part);
}

export function isSafePath(path: string, options: PathSafetyOptions = {}): boolean {
  if (!path) return false;
  if (!path.split("/").every(part => isSafeSegment(part, options))) return false;
  if (options.requireUtf8RoundTrip && new TextDecoder().decode(new TextEncoder().encode(path)) !== path) {
    return false;
  }
  return true;
}
