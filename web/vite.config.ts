import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const api = "http://localhost:8787";

export default defineConfig({
  root: "web",
  plugins: [react(), tailwindcss()],
  build: { outDir: "../dist", emptyOutDir: true },
  server: {
    // As objects: for a plain string Vite rewrites the Host header but not Origin, and the Worker refuses writes when they differ.
    proxy: Object.fromEntries(["/api", "/v1", "/oauth", "/m"].map((path) => [path, { target: api }])),
  },
});
