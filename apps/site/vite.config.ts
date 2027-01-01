import { defineConfig } from "vite";

export default defineConfig({
  build: { modulePreload: false },
  server: { host: "127.0.0.1", port: 4280, strictPort: true },
});
