import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { cleanWebDistDir } from "./cleanDist.mjs";

const webRoot = path.resolve(import.meta.dirname);
const outDir = path.resolve(webRoot, "dist");

/**
 * Clean all regular files inside the project-scoped web/dist before writing a new build.
 * Uses lstat/realpath boundary verification (rejecting symlinks, junctions, and non-directories)
 * and per-file unlink to avoid Node 24/OneDrive recursive fs.rmSync crashes (0xC0000409).
 */
function cleanWebDistPlugin(webRootDir: string, targetDir: string): Plugin {
  return {
    name: "clean-web-dist-files",
    apply: "build",
    buildStart() {
      cleanWebDistDir(webRootDir, targetDir);
    },
  };
}

export default defineConfig({
  root: webRoot,
  plugins: [react(), cleanWebDistPlugin(webRoot, outDir)],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4310",
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir,
    // Handled by cleanWebDistPlugin above with strict lstat/realpath boundary checks
    // while avoiding Node 24/OneDrive fs.rmSync crashes on web/dist.
    emptyOutDir: false,
  },
});
