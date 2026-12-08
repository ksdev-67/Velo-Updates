// Shared helpers for the Velo-Updates tools.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const APPS = { velomsg: 'Velo Messenger', velobs: 'Velo Business' };
export const SKIP_TOP = new Set(['manifest.txt', 'manifest.json', 'README.md', 'removed.txt']);
export const SAFE = /^[A-Za-z0-9._\-/]+$/;

export const parseV = (v) => { const m = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/.exec(v); return m ? [+m[1], +m[2], +m[3]] : null; };
export const cmpV = (a, b) => { const x = parseV(a), y = parseV(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
// the versions an app may ask for after "a.b.c"
export const nextOf = (v) => { const [a, b, c] = parseV(v); return [`${a}.${b}.${c + 1}`, `${a}.${b + 1}.0`]; };

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export function versionsOf(root, app) {
  const dir = path.join(root, app);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && parseV(d.name)).map((d) => d.name).sort(cmpV);
}

function walk(dir, base = '') {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;                         // .DS_Store, .gitkeep ...
    const rel = base ? base + '/' + e.name : e.name;
    if (e.isDirectory()) out.push(...walk(path.join(dir, e.name), rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

/** the files that sit in one version folder (not counting manifest / README / removed.txt at its top) */
export function ownFiles(root, app, ver) {
  const dir = path.join(root, app, ver);
  return walk(dir).filter((rel) => !SKIP_TOP.has(rel)).sort();
}

/**
 * Works out, for every version of an app in order, the complete list of files the app should have.
 * A version folder only holds the files that are new or changed; everything else is carried over from the version before.
 * (The first version has to be the complete set of web files.)  removed.txt lists files to drop.
 */
export function resolveAll(root, app) {
  const result = [];
  let prev = new Map();
  for (const ver of versionsOf(root, app)) {
    const files = new Map(prev);
    const dir = path.join(root, app, ver);
    const rm = path.join(dir, 'removed.txt');
    if (fs.existsSync(rm)) for (const ln of fs.readFileSync(rm, 'utf8').split(/\r?\n/)) { const p = ln.trim(); if (p && !p.startsWith('#')) files.delete(p); }
    const changed = ownFiles(root, app, ver);
    for (const rel of changed) {
      if (!SAFE.test(rel) || rel.includes('..') || rel.includes('//') || rel.startsWith('_update/')) throw new Error(`${app}/${ver}: the file name "${rel}" is not allowed (use letters, numbers, . _ - and / only)`);
      const buf = fs.readFileSync(path.join(dir, rel));
      files.set(rel, { path: rel, size: buf.length, sha: sha256(buf), from: ver });
    }
    result.push({ ver, files, changed, hasReadme: fs.existsSync(path.join(dir, 'README.md')) });
    prev = files;
  }
  return result;
}
