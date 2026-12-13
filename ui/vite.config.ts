import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const uiRoot = fileURLToPath(new URL(".", import.meta.url));
const sharedDir = fileURLToPath(new URL("../shared", import.meta.url));
const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };
const product = JSON.parse(readFileSync(new URL("../shared/product.json", import.meta.url), "utf8")) as { name: string };

export default defineConfig({
  // The plugin serves ui/dist from its bundle, so every asset URL is relative.
  base: "./",
  // index.html's title is shared/product.json's name, like everything else the page says.
  plugins: [react(), tailwindcss(), { name: "product-name", transformIndexHtml: (html) => html.replaceAll("%PRODUCT_NAME%", product.name) }],
  define: { __ST_VERSION__: JSON.stringify(version) },
  resolve: {
    alias: {
      "@shared": sharedDir,
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    fs: { allow: [uiRoot, sharedDir] },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // The plugin has no network: fonts and assets ship as files next to index.html.
    assetsInlineLimit: 0,
  },
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    environment: "node",
  },
});
