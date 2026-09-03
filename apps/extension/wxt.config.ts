// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from 'wxt';

// See https://wxt.dev/api/config.html
export default defineConfig({
  manifestVersion: 3,
  manifest: {
    name: 'Typeover',
    description:
      'Copy the typography from any website and try it on your own — live, in the browser.',
    version: '0.0.1',
    // SPEC.md §6.6: broad host permissions slow down Chrome Web Store review
    // significantly (hours vs. weeks). Request the narrowest permission set
    // that lets the extension function, and gate <all_urls> behind an
    // optional (runtime-requested) permission instead of a required one.
    permissions: ['activeTab', 'scripting', 'storage'],
    host_permissions: [],
    optional_host_permissions: ['<all_urls>'],
  },
});
