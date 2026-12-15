import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const host = process.env.TAURI_DEV_HOST;

function getE2EAliases(): Record<string, string> {
  if (process.env.VITE_E2E !== "1") return {};
  const mock = (name: string) =>
    fileURLToPath(new URL(`./e2e/mocks/tauri-${name}.ts`, import.meta.url));
  return {
    "@tauri-apps/api/core": mock("core"),
    "@tauri-apps/api/event": mock("core"),
    "@tauri-apps/api/window": mock("window"),
    "@tauri-apps/plugin-dialog": mock("plugin-dialog"),
    "@tauri-apps/plugin-opener": mock("plugin-opener"),
    "@tauri-apps/plugin-notification": mock("plugin-notification"),
  };
}

export default defineConfig(() => ({
  plugins: [react()],
  clearScreen: false,
  resolve: {
    alias: getE2EAliases(),
  },
  server: {
    // Avoid 1331–1430: Windows reserves that range (Hyper-V/Docker) via
    // excludedportrange, so Tauri's usual 1420 fails to bind there.
    port: 5173,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 5174,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  test: {
    globals: true,
    environment: "jsdom",
    exclude: ["e2e/**", "**/node_modules/**", "**/dist/**", "**/.opencode/**"],
  },
}));
