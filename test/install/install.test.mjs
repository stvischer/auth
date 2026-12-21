// Install test (task 10.9): `npm pack` each package, install the tarballs into an empty project,
// and import them there, outside the workspace. Catches missing files in `files`, wrong `exports`
// and dependencies that only resolve through the monorepo. Needs network or a warm npm cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PACKAGES = [
  { dir: 'packages/license-server', name: '@stvischer/license-server', exports: ['createLicenseServer', 'runCli', 'protocol'] },
  { dir: 'packages/server-integration', name: '@stvischer/auth-server', exports: ['createAuthServer', 'resolveOptions', 'protocol', 'packageName'] },
  // The framework drivers (http-drivers change). No framework is installed here: the subpaths must import anyway.
  { name: '@stvischer/auth-server/express', exports: ['expressAuth'] },
  { name: '@stvischer/auth-server/fastify', exports: ['fastifyAuth'] },
  { name: '@stvischer/auth-server/koa', exports: ['koaAuth'] },
  { name: '@stvischer/auth-server/fetch', exports: ['fetchAuth', 'honoAuth'] },
  { dir: 'packages/client', name: '@stvischer/auth-client', exports: ['createAuthClient', 'EventBus', 'protocol', 'packageName'] },
];

test('packed tarballs install into an empty project and import', { timeout: 600000 }, async () => {
  const work = await mkdtemp(path.join(os.tmpdir(), 'auth-install-'));
  const tarballs = [];
  for (const pkg of PACKAGES.filter((p) => p.dir)) {
    const { stdout } = await run('npm', ['pack', '--json', '--pack-destination', work], { cwd: path.join(ROOT, pkg.dir) });
    const [info] = JSON.parse(stdout);
    const files = info.files.map((f) => f.path);
    assert.ok(files.includes('README.md'), `${pkg.name} ships README.md`);
    assert.ok(
      files.some((f) => f.startsWith('src/')),
      `${pkg.name} ships src/`,
    );
    assert.ok(
      files.some((f) => f.startsWith('types/') && f.endsWith('.d.ts')),
      `${pkg.name} ships type declarations`,
    );
    assert.ok(!files.some((f) => f.startsWith('test/')), `${pkg.name} does not ship tests`);
    tarballs.push(path.join(work, info.filename));
  }

  const project = path.join(work, 'app');
  await run('mkdir', ['-p', project]);
  await writeFile(path.join(project, 'package.json'), JSON.stringify({ name: 'install-test', private: true, type: 'module' }));
  await run('npm', ['install', '--no-audit', '--no-fund', '--prefer-offline', ...tarballs], { cwd: project, maxBuffer: 16 * 1024 * 1024 });
  // The frameworks are optional peers of @stvischer/auth-server: it must not pull any of them in.
  // (koa is in node_modules anyway: oidc-provider, a dependency of the license server, uses it.)
  const authServerPkg = JSON.parse(await readFile(path.join(project, 'node_modules/@stvischer/auth-server/package.json'), 'utf8'));
  for (const framework of ['express', 'fastify', 'koa', 'hono']) {
    assert.ok(!authServerPkg.dependencies?.[framework], `${framework} is not a dependency of @stvischer/auth-server`);
    assert.equal(authServerPkg.peerDependenciesMeta?.[framework]?.optional, true, `${framework} is an optional peer`);
  }
  const installed = await readdir(path.join(project, 'node_modules'));
  for (const framework of ['express', 'fastify', 'hono']) assert.ok(!installed.includes(framework), `${framework} is not installed`);

  const script = `
    const out = {};
    for (const name of ${JSON.stringify(PACKAGES.map((p) => p.name))}) {
      const mod = await import(name);
      out[name] = Object.keys(mod);
    }
    console.log(JSON.stringify(out));
  `;
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script], { cwd: project });
  const exported = JSON.parse(stdout);
  for (const pkg of PACKAGES) {
    for (const name of pkg.exports) assert.ok(exported[pkg.name].includes(name), `${pkg.name} exports ${name}`);
  }

  // The license server's CLI is installed as a bin and runs.
  const bins = await readdir(path.join(project, 'node_modules/.bin'));
  assert.ok(bins.includes('license-server'));
  const help = await run(path.join(project, 'node_modules/.bin/license-server'), ['--help'], { cwd: project }).catch((e) => e);
  assert.match(`${help.stdout}${help.stderr}`, /usage|commands/i);
});
