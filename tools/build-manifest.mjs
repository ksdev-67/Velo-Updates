// Writes <app>/<version>/manifest.txt (read by the phone apps) and manifest.json (read by the developer page),
// plus versions.json at the top. Run by the GitHub Action on every push; you can also run it yourself:  node tools/build-manifest.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APPS, resolveAll, nextOf, cmpV, versionsOf } from './lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const overview = { schema: 1, generated: null, apps: {} };
const problems = [];
let changedAnything = false;

function writeIfChanged(file, text) {
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return;
  fs.writeFileSync(file, text);
  changedAnything = true;
}

for (const app of Object.keys(APPS)) {
  const resolved = resolveAll(root, app);
  const list = [];
  const have = new Set(resolved.map((r) => r.ver));
  resolved.forEach((r, i) => {
    const dir = path.join(root, app, r.ver);
    const files = [...r.files.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
    const bytes = files.reduce((s, f) => s + f.size, 0);
    if (!r.files.has('index.html')) problems.push(`${app}/${r.ver}: there is no index.html in this version (the first version must hold ALL the web files)`);
    const base = i ? resolved[i - 1].ver : null;
    const jsonFile = path.join(dir, 'manifest.json');
    const core = { schema: 1, app, name: APPS[app], version: r.ver, base, readme: r.hasReadme, fileCount: files.length, changedCount: r.changed.length, totalBytes: bytes, changed: r.changed,
      files: files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha, from: f.from })) };
    let built = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    try { const old = JSON.parse(fs.readFileSync(jsonFile, 'utf8')); const { built: ob, ...rest } = old; if (JSON.stringify(rest) === JSON.stringify(core)) built = ob; } catch { /* new */ }
    writeIfChanged(jsonFile, JSON.stringify({ ...core, built }, null, 1) + '\n');
    const lines = ['velo-update 1', `app ${app}`, `version ${r.ver}`, `built ${built}`];
    if (r.hasReadme) lines.push(`readme /${app}/${r.ver}/README.md`);
    for (const f of files) lines.push(`file ${f.sha} ${f.size} ${f.path} /${app}/${f.from}/${f.path}`);
    writeIfChanged(path.join(dir, 'manifest.txt'), lines.join('\n') + '\n');
    list.push({ version: r.ver, base, fileCount: files.length, changedCount: r.changed.length, totalBytes: bytes, readme: r.hasReadme, built });
  });
  // can a phone walk from one version to the next? (it asks for a.b.(c+1), then a.(b+1).0)
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1].version, cur = list[i].version;
    if (!nextOf(prev).includes(cur)) { list[i].gap = true; problems.push(`${app}: after ${prev} the next version must be ${nextOf(prev).join(' or ')} - phones cannot reach ${cur}`); }
  }
  overview.apps[app] = { name: APPS[app], versions: list, latest: list.length ? list[list.length - 1].version : null };
}
overview.generated = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const vf = path.join(root, 'versions.json');
try { const old = JSON.parse(fs.readFileSync(vf, 'utf8')); const a = { ...old, generated: 0 }, b = { ...overview, generated: 0 }; if (JSON.stringify(a) === JSON.stringify(b)) overview.generated = old.generated; } catch { /* new */ }
writeIfChanged(vf, JSON.stringify(overview, null, 1) + '\n');
for (const p of problems) console.log('PROBLEM: ' + p);
console.log(changedAnything ? 'manifests updated' : 'manifests already up to date');
if (problems.some((p) => p.includes('no index.html'))) process.exit(1);
