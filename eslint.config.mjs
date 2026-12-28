import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

// Run from the root: the recommended config also checks manifest.json, package.json and LICENSE.
export default defineConfig([
  // Only the plugin itself is linted, not its build output, its tests or the scripts that Node runs.
  globalIgnores(["main.js", "coverage/", ".obsidian-cache/", "test-results/", "test/", "scripts/", "*.mjs", "vitest*.config.ts"]),
  ...obsidianmd.configs.recommended,
  { languageOptions: { parserOptions: { projectService: true } } },
  // The recommended config allows no eslint-disable comments for these rules, so the exceptions are
  // here, each for one file.
  {
    // Synced paths must never include ".obsidian", even where the vault's configDir is another
    // folder. Both are checked.
    files: ["src/engine/paths.ts"],
    rules: { "obsidianmd/hardcoded-config-path": "off" },
  },
  {
    files: ["src/main.ts"],
    rules: {
      // getSettingDefinitions() needs Obsidian 1.13. The minimum version has only display().
      "obsidianmd/settings-tab/prefer-setting-definitions": "off",
      // Diagnostics quotes the user agent in its report. The plugin itself decides by Platform.
      "obsidianmd/platform": "off",
    },
  },
]);
