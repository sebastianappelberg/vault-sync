import { rmSync } from "node:fs";
import { download, RESULTS } from "./app";

/** Runs once, before all test files. */
export default async function prepare() {
  rmSync(RESULTS, { recursive: true, force: true });
  await download();
}
