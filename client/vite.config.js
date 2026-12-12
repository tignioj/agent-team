import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    rollupOptions: {
      output: {
        // Share the UI runtime and the icons used by the build. Otherwise
        // every pair of lazy panels can add a separate tiny icon request.
        manualChunks(id) {
          if (/\/node_modules\/(react|react-dom|scheduler|lucide-react)\//.test(id)) return 'ui-runtime';
        },
      },
    },
  },
});
