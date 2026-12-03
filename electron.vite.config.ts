import { resolve } from "node:path";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";

const projectRoot = process.cwd();

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: resolve(projectRoot, "src/main/index.ts")
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: resolve(projectRoot, "src/preload/index.ts")
      }
    }
  },
  renderer: {
    root: resolve(projectRoot, "src/renderer"),
    build: {
      rollupOptions: {
        input: resolve(projectRoot, "src/renderer/index.html")
      }
    }
  }
});
