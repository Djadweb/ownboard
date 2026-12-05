import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteStaticCopy } from "vite-plugin-static-copy";

export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    // Self-host every Excalidraw asset so the app works fully offline over Tailscale.
    viteStaticCopy({
      targets: [
        { src: "node_modules/@excalidraw/excalidraw/dist/prod/fonts/*", dest: "fonts" },
        { src: "node_modules/@excalidraw/excalidraw/dist/prod/locales/*", dest: "locales" },
        { src: "node_modules/@excalidraw/excalidraw/dist/prod/data/*", dest: "data" },
      ],
    }),
  ],
  define: {
    "process.env.IS_PREACT": JSON.stringify("false"),
  },
  optimizeDeps: {
    esbuildOptions: { target: "es2022" },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/ws": { target: "ws://127.0.0.1:3000", ws: true },
      "/api": { target: "http://127.0.0.1:3000" },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: mode === "development",
  },
}));
