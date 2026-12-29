import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import ObsidianLauncher from "obsidian-launcher";
import { KEY, REPOSITORY, type FakeGitHub } from "./github";
import { OBSIDIAN_VERSION } from "./version";

const PLUGIN = "forge-vault-sync";
const repoRoot = join(import.meta.dirname, "../..");
export const RESULTS = join(repoRoot, "test-results/obsidian");

const launcher = new ObsidianLauncher({ cacheDir: join(repoRoot, ".obsidian-cache") });
export async function download() {
  return { app: await launcher.downloadApp(OBSIDIAN_VERSION), binary: await launcher.downloadInstaller(OBSIDIAN_VERSION) };
}

/** Runs code in Obsidian's main window over the Chrome DevTools Protocol. */
async function attach(port: number) {
  let url: string | undefined;
  for (const end = Date.now() + 60000; !url; await sleep(100)) {
    if (Date.now() > end) throw new Error("Obsidian opened no window");
    const targets = await fetch(`http://127.0.0.1:${port}/json`).then(r => r.json()).catch(() => []) as
      { type: string; url: string; webSocketDebuggerUrl: string }[];
    url = targets.find(t => t.type === "page" && t.url.startsWith("app://obsidian.md"))?.webSocketDebuggerUrl;
  }
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let id = 0;
  const waiting = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  socket.onmessage = event => {
    const message = JSON.parse(String(event.data));
    const call = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) call?.reject(new Error(message.error.message));
    else call?.resolve(message.result);
  };
  socket.onclose = () => {
    for (const call of waiting.values()) call.reject(new Error("Obsidian closed"));
    waiting.clear();
  };
  return (method: string, params: object = {}) => new Promise<any>((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) return reject(new Error("Obsidian closed"));
    waiting.set(++id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

/**
 * Finds things in the app, for code given to run(). Settings open in a window of their own since
 * Obsidian 1.16, and so do the dialogs opened from there.
 */
const FIND = `
  const all = selector => [...new Set([document, app.setting?.activeTab?.containerEl.ownerDocument ?? document])]
    .flatMap(d => [...d.querySelectorAll(selector)]);
  const dialog = title => all(".modal:not(.mod-settings)")
    .findLast(e => e.querySelector(".modal-title")?.textContent === title)?.querySelector(".modal-content");
  const setting = name => [...app.setting.activeTab.containerEl.querySelectorAll(".setting-item")]
    .find(e => e.querySelector(".setting-item-name")?.textContent === name);
  const click = (parent, label) => {
    const button = [...parent?.querySelectorAll("button") ?? []].find(e => e.textContent === label && !e.disabled);
    button?.click();
    return !!button;
  };
`;

/** One device: a real Obsidian with its own profile and vault, whose GitHub is the fake one. */
export class Device {
  // The real path: macOS and Windows have aliases for their temporary folder.
  readonly vault = mkdtempSync(join(realpathSync.native(tmpdir()), "forge-vault-"));
  private profile?: string;
  private preparing?: Promise<string>;
  private disposed = false;
  private process?: ChildProcess;
  private exited?: Promise<unknown>;
  private call?: Awaited<ReturnType<typeof attach>>;

  /** Code given as before runs ahead of the plugin's own, where Obsidian loads it. */
  constructor(readonly name: string, private github: FakeGitHub, before = "") {
    const plugin = join(this.vault, ".obsidian/plugins", PLUGIN);
    mkdirSync(plugin, { recursive: true });
    for (const file of ["main.js", "manifest.json", "styles.css"]) copyFileSync(join(repoRoot, file), join(plugin, file));
    if (before) writeFileSync(join(plugin, "main.js"), before + readFileSync(join(repoRoot, "main.js"), "utf8"));
    writeFileSync(join(this.vault, ".obsidian/community-plugins.json"), JSON.stringify([PLUGIN]));
  }

  /** Creates the profile if needed. Returns the program to start. */
  private async prepare() {
    const { app, binary } = await download();
    this.profile ??= await launcher.setupConfigDir({
      appVersion: OBSIDIAN_VERSION, installerVersion: OBSIDIAN_VERSION, appPath: app, vault: this.vault,
    });
    return binary;
  }

  async start() {
    const binary = await (this.preparing = this.prepare());
    // Another device's failure can end the test meanwhile. Nothing would stop an Obsidian started now.
    if (this.disposed) throw new Error("The test ended before Obsidian started");
    const github = "127.0.0.1:" + this.github.port;
    const child = spawn(binary, [
      "--user-data-dir=" + this.profile,
      "--remote-debugging-port=0",
      // Nothing but the fake GitHub is reachable.
      `--host-resolver-rules=MAP api.github.com ${github},MAP uploads.github.com ${github},MAP localhost 127.0.0.1,MAP * ~NOTFOUND`,
      // Ignoring every certificate error would also turn off the HTTP cache, which has caused real bugs.
      "--ignore-certificate-errors-spki-list=" + this.github.certificate,
      // The windows cover each other, and must not slow down for it.
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
      "--disable-gpu",
      // Never ask for, or write to, the real user's keychain.
      ...process.platform === "darwin" ? ["--use-mock-keychain"] : [],
      ...process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage", "--password-store=basic"] : [],
    ], {
      detached: process.platform !== "win32", // its own process group, for kill()
      env: process.platform === "linux" ? { ...process.env, HOME: this.profile } : process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.process = child;
    this.call = undefined;
    // A program that can't be started gives an error and never an exit.
    this.exited = new Promise(resolve => child.once("exit", resolve).once("error", resolve));
    mkdirSync(RESULTS, { recursive: true });
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Obsidian did not start")), 60000);
      let seen = "";
      const read = (data: Buffer) => {
        appendFileSync(join(RESULTS, this.name + ".log"), data);
        const found = (seen = (seen + data).slice(-10000)).match(/DevTools listening on ws:\/\/[^:]+:(\d+)/);
        if (found) { clearTimeout(timer); resolve(Number(found[1])); }
      };
      child.stdout!.on("data", read);
      child.stderr!.on("data", read);
      child.once("error", reject);
      child.once("exit", code => reject(new Error("Obsidian exited with " + code)));
    });
    this.call = await attach(port);
    await this.until("the plugin to load",
      `return window.app?.workspace?.layoutReady && !!app.plugins.plugins["${PLUGIN}"]`, 60000);
  }

  /** Stops every process at once, as a crash or power cut would. */
  async kill() {
    const child = this.process;
    if (!child) return;
    this.process = undefined;
    try {
      if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      else process.kill(-child.pid!, "SIGKILL");
    } catch { /* already gone */ }
    await this.exited;
  }

  /** Quits normally. */
  async quit() {
    await this.run(`setTimeout(() => require("electron").remote.app.quit(), 0)`);
    if (await Promise.race([this.exited!.then(() => true), sleep(20000, false)]) !== true) throw new Error("Obsidian did not quit");
    this.process = undefined;
  }

  async dispose() {
    this.disposed = true;
    await this.preparing?.catch(() => {}); // so that its profile is known, and removed below
    await this.kill();
    // Windows can hold on to files for a moment after a process ends.
    for (const dir of [this.vault, this.profile])
      if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  /** The body of an async function, run in the app. */
  async run<T = unknown>(code: string): Promise<T> {
    const { result, exceptionDetails } = await this.call!("Runtime.evaluate",
      { expression: `(async () => { ${code} })()`, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(`${this.name}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  }

  /** Types at the cursor of whatever has the focus, as real input from the keyboard. */
  async type(text: string) {
    await this.call!("Input.insertText", { text });
  }

  /** Runs code until it returns something truthy. Returns that. */
  async until<T = unknown>(what: string, code: string, ms = 30000): Promise<T> {
    let seen = "";
    for (const end = Date.now() + ms;; await sleep(100)) {
      // The page can still be loading, with nothing in it yet.
      const value = await this.run<T>(code).catch(() => undefined);
      if (value) return value;
      seen = await this.messages().catch(() => "") || seen; // notices disappear by themselves
      if (Date.now() > end) throw new Error(`${this.name} waited too long for ${what}. Last message: ${seen || "none"}`);
    }
  }

  /** Open notices and dialogs. */
  private messages() {
    return this.run<string>(FIND + `return all(".notice, .modal:not(.mod-settings)").map(e => e.innerText).join("\\n")`);
  }

  /** Waits for a dialog with exactly this title and something in it. Returns its text, without the title. */
  dialog(title: string) {
    return this.until<string>(`the dialog "${title}"`, FIND + `return dialog(${JSON.stringify(title)})?.innerText.trim()`, 60000);
  }

  /** Clicks a button in a dialog, by its label, once both are there. */
  async clickInDialog(title: string, label: string) {
    await this.until(`"${label}" in the dialog "${title}"`,
      FIND + `return click(dialog(${JSON.stringify(title)}), ${JSON.stringify(label)})`, 60000);
  }

  /** Opens the plugin's settings, unless they are open already. */
  async openSettings() {
    await this.run(`if (app.setting.activeTab?.id === "${PLUGIN}") return;
      app.setting.open(); app.setting.openTabById("${PLUGIN}")`);
    await this.until("the settings", FIND + `return !!setting("Verify access")`);
  }

  /** Closes the settings, and with them any dialog opened from there. */
  async closeSettings() {
    await this.run(`app.setting.close()`);
  }

  /** Clicks a button of a named setting, by its label. Leaves the settings open. */
  async clickSetting(name: string, label: string) {
    await this.openSettings();
    await this.until(`"${label}" at the setting "${name}"`,
      FIND + `return click(setting(${JSON.stringify(name)}), ${JSON.stringify(label)})`);
  }

  /** Connects through the plugin's settings. */
  async connect() {
    await this.openSettings();
    await this.run(FIND + `
      const type = (name, value) => {
        const input = setting(name).querySelector("input");
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      };
      type("Private repository", "${REPOSITORY}");
      type("Separate sync key", "${KEY}");`);
    await this.clickSetting("Verify access", "Verify and connect");
    await this.until("the connection",
      `return app.setting.activeTab.containerEl.innerText.includes("Connected to ${REPOSITORY}")`);
    await this.closeSettings();
  }

  /** Turns automatic sync on with its toggle in the settings, if it is off. Needs a connection. */
  async turnOnAutomaticSync() {
    await this.openSettings();
    await this.run(FIND + `
      const toggle = setting("Automatic note sync on this device").querySelector(".checkbox-container");
      if (!toggle.classList.contains("is-enabled")) toggle.click();`);
    await this.until("automatic sync to be on", `return app.plugins.plugins["${PLUGIN}"].autoEnabled()`);
    await this.closeSettings();
  }

  async startSync() {
    await this.run(`document.querySelectorAll(".notice").forEach(e => e.remove());
      app.commands.executeCommandById("${PLUGIN}:sync-now")`);
  }

  /** Runs Sync now to its end. Returns what it tells the owner. */
  async sync() {
    await this.startSync();
    await this.until("the sync to finish", `return !app.plugins.plugins["${PLUGIN}"].scheduler.snapshot().manualPending`, 60000);
    return (await this.messages()).replace("Checking vault and GitHub…", "").trim();
  }

  /** Waits until Obsidian itself knows a note that a sync wrote to disk. */
  knows(path: string) {
    return this.until("Obsidian to list " + path, `return !!app.vault.getFileByPath(${JSON.stringify(path)})`);
  }

  read(path: string) {
    const file = join(this.vault, path);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  }

  /** Every visible file. */
  files() {
    return readdirSync(this.vault, { recursive: true, withFileTypes: true })
      .filter(e => e.isFile())
      .map(e => join(e.parentPath, e.name).slice(this.vault.length + 1).split(sep).join("/"))
      .filter(path => !path.split("/").some(part => part.startsWith(".")))
      .sort();
  }

  async screenshot(file: string) {
    if (!this.process || !this.call) return; // stopped, or failed before its window could be reached
    // A window that can't be drawn must not hide the real failure.
    const shot = await Promise.race([this.call("Page.captureScreenshot"), sleep(5000)]).catch(() => undefined);
    if (shot) writeFileSync(join(RESULTS, file + ".png"), Buffer.from(shot.data, "base64"));
  }
}
