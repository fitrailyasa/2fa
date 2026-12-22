import { defineConfig } from "vite";

export default defineConfig({
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:8080",
      "/manifest.webmanifest": "http://127.0.0.1:8080",
      "/favicon.ico": "http://127.0.0.1:8080",
    },
  },
});
