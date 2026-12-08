import type { HttpResponse } from "../src/github/http";

export function respond(status: number, body: unknown = "", headers: Record<string, string> = {}): HttpResponse {
  const data = body instanceof Uint8Array ? body : new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body));
  const text = body instanceof Uint8Array ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return { status, headers, arrayBuffer: data.slice().buffer as ArrayBuffer, text };
}
