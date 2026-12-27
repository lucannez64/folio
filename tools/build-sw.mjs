// Brings sw.js up to date after files were changed or added: the list of what is kept for use without a connection, and
// the version, made from the contents of all of them. Run it before every commit that changes the app:
//   node tools/build-sw.mjs          (--check: only say whether it is up to date)
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const old = readFileSync('sw.js', 'utf8');
const was = JSON.parse(old.match(/const FILES = (\[.*?\]);/s)[1]).filter((f) => f === './' || existsSync(f));
// (every module of the app; other kinds of files only as they are listed)
const js = readdirSync('js', { recursive: true }).map((f) => `js/${f.replaceAll('\\', '/')}`).filter((f) => f.endsWith('.js')).sort();
const own = [...js, 'vendor/foliate-js/epubcfi.js'];
const first = was.findIndex((f) => f.startsWith('js/'));
const rest = was.filter((f) => !own.includes(f));
const files = [...rest.slice(0, first), ...own, ...rest.slice(first)];
const hash = createHash('sha256');
for (const f of files) hash.update(f).update(readFileSync(f === './' ? 'index.html' : f));
const now = old
  .replace(/const VERSION = '.*?'/, `const VERSION = '${hash.digest('hex').slice(0, 12)}'`)
  .replace(/const FILES = \[.*?\];/s, () => `const FILES = ${JSON.stringify(files)};`);
if (process.argv.includes('--check')) {
  console.log(now === old ? 'sw.js is up to date' : 'sw.js is out of date: run node tools/build-sw.mjs');
  process.exit(now === old ? 0 : 1);
}
writeFileSync('sw.js', now);
console.log(`sw.js: ${files.length} files`);
