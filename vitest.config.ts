import { homedir } from "os";
import { defineConfig } from "vitest/config";

// The user's own home, read once here before any test moves it: src/test-setup.ts refuses to run
// the tests while the home they would use is this one.
process.env.AGENTS_TEST_USER_HOME ??= homedir();

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "web/**/*.test.ts"],
    setupFiles: ["src/test-setup.ts"],
  },
});
