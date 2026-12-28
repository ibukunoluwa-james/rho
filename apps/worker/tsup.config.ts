import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/main.ts", "src/migrate.ts"],
  format: "esm",
  platform: "node",
  target: "node24",
  // Our own packages are TypeScript source, so they are built in. Everything else comes from node_modules.
  noExternal: [/^@rho\//],
  skipNodeModulesBundle: true,
  sourcemap: true,
  clean: true,
});
