import { defineConfig } from "vitest/config";
import integration from "./vitest.integration.config";

// Explicit opt-in: the worker crash intentionally retains uncertain evidence.
// Spreading the parent keeps its `@/` resolve alias for source-owned fixture imports.
export default defineConfig({
  ...integration,
  test: {
    ...integration.test,
    include: ["tests/integration/remote-cli-recovery.test.ts"],
    exclude: [],
  },
});
