import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { staticHtmlFramePlugin } from "../web/vite-plugin-renderer-security";
import { bundledVersionPlugin } from "../web/vite-plugin-bundled-version";

export default defineConfig({
  // Emits `static-html-frame.html`, which `vercel.json` serves under its own
  // sandboxed header rule rather than the strict `/(.*)` policy; see
  // `staticHtmlPresentationSupported` for how a build would opt out.
  // The renderer's version is read from index.html in a production build
  // (`apps/web/src/lib/app-version.ts`), so this document carries it too.
  plugins: [react(), tailwindcss(), staticHtmlFramePlugin(), bundledVersionPlugin()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "../web/src"),
      "~": path.resolve(import.meta.dirname, "./src"),
    },
  },
  server: {
    fs: {
      allow: [path.resolve(import.meta.dirname, "../..")],
    },
  },
});
