// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { waitFor } from './shared.mjs';

const POPUP_BROWSER =
  "[...document.querySelectorAll('browser')].find((frame) => frame.currentURI?.spec.startsWith('moz-extension://') && frame.currentURI.spec.endsWith('/popup.html'))";

export async function startFirefox(driver, binary, extensionPath) {
  const reservation = createServer();
  await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  const process = spawn(
    driver,
    ['--allow-system-access', '--host', '127.0.0.1', '--port', String(port)],
    { stdio: 'ignore' },
  );
  process.on('error', () => {});
  const endpoint = `http://127.0.0.1:${port}`;
  const request = async (path, body, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(endpoint + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(35_000),
    });
    const { value } = await response.json();
    if (!response.ok) throw new Error(`${path}: ${value.message}`);
    return value;
  };

  let session;
  const command = (path, body, method) => request(session + path, body, method);
  const context = (value) => command('/moz/context', { context: value });
  const execute = (script, args = []) => command('/execute/sync', { script, args });
  const asyncExecute = (script, args = []) => command('/execute/async', { script, args });
  const click = async (selector) => {
    const element = await command('/element', { using: 'css selector', value: selector });
    const id = element['element-6066-11e4-a52e-4f735466cecf'];
    await command(`/element/${id}/click`, {});
  };
  const close = async () => {
    if (session) await command('', undefined, 'DELETE').catch(() => {});
    if (process.exitCode === null && process.signalCode === null && process.pid) {
      process.kill();
      await once(process, 'exit');
    }
  };

  try {
    await waitFor(() => request('/status').catch(() => null), 'geckodriver process');
    const { sessionId, capabilities } = await request('/session', {
      capabilities: {
        alwaysMatch: {
          'moz:firefoxOptions': {
            ...(binary ? { binary } : {}),
            args: ['-headless'],
            prefs: { 'media.volume_scale': '0.0', 'layout.css.devPixelsPerPx': '1.0' },
          },
        },
      },
    });
    session = `/session/${sessionId}`;
    const extensionId = await command('/moz/addon/install', {
      path: extensionPath,
      temporary: true,
    });
    const toolbarId = extensionId.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    await context('chrome');
    await execute('CustomizableUI.addWidgetToArea(arguments[0], CustomizableUI.AREA_NAVBAR);', [
      `${toolbarId}-browser-action`,
    ]);
    await context('content');
    await command('/window/rect', { width: 1000, height: 800 });

    const useTab = async (handle) => {
      await context('content');
      await command('/window', { handle });
    };
    const makePage = (handle) => ({
      handle,
      async goto(url) {
        await useTab(handle);
        await command('/url', { url });
      },
      async evaluate(operation) {
        await useTab(handle);
        const { result, error } = await asyncExecute(`
          const done = arguments[arguments.length - 1];
          Promise.resolve().then(${operation.toString()}).then(
            (result) => done({ result }),
            (error) => done({ error: String(error) }),
          );
        `);
        if (error) throw new Error(error);
        return result;
      },
      async close() {
        await useTab(handle);
        await command('/window', undefined, 'DELETE');
      },
      async screenshot() {
        await useTab(handle);
        return Buffer.from(await command('/screenshot'), 'base64');
      },
    });

    return {
      version: `Firefox/${capabilities.browserVersion}`,
      page: makePage(await command('/window')),
      async newPage() {
        await context('content');
        return makePage((await command('/window/new', { type: 'tab' })).handle);
      },
      close,
      async openPopup(page) {
        await useTab(page.handle);
        await context('chrome');
        // WebDriver clicks the actual Firefox toolbar control to acquire
        // activeTab. The popup is a detached XUL browser, not a tab or iframe.
        await click(`#${toolbarId}-BAP`);
        await waitFor(() => execute(`return Boolean(${POPUP_BROWSER});`), 'Firefox toolbar popup');

        const closePopup = async () => {
          await execute(`(${POPUP_BROWSER})?.closest('panel')?.hidePopup();`);
          await waitFor(() => execute(`return !(${POPUP_BROWSER});`), 'Firefox popup to close');
        };

        const queryPopup = async (program, args = []) => {
          const result = await asyncExecute(
            `
            const frame = ${POPUP_BROWSER};
            const done = arguments[arguments.length - 1];
            if (!frame?.browsingContext?.currentWindowGlobal) return done({ result: null });
            const actor = frame.browsingContext.currentWindowGlobal.getActor('MarionetteCommands');
            Promise.resolve().then(() => { ${program} }).then(
              (result) => done({ result }),
              (error) => done({ error: String(error) }),
            );
          `,
            args,
          );
          if (result.error) throw new Error(result.error);
          return result.result;
        };
        const read = (script) =>
          queryPopup('return actor.executeScript(arguments[0], [], { timeout: 8_000 });', [
            `return ${script};`,
          ]);
        await waitFor(
          () => read("Boolean(document.querySelector('#app'))"),
          'Firefox popup document',
        );

        return {
          read,
          close: closePopup,
          async click(selector) {
            const node = `document.querySelector(${JSON.stringify(selector)})`;
            await waitFor(
              () =>
                read(`(() => {
                  const button = ${node};
                  if (!button || button.disabled || button.hidden) return false;
                  button.click();
                  return true;
                })()`),
              `enabled ${selector}`,
            );
          },
          async screenshot() {
            // Marionette represents the Base64 screenshot format as 0.
            const data = await queryPopup('return actor.takeScreenshot(null, 0, false, false);');
            return Buffer.from(data, 'base64');
          },
        };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
