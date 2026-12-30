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

export interface VerifiedStream {
  size: number;
  hash: string;
  transfer: Transfer;
}

export interface ChildCommitOptions {
  header?: Uint8Array;
  stream?: VerifiedStream;
  casMissExitCode?: number;
  caseInsensitiveHash?: boolean;
  /** Can refuse right before the commit is sent. */
  start?: () => void;
}

export async function runVerifiedChild(
  child: Child,
  prepare: () => Promise<void>,
  options: ChildCommitOptions = {},
): Promise<boolean> {
  // Wait for the exclusive stage (when streaming) before sending bytes and for
  // flushed readback / locked verification (ack 2) before journaling. A pipe
  // write callback only confirms acceptance by Node.
  const { header, stream, casMissExitCode, caseInsensitiveHash = false, start } = options;
  const protocolFailed = new Error("Protocol failed");
  let ready!: () => void, verified!: () => void;
  const opened = new Promise<void>(resolve => { ready = resolve; });
  const checked = new Promise<void>(resolve => { verified = resolve; });
  let failed = false, acked = false, badAck = false, clientError = false, committed = false;
  let exitCode: unknown = null;
  const isCasMiss = () =>
    casMissExitCode !== undefined && !committed && !acked && !badAck && !clientError && exitCode === casMissExitCode;
  const closed = new Promise<boolean>(resolve => {
    const fail = () => {
      failed = true;
      resolve(false);
    };
    child.once("error", () => {
      clientError = true;
      fail();
    });
    child.once("close", code => {
      exitCode = code;
      if (!committed || code !== 0 || failed) fail();
      else resolve(true);
    });
    child.stdin.on("error", () => {
      failed = true;
      if (casMissExitCode === undefined) resolve(false);
    });
    child.stdout.on("error", () => {
      clientError = true;
      fail();
    });
    const expectedAcks = stream ? [1, 2] : [2];
    let ackIndex = 0;
    child.stdout.on("data", bytes => {
      for (const byte of bytes) {
        if (ackIndex >= expectedAcks.length || byte !== expectedAcks[ackIndex]) {
          badAck = true;
          return fail();
        }
        if (expectedAcks[ackIndex++] === 1) ready();
        else {
          acked = true;
          verified();
        }
      }
    });
  });
  const checkFailed = () => {
    if (failed) throw protocolFailed;
  };
  const wait = async (step: Promise<void>) => {
    await Promise.race([step, closed]);
    checkFailed();
  };
  const writeChunk = (bytes: Uint8Array) =>
    new Promise<void>((resolve, reject) =>
      child.stdin.write(bytes, error => {
        if (error) {
          clientError = true;
          reject(error);
        } else resolve();
      }));
  try {
    if (header) await wait(writeChunk(header));
    if (stream) {
      const { size, hash, transfer } = stream;
      await wait(opened);
      const digest = sha256.create();
      let total = 0;
      await transfer(async chunk => {
        checkFailed();
        const bytes = new Uint8Array(chunk);
        total += bytes.length;
        if (total > size) {
          clientError = true;
          throw new Error();
        }
        digest.update(bytes);
        await writeChunk(bytes);
      });
      const expectedHash = caseInsensitiveHash ? hash.toLowerCase() : hash;
      if (total !== size || bytesToHex(digest.digest()) !== expectedHash) {
        clientError = true;
        throw new Error();
      }
    }
    await wait(checked);
    try {
      await prepare();
    } catch (error) {
      clientError = true;
      throw error;
    }
    checkFailed();
    start?.();
  } catch (error) {
    child.stdin.end();
    await closed;
    if (error === protocolFailed) {
      if (isCasMiss()) return false;
      throw new Error();
    }
    throw error;
  }
  committed = true;
  child.stdin.end(Uint8Array.of(1));
  if (!await closed) throw new Error();
  return true;
}

export async function sendVerified(child: Child, size: number, hash: string, transfer: Transfer,
  prepare: () => Promise<void>, header?: Uint8Array, start?: () => void) {
  await runVerifiedChild(child, prepare, { header, start, stream: { size, hash, transfer } });
}
