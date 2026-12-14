import { defineConfig } from "vite";

export default defineConfig({
  // Relative asset URLs, so one build can be served at the site root or under a path.
  base: "./",
  // The sound chunk has no static imports or CSS to preload, so Vite's preload helper (about 1 kB gzipped)
  // would only add bytes to the main chunk: the plugin below swaps it for a call-through. It matches Vite's
  // internal module ID; if a Vite update renames it, the helper simply comes back (a larger main chunk, nothing
  // broken), which the size check in docs/PLAN.md ("Ambient sound", Tests and checks) would show.
  build: { modulePreload: false },
  plugins: [
    {
      name: "plain-dynamic-import",
      enforce: "pre",
      apply: "build",
      load: (id) => (id === "\0vite/preload-helper.js" ? "export const __vitePreload = (load) => load();" : null),
    },
  ],
  server: {
    // Serve files from this workspace only (resolved against Vite's root, frontend/; Vite adds its
    // own client). The default, the whole npm workspace, lets /@fs/ reach bridge/mix.json: Vite's
    // deny list covers .env files but not the private recipe.
    fs: {
      allow: ["."],
    },
    // In dev, Vite proxies /stream to the bridge so the frontend uses the same relative URL as behind nginx.
    proxy: {
      "/stream": "http://127.0.0.1:8787",
    },
  },
});
