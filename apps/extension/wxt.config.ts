// SPDX-License-Identifier: GPL-3.0-or-later
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'wxt';

export default defineConfig({
  vite: () => ({ plugins: [tailwindcss()] }),
  manifestVersion: 3,
  hooks: {
    'build:publicAssets': (_wxt, files) => {
      files.push({
        absoluteSrc: fileURLToPath(new URL('../../LICENSE', import.meta.url)),
        relativeDest: 'LICENSE.txt',
      });
    },
  },
  zip: {
    name: 'typeover',
    sourcesRoot: fileURLToPath(new URL('../../', import.meta.url)),
    dotSources: true,
    includeSources: [
      'apps/{extension,web}/**',
      'apps/theme.css',
      'packages/**',
      'scripts/**',
      'tests/**',
      'verify/**',
      '*.json',
      '*.ts',
      '*.md',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      '.npmrc',
      '.nvmrc',
      'LICENSE',
      'README.md',
      'docs/**',
    ],
    excludeSources: [
      '**/.output/**',
      '**/.turbo/**',
      '**/.wxt/**',
      '**/coverage/**',
      '**/dist/**',
      '**/*.tsbuildinfo',
      '**/.env*',
      '**/.DS_Store',
      '**/*.pem',
      '**/*.key',
    ],
  },
  manifest: ({ browser }) => ({
    name: 'Typeover',
    description: 'Copy a site’s typography and preview it on another page in your browser.',
    permissions: ['activeTab', 'scripting', 'storage'],
    ...(browser === 'firefox'
      ? {
          browser_specific_settings: {
            gecko: {
              id: 'typeover@sutharjay.com',
              strict_min_version: '140.0',
              // Typeface queries carry page-derived family and style values.
              // Browser-origin headers can disclose the current site to the font provider.
              data_collection_permissions: {
                required: ['browsingActivity', 'websiteContent'],
              },
            },
          },
        }
      : { minimum_chrome_version: '106' }),
  }),
});
