// SPDX-License-Identifier: GPL-3.0-or-later
import { createServer } from 'vite';
import { pages } from './build.mjs';

// Inject feedback tools at serve time. The static output stays deployable as-is.
const server = await createServer({
  root: 'dist',
  appType: 'mpa',
  publicDir: false,
  server: { host: '127.0.0.1', port: 50299, strictPort: true },
  plugins: [
    {
      name: 'typeover:resource-redirects',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const { pathname, search } = new URL(req.url, 'http://localhost');
          const match = pathname.match(/^\/([A-Z-]+)(?:\.html|\/(?:index\.html)?)?$/i);
          const slug = match?.[1].toLowerCase();
          if (!slug || match[1] === slug || !pages.some((page) => page.slug === slug))
            return next();
          res.writeHead(301, { Location: `/${slug}/${search}` });
          res.end();
        });
      },
    },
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
