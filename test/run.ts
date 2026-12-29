/** Obsidian starts again, as after a power cut: its page is new, so what the old one held is gone. */
export const newRun = () => { Reflect.deleteProperty(window, Symbol.for("forge-vault-sync:run")); };
