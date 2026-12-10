// SPDX-License-Identifier: GPL-3.0-or-later
import { setTimeout as sleep } from 'node:timers/promises';

export async function waitFor(probe, label, timeout = 15_000) {
  const end = Date.now() + timeout;
  do {
    const result = await probe();
    if (result) return result;
    await sleep(100);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${label}.`);
}
