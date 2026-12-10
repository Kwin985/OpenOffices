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

/**
 * 手动分包：把第三方库与业务代码分离，避免 vendor 混入业务 chunk。
 * 鸿蒙 WebView 加载 www.zip 时，vendor chunk 可被浏览器缓存跨文档复用。
 * 用 Vite 8 / Rolldown 的 codeSplitting（manualChunks 在 Windows 路径与
 * 小 chunk 合并上不可控：几行的 __vitePreload helper 曾被并进 pdfjs-vendor，
 * 导致入口静态 import 整个 pdf.js）。
 */
function chunkName(rawId: string): string | null {
  const id = rawId.replace(/\\/g, "/");
  if (!id.includes("node_modules")) return null;
  // CSS 不参与 JS 分组：否则 import 'katex/dist/katex.min.css' 会静态拉起
  // 同名的 katex-vendor JS，懒加载就白做了
  if (id.endsWith(".css")) return null;
  // pdfjs-dist 独立：PDF 查看器首屏核心
  if (id.includes("pdfjs-dist")) return "pdfjs-vendor";
  // React 生态独立（只认真实包路径，避免 @tiptap/react 被误并）
  if (
    id.includes("/node_modules/react/") ||
    id.includes("/node_modules/react-dom/") ||
    id.includes("/node_modules/scheduler/")
  )
    return "react-vendor";
  // Univer 表格引擎独立（最大单体）
  if (id.includes("@univerjs")) return "univer-vendor";
  // Tesseract OCR 独立（按需加载）
  if (id.includes("tesseract")) return "ocr-vendor";
  // WorkBuddy SDK 只服务 Writer 的 AI 面板：单独成块，别让「其余第三方」
  // 把它并进入口 vendor——DocEditor 还没打开，首页不该先解析 250KB 的 SDK。
  if (id.includes("@tencent-ai/workbuddy-cloud-sdk")) return "cloud-ai-vendor";
  // Yjs 协同栈只被文档编辑器用到，单独成块
  if (id.includes("/yjs/") || id.includes("/y-protocols/") || id.includes("/lib0/"))
    return "collab-vendor";
  // TiPTap 文档编辑器 + ProseMirror（含 y-prosemirror 绑定）独立
  if (id.includes("@tiptap") || id.includes("prosemirror")) return "tiptap-vendor";
  // 图表库独立
  if (id.includes("@visactor") || id.includes("vchart")) return "chart-vendor";
  // 只在某个编辑器里按需加载的重库各自成块，别被「其余第三方」合并进入口 vendor
  if (id.includes("/jszip/")) return "jszip-vendor";
  if (id.includes("/docx/")) return "docx-vendor";
  if (id.includes("/pdf-lib/") || id.includes("@pdf-lib/")) return "pdf-lib-vendor";
  if (id.includes("/pptxgenjs/")) return "pptxgen-vendor";
  if (id.includes("/mammoth/")) return "mammoth-vendor";
  if (id.includes("/katex/")) return "katex-vendor";
  if (id.includes("/xml-js/")) return "xml-js-vendor";
  // sax 是 xml-js 的解析器；不单独归组就会落进入口 vendor，让首页替 docx 的
  // 动态导入先付一遍。跟 xml-js 同块，只在真正读 docx 时加载。
  if (id.includes("/sax/")) return "xml-js-vendor";
  if (id.includes("/html-to-image/")) return "html-to-image-vendor";
  // 其余第三方库（外壳真正需要的 Tauri / Zustand 等）合并
  return "vendor";
}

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
      : {
          target: "es2022",
          sourcemap: false,
          minify: true,
          chunkSizeWarningLimit: 2000,
          assetsInlineLimit: 4096,
          rollupOptions: {
            output: {
              // minSize: 0 是小块不合并的关键：vite/preload-helper 只有几行，
              // 默认会被并进 pdfjs-vendor，入口就为它静态加载 pdf.js。
              codeSplitting: {
                minSize: 0,
                groups: [
                  {
                    name: "vite-helper",
                    test: /preload-helper/,
                    priority: 100,
                    minSize: 0,
                  },
                  {
                    name: (id: string) => chunkName(id),
                    test: /node_modules/,
                    priority: 0,
                    minSize: 0,
                  },
                ],
              },
            },
          },
        },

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
