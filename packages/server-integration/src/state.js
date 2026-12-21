// Small JSON files in the state directory, written atomically (tmp file + rename).
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function createStateDir(dir) {
  const file = (name) => path.join(dir, name);
  let ready;
  const ensure = () => (ready ??= mkdir(dir, { recursive: true, mode: 0o700 }));

  return {
    dir,
    path: file,
    async readJson(name, fallback = null) {
      try {
        return JSON.parse(await readFile(file(name), 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') return fallback;
        if (error instanceof SyntaxError) return fallback; // a torn write from a crash: start clean
        throw error;
      }
    },
    async writeJson(name, value, { mode = 0o600 } = {}) {
      await ensure();
      const tmp = `${file(name)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await writeFile(tmp, JSON.stringify(value), { mode });
      await rename(tmp, file(name));
    },
    async remove(name) {
      await rm(file(name), { force: true });
    },
    ensure,
  };
}
