import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

await build({
  absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
  entryPoints: ['src/panel.ts'],
  outfile: '../custom_components/its_g5/www/panel.js',
  bundle: true,
  loader: { '.css': 'text' },
  format: 'esm',
  target: ['es2022'],
  legalComments: 'eof',
  minify: true,
});
