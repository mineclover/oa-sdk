import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5174,
    proxy: {
      '/api': {
        target: 'http://localhost:4891',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    rolldownOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('@monaco-editor/react') || id.includes('monaco-editor')) {
            return 'monaco'
          }
          if (id.includes('/node_modules/d3/') || id.includes('/node_modules/d3-')) {
            return 'd3'
          }
          if (
            id.includes('/node_modules/react/') ||
            id.includes('/node_modules/react-dom/') ||
            id.includes('/node_modules/@tanstack/react-query/')
          ) {
            return 'react-vendor'
          }
          return undefined
        },
      },
    },
  },
})
