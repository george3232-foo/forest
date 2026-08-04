import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    host: true, // expose on the LAN so a phone can connect for real mobile testing
    port: 5173,
    open: false,
  },
  build: {
    target: 'es2020',
    sourcemap: true,
    rollupOptions: {
      output: {
        manualChunks: {
          // three is large and changes rarely; a separate chunk means app edits
          // do not invalidate it in the browser cache.
          three: ['three'],
        },
      },
    },
  },
});
