import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  // Relative base so the same build works at a domain root and under a
  // subpath (e.g. GitHub Pages project sites).
  base: "./",
  plugins: [react()],
  define: { global: "globalThis" },
  resolve: { alias: { buffer: "buffer" } },
  server: { port: 5173 },
});
