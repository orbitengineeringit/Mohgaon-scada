import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export { createAlertDelivery } from '../../supabase/functions/_shared/slack-delivery.js';

const MAX_STATE_BYTES = 2 * 1024 * 1024;

function report(log, message) {
  try { log(message); } catch { /* Logging cannot block persistence. */ }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createStateStore(path, log = console.warn) {
  const directory = dirname(path);
  let pending = null;
  let writing = null;

  async function load() {
    let file;
    try {
      file = await open(path, 'r');
      if ((await file.stat()).size > MAX_STATE_BYTES) throw new Error('State exceeds size limit');
      const state = JSON.parse(await file.readFile({ encoding: 'utf8' }));
      if (!isObject(state)) throw new Error('State must be an object');
      return state;
    } catch (error) {
      if (error?.code !== 'ENOENT') report(log, 'Alert state could not be loaded. Starting with empty state.');
      return undefined;
    } finally {
      await file?.close().catch(() => {});
    }
  }

  async function writePending() {
    let saved = true;
    try {
      while (pending !== null) {
        const json = pending;
        pending = null;
        const temp = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
        let file;
        try {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          file = await open(temp, 'wx', 0o600);
          await file.writeFile(json, 'utf8');
          await file.sync();
          await file.close();
          file = undefined;
          await rename(temp, path);
          saved = true;
        } catch {
          saved = false;
          report(log, 'Alert state could not be saved.');
        } finally {
          await file?.close().catch(() => {});
          await unlink(temp).catch(() => {});
        }
      }
      return saved;
    } finally {
      writing = null;
    }
  }

  function save(state) {
    try {
      if (!isObject(state)) throw new Error('State must be an object');
      const json = JSON.stringify(state);
      if (Buffer.byteLength(json) > MAX_STATE_BYTES) throw new Error('State exceeds size limit');
      pending = json;
      writing ??= writePending();
      return writing;
    } catch {
      report(log, 'Alert state could not be serialized.');
      return Promise.resolve(false);
    }
  }

  return { load, save };
}
