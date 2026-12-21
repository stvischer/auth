// Runs a README example as written, with the options of the test stack filled in for
// `/* Optionen wie oben */`, and checks that the auth endpoints, the guard and the WebSocket work.
// Used by the per-driver tests (tasks 3.2, 4.2, 5.3, 6.3 of the http-drivers change).
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The first ```js block under the heading `### <title>` in the package README. */
export async function readmeExample(title) {
  const readme = await readFile(path.join(HERE, '..', 'README.md'), 'utf8');
  const start = readme.indexOf(`\n### ${title}\n`);
  if (start < 0) throw new Error(`README has no section "### ${title}"`);
  const block = /```js\n([\s\S]*?)```/.exec(readme.slice(start));
  if (!block) throw new Error(`README section "${title}" has no js example`);
  return block[1];
}

/**
 * Writes the example into a module next to the tests (so the package and frameworks resolve), with
 * the given options, a port and no SIGTERM handler, and imports it. The module exports `auth` and
 * `server` for the caller to stop.
 */
export async function runReadmeExample(title, { options, port }) {
  let code = await readmeExample(title);
  code = code
    .replace('{ /* Optionen wie oben */ }', JSON.stringify(options))
    .replaceAll('8080', String(port))
    .replace(/process\.on\('SIGTERM'[\s\S]*?\n\}\);\n/, '');
  code += '\nexport { auth, server };\n';
  const file = path.join(HERE, `.readme-${title.toLowerCase().replace(/[^a-z]+/g, '-')}.mjs`);
  await writeFile(file, code);
  return { module: await import(`${file}?${Date.now()}`), file };
}
