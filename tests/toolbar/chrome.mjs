// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { waitFor } from './shared.mjs';

async function devtools(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('Chrome DevTools did not connect.')), {
      once: true,
    });
  });
  const pending = new Map();
  let sequence = 0;
  socket.addEventListener('message', (event) => {
    const { id, error, result } = JSON.parse(event.data);
    const command = pending.get(id);
    if (!command) return;
    if (error) command.reject(new Error(error.message));
    else command.resolve(result);
  });
  return {
    close: () => socket.close(),
    send(method, params = {}, sessionId) {
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} timed out.`));
        }, 12_000);
        const finish = (callback) => (result) => {
          clearTimeout(timer);
          pending.delete(id);
          callback(result);
        };
        pending.set(id, { resolve: finish(resolve), reject: finish(reject) });
        socket.send(JSON.stringify({ id, sessionId, method, params }));
      });
    },
  };
}

async function attach(driver, targetId) {
  const { sessionId } = await driver.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => driver.send(method, params, sessionId);
  return {
    send,
    async read(expression, awaitPromise = true) {
      const { result, exceptionDetails } = await send('Runtime.evaluate', {
        expression,
        awaitPromise,
        returnByValue: true,
      });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description);
      return result.value;
    },
    async screenshot(clip) {
      const { data } = await send('Page.captureScreenshot', { format: 'png', clip });
      return Buffer.from(data, 'base64');
    },
  };
}

export async function startChrome(binary, extensionPath, profile) {
  const process = spawn(
    binary,
    [
      '--headless',
      '--no-sandbox',
      '--mute-audio',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1000,800',
      '--force-device-scale-factor=1',
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  process.on('error', () => {});
  let driver;
  const close = async () => {
    if (process.exitCode === null && process.signalCode === null && process.pid) {
      process.kill();
      try {
        await once(process, 'exit', { signal: AbortSignal.timeout(5_000) });
      } catch {
        process.kill('SIGKILL');
      }
    }
    driver?.close();
  };
  try {
    const [port, browserSocket] = await waitFor(async () => {
      const file = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null);
      return file?.trim().split('\n');
    }, 'Chrome debugging port');
    driver = await devtools(`ws://127.0.0.1:${port}${browserSocket}`);
    const { product } = await driver.send('Browser.getVersion');
    const { id } = await driver.send('Extensions.loadUnpacked', { path: extensionPath });
    await driver.send('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await driver.send('Target.getTargets');
    const initial = targetInfos.find((target) => target.type === 'page');

    const makePage = async (targetId) => {
      const page = await attach(driver, targetId);
      return {
        targetId,
        async goto(url) {
          await page.send('Page.navigate', { url }).catch(() => null);
          await waitFor(
            () =>
              page
                .read(
                  `location.href === ${JSON.stringify(url)} && document.readyState === "complete"`,
                  false,
                )
                .catch(() => null),
            url,
            45_000,
          ).catch(async (error) => {
            const diagnostic = await page
              .read(
                '({url: location.href, readyState: document.readyState, title: document.title})',
              )
              .catch(() => null);
            const targets = await driver.send('Target.getTargets').catch(() => []);
            throw new Error(
              `${error.message} Chrome page state: ${JSON.stringify({ diagnostic, targets })}`,
            );
          });
        },
        evaluate: (operation) => page.read(`(${operation.toString()})()`),
        close: () => driver.send('Target.closeTarget', { targetId }),
        // Keep the content frame constant as Chrome shows and hides toolbar UI.
        screenshot: () => page.screenshot({ x: 0, y: 0, width: 900, height: 580, scale: 1 }),
        url: () => page.read('location.href'),
      };
    };
    return {
      version: product,
      page: await makePage(initial.targetId),
      async newPage() {
        const { targetId } = await driver.send('Target.createTarget', { url: 'about:blank' });
        return makePage(targetId);
      },
      close,
      async openPopup(page) {
        await driver.send('Target.activateTarget', { targetId: page.targetId });
        const { targetInfos } = await driver.send('Target.getTargets', {
          filter: [{ type: 'tab' }],
        });
        const url = await page.url();
        const tab = targetInfos.find(
          (target) => target.url === url && target.embedderData?.tabActive,
        );
        if (!tab) throw new Error(`No active Chrome toolbar tab for ${url}`);
        const before = (await driver.send('Target.getTargets')).targetInfos;
        await driver.send('Extensions.triggerAction', { id, targetId: tab.targetId });
        let latest;
        const target = await waitFor(async () => {
          const { targetInfos } = await driver.send('Target.getTargets');
          latest = targetInfos.filter(
            (target) => !before.some((other) => other.targetId === target.targetId),
          );
          return targetInfos.find(
            (target) =>
              (target.type === 'other' || target.url === `chrome-extension://${id}/popup.html`) &&
              !before.some((other) => other.targetId === target.targetId),
          );
        }, 'Chrome toolbar popup').catch((error) => {
          throw new Error(error.message + JSON.stringify(latest));
        });
        const popup = await attach(driver, target.targetId);
        await waitFor(
          () => popup.read("Boolean(document.querySelector('#app'))").catch(() => null),
          'Chrome popup document',
        );
        return {
          read: popup.read,
          async close() {
            await popup.read('window.close()').catch(() => {});
          },
          async click(selector) {
            const { x, y } = await waitFor(
              () =>
                popup.read(`(() => {
                  const button = document.querySelector(${JSON.stringify(selector)});
                  if (!button || button.disabled || button.hidden) return null;
                  const rect = button.getBoundingClientRect();
                  return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2};
                })()`),
              `enabled ${selector}`,
            );
            for (const type of ['mousePressed', 'mouseReleased']) {
              await popup.send('Input.dispatchMouseEvent', {
                type,
                x,
                y,
                button: 'left',
                clickCount: 1,
              });
            }
          },
          async screenshot() {
            await popup.read('document.fonts.ready.then(() => true)');
            return popup.screenshot();
          },
        };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
