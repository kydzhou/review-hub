import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rhPkg = JSON.parse(
  (await fs.readFile(path.join(rootDir, 'plugins', 'review-hub', 'package.json'), 'utf8')).replace(/^\uFEFF/, ''),
);
const releaseVersion = String(rhPkg.version || '2.1.0').replace(/\.0$/, '');
const releaseName = `agy-review-hub-installer-v${releaseVersion}`;
const stageDir = path.join(rootDir, 'dist', releaseName);
const zipPath = path.join(rootDir, 'dist', `${releaseName}.zip`);

const SKIP_DIRS = new Set(['node_modules', '.git', '.deploy-stamp.json']);
const FORBIDDEN_PATTERNS = [
  /[A-Za-z]:\\Users\\(?!<|user|you|alice|bob|test)/i,
  /[A-Za-z]:\/Users\/(?!<|user|you|alice|bob|test)/i,
  /\/Users\/(?!<|user|you|alice|bob|test)[A-Za-z0-9._-]+/i,
  /sk-[a-zA-Z0-9]{20,}/,
  /AIza[a-zA-Z0-9_-]{20,}/,
  /ghp_[a-zA-Z0-9]{20,}/,
  /BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY/,
  /"latest"/,
];

// Optional local-only extra blocklist (kept in gitignored `_local/release-forbidden-patterns.txt` or env var)
const localPatternFile = path.join(rootDir, '_local', 'release-forbidden-patterns.txt');
try {
  const extraRaw = await fs.readFile(localPatternFile, 'utf8');
  for (const line of extraRaw.split(/\r?\n/)) {
    const term = line.trim();
    if (!term || term.startsWith('#')) continue;
    FORBIDDEN_PATTERNS.push(new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
  }
} catch {
  // Optional local file not present
}
if (process.env.RELEASE_FORBIDDEN_PATTERNS) {
  for (const term of process.env.RELEASE_FORBIDDEN_PATTERNS.split(',').map((s) => s.trim()).filter(Boolean)) {
    FORBIDDEN_PATTERNS.push(new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
  }
}

// Standard IEEE 802.3 CRC32 table for pure-Node POSIX ZIP writing
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildPosixZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  for (const { name, data } of entries) {
    if (name.includes('\\')) throw new Error(`Refusing non-POSIX ZIP entry name: ${name}`);
    const nameBuf = Buffer.from(name, 'utf8');
    const comp = zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4); // version needed
    localHdr.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHdr.writeUInt16LE(8, 8); // deflate
    localHdr.writeUInt16LE(dosTime, 10);
    localHdr.writeUInt16LE(dosDate, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(comp.length, 18);
    localHdr.writeUInt32LE(data.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);
    localParts.push(localHdr, nameBuf, comp);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE((3 << 8) | 20, 4); // UNIX creator + version 2.0
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(0x0800, 8);
    centralHdr.writeUInt16LE(8, 10);
    centralHdr.writeUInt16LE(dosTime, 12);
    centralHdr.writeUInt16LE(dosDate, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(comp.length, 20);
    centralHdr.writeUInt32LE(data.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHdr.writeUInt32LE(offset, 42);
    centralParts.push(centralHdr, nameBuf);

    offset += localHdr.length + nameBuf.length + comp.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

async function copyFiltered(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  for (const e of await fs.readdir(src, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) await copyFiltered(s, d);
    else if (e.isFile()) await fs.copyFile(s, d);
  }
}

async function collectEntries(baseDir) {
  const out = [];
  async function walk(cur) {
    const list = (await fs.readdir(cur, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of list) {
      if (SKIP_DIRS.has(e.name)) continue;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) {
        const rel = path.relative(baseDir, full).split(path.sep).join('/');
        const data = await fs.readFile(full);
        out.push({ name: rel, data });
      }
    }
  }
  await walk(baseDir);
  return out;
}

// 1. Rebuild clean staged release directory
await fs.rm(stageDir, { recursive: true, force: true });
await fs.mkdir(stageDir, { recursive: true });
await fs.copyFile(path.join(rootDir, 'docs', 'INSTALL-FOR-AGY.md'), path.join(stageDir, 'INSTALL-FOR-AGY.md'));
await copyFiltered(path.join(rootDir, 'plugins', 'review-hub'), path.join(stageDir, 'plugins', 'review-hub'));
await copyFiltered(path.join(rootDir, 'plugins', 'context-meter'), path.join(stageDir, 'plugins', 'context-meter'));

// 2. Collect all staged entries & run Fail-Closed cleanliness/privacy gate
const entries = await collectEntries(stageDir);
const violations = [];
for (const { name, data } of entries) {
  if (name.includes('\\')) violations.push(`${name}: contains backslash`);
  if (name.includes('node_modules')) violations.push(`${name}: contains node_modules`);
  const txt = data.toString('utf8');
  for (const pat of FORBIDDEN_PATTERNS) {
    if (pat.test(txt)) {
      violations.push(`${name}: matched forbidden pattern ${pat}`);
    }
  }
}
const required = [
  'INSTALL-FOR-AGY.md',
  'plugins/review-hub/plugin.json',
  'plugins/review-hub/package-lock.json',
  'plugins/review-hub/ui/app.html',
  'plugins/review-hub/agents/readonly-reviewer.md',
  'plugins/context-meter/plugin.json',
  'plugins/context-meter/package-lock.json',
  'plugins/context-meter/ui/app.html',
];
const entrySet = new Set(entries.map((e) => e.name));
for (const req of required) {
  if (!entrySet.has(req)) violations.push(`MISSING required entry: ${req}`);
}
if (violations.length > 0) {
  console.error('RELEASE_GATE_FAILED:\n' + violations.join('\n'));
  process.exit(1);
}

// 3. Write strictly POSIX '/' ZIP & report SHA-256
const zipBuf = buildPosixZip(entries);
await fs.writeFile(zipPath, zipBuf);
const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');

console.log(`STAGE_DIR: ${stageDir}`);
console.log(`ZIP_PATH: ${zipPath}`);
console.log(`ZIP_ENTRY_COUNT: ${entries.length}`);
console.log(`ZIP_SIZE_BYTES: ${zipBuf.length}`);
console.log(`ZIP_SHA256: ${sha256}`);
console.log('RELEASE_GATE: PASS (0 privacy hits, 0 backslashes, 0 node_modules)');
