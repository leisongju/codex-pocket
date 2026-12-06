import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  base: './',
  build: {
    license: { fileName: 'THIRD_PARTY_LICENSES.md' },
    rolldownOptions: { input: { main: 'index.html', viewer: 'image-viewer.html' } },
  },
  plugins: [react()],
})
