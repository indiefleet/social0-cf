import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const api = "http://localhost:8787";

export default defineConfig({
  root: "web",
  plugins: [react(), tailwindcss()],
  build: { outDir: "../dist", emptyOutDir: true },
  server: {
    // The Worker refuses writes from another origin than its own.
    proxy: Object.fromEntries(["/api", "/v1", "/oauth", "/m"].map((path) => [path, { target: api, headers: { origin: api } }])),
  },
});
