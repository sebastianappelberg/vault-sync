import { defineConfig } from "vitest/config";

// End-to-end tests in a real, downloaded Obsidian. Run with `npm run test:obsidian`.
export default defineConfig({
  test: {
    include: ["test/obsidian/**/*.e2e.ts"], environment: "node", testTimeout: 240000, hookTimeout: 60000,
    globalSetup: "test/obsidian/prepare.ts",
    fileParallelism: false, // each test opens several Obsidian windows
  },
});
