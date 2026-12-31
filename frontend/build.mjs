import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const leafletStyles = {
  name: 'leaflet-styles',
  setup(context) {
    context.onLoad({ filter: /leaflet[\\/]dist[\\/]leaflet\.css$/ }, async ({ path }) => {
      const css = await readFile(path, 'utf8');
      // The distribution is one JS module, including the stylesheet's PNG assets.
      const contents = css.replace(/url\(images\/([\w.-]+\.png)\)/g, (_, name) => {
        const data = readFileSync(join(dirname(path), 'images', name)).toString('base64');
        return `url(data:image/png;base64,${data})`;
      });
      return { contents, loader: 'text' };
    });
  },
};

await build({
  absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
  entryPoints: ['src/panel.ts'],
  outfile: '../custom_components/its_g5/www/panel.js',
  bundle: true,
  loader: { '.css': 'text' },
  plugins: [leafletStyles],
  format: 'esm',
  target: ['es2022'],
  legalComments: 'eof',
  minify: true,
});
