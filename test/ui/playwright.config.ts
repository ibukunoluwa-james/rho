import { defineConfig, devices } from "@playwright/test";

/** Drives the demo like a person would. `npm run test:ui` starts the demo by itself. */
const PORT = Number(process.env.DEMO_PORT ?? 3500);

export default defineConfig({
  testDir: ".",
  outputDir: "../../.data/ui/results",
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: "list",
  use: { ...devices["Desktop Chrome"], baseURL: `http://localhost:${PORT}`, screenshot: "only-on-failure" },
  webServer: {
    command: "npm run demo",
    cwd: "../..",
    env: { DEMO_PORT: String(PORT) },
    url: `http://localhost:${PORT + 100}`,
    timeout: 300_000,
    reuseExistingServer: true,
    gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
  },
});
