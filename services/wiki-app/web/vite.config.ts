import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const target = 'http://localhost:3100'
// The server checks Origin on writes against PUBLIC_URL, so the dev proxy presents the server's own origin.
const proxy = { target, changeOrigin: true, headers: { origin: target } }

export default defineConfig({
  base: '/',
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 4000 },
  server: { port: 5173, proxy: { '/api': proxy, '/auth': proxy } },
})
