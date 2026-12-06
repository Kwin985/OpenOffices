import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error type error without @types/node package
import process from "node:process";

const host = process.env.TAURI_DEV_HOST;

/** 把相对路径解析成当前仓库内的绝对路径（Windows 下也可用，无需 @types/node）。 */
const modulePath = (relative: string): string => {
  const pathname = new URL(relative, import.meta.url).pathname;
  return decodeURIComponent(pathname).replace(/^\/([A-Za-z]:)/, "$1");
};

/** 鸿蒙构建：把 Tauri API 整体换成 ArkWeb 原生桥实现。 */
const harmonyAliases: Record<string, string> = {
  "@tauri-apps/api/core": modulePath("./src/platform/harmony/core.ts"),
  "@tauri-apps/api/event": modulePath("./src/platform/harmony/event.ts"),
  "@tauri-apps/api/window": modulePath("./src/platform/harmony/window.ts"),
  "@tauri-apps/api/webview": modulePath("./src/platform/harmony/webview.ts"),
  "@tauri-apps/api/webviewWindow": modulePath("./src/platform/harmony/webviewWindow.ts"),
  "@tauri-apps/api/app": modulePath("./src/platform/harmony/app.ts"),
  "@tauri-apps/plugin-dialog": modulePath("./src/platform/harmony/dialog.ts"),
  "@tauri-apps/plugin-fs": modulePath("./src/platform/harmony/fs.ts"),
  "@tauri-apps/plugin-opener": modulePath("./src/platform/harmony/opener.ts"),
  "@tauri-apps/plugin-updater": modulePath("./src/platform/harmony/updater.ts"),
};

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const harmony = mode === "harmony";
  return {
    plugins: [react()],
    base: harmony ? "./" : "/",
    resolve: {
      alias: harmony ? harmonyAliases : undefined,
    },
    build: harmony
      ? {
          outDir: "dist-harmony",
          target: "es2022",
          sourcemap: false,
          chunkSizeWarningLimit: 8000,
        }
      : {},

    // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
    //
    // 1. prevent Vite from obscuring rust errors
    clearScreen: false,
    // 2. tauri expects a fixed port, fail if that port is not available
    server: {
      port: 1420,
      strictPort: true,
      host: host || false,
      hmr: host
        ? {
            protocol: "ws",
            host,
            port: 1421,
          }
        : undefined,
      watch: {
        // 3. tell Vite to ignore watching `src-tauri`
        ignored: ["**/src-tauri/**"],
      },
    },
  };
});
