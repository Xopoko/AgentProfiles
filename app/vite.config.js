import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const PROD_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'";

const DEV_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' http://127.0.0.1:*; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' ws://127.0.0.1:* http://127.0.0.1:*; object-src 'none'; base-uri 'none'; form-action 'none'";

function cspPlugin() {
  return {
    name: 'orchestration-csp',
    transformIndexHtml(html, ctx) {
      const content = ctx.server ? DEV_CSP : PROD_CSP;
      return html.replace('__CSP__', content);
    },
  };
}

export default defineConfig({
  plugins: [react(), cspPlugin()],
  base: './',
  build: {
    target: 'chrome140',
    rolldownOptions: {
      output: {
        codeSplitting: { groups: [{ name: 'flow', test: /[\\/]node_modules[\\/](@xyflow|d3-[^\\/]+)[\\/]/ }] },
      },
    },
  },
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
  preview: { host: '127.0.0.1', port: 4173, strictPort: true },
});
