import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const forceReload = args.includes('--force-reload');
const pluginArg = args.find((a) => a.startsWith('--plugin='))?.split('=')[1] || '';
const targetBase = path.join(os.homedir(), '.gemini', 'config', 'plugins');
const plugins = pluginArg ? [pluginArg] : ['review-hub', 'context-meter'];
const DEPLOY_STAMP_NAME = '.deploy-stamp.json';
const SKIP_NAMES = new Set(['node_modules', '.git', DEPLOY_STAMP_NAME]);

async function writeAtomicDeployStamp(dstDir, meta) {
  const stampPath = path.join(dstDir, DEPLOY_STAMP_NAME);
  const tmpPath = `${stampPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  await fs.rename(tmpPath, stampPath);
}

async function sha256File(fp) {
  try {
    const buf = await fs.readFile(fp);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return '';
  }
}

async function listRelFiles(dir) {
  const out = [];
  async function walk(cur) {
    let entries;
    try {
      entries = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP_NAMES.has(e.name)) continue;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) out.push(path.relative(dir, full));
    }
  }
  await walk(dir);
  return out.sort();
}

for (const name of plugins) {
  const srcDir = path.join(rootDir, 'plugins', name);
  const dstDir = path.join(targetBase, name);
  const srcFiles = await listRelFiles(srcDir);
  if (srcFiles.length === 0) {
    throw new Error(`插件源目录为空或不存在：${srcDir}`);
  }
  const dstFiles = await listRelFiles(dstDir);
  const srcSet = new Set(srcFiles);

  const prevLockHash = await sha256File(path.join(dstDir, 'package-lock.json'));
  const nextLockHash = await sha256File(path.join(srcDir, 'package-lock.json'));
  let copied = 0;
  let unchanged = 0;
  let removed = 0;

  for (const rel of srcFiles) {
    const s = path.join(srcDir, rel);
    const d = path.join(dstDir, rel);
    const [sb, db] = await Promise.all([fs.readFile(s), fs.readFile(d).catch(() => null)]);
    if (db && Buffer.compare(sb, db) === 0) {
      unchanged += 1;
      continue;
    }
    copied += 1;
    if (!dryRun) {
      await fs.mkdir(path.dirname(d), { recursive: true });
      await fs.writeFile(d, sb);
    }
  }

  for (const rel of dstFiles) {
    if (!srcSet.has(rel)) {
      removed += 1;
      if (!dryRun) {
        await fs.unlink(path.join(dstDir, rel)).catch(() => {});
      }
    }
  }

  const lockChanged = Boolean(nextLockHash && prevLockHash !== nextLockHash);
  const hasNodeModules = await fs
    .stat(path.join(dstDir, 'node_modules'))
    .then((s) => s.isDirectory())
    .catch(() => false);

  let stamped = false;
  if (!dryRun && (copied > 0 || removed > 0 || forceReload)) {
    const generation = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    await writeAtomicDeployStamp(dstDir, {
      generation,
      deployedAt: new Date().toISOString(),
      plugin: name,
      copied,
      removed,
    });
    stamped = true;
  }

  console.log(
    `DEPLOY ${name}${dryRun ? ' (DRY-RUN)' : ''}: copied=${copied}, unchanged=${unchanged}, removed=${removed}, stamped=${stamped}, target=${dstDir}`,
  );
  if (lockChanged || !hasNodeModules) {
    console.log(`  -> 提醒：请在 ${dstDir} 运行 npm ci --omit=dev 更新运行依赖`);
  }
}

if (!dryRun) {
  console.log('部署完成：已启用轻量入口的插件会在空闲时自动平滑热更新（无需重载插件）；若首次切换到轻量入口或修改了插件清单，重载一次即可永久生效。');
}
