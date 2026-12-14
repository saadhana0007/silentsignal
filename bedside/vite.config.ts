import { createReadStream, readdirSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import basicSsl from "@vitejs/plugin-basic-ssl";

/* Phones only grant camera/mic on a secure origin (HTTPS or localhost).
   `npm run dev:https` serves a self-signed certificate on the LAN.
   The browser can't call a plain-HTTP backend from an HTTPS page, so every backend
   call goes to same-origin /api and is proxied here to FastAPI. */
const BACKEND = process.env.SILENTSIGNAL_API ?? "http://127.0.0.1:8000";
const proxy = {
  "/api": { target: BACKEND, changeOrigin: true, rewrite: (p: string) => p.replace(/^\/api/, "") },
};

/* Demo mode: list and stream recorded clips from ../demo (mp4/webm/mov), with HTTP
   range support so the <video> can loop and seek. Only bare file names are accepted. */
const DEMO_DIR = fileURLToPath(new URL("../demo", import.meta.url));
const VIDEO_TYPES: Record<string, string> = { ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".m4v": "video/mp4" };

function demoVideos(): Plugin {
  const handler = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const url = (req.url ?? "").split("?")[0];
    if (url === "/demo-files") {
      let files: { name: string; size: number }[] = [];
      try {
        files = readdirSync(DEMO_DIR)
          .filter((f) => VIDEO_TYPES[extname(f).toLowerCase()])
          .map((f) => ({ name: f, size: statSync(join(DEMO_DIR, f)).size }));
      } catch {
        /* no demo folder */
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(files));
      return;
    }
    if (url.startsWith("/demo/")) {
      const name = basename(decodeURIComponent(url.slice("/demo/".length)));
      const type = VIDEO_TYPES[extname(name).toLowerCase()];
      const file = join(DEMO_DIR, name);
      let size: number;
      try {
        size = statSync(file).size;
      } catch {
        size = -1;
      }
      if (!type || size < 0) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      res.setHeader("Content-Type", type);
      res.setHeader("Accept-Ranges", "bytes");
      const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? "");
      if (m) {
        const start = m[1] ? Number(m[1]) : 0;
        const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        res.statusCode = 206;
        res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
        res.setHeader("Content-Length", String(end - start + 1));
        createReadStream(file, { start, end }).pipe(res);
      } else {
        res.setHeader("Content-Length", String(size));
        createReadStream(file).pipe(res);
      }
      return;
    }
    next();
  };
  return {
    name: "silentsignal-demo-videos",
    configureServer: (s) => void s.middlewares.use(handler),
    configurePreviewServer: (s) => void s.middlewares.use(handler),
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), demoVideos(), ...(mode === "https" ? [basicSsl({ name: "silentsignal-bedside" })] : [])],
  server: { host: "0.0.0.0", port: 5174, proxy },
  preview: { host: "0.0.0.0", port: 4174, proxy },
  test: { environment: "node" },
}));
