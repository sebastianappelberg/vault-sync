import { SyncError } from "./error";

declare global {
  interface Window {
    /** Electron's, on desktop. Obsidian on Android and iOS has none. */
    require?: (module: string) => unknown;
  }
}

function present(module: unknown) {
  if (!module) throw new SyncError("This needs Obsidian on a computer.");
  return module;
}

/**
 * Node's modules, loaded when they are used and only where they exist: the desktop app. Obsidian's
 * own `require` for plugins passes these names on to the same function. Each file that uses them
 * declares the few parts it needs.
 */
export const node = {
  fs: <T>() => present(window.require?.("fs")) as T,
  os: <T>() => present(window.require?.("os")) as T,
  process: <T>() => present(window.require?.("process")) as T,
  childProcess: <T>() => present(window.require?.("child_process")) as T,
};
