const slot = Symbol.for("forge-vault-sync:run");

/**
 * Names this run of Obsidian. The name lives in the page, so it survives reloading only the plugin and
 * ends with Obsidian at the latest. It is random, as a clock set back could repeat a time.
 */
export function obsidianRun(): string {
  const page = window as unknown as { [slot]?: string };
  return page[slot] ??= crypto.randomUUID();
}
