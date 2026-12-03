/**
 * Cloud Technologies — Portable SEO, Security Headers & Static Exposure Verification
 * Verifies:
 *  - Official domain cloudtechnologiess.in across sitemap.xml, robots.txt, canonical & OpenGraph metadata
 *  - No sensitive paths (.env, server/, tests/, .git/) are publicly accessible via HTTP
 *  - Helmet security headers are emitted
 *  - All frontend/backend JS files pass syntax check
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const ROOT_DIR = path.join(__dirname, '..');
const results = [];

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

function httpGet(baseUrl, reqPath) {
  return new Promise((resolve, reject) => {
    http.get(new URL(reqPath, baseUrl), (res) => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    }).on('error', reject);
  });
}

async function run() {
  console.log('\n=============================================================');
  console.log('🌐 RUNNING SEO, SYNTAX & STATIC ASSET SECURITY SUITE');
  console.log('=============================================================\n');

  // 1. JS syntax check across server & frontend scripts
  const jsFiles = [
    path.join(ROOT_DIR, 'server', 'server.js'),
    path.join(ROOT_DIR, 'server', 'sync-fallback.js'),
    ...fs.readdirSync(path.join(ROOT_DIR, 'js')).filter(f => f.endsWith('.js')).map(f => path.join(ROOT_DIR, 'js', f))
  ];
  let syntaxErrors = [];
  for (const f of jsFiles) {
    try {
      execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
    } catch (e) {
      syntaxErrors.push(path.relative(ROOT_DIR, f));
    }
  }
  record(`JS syntax valid across ${jsFiles.length} files`, syntaxErrors.length === 0, syntaxErrors.join(', '));

  // 2. sitemap.xml & robots.txt domain verification
  const sitemap = fs.readFileSync(path.join(ROOT_DIR, 'sitemap.xml'), 'utf8');
  const robots = fs.readFileSync(path.join(ROOT_DIR, 'robots.txt'), 'utf8');
  const expectedUrls = [
    'https://cloudtechnologiess.in/',
    'https://cloudtechnologiess.in/services.html',
    'https://cloudtechnologiess.in/gallery.html',
    'https://cloudtechnologiess.in/team.html',
    'https://cloudtechnologiess.in/digital-marketing-enquiry.html'
  ];
  const hasAllSitemapUrls = expectedUrls.every(u => sitemap.includes(`<loc>${u}</loc>`));
  const noTypoInSeoFiles = !sitemap.includes('cloudtechnologies.in') && !robots.includes('cloudtechnologies.in');
  record(
    'sitemap.xml & robots.txt use official cloudtechnologiess.in domain with real page URLs',
    hasAllSitemapUrls && noTypoInSeoFiles && robots.includes('Sitemap: https://cloudtechnologiess.in/sitemap.xml')
  );

  // 3. Canonical & OpenGraph metadata across all 5 public HTML pages
  const publicPages = [
    { file: 'index.html', url: 'https://cloudtechnologiess.in/' },
    { file: 'services.html', url: 'https://cloudtechnologiess.in/services.html' },
    { file: 'gallery.html', url: 'https://cloudtechnologiess.in/gallery.html' },
    { file: 'team.html', url: 'https://cloudtechnologiess.in/team.html' },
    { file: 'digital-marketing-enquiry.html', url: 'https://cloudtechnologiess.in/digital-marketing-enquiry.html' }
  ];
  const seoIssues = [];
  for (const p of publicPages) {
    const html = fs.readFileSync(path.join(ROOT_DIR, p.file), 'utf8');
    if (!html.includes(`<link rel="canonical" href="${p.url}">`)) seoIssues.push(`${p.file}:missing-canonical`);
    if (!html.includes(`property="og:url" content="${p.url}"`)) seoIssues.push(`${p.file}:missing-og-url`);
    if (!html.includes(`property="og:image" content="https://cloudtechnologiess.in/images/cloud-logo.png"`)) seoIssues.push(`${p.file}:missing-og-image`);
    if (html.includes('https://cloudtechnologies.in')) seoIssues.push(`${p.file}:wrong-domain-typo`);
  }
  record('Canonical & OpenGraph metadata valid on all 5 public HTML pages', seoIssues.length === 0, seoIssues.join('; '));

  // 4. Live HTTP check: Helmet headers + sensitive file blocking
  const port = await getFreePort();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudtech-seo-'));
  const srv = spawn(process.execPath, [path.join(ROOT_DIR, 'server', 'server.js')], {
    cwd: path.join(ROOT_DIR, 'server'),
    env: {
      ...process.env,
      SKIP_DOTENV: '1',
      NODE_ENV: 'production',
      PORT: String(port),
      DATA_DIR: path.join(tmp, 'data'),
      UPLOADS_DIR: path.join(tmp, 'uploads'),
      ADMIN_USER: 'seo_check_user',
      ADMIN_PASS: 'SeoCheck!2026'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 40; i++) {
      const ok = await httpGet(baseUrl, '/api/health').then(r => r.status === 200).catch(() => false);
      if (ok) break;
      await new Promise(r => setTimeout(r, 120));
    }

    const homeRes = await httpGet(baseUrl, '/');
    const hasHelmetHeaders = Boolean(homeRes.headers['x-content-type-options'] && homeRes.headers['content-security-policy']);
    record('Helmet security headers & CSP present on HTML response', homeRes.status === 200 && hasHelmetHeaders);

    const blockedPaths = ['/server/.env', '/server/server.js', '/.git/config', '/tests/api_qa_suite.js'];
    const leaked = [];
    for (const bp of blockedPaths) {
      const r = await httpGet(baseUrl, bp);
      if (r.status === 200) leaked.push(bp);
    }
    record('Sensitive internal paths return non-200 over HTTP', leaked.length === 0, leaked.join(', '));
  } finally {
    srv.kill('SIGTERM');
    await new Promise(r => srv.once('exit', r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const passed = results.filter(r => r.ok).length;
  console.log(`\n📊 SEO & STATIC SECURITY SUMMARY: ${passed}/${results.length} PASSED\n`);
  if (passed !== results.length) process.exit(1);
}

run().catch(err => {
  console.error('Fatal verification error:', err);
  process.exit(1);
});
