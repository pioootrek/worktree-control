import { resolve } from "node:path";
import { defineConfig } from "@playwright/test";
import base from "../../playwright.config";

/** Screenshots of the whole interface for people to look at, in `test-results/shots/`; no other run includes them. */
export default defineConfig({
  ...base,
  testDir: ".",
  testMatch: "shots.spec.ts",
  outputDir: resolve("test-results/shots-run"),
  grep: /@shots/,
  grepInvert: undefined,
  fullyParallel: true,
  workers: 4,
  timeout: 120_000,
});
