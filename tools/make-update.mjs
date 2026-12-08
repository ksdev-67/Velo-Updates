// Makes the next update folder from the web files of a build.
//   node tools/make-update.mjs --app velobs --from /path/to/www [--version 4.0.1] [--minor] [--notes "What changed"]
// Only files that are new / changed (compared with the newest version) are copied; deleted files go in removed.txt.
// The first version of an app is the complete set of web files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { APPS, resolveAll, parseV, cmpV, sha256, SAFE } from './lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (n) => { const i = process.argv.indexOf('--' + n); return i < 0 ? null : (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true); };
const app = arg('app'), from = arg('from');
if (!APPS[app] || !from || from === true) { console.error('usage: node tools/make-update.mjs --app velomsg|velobs --from <web folder> [--version x.y.z] [--minor] [--notes "text"]'); process.exit(2); }

function walk(dir, base = '') {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const rel = base ? base + '/' + e.name : e.name;
    if (e.isDirectory()) out.push(...walk(path.join(dir, e.name), rel)); else if (e.isFile()) out.push(rel);
  }
  return out;
}
const src = path.resolve(from);
if (!fs.existsSync(path.join(src, 'index.html'))) { console.error('there is no index.html in ' + src); process.exit(2); }
const files = walk(src);
for (const f of files) if (!SAFE.test(f) || f.includes('..')) { console.error('file name not allowed: ' + f); process.exit(2); }

const all = resolveAll(root, app);
const latest = all.length ? all[all.length - 1] : null;
let version = arg('version');
if (!version || version === true) {
  if (!latest) version = '4.0.0';
  else { const [a, b, c] = parseV(latest.ver); version = arg('minor') ? `${a}.${b + 1}.0` : `${a}.${b}.${c + 1}`; }
}
if (!parseV(version)) { console.error('bad version: ' + version); process.exit(2); }
if (latest && cmpV(version, latest.ver) <= 0) { console.error(`version ${version} must be newer than ${latest.ver}`); process.exit(2); }

const prev = latest ? latest.files : new Map();
const changed = [], removed = [];
for (const rel of files) {
  const buf = fs.readFileSync(path.join(src, rel));
  const old = prev.get(rel);
  if (!old || old.sha !== sha256(buf)) changed.push(rel);
}
for (const rel of prev.keys()) if (!files.includes(rel)) removed.push(rel);
if (latest && !changed.length && !removed.length) { console.log('nothing changed since ' + latest.ver); process.exit(0); }

const dest = path.join(root, app, version);
fs.mkdirSync(dest, { recursive: true });
for (const rel of changed) { const to = path.join(dest, rel); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(src, rel), to); }
if (removed.length) fs.writeFileSync(path.join(dest, 'removed.txt'), removed.join('\n') + '\n');
const notes = arg('notes') && arg('notes') !== true ? String(arg('notes')) : '';
const readme = path.join(dest, 'README.md');
if (!fs.existsSync(readme)) {
  fs.writeFileSync(readme, `# ${APPS[app]} ${version}\n\n${notes || (latest ? 'Update.' : 'First version: the complete set of web files.')}\n\n` +
    `**Changed files (${changed.length}):** ${changed.length ? changed.map((c) => '`' + c + '`').join(', ') : 'none'}\n` + (removed.length ? `\n**Removed files:** ${removed.map((c) => '`' + c + '`').join(', ')}\n` : ''));
}
console.log(`${app} ${version}: ${changed.length} changed file(s), ${removed.length} removed -> ${path.relative(root, dest)}`);
execFileSync(process.execPath, [path.join(root, 'tools', 'build-manifest.mjs')], { stdio: 'inherit' });
