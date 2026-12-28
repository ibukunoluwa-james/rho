import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: [
            "packages/{core,payments,platforms,simulators}/test/**/*.test.ts",
            "apps/*/test/unit/**/*.test.ts",
          ],
          maxWorkers: 2,
        },
      },
      {
        test: {
          name: "db",
          include: ["packages/{db,engine}/test/**/*.test.ts"],
          globalSetup: ["./scripts/test-db-setup.ts"],
          maxWorkers: 2,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      {
        test: {
          name: "e2e",
          include: ["test/e2e/**/*.test.ts"],
          globalSetup: ["./scripts/test-db-setup.ts"],
          maxWorkers: 2,
          testTimeout: 280_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
