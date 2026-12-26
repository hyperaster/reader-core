import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_ROOT = path.resolve(__dirname, '../public/fonts');
const MARKER_VERSION = 'v1-5fonts-2026';
const MARKER_PATH = path.join(OUT_ROOT, '.ready');

const FONTS = [
  {
    id: 'syht',
    family: 'EF-SYHT',
    url: 'https://registry.npmjs.org/@fontsource/noto-sans-sc/-/noto-sans-sc-6.0.0.tgz',
    cssRel: 'package/400.css',
    mode: 'fontsource',
  },
  {
    id: 'syst',
    family: 'EF-SYST',
    url: 'https://registry.npmjs.org/@chinese-fonts/syst/-/syst-3.0.0.tgz',
    cssRel: 'package/dist/SourceHanSerifCN/result.css',
    mode: 'cn-font-split',
  },
  {
    id: 'lxgw',
    family: 'EF-LXGW',
    url: 'https://registry.npmjs.org/@chinese-fonts/lxgwwenkai/-/lxgwwenkai-3.0.0.tgz',
    cssRel: 'package/dist/LXGWWenKai-Regular/result.css',
    mode: 'cn-font-split',
  },
  {
    id: 'zqfs',
    family: 'EF-ZQFS',
    url: 'https://registry.npmjs.org/@chinese-fonts/zqfs/-/zqfs-3.0.0.tgz',
    cssRel: 'package/dist/ZhuqueFangsong-Regular/result.css',
    mode: 'cn-font-split',
  },
  {
    id: 'hcqy',
    family: 'EF-HCQY',
    url: 'https://registry.npmjs.org/@chinese-fonts/hcqyt/-/hcqyt-2.0.0.tgz',
    cssRel: 'package/dist/ChillRoundFRegular/result.css',
    mode: 'cn-font-split',
  },
];

function isAlreadyReady() {
  if (!fs.existsSync(MARKER_PATH)) return false;
  if (fs.readFileSync(MARKER_PATH, 'utf8').trim() !== MARKER_VERSION) return false;
  return FONTS.every(f => fs.existsSync(path.join(OUT_ROOT, f.id, 'font.css')));
}

async function downloadFile(url, dest) {
  try {
    execFileSync('curl', ['-fsSL', '--retry', '3', '--connect-timeout', '20', '-o', dest, url], {
      stdio: 'inherit',
    });
    return;
  } catch {
    // Fallback to native Node fetch when curl is absent (e.g. minimal alpine image)
  }
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} downloading ${url}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(dest, buf);
}

async function processFont(spec) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `ef-font-${spec.id}-`));
  try {
    const tgz = path.join(tmpDir, `${spec.id}.tgz`);
    console.log(`[fonts] fetching ${spec.id} (${spec.family})...`);
    await downloadFile(spec.url, tgz);
    const extractDir = path.join(tmpDir, 'ext');
    fs.mkdirSync(extractDir, { recursive: true });
    execFileSync('tar', ['-xzf', tgz, '-C', extractDir]);

    const cssPath = path.join(extractDir, spec.cssRel);
    const cssDir = path.dirname(cssPath);
    let css = fs.readFileSync(cssPath, 'utf8');

    const destDir = path.join(OUT_ROOT, spec.id);
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.mkdirSync(destDir, { recursive: true });

    // Rewrite font-family uniformly and keep only referenced .woff2 files
    css = css.replace(/font-family:\s*['"][^'"]+['"]/g, `font-family: '${spec.family}'`);
    css = css.replace(/font-display:\s*[a-z-]+/g, 'font-display: swap');

    const copied = new Set();
    let totalBytes = 0;
    css = css.replace(/url\((['"]?)([^)'"]+\.woff2(?:\?[^)'"]*)?)\1\)/g, (_m, _q, relUrl) => {
      const cleanRel = relUrl.split('?')[0];
      const srcFile = path.resolve(cssDir, cleanRel);
      const base = path.basename(srcFile);
      if (fs.existsSync(srcFile)) {
        if (!copied.has(base)) {
          fs.copyFileSync(srcFile, path.join(destDir, base));
          totalBytes += fs.statSync(srcFile).size;
          copied.add(base);
        }
      }
      return `url('./${base}')`;
    });

    // Drop legacy .woff fallback entries so only compact woff2 chunks are referenced
    css = css.replace(/,\s*url\([^)]*\.woff['"]?\)\s*format\(['"]woff['"]\)/g, '');

    fs.writeFileSync(path.join(destDir, 'font.css'), css, 'utf8');
    console.log(
      `[fonts] prepared ${spec.id}: ${copied.size} woff2 chunks (${(totalBytes / 1024 / 1024).toFixed(2)} MB)`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  if (isAlreadyReady()) {
    console.log('[fonts] self-hosted open-source fonts already prepared, skipping.');
    return;
  }
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  for (const spec of FONTS) {
    await processFont(spec);
  }
  fs.writeFileSync(MARKER_PATH, `${MARKER_VERSION}\n`, 'utf8');
  console.log('[fonts] all 5 self-hosted fonts ready.');
}

main().catch(err => {
  console.error('[fonts] failed:', err);
  process.exit(1);
});
