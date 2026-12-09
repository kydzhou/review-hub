import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '_local']);

async function collectJsFiles(dir) {
  const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...(await collectJsFiles(full)));
    } else if (e.isFile() && (e.name.endsWith('.mjs') || e.name.endsWith('.js'))) {
      out.push(full);
    }
  }
  return out;
}

const files = (await collectJsFiles(rootDir)).sort();
let failed = 0;
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    failed += 1;
    console.error(`SYNTAX_FAIL: ${path.relative(rootDir, file)}`);
    if (err.stderr) console.error(String(err.stderr));
  }
}

console.log(`CHECK_SYNTAX_TOTAL: ${files.length} FAIL: ${failed}`);
if (failed > 0) process.exit(1);
