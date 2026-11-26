import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const apiPort = process.env.BETWIX_PORT ?? "4321";
const apiOrigin = `http://127.0.0.1:${apiPort}`;

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": {
        target: apiOrigin,
        changeOrigin: false,
      },
      "/preview": {
        target: apiOrigin,
        changeOrigin: false,
      },
      "/assets": {
        target: apiOrigin,
        changeOrigin: false,
      },
      "/__twyla": {
        target: apiOrigin,
        changeOrigin: false,
      },
      "/local-asset": {
        target: apiOrigin,
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: "dist",
    assetsDir: "betwix-assets",
    emptyOutDir: true,
  },
});
