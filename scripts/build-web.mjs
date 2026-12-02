// Bundles the widget and the agent inbox into dist/web.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';

const out = 'dist/web';
mkdirSync(out, { recursive: true });

await build({
  entryPoints: ['src/web/widget/index.ts'],
  outfile: `${out}/widget.js`,
  bundle: true,
  minify: true,
  format: 'iife',
  globalName: 'Widget',
  target: ['es2020'],
  sourcemap: true,
});
await build({
  entryPoints: ['src/web/inbox/inbox.ts'],
  outfile: `${out}/inbox.js`,
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2020'],
  sourcemap: true,
});
await build({
  entryPoints: ['src/web/admin/admin.ts'],
  outfile: `${out}/admin.js`,
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2020'],
  sourcemap: true,
});
// Pages link their scripts and styles with ?v=<build>, so a new deploy is never
// hidden behind a cached copy (static files are cached for an hour).
const version = Date.now().toString(36);
const withVersion = (src, dest) => writeFileSync(dest,
  readFileSync(src, 'utf8').replace(/(\/static\/[\w.-]+\.(?:css|js))(?=")/g, `$1?v=${version}`));
withVersion('src/web/admin/admin.html', `${out}/admin.html`);
copyFileSync('src/web/admin/admin.css', `${out}/admin.css`);
withVersion('src/web/inbox/inbox.html', `${out}/inbox.html`);
copyFileSync('src/web/inbox/inbox.css', `${out}/inbox.css`);

const gz = gzipSync(readFileSync(`${out}/widget.js`)).length;
const budget = 60 * 1024;
console.log(`widget.js: ${(statSync(`${out}/widget.js`).size / 1024).toFixed(1)} KB, ${(gz / 1024).toFixed(1)} KB gzipped (budget 60 KB)`);
if (gz > budget) {
  console.error('Widget is over its size budget.');
  process.exit(1);
}
