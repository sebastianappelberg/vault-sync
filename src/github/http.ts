/** The HTTP shape the GitHub code needs. The plugin implements it with Obsidian's `requestUrl`. */

interface HttpRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
  contentType?: string;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  arrayBuffer: ArrayBuffer;
  text: string;
}

/** Sends a request and resolves with any status. Rejects only on network failure. */
export type Http = (request: HttpRequest) => Promise<HttpResponse>;

/** The part of Obsidian's `requestUrl` that `httpOver` uses. */
type RequestUrl = (request: HttpRequest & { throw: false }) => Promise<{
  status: number;
  headers: Record<string, string>;
  arrayBuffer: ArrayBuffer;
  readonly text: string;
}>;

/**
 * Wraps a `requestUrl`-like function as an Http that never throws on an HTTP status.
 * Obsidian decodes the body on each read of `text`, so it's read only when asked for, at most once:
 * a binary download (Diagnostics measures the largest that works) holds just the byte buffer.
 */
export function httpOver(requestUrl: RequestUrl): Http {
  return async (request) => {
    const response = await requestUrl({ ...request, throw: false });
    let text: string | undefined;
    return {
      status: response.status,
      headers: response.headers,
      arrayBuffer: response.arrayBuffer,
      get text(): string {
        if (text === undefined) {
          try {
            text = response.text;
          } catch {
            text = ""; // a body that isn't text
          }
        }
        return text;
      },
    };
  };
}

export function header(response: HttpResponse, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(response.headers)) if (key.toLowerCase() === lower) return value;
  return undefined;
}

export const API = "https://api.github.com";
export const UPLOADS = "https://uploads.github.com";

export function apiHeaders(token: string, accept = "application/vnd.github+json"): Record<string, string> {
  return { Authorization: `Bearer ${token}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28" };
}

/**
 * For anything on GitHub that can change. GitHub lets answers be reused for 60 seconds, and
 * Electron's network layer (under desktop Obsidian) does so: without this, a read just after a push can still name the old head.
 * `no-store` doesn't help, as an answer that's already cached is still used.
 * Not for `fetch` to api.github.com, whose CORS rules refuse this header.
 */
export function freshHeaders(token: string): Record<string, string> {
  return { ...apiHeaders(token), "Cache-Control": "no-cache" };
}

/** Parses `owner/name`, a GitHub URL, or `git@github.com:owner/name.git`. */
export function parseRepository(input: string): { owner: string; repo: string } | null {
  const m = input
    .trim()
    .replace(/\.git$/, "")
    .match(/^(?:https?:\/\/github\.com\/|git@github\.com:)?([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)\/?$/);
  return m ? { owner: m[1]!, repo: m[2]! } : null;
}
