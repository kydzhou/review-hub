import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

async function build() {
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, 'ui-src', 'main.js')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    treeShaking: true,
    write: false,
  });

  const jsCode = result.outputFiles[0].text;
  const cssCode = await fs.readFile(path.join(ROOT, 'ui-src', 'styles.css'), 'utf8');

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Context Meter</title>
  <style>${cssCode}</style>
  <!--__CM_BOOT__-->
</head>
<body>
  <div id="root"></div>
  <script type="module">${jsCode.replace(/<\/script>/gi, '<\\/script>')}</script>
</body>
</html>
`;

  const outPath = path.join(ROOT, 'ui', 'app.html');
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, html, 'utf8');
  console.log(`Built ${outPath} (${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} KB)`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
