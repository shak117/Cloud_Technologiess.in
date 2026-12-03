/**
 * Cloud Technologies — Automated Security, Auth, CORS, Rate-Limit, Data-Isolation & Persistence Test Suite
 *
 * Self-contained runner: spawns isolated server instances using temporary DATA_DIR/UPLOADS_DIR
 * so existing customer/portfolio/gallery/enquiry records in the repository are never altered.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT_DIR = path.join(__dirname, '..');
const SERVER_PATH = path.join(ROOT_DIR, 'server', 'server.js');
const TEST_USER = process.env.TEST_ADMIN_USER || `sec_admin_${crypto.randomBytes(3).toString('hex')}`;
const TEST_PASS = process.env.TEST_ADMIN_PASS || `SecPass!_${crypto.randomBytes(6).toString('hex')}`;

const results = [];

function record(name, passed, detail = '') {
  results.push({ name, passed, detail });
  console.log(`${passed ? '✅' : '❌'} [${passed ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function httpRequest(baseUrl, method, urlPath, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, baseUrl);
    const headers = { ...(options.headers || {}) };
    let body = null;

    if (options.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.json);
      headers['Content-Length'] = Buffer.byteLength(body);
    } else if (options.rawBody !== undefined) {
      body = options.rawBody;
      headers['Content-Length'] = Buffer.byteLength(body);
    }

    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: method.toUpperCase(),
      headers
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: data, json });
      });
    });

    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function multipartUpload(baseUrl, urlPath, token, filename = 'probe.png') {
  const boundary = '----CloudSecBoundary' + crypto.randomBytes(6).toString('hex');
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const pre = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`,
    'utf8'
  );
  const post = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const payload = Buffer.concat([pre, pngBytes, post]);

  const headers = {
    'Content-Type': `multipart/form-data; boundary=${boundary}`,
    'Content-Length': payload.length
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  return httpRequest(baseUrl, 'POST', urlPath, { headers, rawBody: payload });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await httpRequest(baseUrl, 'GET', '/api/health');
      if (res.status === 200) return true;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 120));
  }
  throw new Error(`Server at ${baseUrl} did not respond within ${timeoutMs}ms`);
}

function spawnServer(extraEnv = {}) {
  const env = {
    ...process.env,
    SKIP_DOTENV: '1',
    NODE_ENV: 'production',
    ADMIN_USER: TEST_USER,
    ADMIN_PASS: TEST_PASS,
    ...extraEnv
  };
  return spawn(process.execPath, [SERVER_PATH], {
    cwd: path.join(ROOT_DIR, 'server'),
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try { child.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
  });
}

async function run() {
  console.log('\n=============================================================');
  console.log('🔐 RUNNING SECURITY, DATA ISOLATION & PERSISTENCE TEST SUITE');
  console.log('=============================================================\n');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudtech-sec-test-'));
  const dataDir = path.join(tmpRoot, 'data');
  const uploadsDir = path.join(tmpRoot, 'uploads');

  const gitTrackedFiles = [
    path.join(ROOT_DIR, 'js', 'portfolio-data.js'),
    path.join(ROOT_DIR, 'js', 'gallery-data.js'),
    path.join(ROOT_DIR, 'server', 'data', 'portfolio.json'),
    path.join(ROOT_DIR, 'server', 'data', 'gallery.json'),
    path.join(ROOT_DIR, 'server', 'data', 'enquiries.json')
  ];
  const initialHashes = Object.fromEntries(gitTrackedFiles.map(f => [f, sha256File(f)]));
  const rootUploadsBefore = fs.existsSync(path.join(ROOT_DIR, 'uploads'))
    ? fs.readdirSync(path.join(ROOT_DIR, 'uploads')).sort()
    : [];

  let mainChild = null;
  let expiryChild = null;
  let restartChild = null;

  try {
    // 1. Missing environment configuration prevents unsafe startup
    const missingEnvExit = await new Promise((resolve) => {
      const child = spawn(process.execPath, [SERVER_PATH], {
        cwd: path.join(ROOT_DIR, 'server'),
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          SKIP_DOTENV: '1',
          NODE_ENV: 'production',
          PORT: '0',
          DATA_DIR: dataDir,
          UPLOADS_DIR: uploadsDir
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stderr = '';
      child.stderr.on('data', d => { stderr += d.toString(); });
      child.once('exit', code => resolve({ code, stderr }));
      setTimeout(() => { try { child.kill(); } catch (_) {} }, 5000);
    });
    record(
      'Missing env configuration prevents unsafe startup',
      missingEnvExit.code !== 0 && /Refusing unsafe startup/i.test(missingEnvExit.stderr),
      `exitCode=${missingEnvExit.code}`
    );

    // Boot primary test instance
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    mainChild = spawnServer({
      PORT: String(port),
      DATA_DIR: dataDir,
      UPLOADS_DIR: uploadsDir,
      LOGIN_RATE_MAX: '5',
      ENQUIRY_RATE_MAX: '5'
    });
    await waitForHealth(baseUrl);

    // 2. Old bypass token is rejected
    const bypassVerify = await httpRequest(baseUrl, 'GET', '/api/admin/verify', {
      headers: { Authorization: 'Bearer authenticated_session_token' }
    });
    const bypassUpload = await multipartUpload(baseUrl, '/api/admin/upload', 'authenticated_session_token');
    record(
      'Old authenticated_session_token bypass is rejected',
      (bypassVerify.status === 401 || bypassVerify.status === 403) &&
      (bypassUpload.status === 401 || bypassUpload.status === 403),
      `verify=${bypassVerify.status}, upload=${bypassUpload.status}`
    );

    // 3. Invalid credentials are rejected
    const badLogin = await httpRequest(baseUrl, 'POST', '/api/admin/login', {
      json: { username: TEST_USER, password: 'WrongPassword!123' }
    });
    record('Invalid credentials rejected with 401', badLogin.status === 401 && badLogin.json?.success === false);

    // Valid login for subsequent authenticated tests
    const goodLogin = await httpRequest(baseUrl, 'POST', '/api/admin/login', {
      json: { username: TEST_USER, password: TEST_PASS }
    });
    const sessionToken = goodLogin.json?.token || '';
    record('Valid login issues CSPRNG session token', goodLogin.status === 200 && sessionToken.length >= 64);

    // 4. Logout invalidates the session server-side
    const logoutVerifyBefore = await httpRequest(baseUrl, 'GET', '/api/admin/verify', {
      headers: { Authorization: `Bearer ${sessionToken}` }
    });
    const logoutRes = await httpRequest(baseUrl, 'POST', '/api/admin/logout', {
      headers: { Authorization: `Bearer ${sessionToken}` }
    });
    const logoutVerifyAfter = await httpRequest(baseUrl, 'GET', '/api/admin/verify', {
      headers: { Authorization: `Bearer ${sessionToken}` }
    });
    record(
      'Logout invalidates session server-side',
      logoutVerifyBefore.status === 200 && logoutRes.status === 200 && logoutVerifyAfter.status === 401,
      `before=${logoutVerifyBefore.status}, after=${logoutVerifyAfter.status}`
    );

    // Fresh login for CRUD & persistence tests
    const login2 = await httpRequest(baseUrl, 'POST', '/api/admin/login', {
      json: { username: TEST_USER, password: TEST_PASS }
    });
    const activeToken = login2.json?.token || '';

    // 5. Unauthorized uploads rejected
    const unauthUploadNoHdr = await multipartUpload(baseUrl, '/api/admin/upload', null);
    const unauthUploadBadHdr = await multipartUpload(baseUrl, '/api/admin/upload', 'forged_token');
    record(
      'Unauthorized uploads rejected (missing=401, forged=403)',
      unauthUploadNoHdr.status === 401 && unauthUploadBadHdr.status === 403,
      `missing=${unauthUploadNoHdr.status}, forged=${unauthUploadBadHdr.status}`
    );

    // 6. Unauthorized CMS modifications rejected
    const unauthPost = await httpRequest(baseUrl, 'POST', '/api/admin/portfolio', { json: { client_name: 'Hacker' } });
    const unauthPut = await httpRequest(baseUrl, 'PUT', '/api/admin/portfolio/client-sk-relax', { json: { client_name: 'Pwned' } });
    const unauthGalleryDel = await httpRequest(baseUrl, 'DELETE', '/api/admin/gallery/gallery-sk-relax');
    record(
      'Unauthorized CMS modifications rejected',
      unauthPost.status === 401 && unauthPut.status === 401 && unauthGalleryDel.status === 401,
      `post=${unauthPost.status}, put=${unauthPut.status}, del=${unauthGalleryDel.status}`
    );

    // 7. Unapproved CORS origins rejected; official domain allowed
    const evilCors = await httpRequest(baseUrl, 'GET', '/api/portfolio', {
      headers: { Origin: 'https://evil-attacker.example' }
    });
    const goodCors = await httpRequest(baseUrl, 'GET', '/api/portfolio', {
      headers: { Origin: 'https://cloudtechnologiess.in' }
    });
    record(
      'Unapproved CORS origin rejected; official cloudtechnologiess.in allowed',
      evilCors.status === 403 && !evilCors.headers['access-control-allow-origin'] &&
      goodCors.status === 200 && goodCors.headers['access-control-allow-origin'] === 'https://cloudtechnologiess.in',
      `evil=${evilCors.status}, good=${goodCors.status}`
    );

    // 8. Enquiries persisted and returned via admin endpoint
    const enqPayload = {
      name: 'Security QA Lead',
      phone: '9876543210',
      service: 'Meta Ads & Funnel',
      message: 'Automated lead persistence verification',
      source: 'security-test'
    };
    const enqRes = await httpRequest(baseUrl, 'POST', '/api/enquiries', { json: enqPayload });
    const adminEnqRes = await httpRequest(baseUrl, 'GET', '/api/admin/enquiries', {
      headers: { Authorization: `Bearer ${activeToken}` }
    });
    const savedLead = (adminEnqRes.json?.data || []).find(e => e.id === enqRes.json?.data?.id);
    record(
      'Enquiries persisted and retrieved via /api/admin/enquiries',
      enqRes.status === 201 && Boolean(enqRes.json?.whatsappUrl) && Boolean(savedLead),
      `id=${enqRes.json?.data?.id}`
    );

    // 9. Rate limiting protects enquiries & login endpoints
    let enq429 = false;
    for (let i = 0; i < 6; i++) {
      const r = await httpRequest(baseUrl, 'POST', '/api/enquiries', {
        json: { name: `Spam ${i}`, phone: '9876543210', service: 'Test' }
      });
      if (r.status === 429) { enq429 = true; break; }
    }
    let login429 = false;
    for (let i = 0; i < 6; i++) {
      const r = await httpRequest(baseUrl, 'POST', '/api/admin/login', {
        json: { username: TEST_USER, password: 'bad' }
      });
      if (r.status === 429) { login429 = true; break; }
    }
    record(
      'Rate limiting triggers 429 on /api/enquiries and /api/admin/login',
      enq429 && login429,
      `enquiries429=${enq429}, login429=${login429}`
    );

    // 10. Upload + Create CMS record, then verify zero Git-tracked file mutation AND survival across server restart
    const uploadOk = await multipartUpload(baseUrl, '/api/admin/upload', activeToken, 'persist_check.png');
    const createdPortfolio = await httpRequest(baseUrl, 'POST', '/api/admin/portfolio', {
      headers: { Authorization: `Bearer ${activeToken}` },
      json: {
        client_name: 'Persistence Verification Co',
        industry: 'Technology',
        logo_url: uploadOk.json?.url || 'images/cloud-logo.png',
        cover_image_url: 'images/sk-relax-showcase.png',
        publish_status: 'published'
      }
    });
    const createdId = createdPortfolio.json?.data?.id;

    // Verify Git-tracked files were NOT modified & root uploads/ not touched
    const mutatedTracked = gitTrackedFiles.filter(f => sha256File(f) !== initialHashes[f]);
    const rootUploadsAfter = fs.existsSync(path.join(ROOT_DIR, 'uploads'))
      ? fs.readdirSync(path.join(ROOT_DIR, 'uploads')).sort()
      : [];
    const uploadedInPersistentDir = uploadOk.json?.filename
      ? fs.existsSync(path.join(uploadsDir, uploadOk.json.filename))
      : false;
    const backupCreated = fs.existsSync(path.join(dataDir, 'backups')) &&
      fs.readdirSync(path.join(dataDir, 'backups')).some(f => f.startsWith('portfolio.json.backup_'));

    record(
      'No mutable data written to Git-tracked JS/JSON files; uploads & backups stay in persistent storage',
      mutatedTracked.length === 0 &&
      JSON.stringify(rootUploadsBefore) === JSON.stringify(rootUploadsAfter) &&
      uploadedInPersistentDir &&
      backupCreated,
      `mutated=${mutatedTracked.length}, uploadInStorage=${uploadedInPersistentDir}, backupCreated=${backupCreated}`
    );

    // Stop server & start fresh instance against same DATA_DIR/UPLOADS_DIR
    await stopServer(mainChild);
    mainChild = null;

    const restartPort = await getFreePort();
    const restartUrl = `http://127.0.0.1:${restartPort}`;
    restartChild = spawnServer({ PORT: String(restartPort), DATA_DIR: dataDir, UPLOADS_DIR: uploadsDir });
    await waitForHealth(restartUrl);

    const afterRestartPortfolio = await httpRequest(restartUrl, 'GET', '/api/portfolio');
    const survived = (afterRestartPortfolio.json?.data || []).some(c => c.id === createdId);
    record('CMS updates survive server restart', survived, `createdId=${createdId}`);
    await stopServer(restartChild);
    restartChild = null;

    // 11. Expired sessions are rejected
    const expPort = await getFreePort();
    const expUrl = `http://127.0.0.1:${expPort}`;
    expiryChild = spawnServer({
      PORT: String(expPort),
      DATA_DIR: dataDir,
      UPLOADS_DIR: uploadsDir,
      SESSION_TTL_MS: '150'
    });
    await waitForHealth(expUrl);

    const expLogin = await httpRequest(expUrl, 'POST', '/api/admin/login', {
      json: { username: TEST_USER, password: TEST_PASS }
    });
    const expToken = expLogin.json?.token || '';
    const beforeExp = await httpRequest(expUrl, 'GET', '/api/admin/verify', {
      headers: { Authorization: `Bearer ${expToken}` }
    });
    await new Promise(r => setTimeout(r, 280));
    const afterExp = await httpRequest(expUrl, 'GET', '/api/admin/verify', {
      headers: { Authorization: `Bearer ${expToken}` }
    });
    record(
      'Expired sessions rejected with 401',
      beforeExp.status === 200 && afterExp.status === 401,
      `before=${beforeExp.status}, after=${afterExp.status}`
    );
    await stopServer(expiryChild);
    expiryChild = null;
  } finally {
    await Promise.all([stopServer(mainChild), stopServer(restartChild), stopServer(expiryChild)]);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const passedCount = results.filter(r => r.passed).length;
  const totalCount = results.length;
  console.log('\n=============================================================');
  console.log(`🔐 SECURITY TEST SUMMARY: ${passedCount}/${totalCount} PASSED`);
  console.log('=============================================================\n');

  if (passedCount !== totalCount) process.exit(1);
}

run().catch((err) => {
  console.error('Fatal security test error:', err);
  process.exit(1);
});
