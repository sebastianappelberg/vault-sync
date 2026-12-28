import { parseRepository } from "../github/http";

export const action = "forge-vault-sync-device";
const prefix = "obsidian://" + action + "?setup=";
const version = "1.";
const encoder = new TextEncoder();
const additionalData = encoder.encode(prefix + version);

export interface Credentials { name: string; id: number; key: string }

function checked(name: unknown, id: unknown, key: unknown): Credentials {
  const repo = typeof name === "string" && name.length <= 140 && parseRepository(name);
  if (!repo || typeof name !== "string" || name !== repo.owner + "/" + repo.repo ||
      repo.owner.length > 39 || repo.repo.length > 100 || /^\.+$/.test(repo.repo) ||
      typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 ||
      typeof key !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/.test(key)) throw Error("Invalid setup data");
  return { name, id, key };
}

function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decode(value: string) {
  const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
  if (encode(bytes) !== value) throw Error("Invalid encoding");
  return bytes;
}

export function setupLink(data: unknown) {
  if (typeof data !== "string" || data.length > 640 || !data.startsWith(version) ||
      !/^[A-Za-z0-9_-]{60,}$/.test(data.slice(version.length))) throw Error("Invalid setup link");
  return prefix + data;
}

// One independent random AES key per link. The separate code is its raw
// base64url representation, never a user-chosen password.
export async function createSetup({ name, id, key }: Credentials) {
  const plain = encoder.encode(JSON.stringify(checked(name, id, key)));
  const raw = crypto.getRandomValues(new Uint8Array(16));
  const aes = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, aes, plain);
  const bytes = new Uint8Array(iv.length + sealed.byteLength);
  bytes.set(iv);
  bytes.set(new Uint8Array(sealed), iv.length);
  return { link: setupLink(version + encode(bytes)), code: encode(raw) };
}

export async function unlock(link: string, code: string): Promise<Credentials> {
  if (link.length > prefix.length + 640 || !link.startsWith(prefix) ||
      !/^[A-Za-z0-9_-]{22}$/.test(code)) throw Error("Invalid link or code");
  setupLink(link.slice(prefix.length));
  const bytes = decode(link.slice(prefix.length + version.length));
  const aes = await crypto.subtle.importKey("raw", decode(code), "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({
    name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData,
  }, aes, bytes.subarray(12));
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain)) as Record<string, unknown> | null;
  if (!data || Object.keys(data).length !== 3 || !Object.hasOwn(data, "id") || !Object.hasOwn(data, "key") || !Object.hasOwn(data, "name"))
    throw Error("Invalid setup data");
  const { name, id, key } = data;
  return checked(name, id, key);
}
