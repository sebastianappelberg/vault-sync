import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export interface Child {
  stdout: {
    on(event: "error", callback: () => void): void;
    on(event: "data", callback: (bytes: Uint8Array) => void): void;
  };
  stdin: {
    on(event: "error", callback: () => void): void;
    write(data: Uint8Array, callback: (error?: Error | null) => void): void;
    end(data?: Uint8Array): void;
  };
  once(event: "error" | "close", callback: (result: unknown) => void): void;
}
export type Transfer = (append: (chunk: ArrayBuffer) => Promise<void>) => Promise<void>;

export async function sendVerified(child: Child, size: number, hash: string, transfer: Transfer,
  prepare: () => Promise<void>, header?: Uint8Array) {
  // Wait for the exclusive stage before downloading and for flushed readback
  // before journaling. A pipe write callback only confirms acceptance by Node.
  let ready!: () => void, verified!: () => void;
  const opened = new Promise<void>(resolve => { ready = resolve; });
  const checked = new Promise<void>(resolve => { verified = resolve; });
  let failed = false, committed = false;
  const closed = new Promise<boolean>(resolve => {
    const fail = () => {
      failed = true;
      resolve(false);
    };
    child.once("error", fail);
    child.once("close", code => {
      if (!committed || code !== 0) fail();
      else resolve(true);
    });
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    let next = 1;
    child.stdout.on("data", bytes => {
      for (const byte of bytes) {
        if (byte !== next || next > 2) return fail();
        if (next++ === 1) ready();
        else verified();
      }
    });
  });
  const wait = async (step: Promise<void>) => {
    await Promise.race([step, closed]);
    if (failed) throw new Error();
  };
  const digest = sha256.create();
  let total = 0;
  try {
    if (header) await wait(new Promise<void>((resolve, reject) =>
      child.stdin.write(header, error => error ? reject(error) : resolve())));
    await wait(opened);
    await transfer(async chunk => {
      if (failed) throw new Error();
      const bytes = new Uint8Array(chunk);
      total += bytes.length;
      if (total > size) throw new Error();
      digest.update(bytes);
      await new Promise<void>((resolve, reject) =>
        child.stdin.write(bytes, error => error ? reject(error) : resolve()));
    });
    if (total !== size || bytesToHex(digest.digest()) !== hash) throw new Error();
    await wait(checked);
    await prepare();
    if (failed) throw new Error();
  } catch (error) {
    child.stdin.end();
    await closed;
    throw error;
  }
  committed = true;
  child.stdin.end(Uint8Array.of(1));
  if (!await closed) throw new Error();
}
