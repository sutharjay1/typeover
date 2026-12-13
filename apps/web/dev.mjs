// SPDX-License-Identifier: GPL-3.0-or-later
import { createServer } from 'vite';
import './build.mjs';

// Inject feedback tools at serve time. The static output stays deployable as-is.
const server = await createServer({
  root: 'dist',
  appType: 'mpa',
  publicDir: false,
  server: { host: '127.0.0.1', port: 50299, strictPort: true },
  plugins: [
    {
      name: 'typeover:agentation',
      transformIndexHtml() {
        return [
          {
            tag: 'script',
            attrs: { type: 'module', src: `/@fs/${import.meta.dirname}/agentation.jsx` },
            injectTo: 'body',
          },
        ];
      },
    },
  ],
});

await server.listen();
server.printUrls();
