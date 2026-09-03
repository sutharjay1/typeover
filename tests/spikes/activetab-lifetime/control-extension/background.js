// SPDX-License-Identifier: GPL-3.0-or-later
// M1-2 SPIKE — throwaway, control extension. Real MV3 background service
// worker, exposed the same way as ../spike-extension/background.js (see its
// comment on self.__typeoverSpike for why worker.evaluate() calls direct
// functions here instead of round-tripping through chrome.runtime.sendMessage).
self.__typeoverControl = {
  async writeCapture(capture) {
    await chrome.storage.session.set({ typeover_control_capture: capture });
    return { ok: true };
  },
  async applyToTab(tabId) {
    try {
      const { typeover_control_capture: capture } = await chrome.storage.session.get(
        'typeover_control_capture',
      );
      if (!capture) throw new Error('no capture in storage.session to apply');
      await chrome.scripting.insertCSS({
        target: { tabId },
        css: "body::after { content: 'typeover-control-applied'; display: block; }",
      });
      return { ok: true, usedCapture: capture };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  },
};
