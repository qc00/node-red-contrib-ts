import { build } from 'esbuild';
import { watch } from 'node:fs';
import { copyFile, cp, readFile, writeFile } from 'node:fs/promises';

const config = {
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  outdir: 'dist',
  external: ['node-red', 'typescript', 'typescript/*', '@types/node/package.json'],
  sourcemap: false,
  minify: true,
  treeShaking: true,
  // drop: ['console', 'debugger'],
  legalComments: 'none',
  keepNames: false,
};

const serverConfig = {
  ...config,
  entryPoints: ["src/main.ts"],
};

const clientConfig = {
  ...config,
  entryPoints: ["src/editor/main.ts"],
  // Keeps the minified names out of the editor page's global scope, which all extensions share.
  format: 'iife',
  write: false,
};

// Build
async function buildAll() {

  await build(serverConfig);
  const { outputFiles: [{ text: js }] } = await build(clientConfig);

  // Inject JS
  const html = await readFile('src/main.html');
  const htmlInjected = String(html).replace('/** INJECT_JS **/', () => js);
  await writeFile('dist/main.html', htmlInjected);
  
  await cp('src/icons', 'dist/icons', { recursive: true });

}

if (process.argv.includes('--watch')) {
  let scheduled;
  const rebuild = () => buildAll().then(() => console.log('built'), (error) => console.error(error));
  watch('src', { recursive: true }, () => {
    clearTimeout(scheduled);
    scheduled = setTimeout(rebuild, 100);
  });
  rebuild();
} else {
  buildAll().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}