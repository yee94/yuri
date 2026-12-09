import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveNshBinSync } from "./scripts/nsh-toolchain.mjs";

if (!process.env.NSH_BIN) {
  const resolved = resolveNshBinSync();
  if (resolved !== "nsh") {
    process.env.NSH_BIN = resolved;
    if (!process.env.NSH_DIST) {
      process.env.NSH_DIST = path.resolve(path.dirname(resolved), "..");
    }
  }
}

// Standalone: no workspace aliases, React transforms, SQLite, or native runtime.
export default {
  root: fileURLToPath(new URL("../../", import.meta.url)),
  plugins: [
    {
      name: "nsh-test-boundary",
      resolveId(id: string) {
        if (id === "nsh") return "\0nsh-test-boundary";
      },
      load(id: string) {
        if (id === "\0nsh-test-boundary") return "export {}";
      },
    },
  ],
  test: {
    name: "@yuriai/nsh",
    include: ["packages/nsh/*.test.{ts,mjs}", "packages/nsh/kit/*.test.ts", "packages/nsh/tests/gui-network/gateway.test.ts"],
    setupFiles: [fileURLToPath(new URL("./vitest.radashi-setup.ts", import.meta.url))],
    environment: "node",
    // NSH writes generated steps by entrypoint under .nsh/test. App-based
    // integration files must not overwrite each other's in-flight runner.
    fileParallelism: false,
  },
};
