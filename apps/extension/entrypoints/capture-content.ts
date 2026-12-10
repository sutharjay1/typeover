// SPDX-License-Identifier: GPL-3.0-or-later
import { applyScanContext, createApplyScanMessageHandler } from '../src/apply/index.js';
import { captureDependencies, createCaptureMessageHandler } from '../src/capture/execute.js';
import {
  createFontFetchMessageHandler,
  createGoogleFontsMessageHandler,
  fontFetchContext,
  googleFontsContext,
} from '../src/fonts/index.js';
import { registerMessageRouter } from '../src/messaging/guards.js';

// Each action can inject this file into the same top-level document again.
// The isolated world keeps this marker private to the extension and discards
// it when the document is replaced.
export default defineUnlistedScript(() => {
  const world = globalThis as typeof globalThis & { typeoverRouterReady?: boolean };
  if (world.typeoverRouterReady) return;

  registerMessageRouter(
    createApplyScanMessageHandler(
      () => applyScanContext(window),
      createGoogleFontsMessageHandler(
        googleFontsContext(window),
        createFontFetchMessageHandler(
          fontFetchContext(window),
          createCaptureMessageHandler(() => captureDependencies(window)),
        ),
      ),
    ),
  );
  world.typeoverRouterReady = true;
});
