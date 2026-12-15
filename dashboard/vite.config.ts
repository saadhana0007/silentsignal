import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import basicSsl from "@vitejs/plugin-basic-ssl";

/* The dashboard calls the API on its own origin at /api (and /api/ws/dashboard), proxied here
   to FastAPI. A phone then needs only this one port, and an HTTPS page never has to call a
   plain-HTTP API (browsers block that, which left the dashboard stuck on "Connecting…").
   `npm run dev:https` serves a self-signed certificate: phones only allow pop-up
   notifications on HTTPS (or localhost). */
const BACKEND = process.env.SILENTSIGNAL_API ?? "http://127.0.0.1:8000";
const proxy = {
  "/api": { target: BACKEND, changeOrigin: true, ws: true, rewrite: (p: string) => p.replace(/^\/api/, "") },
};

export default defineConfig(({ mode }) => ({
  plugins: [react(), ...(mode === "https" ? [basicSsl({ name: "silentsignal-dashboard" })] : [])],
  server: { host: "0.0.0.0", port: 5173, proxy },
  preview: { host: "0.0.0.0", port: 4173, proxy },
}));
