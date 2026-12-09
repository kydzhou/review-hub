import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const plugins = ['review-hub', 'context-meter'];

for (const name of plugins) {
  const dir = path.join(rootDir, 'plugins', name);
  const buildScript = path.join(dir, 'scripts', 'build-ui.mjs');
  console.log(`Building UI for ${name}...`);
  execFileSync(process.execPath, [buildScript], { cwd: dir, stdio: 'inherit' });
}
