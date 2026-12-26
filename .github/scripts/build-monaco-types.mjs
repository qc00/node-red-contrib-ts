/**
 * Builds typings-only packages from the stable `monaco-editor` releases that have not been published yet.
 *
 *   node .github/scripts/build-monaco-types.mjs --min 0.31.0 --out <dir>    every unpublished version from 0.31.0
 *   node .github/scripts/build-monaco-types.mjs --only 0.31.0 --out <dir>   a single version
 *
 * Writes one package directory per version, plus `manifest.json`: [{ version, dir, tag }] in publishing order.
 */
import { execFile } from 'node:child_process';
import { access, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const SOURCE = 'monaco-editor';
const TARGET = '@qc00/monaco-editor-types';
// npm rejects trusted publishing unless this matches the repository that runs the workflow.
const REPOSITORY = 'git+https://github.com/qc00/node-red-contrib-ts.git';
const REGISTRY = (process.env.npm_config_registry || 'https://registry.npmjs.org').replace(/\/$/, '');
const CONCURRENCY = 4;
/** Module, type library or referenced file not found. */
const UNRESOLVED = /error TS(2307|2688|6053|7016):/;
const STABLE_VERSION = /^\d+\.\d+\.\d+$/;

const exec = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));

const { values: args } = parseArgs({
  options: { min: { type: 'string' }, only: { type: 'string' }, out: { type: 'string' } },
});
if (!args.out || !args.min === !args.only) throw new Error('Usage: --out <dir> (--min <version> | --only <version>)');
const requested = args.only ?? args.min;
if (!STABLE_VERSION.test(requested)) throw new Error(`Not a stable x.y.z version: '${requested}'`);

const out = path.resolve(args.out);
await mkdir(out, { recursive: true });
if ((await readdir(out)).length) throw new Error(`Output directory is not empty: ${out}`);

const published = (await registryVersions(TARGET, { allowMissing: true })).filter(isStable).sort(compareVersions);
const candidates = (await registryVersions(SOURCE))
  .filter(isStable)
  .filter(version => (args.only ? version === args.only : compareVersions(version, args.min) >= 0))
  .sort(compareVersions);
if (!candidates.length) throw new Error(`No stable ${SOURCE} release matches ${requested}`);

const pending = candidates.filter(version => !published.includes(version));
console.log(`${candidates.length} matching releases, ${pending.length} not published yet`);

// Publishing an older version must not move `latest` backwards.
const newestPublished = published.at(-1);
const manifest = pending.map(version => ({
  version,
  dir: path.join(out, version),
  tag: !newestPublished || compareVersions(version, newestPublished) > 0 ? 'latest' : 'backfill',
}));

const queue = [...manifest];
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  for (let item; (item = queue.shift());) {
    await buildPackage(item);
    await typeCheckPackage(item);
    console.log(`Built ${item.version} (${item.tag})`);
  }
}));
await writeFile(path.join(out, 'manifest.json'), toJson(manifest));

async function buildPackage({ version, dir }) {
  const download = path.join(out, '.work', version);
  await mkdir(download, { recursive: true });
  await mkdir(dir);
  await exec('npm', ['pack', `${SOURCE}@${version}`, '--pack-destination', download], { cwd: download });
  const [tarball] = await readdir(download);

  // `dev` and `min` only repeat the empty locale declarations of `esm`.
  await exec('tar', [
    '-xzf', path.join(download, tarball), '-C', dir, '--strip-components=1',
    '--exclude=package/dev', '--exclude=package/min', '--wildcards',
    'package/*.d.ts', 'package/package.json', 'package/LICENSE', 'package/ThirdPartyNotices.txt',
  ]);

  const upstream = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
  // Since 0.56.0 `typings` names a file that is not in the package; `exports` is correct.
  const types = upstream.exports?.['.']?.types ?? upstream.typings ?? upstream.types;
  if (!types) throw new Error(`${SOURCE}@${version} declares no typings`);
  await access(path.join(dir, types));

  await writeFile(path.join(dir, 'package.json'), toJson({
    name: TARGET,
    version,
    description: `Type declarations of ${SOURCE} ${version}, without the editor itself`,
    keywords: ['monaco', 'monaco-editor', 'types', 'typescript'],
    license: upstream.license,
    author: upstream.author,
    repository: { type: 'git', url: REPOSITORY },
    types,
    publishConfig: { access: 'public' },
  }));
  await writeFile(path.join(dir, 'README.md'), `# ${TARGET}

The unmodified type declarations of [\`${SOURCE}\`](https://www.npmjs.com/package/${SOURCE}/v/${version}) ${version}, for
code that uses a Monaco instance loaded by its host page. There is no runtime code, so only import types:

\`\`\`ts
import type * as monaco from '${TARGET}';
\`\`\`

This is not an official Microsoft package. The declarations are copyright Microsoft Corporation, under the MIT license;
see \`LICENSE\` and \`ThirdPartyNotices.txt\`.
`);
}

/** Compiles a consumer of the package, including the package's own declarations. */
async function typeCheckPackage({ version, dir }) {
  const project = path.join(out, '.work', version);
  await writeFile(path.join(project, 'consumer.ts'), `import type * as monaco from '${TARGET}';
declare const api: typeof monaco;
export const editor: monaco.editor.IStandaloneCodeEditor = api.editor.create(document.body);
`);
  await writeFile(path.join(project, 'tsconfig.json'), toJson({
    compilerOptions: {
      target: 'ES2022', lib: ['ES2022', 'DOM', 'DOM.Iterable'], module: 'preserve', moduleResolution: 'bundler',
      strict: true, noEmit: true, skipLibCheck: false, types: [], paths: { [TARGET]: [dir] },
    },
    files: ['consumer.ts'],
  }));
  const tsc = path.join(repositoryRoot, 'node_modules', '.bin', 'tsc');
  const failure = await exec(tsc, ['-p', project, '--pretty', 'false'], { cwd: project, maxBuffer: 1 << 26 })
    .then(() => undefined, error => error);
  if (!failure) return;

  // Some releases (0.53.0 for one) have errors in their own declarations. Those are published as they are; an
  // unresolved module or an error in the consumer means that this package is incomplete.
  const errors = String(failure.stdout).split('\n').filter(line => /error TS\d+:/.test(line));
  const fatal = errors.filter(line => line.startsWith('consumer.ts') || !/^\S.*\.d\.ts\(/.test(line) || UNRESOLVED.test(line));
  if (!errors.length || fatal.length) {
    throw new Error(`Type check of ${version} failed:\n${fatal.join('\n') || failure.stdout || failure.message}`);
  }
  console.log(`::warning::${SOURCE} ${version} has ${errors.length} type errors in its own declarations`);
}

async function registryVersions(name, { allowMissing = false } = {}) {
  const response = await fetch(`${REGISTRY}/${name.replace('/', '%2f')}`, {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
  });
  if (response.status === 404 && allowMissing) return [];
  if (!response.ok) throw new Error(`Registry answered ${response.status} for ${name}`);
  return Object.keys((await response.json()).versions);
}

function isStable(version) {
  return STABLE_VERSION.test(version);
}

function compareVersions(a, b) {
  const [left, right] = [a, b].map(version => version.split('.').map(Number));
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

function toJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}
