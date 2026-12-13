import vue from '@vitejs/plugin-vue'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

// Dev:   `npm run dev` serves at / and proxies /api + /static to Flask (:8000).
// Build: output goes to app/static/v2/ so Flask's existing static machinery
//        (and the rsync deploy) serve it unchanged; Flask exposes it at /.
// Web:   `npm run build:web` (mode "web") builds a server-less copy for
//        GitHub Pages: src/web/api.ts replaces src/api.ts (Scryfall + Web
//        Bluetooth printing to a Phomemo M02 Pro). Output: frontend/dist-web/.
export default defineConfig(({ command, mode }) => {
  if (mode === 'web') {
    return {
      plugins: [vue()],
      base: './',
      define: { __WEB_BUILD__: JSON.stringify((process.env.GITHUB_SHA || 'local').slice(0, 7)) },
      publicDir: 'web-public', // filled by build:web with app/static/{fonts,icons}
      resolve: {
        alias: [
          // every `../api` / `./api` import in the app gets the browser version
          { find: /^(\.\.?\/)+api$/, replacement: fileURLToPath(new URL('./src/web/api.ts', import.meta.url)) },
        ],
      },
      build: { outDir: 'dist-web', emptyOutDir: true },
    }
  }
  return {
    plugins: [vue()],
    base: command === 'build' ? '/static/v2/' : '/',
    build: {
      outDir: '../app/static/v2',
      emptyOutDir: true,
    },
    server: {
      proxy: {
        '/api': 'http://127.0.0.1:8000',
        '/static': 'http://127.0.0.1:8000',
      },
    },
  }
})
