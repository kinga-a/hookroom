import { chmod, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));

function keyPath(base, key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9._-]+$/.test(key)) {
    throw new Error(`非法存储键: ${key}`);
  }
  return join(base, key);
}

export function createFileStore(options = {}) {
  const base = resolve(options.dir || process.env.HOOKROOM_DATA_DIR || join(ROOT, 'data'));
  const ready = (async () => {
    await mkdir(base, { recursive: true, mode: 0o700 });
    await chmod(base, 0o700).catch(() => {});
    for (const entry of await readdir(base).catch(() => [])) {
      if (entry.endsWith('.json')) await chmod(join(base, entry), 0o600).catch(() => {});
    }
  })();
  let queue = Promise.resolve();

  function serialize(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  async function writeJson(key, value) {
    await ready;
    const target = keyPath(base, key);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
    await rename(tmp, target);
  }

  async function readJson(key) {
    await ready;
    try {
      return JSON.parse(await readFile(keyPath(base, key), 'utf8'));
    } catch {
      return null;
    }
  }

  return {
    dir: base,

    async read() {
      const data = await readJson('state.json');
      return data && Array.isArray(data.endpoints) ? data : null;
    },

    write(state) {
      return serialize(() => writeJson('state.json', state));
    },

    readKey(key) {
      return readJson(key);
    },

    writeKey(key, value) {
      return serialize(() => writeJson(key, value));
    },

    async deleteKey(key) {
      await ready;
      try {
        await unlink(keyPath(base, key));
        return true;
      } catch (error) {
        if (error?.code === 'ENOENT') return true;
        return false;
      }
    },
  };
}