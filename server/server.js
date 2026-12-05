// Cloud Technologies — Production Backend & CMS API
// Hardened REST API with persistent storage, cryptographic sessions, and concurrency locking.

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

if (process.env.SKIP_DOTENV !== '1') {
  require('dotenv').config({ path: process.env.ENV_FILE || path.join(__dirname, '.env') });
}

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const app = express();
const PORT = Number(process.env.PORT) || 5000;
const HOST = process.env.HOST || '127.0.0.1';
const NODE_ENV = process.env.NODE_ENV || 'development';
app.set('trust proxy', process.env.TRUST_PROXY !== undefined ? Number(process.env.TRUST_PROXY) : 1);

// =========================================================
// ENVIRONMENT CONFIGURATION & FAIL-FAST VALIDATION
// No hardcoded credentials or bypass secrets anywhere in code.
// =========================================================
const ADMIN_USER = (process.env.ADMIN_USER || '').trim();
const ADMIN_PASS = process.env.ADMIN_PASS || '';
const ADMIN_PASS_HASH = (process.env.ADMIN_PASS_HASH || '').trim(); // optional sha256 hex digest

if (!ADMIN_USER || (!ADMIN_PASS && !ADMIN_PASS_HASH)) {
  console.error('[FATAL] Missing required admin credentials (ADMIN_USER and ADMIN_PASS or ADMIN_PASS_HASH). Refusing unsafe startup.');
  process.exit(1);
}

// =========================================================
// PERSISTENT STORAGE ARCHITECTURE (Outside release/Git tree)
// Baseline seed data in server/data and server/uploads is copied
// only if missing in persistent target directories.
// =========================================================
const ROOT_DIR = path.join(__dirname, '..');
const SEED_DATA_DIR = path.join(__dirname, 'data');
const SEED_UPLOADS_DIR = path.join(__dirname, 'uploads');

const STORAGE_ROOT = process.env.STORAGE_DIR
  ? path.resolve(process.env.STORAGE_DIR)
  : path.join(ROOT_DIR, '.persistent-storage');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(STORAGE_ROOT, 'data');
const UPLOADS_DIR = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : path.join(STORAGE_ROOT, 'uploads');
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');

const PORTFOLIO_FILE = path.join(DATA_DIR, 'portfolio.json');
const GALLERY_FILE = path.join(DATA_DIR, 'gallery.json');
const ENQUIRIES_FILE = path.join(DATA_DIR, 'enquiries.json');

/** Seed persistent storage from baseline files on first run without overwriting existing customer records. */
function bootstrapPersistentStorage() {
  [DATA_DIR, BACKUPS_DIR, UPLOADS_DIR].forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  });

  ['portfolio.json', 'gallery.json', 'enquiries.json'].forEach(file => {
    const dest = path.join(DATA_DIR, file);
    if (!fs.existsSync(dest)) {
      const seed = path.join(SEED_DATA_DIR, file);
      if (fs.existsSync(seed)) {
        fs.copyFileSync(seed, dest);
      } else {
        fs.writeFileSync(dest, JSON.stringify([], null, 2), 'utf8');
      }
    }
  });

  if (fs.existsSync(SEED_UPLOADS_DIR)) {
    for (const file of fs.readdirSync(SEED_UPLOADS_DIR)) {
      const src = path.join(SEED_UPLOADS_DIR, file);
      const dest = path.join(UPLOADS_DIR, file);
      if (fs.statSync(src).isFile() && !fs.existsSync(dest)) {
        fs.copyFileSync(src, dest);
      }
    }
  }
}

bootstrapPersistentStorage();

// =========================================================
// IN-PROCESS MUTEX FOR CONCURRENT DATA MODIFICATIONS
// =========================================================
let writeQueue = Promise.resolve();

/** Serialize read-modify-write mutations to prevent concurrent race conditions. */
function withDataLock(fn) {
  const run = writeQueue.then(() => fn());
  writeQueue = run.catch(() => {});
  return run;
}

// =========================================================
// CRYPTOGRAPHIC AUTH & SERVER-SIDE SESSION STORE
// =========================================================
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS) || (8 * 60 * 60 * 1000);
const sessions = new Map();
const revokedTokens = new Set();

const cleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [token, session] of sessions.entries()) {
    if (now > session.expiresAt) sessions.delete(token);
  }
  if (revokedTokens.size > 5000) revokedTokens.clear();
}, 5 * 60 * 1000);
cleanupInterval.unref();

/** Constant-time SHA-256 comparison to prevent timing & length side-channels. */
function safeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/** Verify incoming admin credentials against env configuration. */
function verifyAdminCredentials(username, password) {
  if (typeof username !== 'string' || typeof password !== 'string') return false;
  if (!safeCompare(username, ADMIN_USER)) return false;
  if (ADMIN_PASS_HASH) {
    const candidateHash = crypto.createHash('sha256').update(password, 'utf8').digest('hex');
    return safeCompare(candidateHash, ADMIN_PASS_HASH.toLowerCase());
  }
  return safeCompare(password, ADMIN_PASS);
}

/** Issue a 256-bit random session token with expiry. */
function createSession(username) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  sessions.set(token, { username, createdAt: now, expiresAt: now + SESSION_TTL_MS });
  return token;
}

/** Validate token against active sessions. Returns { valid, reason, username, expiresAt }. */
function validateSession(token) {
  if (!token) return { valid: false, reason: 'missing' };
  if (revokedTokens.has(token)) return { valid: false, reason: 'revoked' };
  const session = sessions.get(token);
  if (!session) return { valid: false, reason: 'invalid' };
  if (Date.now() > session.expiresAt) {
    sessions.delete(token);
    return { valid: false, reason: 'expired' };
  }
  return { valid: true, username: session.username, expiresAt: session.expiresAt };
}

/** Revoke an active session server-side. */
function destroySession(token) {
  if (!token) return false;
  const existed = sessions.delete(token);
  if (existed) revokedTokens.add(token);
  return existed;
}

/** Authentication middleware enforcing active session tokens (no hardcoded bypasses). */
function requireAdmin(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.trim()) {
    return res.status(401).json({ success: false, error: 'Unauthorized: Missing Authorization header' });
  }

  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    return res.status(401).json({ success: false, error: 'Unauthorized: Empty bearer token' });
  }

  const result = validateSession(token);
  if (!result.valid) {
    if (result.reason === 'expired' || result.reason === 'revoked') {
      return res.status(401).json({ success: false, error: `Unauthorized: Session ${result.reason}` });
    }
    return res.status(403).json({ success: false, error: 'Forbidden: Invalid admin token' });
  }

  req.adminUser = result.username;
  req.adminToken = token;
  req.sessionExpiresAt = result.expiresAt;
  return next();
}

// =========================================================
// MULTER UPLOAD CONFIGURATION
// =========================================================
const ALLOWED_UPLOAD_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/svg+xml']);
const ALLOWED_UPLOAD_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.svg']);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const cleanBase = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60) || 'asset';
    const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    cb(null, `${cleanBase}-${uniqueSuffix}${ext}`);
  }
});

const fileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (ALLOWED_UPLOAD_MIMES.has(file.mimetype) && ALLOWED_UPLOAD_EXTS.has(ext)) {
    return cb(null, true);
  }
  return cb(new Error('Invalid file type. Only PNG, JPG, JPEG, SVG and WebP images are allowed.'));
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 10 * 1024 * 1024 }
});

// =========================================================
// SECURITY HEADERS, CORS & RATE LIMITING
// =========================================================
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:', 'https:', 'http:'],
      connectSrc: [
        "'self'",
        'https://cloudtechnologiess.in',
        'https://www.cloudtechnologiess.in',
        ...(NODE_ENV !== 'production' ? ['http://localhost:*', 'http://127.0.0.1:*'] : [])
      ],
      upgradeInsecureRequests: null
    }
  },
  crossOriginResourcePolicy: { policy: 'cross-origin' }
}));

const defaultOrigins = [
  'https://cloudtechnologiess.in',
  'https://www.cloudtechnologiess.in'
];

const envOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);

const allowedOrigins = new Set([...defaultOrigins, ...envOrigins]);
const LOCALHOST_ORIGIN_REGEX = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

function isOriginAllowed(origin, reqHost) {
  if (!origin) return true;
  if (allowedOrigins.has(origin)) return true;
  if (NODE_ENV !== 'production' && LOCALHOST_ORIGIN_REGEX.test(origin)) return true;
  if (reqHost) {
    try {
      if (new URL(origin).host === reqHost) return true;
    } catch (_) {
      return false;
    }
  }
  return false;
}

// Enforce strict CORS origin validation before route execution
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && !isOriginAllowed(origin, req.get('host'))) {
    return res.status(403).json({ success: false, error: 'Forbidden: Origin not allowed by CORS policy' });
  }
  return next();
});

app.use((req, res, next) => cors({
  origin: (origin, callback) => {
    if (isOriginAllowed(origin, req.get('host'))) return callback(null, true);
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
})(req, res, next));

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

const loginLimiter = rateLimit({
  windowMs: Number(process.env.LOGIN_RATE_WINDOW_MS) || (15 * 60 * 1000),
  max: Number(process.env.LOGIN_RATE_MAX) || 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many login attempts. Please try again later.' }
});

const enquiryLimiter = rateLimit({
  windowMs: Number(process.env.ENQUIRY_RATE_WINDOW_MS) || (15 * 60 * 1000),
  max: Number(process.env.ENQUIRY_RATE_MAX) || 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many enquiry submissions. Please try again later.' }
});

// =========================================================
// SAFE PUBLIC ASSET SERVING (Never expose server/, tests/, .env, .git/)
// =========================================================
const PUBLIC_ROOT_FILES = new Set([
  'index.html',
  'services.html',
  'team.html',
  'gallery.html',
  'digital-marketing-enquiry.html',
  'admin.html',
  'robots.txt',
  'sitemap.xml'
]);

app.get('/', (req, res) => res.sendFile(path.join(ROOT_DIR, 'index.html')));
app.get('/gallery', (req, res) => res.sendFile(path.join(ROOT_DIR, 'gallery.html')));
app.get('/:filename', (req, res, next) => {
  if (PUBLIC_ROOT_FILES.has(req.params.filename)) {
    return res.sendFile(path.join(ROOT_DIR, req.params.filename));
  }
  return next();
});

app.use('/uploads', express.static(UPLOADS_DIR, { dotfiles: 'deny' }));
app.use('/css', express.static(path.join(ROOT_DIR, 'css'), { dotfiles: 'deny' }));
app.use('/js', express.static(path.join(ROOT_DIR, 'js'), { dotfiles: 'deny' }));
app.use('/images', express.static(path.join(ROOT_DIR, 'images'), { dotfiles: 'deny' }));

// =========================================================
// ATOMIC JSON PERSISTENCE & AUTOMATIC BACKUP ROTATION
// =========================================================

/** Read JSON array from persistent storage safely. */
function readJsonArray(filePath, label) {
  try {
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, JSON.stringify([], null, 2), 'utf8');
      return [];
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error(`[${label}] Error reading JSON file:`, err);
    return [];
  }
}

/** Create a rotated timestamped backup before overwriting a data file. */
function backupDataFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  try {
    if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });
    const baseName = path.basename(filePath);
    const stamp = `${Date.now()}-${process.pid}`;
    fs.copyFileSync(filePath, path.join(BACKUPS_DIR, `${baseName}.backup_${stamp}`));

    // Keep at most 25 backups per dataset
    const existing = fs.readdirSync(BACKUPS_DIR)
      .filter(f => f.startsWith(`${baseName}.backup_`))
      .sort();
    while (existing.length > 25) {
      const oldest = existing.shift();
      fs.unlinkSync(path.join(BACKUPS_DIR, oldest));
    }
  } catch (err) {
    console.warn(`[Backup] Warning creating backup for ${filePath}:`, err.message);
  }
}

/** Atomically write JSON data via temp-file + rename after creating a backup. */
function writeJsonAtomic(filePath, data, label) {
  try {
    backupDataFile(filePath);
    const tempFile = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tempFile, filePath);
    return true;
  } catch (err) {
    console.error(`[${label}] Error writing JSON file:`, err);
    return false;
  }
}

const readPortfolioData = () => readJsonArray(PORTFOLIO_FILE, 'Portfolio');
const writePortfolioData = (data) => writeJsonAtomic(PORTFOLIO_FILE, data, 'Portfolio');
const readGalleryData = () => readJsonArray(GALLERY_FILE, 'Gallery');
const writeGalleryData = (data) => writeJsonAtomic(GALLERY_FILE, data, 'Gallery');
const readEnquiriesData = () => readJsonArray(ENQUIRIES_FILE, 'Enquiries');
const writeEnquiriesData = (data) => writeJsonAtomic(ENQUIRIES_FILE, data, 'Enquiries');

// =========================================================
// STATIC FALLBACK SYNC (Manual CLI only — never called at runtime)
// =========================================================

/** Export current live JSON datasets to static JS fallback files. Invoked only via server/sync-fallback.js. */
function syncStaticFallbackFiles() {
  const portfolio = readPortfolioData();
  const gallery = readGalleryData();
  const jsDir = path.join(ROOT_DIR, 'js');
  if (!fs.existsSync(jsDir)) fs.mkdirSync(jsDir, { recursive: true });

  fs.writeFileSync(
    path.join(jsDir, 'portfolio-data.js'),
    `// Cloud Technologies - Bundled Portfolio Fallback Dataset\n// Static snapshot — run 'npm run sync-fallback' in server/ to update\n\nwindow.INITIAL_PORTFOLIO_CLIENTS = ${JSON.stringify(portfolio, null, 2)};\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(jsDir, 'gallery-data.js'),
    `// Cloud Technologies - Bundled Gallery Fallback Dataset\n// Static snapshot — run 'npm run sync-fallback' in server/ to update\n\nwindow.INITIAL_GALLERY_ITEMS = ${JSON.stringify(gallery, null, 2)};\n`,
    'utf8'
  );
}

// =========================================================
// INPUT VALIDATION HELPERS
// =========================================================
const VALID_PUBLISH_STATUSES = new Set(['published', 'draft']);
const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,120}$/;

function isValidId(id) {
  return typeof id === 'string' && SAFE_ID_REGEX.test(id);
}

/** Allow relative safe paths (/uploads/..., images/...) or http(s) URLs; reject javascript:/data: XSS. */
function isSafeUrl(val) {
  if (!val) return true;
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (/^(javascript|vbscript|data):/i.test(trimmed)) return false;
  return /^(https?:\/\/|\/uploads\/|uploads\/|images\/)/i.test(trimmed);
}

function validateTextField(val, maxLen) {
  if (val === undefined) return { ok: true, value: undefined };
  if (typeof val !== 'string') return { ok: false, error: 'Invalid string value' };
  const trimmed = val.trim();
  if (trimmed.length > maxLen) return { ok: false, error: `Field exceeds maximum length (${maxLen})` };
  return { ok: true, value: trimmed };
}

function validateUrlField(val, fieldName) {
  if (val === undefined) return { ok: true, value: undefined };
  if (typeof val !== 'string') return { ok: false, error: `${fieldName} must be a string` };
  const trimmed = val.trim();
  if (trimmed.length > 500 || !isSafeUrl(trimmed)) {
    return { ok: false, error: `${fieldName} must be a valid http(s) URL or asset path` };
  }
  return { ok: true, value: trimmed };
}

// =========================================================
// BI-DIRECTIONAL JSON SYNC (In-storage only; no Git writes)
// =========================================================
function findMatchingPortfolioClient(galleryItem, portfolioList) {
  if (!galleryItem) return null;
  if (galleryItem.client_id) {
    const direct = portfolioList.find(c => c.id === galleryItem.client_id || c.id.startsWith(galleryItem.client_id));
    if (direct) return direct;
  }
  const gName = (galleryItem.client_name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (gName) {
    const byName = portfolioList.find(c => {
      const cName = (c.client_name || c.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      return cName === gName || cName.includes(gName) || gName.includes(cName);
    });
    if (byName) return byName;
  }
  const gSlug = (galleryItem.id || '').replace(/^gallery-/, '');
  if (gSlug) {
    const bySlug = portfolioList.find(c => c.id.includes(gSlug) || gSlug.includes(c.id.replace(/^client-/, '')));
    if (bySlug) return bySlug;
  }
  return null;
}

function findMatchingGalleryItem(portfolioClient, galleryList) {
  if (!portfolioClient) return null;
  const pId = portfolioClient.id || '';
  const direct = galleryList.find(g => g.client_id === pId || (g.client_id && pId.startsWith(g.client_id)));
  if (direct) return direct;

  const pName = (portfolioClient.client_name || portfolioClient.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (pName) {
    const byName = galleryList.find(g => {
      const gName = (g.client_name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      return gName === pName || gName.includes(pName) || pName.includes(gName);
    });
    if (byName) return byName;
  }
  const pSlug = pId.replace(/^client-/, '').split('-')[0];
  if (pSlug) {
    const bySlug = galleryList.find(g => g.id.includes(pSlug));
    if (bySlug) return bySlug;
  }
  return null;
}

function syncGalleryToPortfolio(galleryItem) {
  if (!galleryItem) return;
  if (galleryItem.client_id === 'client-cloudtech' || galleryItem.id === 'gallery-billing-software') return;

  const portfolio = readPortfolioData();
  const match = findMatchingPortfolioClient(galleryItem, portfolio);

  if (match) {
    if (galleryItem.image_url) {
      match.cover_image_url = galleryItem.image_url;
      if (!Array.isArray(match.project_images)) match.project_images = [];
      if (!match.project_images.includes(galleryItem.image_url)) match.project_images.unshift(galleryItem.image_url);
    }
    if (galleryItem.short_description) match.project_description = galleryItem.short_description;
    if (galleryItem.project_url) match.website_url = galleryItem.project_url;
    if (galleryItem.publish_status) match.publish_status = galleryItem.publish_status;
    if (galleryItem.is_featured !== undefined) match.is_featured = galleryItem.is_featured;
    if (galleryItem.client_logo) match.logo_url = galleryItem.client_logo;
    match.updated_at = new Date().toISOString();
    writePortfolioData(portfolio);
  } else if (galleryItem.client_name && galleryItem.client_name !== 'Cloud Technologies' && galleryItem.client_name !== 'Cloud Technologiess') {
    const slug = (galleryItem.client_name || 'client').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    const newClient = {
      id: galleryItem.client_id || `client-${slug}-${Date.now()}`,
      client_name: galleryItem.client_name,
      logo_url: galleryItem.client_logo || 'images/cloud-logo.png',
      cover_image_url: galleryItem.image_url || '',
      industry: galleryItem.category || 'Digital Solutions',
      services: [galleryItem.category || 'Website Development'],
      project_description: galleryItem.short_description || galleryItem.project_title || '',
      website_url: galleryItem.project_url || '',
      instagram_url: '',
      project_images: galleryItem.image_url ? [galleryItem.image_url] : [],
      is_featured: Boolean(galleryItem.is_featured),
      display_order: Number(galleryItem.display_order) || (portfolio.length + 1),
      publish_status: galleryItem.publish_status || 'published',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    portfolio.push(newClient);
    writePortfolioData(portfolio);
  }
}

function syncPortfolioToGallery(portfolioClient) {
  if (!portfolioClient) return;
  const gallery = readGalleryData();
  const match = findMatchingGalleryItem(portfolioClient, gallery);

  if (match) {
    if (portfolioClient.cover_image_url) match.image_url = portfolioClient.cover_image_url;
    if (portfolioClient.project_description) match.short_description = portfolioClient.project_description;
    if (portfolioClient.website_url) match.project_url = portfolioClient.website_url;
    if (portfolioClient.publish_status) match.publish_status = portfolioClient.publish_status;
    if (portfolioClient.is_featured !== undefined) match.is_featured = portfolioClient.is_featured;
    if (portfolioClient.logo_url) match.client_logo = portfolioClient.logo_url;
    match.updated_at = new Date().toISOString();
    writeGalleryData(gallery);
  }
}

// =========================================================
// API ENDPOINTS
// =========================================================

// 1. Health check (does not leak filesystem paths)
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'Cloud Technologiess Portfolio & CMS API',
    version: '2.0.0',
    timestamp: new Date().toISOString(),
    uptime: Math.floor(process.uptime()),
    activeSessions: sessions.size,
    storage: {
      portfolio: fs.existsSync(PORTFOLIO_FILE),
      gallery: fs.existsSync(GALLERY_FILE),
      enquiries: fs.existsSync(ENQUIRIES_FILE),
      uploadsDir: fs.existsSync(UPLOADS_DIR)
    }
  });
});

// 2. Admin Authentication Login
app.post('/api/admin/login', loginLimiter, (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ success: false, error: 'Username and password are required' });
  }
  if (verifyAdminCredentials(username, password)) {
    const token = createSession(username);
    return res.json({
      success: true,
      token,
      expiresInMs: SESSION_TTL_MS,
      user: {
        username: ADMIN_USER,
        name: 'Shashank Pawar',
        role: 'Founder & Principal Solutions Architect'
      }
    });
  }
  return res.status(401).json({ success: false, error: 'Invalid username or password' });
});

// 3. Admin Token Validation / Session Verification
app.get('/api/admin/verify', requireAdmin, (req, res) => {
  const remainingMs = Math.max(0, (req.sessionExpiresAt || 0) - Date.now());
  return res.json({
    success: true,
    valid: true,
    expiresInMs: remainingMs,
    user: {
      username: req.adminUser,
      name: 'Shashank Pawar',
      role: 'Founder & Principal Solutions Architect'
    }
  });
});

// 4. Admin Logout — invalidates Bearer session server-side
app.post('/api/admin/logout', (req, res) => {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  const invalidated = token ? destroySession(token) : false;
  res.json({ success: true, invalidated, message: 'Logged out successfully' });
});

// 5. Public Portfolio: GET /api/portfolio
app.get('/api/portfolio', (req, res) => {
  try {
    const published = readPortfolioData()
      .filter(item => item.publish_status === 'published')
      .sort((a, b) => {
        if (a.is_featured && !b.is_featured) return -1;
        if (!a.is_featured && b.is_featured) return 1;
        const orderA = Number(a.display_order) || 999;
        const orderB = Number(b.display_order) || 999;
        if (orderA !== orderB) return orderA - orderB;
        return new Date(b.created_at || 0) - new Date(a.created_at || 0);
      });
    res.json({ success: true, count: published.length, data: published });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to retrieve portfolio data' });
  }
});

// 6. Admin Portfolio: GET /api/admin/portfolio
app.get('/api/admin/portfolio', requireAdmin, (req, res) => {
  try {
    const sorted = readPortfolioData().sort((a, b) => {
      const orderA = Number(a.display_order) || 999;
      const orderB = Number(b.display_order) || 999;
      if (orderA !== orderB) return orderA - orderB;
      return new Date(b.created_at || 0) - new Date(a.created_at || 0);
    });
    res.json({ success: true, count: sorted.length, data: sorted });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to retrieve admin portfolio' });
  }
});

// 7. Admin Upload Single Image: POST /api/admin/upload
app.post('/api/admin/upload', requireAdmin, (req, res) => {
  upload.single('image')(req, res, (err) => {
    if (err) return res.status(400).json({ success: false, error: err.message || 'Image upload failed' });
    if (!req.file) return res.status(400).json({ success: false, error: 'No image file provided' });

    res.json({
      success: true,
      url: `/uploads/${req.file.filename}`,
      filename: req.file.filename,
      size: req.file.size,
      mimetype: req.file.mimetype
    });
  });
});

// 8. Admin Upload Multiple Images: POST /api/admin/upload-multiple
app.post('/api/admin/upload-multiple', requireAdmin, (req, res) => {
  upload.array('images', 10)(req, res, (err) => {
    if (err) return res.status(400).json({ success: false, error: err.message || 'Multiple upload failed' });
    if (!req.files || req.files.length === 0) return res.status(400).json({ success: false, error: 'No image files provided' });

    const uploaded = req.files.map(f => ({
      url: `/uploads/${f.filename}`,
      filename: f.filename,
      size: f.size,
      mimetype: f.mimetype
    }));
    res.json({ success: true, count: uploaded.length, files: uploaded });
  });
});

// 9. Admin Create Client: POST /api/admin/portfolio
app.post('/api/admin/portfolio', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const nameCheck = validateTextField(body.client_name, 150);
    if (!nameCheck.ok || !nameCheck.value) {
      return res.status(400).json({ success: false, error: 'Client name is required (max 150 chars)' });
    }

    for (const [k, label] of [['logo_url', 'Logo URL'], ['cover_image_url', 'Cover URL'], ['website_url', 'Website URL'], ['instagram_url', 'Instagram URL']]) {
      const check = validateUrlField(body[k], label);
      if (!check.ok) return res.status(400).json({ success: false, error: check.error });
    }

    if (body.publish_status !== undefined && !VALID_PUBLISH_STATUSES.has(body.publish_status)) {
      return res.status(400).json({ success: false, error: 'Invalid publish_status (must be published or draft)' });
    }

    const created = await withDataLock(() => {
      const all = readPortfolioData();
      const slug = nameCheck.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
      const uniqueId = `client-${slug || Date.now()}-${Math.floor(Math.random() * 1000)}`;
      const coverUrl = (body.cover_image_url || '').trim();

      const newClient = {
        id: uniqueId,
        client_name: nameCheck.value,
        logo_url: (body.logo_url || '').trim() || 'images/cloud-logo.png',
        cover_image_url: coverUrl,
        industry: (typeof body.industry === 'string' ? body.industry.trim() : 'Other').slice(0, 100) || 'Other',
        services: Array.isArray(body.services) ? body.services.map(s => String(s).trim()).filter(Boolean) : (body.services ? [String(body.services).trim()] : []),
        project_description: (typeof body.project_description === 'string' ? body.project_description.trim() : '').slice(0, 2000),
        website_url: (body.website_url || '').trim(),
        instagram_url: (body.instagram_url || '').trim(),
        project_images: Array.isArray(body.project_images)
          ? body.project_images.filter(u => isSafeUrl(u))
          : (coverUrl ? [coverUrl] : []),
        is_featured: Boolean(body.is_featured),
        display_order: Number.isFinite(Number(body.display_order)) ? Number(body.display_order) : (all.length + 1),
        publish_status: body.publish_status === 'draft' ? 'draft' : 'published',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      all.push(newClient);
      writePortfolioData(all);
      syncPortfolioToGallery(newClient);
      return newClient;
    });

    res.status(201).json({ success: true, message: 'Client project created successfully', data: created });
  } catch (err) {
    console.error('[Portfolio] Create error:', err);
    res.status(500).json({ success: false, error: 'Server error while creating client' });
  }
});

// 10. Admin Update Client: PUT /api/admin/portfolio/:id
app.put('/api/admin/portfolio/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).json({ success: false, error: 'Invalid client ID format' });

    const body = req.body || {};
    if (body.client_name !== undefined) {
      const nameCheck = validateTextField(body.client_name, 150);
      if (!nameCheck.ok || !nameCheck.value) {
        return res.status(400).json({ success: false, error: 'Client name cannot be empty' });
      }
    }
    for (const [k, label] of [['logo_url', 'Logo URL'], ['cover_image_url', 'Cover URL'], ['website_url', 'Website URL'], ['instagram_url', 'Instagram URL']]) {
      const check = validateUrlField(body[k], label);
      if (!check.ok) return res.status(400).json({ success: false, error: check.error });
    }
    if (body.publish_status !== undefined && !VALID_PUBLISH_STATUSES.has(body.publish_status)) {
      return res.status(400).json({ success: false, error: 'Invalid publish_status' });
    }

    const updated = await withDataLock(() => {
      const all = readPortfolioData();
      const index = all.findIndex(item => item.id === id);
      if (index === -1) return null;

      const current = all[index];
      all[index] = {
        ...current,
        client_name: body.client_name !== undefined ? body.client_name.trim() : current.client_name,
        logo_url: body.logo_url !== undefined ? body.logo_url.trim() : current.logo_url,
        cover_image_url: body.cover_image_url !== undefined ? body.cover_image_url.trim() : (current.cover_image_url || ''),
        industry: body.industry !== undefined ? String(body.industry).trim().slice(0, 100) : current.industry,
        services: body.services !== undefined ? (Array.isArray(body.services) ? body.services : [body.services]) : current.services,
        project_description: body.project_description !== undefined ? String(body.project_description).trim().slice(0, 2000) : current.project_description,
        website_url: body.website_url !== undefined ? body.website_url.trim() : current.website_url,
        instagram_url: body.instagram_url !== undefined ? body.instagram_url.trim() : current.instagram_url,
        project_images: Array.isArray(body.project_images) ? body.project_images.filter(u => isSafeUrl(u)) : current.project_images,
        is_featured: body.is_featured !== undefined ? Boolean(body.is_featured) : current.is_featured,
        display_order: body.display_order !== undefined && Number.isFinite(Number(body.display_order)) ? Number(body.display_order) : current.display_order,
        publish_status: body.publish_status !== undefined ? body.publish_status : current.publish_status,
        updated_at: new Date().toISOString()
      };

      writePortfolioData(all);
      syncPortfolioToGallery(all[index]);
      return all[index];
    });

    if (!updated) return res.status(404).json({ success: false, error: 'Client not found' });
    res.json({ success: true, message: 'Client project updated successfully', data: updated });
  } catch (err) {
    console.error('[Portfolio] Update error:', err);
    res.status(500).json({ success: false, error: 'Server error while updating client' });
  }
});

// 11. Admin Toggle Publish Status: PATCH /api/admin/portfolio/:id/status
app.patch('/api/admin/portfolio/:id/status', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).json({ success: false, error: 'Invalid client ID format' });

    const reqStatus = req.body && req.body.publish_status;
    if (reqStatus !== undefined && !VALID_PUBLISH_STATUSES.has(reqStatus)) {
      return res.status(400).json({ success: false, error: 'Invalid publish_status (must be published or draft)' });
    }

    const updated = await withDataLock(() => {
      const all = readPortfolioData();
      const index = all.findIndex(item => item.id === id);
      if (index === -1) return null;

      const nextStatus = reqStatus || (all[index].publish_status === 'published' ? 'draft' : 'published');
      all[index].publish_status = nextStatus;
      all[index].updated_at = new Date().toISOString();

      writePortfolioData(all);
      syncPortfolioToGallery(all[index]);
      return all[index];
    });

    if (!updated) return res.status(404).json({ success: false, error: 'Client not found' });
    res.json({ success: true, message: `Client status changed to ${updated.publish_status}`, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Server error updating status' });
  }
});

// 12. Admin Delete Client: DELETE /api/admin/portfolio/:id
app.delete('/api/admin/portfolio/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).json({ success: false, error: 'Invalid client ID format' });

    const removed = await withDataLock(() => {
      const all = readPortfolioData();
      const index = all.findIndex(item => item.id === id);
      if (index === -1) return null;

      const item = all.splice(index, 1)[0];
      writePortfolioData(all);

      if (item.logo_url && item.logo_url.startsWith('/uploads/')) {
        const filename = path.basename(item.logo_url);
        const galleryData = readGalleryData();
        const isShared = all.some(c => c.logo_url && c.logo_url.includes(filename)) ||
          galleryData.some(g => (g.image_url && g.image_url.includes(filename)) || (g.client_logo && g.client_logo.includes(filename)));
        if (!isShared) {
          const filePath = path.join(UPLOADS_DIR, filename);
          if (fs.existsSync(filePath)) {
            try { fs.unlinkSync(filePath); } catch (e) { console.warn('[Portfolio] Cleanup skipped:', e.message); }
          }
        }
      }
      return item;
    });

    if (!removed) return res.status(404).json({ success: false, error: 'Client not found' });
    res.json({ success: true, message: `Client "${removed.client_name}" deleted successfully`, data: { id } });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Server error deleting client' });
  }
});

// =========================================================
// GALLERY MODULE API ENDPOINTS
// =========================================================

// 13. Public Gallery: GET /api/gallery
app.get('/api/gallery', (req, res) => {
  try {
    const published = readGalleryData()
      .filter(item => item.publish_status === 'published')
      .sort((a, b) => {
        if (a.is_featured && !b.is_featured) return -1;
        if (!a.is_featured && b.is_featured) return 1;
        const orderA = Number(a.display_order) || 999;
        const orderB = Number(b.display_order) || 999;
        if (orderA !== orderB) return orderA - orderB;
        return new Date(b.created_at || 0) - new Date(a.created_at || 0);
      });
    res.json({ success: true, count: published.length, data: published });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to retrieve gallery items' });
  }
});

// 14. Admin Gallery: GET /api/admin/gallery
app.get('/api/admin/gallery', requireAdmin, (req, res) => {
  try {
    const sorted = readGalleryData().sort((a, b) => {
      const orderA = Number(a.display_order) || 999;
      const orderB = Number(b.display_order) || 999;
      if (orderA !== orderB) return orderA - orderB;
      return new Date(b.created_at || 0) - new Date(a.created_at || 0);
    });
    res.json({ success: true, count: sorted.length, data: sorted });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to retrieve admin gallery items' });
  }
});

// 15. Admin Create Gallery Item: POST /api/admin/gallery
app.post('/api/admin/gallery', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const titleCheck = validateTextField(body.project_title, 200);
    if (!titleCheck.ok || !titleCheck.value) {
      return res.status(400).json({ success: false, error: 'Project title is required (max 200 chars)' });
    }
    const imgCheck = validateUrlField(body.image_url, 'Image URL');
    if (!imgCheck.ok || !imgCheck.value) {
      return res.status(400).json({ success: false, error: 'Valid image URL or upload path is required' });
    }
    for (const [k, label] of [['client_logo', 'Client Logo URL'], ['project_url', 'Project URL']]) {
      const check = validateUrlField(body[k], label);
      if (!check.ok) return res.status(400).json({ success: false, error: check.error });
    }
    if (body.publish_status !== undefined && !VALID_PUBLISH_STATUSES.has(body.publish_status)) {
      return res.status(400).json({ success: false, error: 'Invalid publish_status' });
    }

    const created = await withDataLock(() => {
      const all = readGalleryData();
      const slug = titleCheck.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
      const uniqueId = `gallery-${slug || Date.now()}-${Math.floor(Math.random() * 1000)}`;

      const newItem = {
        id: uniqueId,
        project_title: titleCheck.value,
        client_name: (typeof body.client_name === 'string' ? body.client_name.trim() : '').slice(0, 150),
        client_id: (typeof body.client_id === 'string' ? body.client_id.trim() : '').slice(0, 120),
        image_url: imgCheck.value,
        client_logo: (body.client_logo || '').trim(),
        category: (typeof body.category === 'string' ? body.category.trim() : 'Website Development').slice(0, 100) || 'Website Development',
        short_description: (typeof body.short_description === 'string' ? body.short_description.trim() : '').slice(0, 2000),
        project_url: (body.project_url || '').trim(),
        display_order: Number.isFinite(Number(body.display_order)) ? Number(body.display_order) : (all.length + 1),
        is_featured: Boolean(body.is_featured),
        publish_status: body.publish_status === 'draft' ? 'draft' : 'published',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      all.push(newItem);
      writeGalleryData(all);
      syncGalleryToPortfolio(newItem);
      return newItem;
    });

    res.status(201).json({ success: true, message: 'Gallery item created successfully', data: created });
  } catch (err) {
    console.error('[Gallery] Create error:', err);
    res.status(500).json({ success: false, error: 'Server error creating gallery item' });
  }
});

// 16. Admin Update Gallery Item: PUT /api/admin/gallery/:id
app.put('/api/admin/gallery/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).json({ success: false, error: 'Invalid gallery ID format' });

    const body = req.body || {};
    if (body.project_title !== undefined) {
      const titleCheck = validateTextField(body.project_title, 200);
      if (!titleCheck.ok || !titleCheck.value) {
        return res.status(400).json({ success: false, error: 'Project title cannot be empty' });
      }
    }
    for (const [k, label] of [['image_url', 'Image URL'], ['client_logo', 'Client Logo URL'], ['project_url', 'Project URL']]) {
      const check = validateUrlField(body[k], label);
      if (!check.ok) return res.status(400).json({ success: false, error: check.error });
    }
    if (body.publish_status !== undefined && !VALID_PUBLISH_STATUSES.has(body.publish_status)) {
      return res.status(400).json({ success: false, error: 'Invalid publish_status' });
    }

    const updated = await withDataLock(() => {
      const all = readGalleryData();
      const index = all.findIndex(item => item.id === id);
      if (index === -1) return null;

      const current = all[index];
      all[index] = {
        ...current,
        project_title: body.project_title !== undefined ? body.project_title.trim() : current.project_title,
        client_name: body.client_name !== undefined ? String(body.client_name).trim().slice(0, 150) : current.client_name,
        client_id: body.client_id !== undefined ? String(body.client_id).trim().slice(0, 120) : current.client_id,
        image_url: body.image_url !== undefined ? body.image_url.trim() : current.image_url,
        client_logo: body.client_logo !== undefined ? body.client_logo.trim() : (current.client_logo || ''),
        category: body.category !== undefined ? String(body.category).trim().slice(0, 100) : current.category,
        short_description: body.short_description !== undefined ? String(body.short_description).trim().slice(0, 2000) : current.short_description,
        project_url: body.project_url !== undefined ? body.project_url.trim() : current.project_url,
        display_order: body.display_order !== undefined && Number.isFinite(Number(body.display_order)) ? Number(body.display_order) : current.display_order,
        is_featured: body.is_featured !== undefined ? Boolean(body.is_featured) : current.is_featured,
        publish_status: body.publish_status !== undefined ? body.publish_status : current.publish_status,
        updated_at: new Date().toISOString()
      };

      writeGalleryData(all);
      syncGalleryToPortfolio(all[index]);
      return all[index];
    });

    if (!updated) return res.status(404).json({ success: false, error: 'Gallery item not found' });
    res.json({ success: true, message: 'Gallery item updated successfully', data: updated });
  } catch (err) {
    console.error('[Gallery] Update error:', err);
    res.status(500).json({ success: false, error: 'Server error updating gallery item' });
  }
});

// 17. Admin Toggle Gallery Status: PATCH /api/admin/gallery/:id/status
app.patch('/api/admin/gallery/:id/status', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).json({ success: false, error: 'Invalid gallery ID format' });

    const reqStatus = req.body && req.body.publish_status;
    if (reqStatus !== undefined && !VALID_PUBLISH_STATUSES.has(reqStatus)) {
      return res.status(400).json({ success: false, error: 'Invalid publish_status' });
    }

    const updated = await withDataLock(() => {
      const all = readGalleryData();
      const index = all.findIndex(item => item.id === id);
      if (index === -1) return null;

      all[index].publish_status = reqStatus || (all[index].publish_status === 'published' ? 'draft' : 'published');
      all[index].updated_at = new Date().toISOString();

      writeGalleryData(all);
      syncGalleryToPortfolio(all[index]);
      return all[index];
    });

    if (!updated) return res.status(404).json({ success: false, error: 'Gallery item not found' });
    res.json({ success: true, message: `Gallery item status changed to ${updated.publish_status}`, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Server error updating gallery status' });
  }
});

// 18. Admin Delete Gallery Item: DELETE /api/admin/gallery/:id
app.delete('/api/admin/gallery/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).json({ success: false, error: 'Invalid gallery ID format' });

    const removed = await withDataLock(() => {
      const all = readGalleryData();
      const index = all.findIndex(item => item.id === id);
      if (index === -1) return null;

      const item = all.splice(index, 1)[0];
      writeGalleryData(all);

      if (item.image_url && item.image_url.startsWith('/uploads/')) {
        const filename = path.basename(item.image_url);
        const portfolioData = readPortfolioData();
        const isShared = all.some(g => g.image_url && g.image_url.includes(filename)) ||
          portfolioData.some(p => p.logo_url && p.logo_url.includes(filename));
        if (!isShared) {
          const filePath = path.join(UPLOADS_DIR, filename);
          if (fs.existsSync(filePath)) {
            try { fs.unlinkSync(filePath); } catch (e) { console.warn('[Gallery] Cleanup skipped:', e.message); }
          }
        }
      }
      return item;
    });

    if (!removed) return res.status(404).json({ success: false, error: 'Gallery item not found' });
    res.json({ success: true, message: `Gallery item "${removed.project_title}" deleted successfully`, data: { id } });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Server error deleting gallery item' });
  }
});

// =========================================================
// SERVICES & PRODUCTS ENDPOINTS
// =========================================================

// 19. Public Services: GET /api/services
app.get('/api/services', (req, res) => {
  const servicesList = [
    {
      id: 'srv-web-dev',
      name: 'Website Development',
      category: 'Engineering & Architecture',
      summary: 'High-speed, SEO-optimized business websites built with Next.js, React, and modern web architectures.',
      technologies: ['React', 'Next.js', 'Node.js', 'WordPress', 'TypeScript']
    },
    {
      id: 'srv-ecommerce',
      name: 'E-commerce Development',
      category: 'Commerce & Retail',
      summary: 'Direct-to-consumer store platforms with zero-timeout UPI checkout, automated catalog management, and courier tracking.',
      technologies: ['Razorpay', 'Cashfree', 'UPI Gateway', 'Node.js', 'Shopify']
    },
    {
      id: 'srv-ui-ux',
      name: 'UI/UX Design',
      category: 'Human-Centered Design',
      summary: 'Intuitive user interface architectures, conversion-focused wireframes, Figma prototypes, and design systems.',
      technologies: ['Figma', 'Design Systems', 'Micro-Interactions', 'Prototyping']
    },
    {
      id: 'srv-meta-ads',
      name: 'Digital Marketing & Meta Ads',
      category: 'Performance Marketing',
      summary: 'Strategic Facebook & Instagram advertising with pixel telemetry, creative testing, and measurable ROI.',
      technologies: ['Meta Pixel', 'CAPI Integration', 'Creative Strategy', 'A/B Testing']
    },
    {
      id: 'srv-automation',
      name: 'Business Automation',
      category: 'Operations',
      summary: 'Automate repetitive daily workflows, WhatsApp transactional notifications, and backend operational jobs.',
      technologies: ['Webhooks', 'WhatsApp Cloud API', 'Cron', 'REST API']
    },
    {
      id: 'srv-hosting',
      name: 'Managed Cloud Hosting',
      category: 'Infrastructure & Security',
      summary: 'Sub-1.5s load times, automated SSL certificates, enterprise DDoS mitigation, and 99.9% uptime SLA.',
      technologies: ['Cloudflare', 'AWS', 'Docker', 'Linux', 'Vercel']
    }
  ];
  res.json({ success: true, count: servicesList.length, data: servicesList });
});

// 20. Public Software Products: GET /api/products
app.get('/api/products', (req, res) => {
  const productsList = [
    {
      id: 'prod-fastpos',
      name: 'Cloud Technologiess FastPOS',
      tagline: 'Business Billing & GST Software',
      category: 'GST Billing & POS',
      status: 'Production Ready',
      features: [
        'Rapid 3-second GST billing & thermal printing',
        'Real-time inventory deduction & low-stock alerts',
        'Customer ledger & automated WhatsApp payment reminders',
        'Daily, weekly, and monthly sales analytics'
      ]
    },
    {
      id: 'prod-clouderp',
      name: 'Cloud ERP Solutions',
      tagline: 'Integrated Enterprise Management System',
      category: 'Enterprise Operations',
      status: 'Customizable Deployment',
      features: [
        'Centralized business data accessible from phone and laptop',
        'Multi-location inventory and warehouse management',
        'Complete purchase orders and supplier pipelines',
        'Role-based staff permissions & audit logs'
      ]
    }
  ];
  res.json({ success: true, count: productsList.length, data: productsList });
});

// =========================================================
// ENQUIRIES / LEADS ENDPOINTS
// =========================================================

// 21. Admin Enquiries List: GET /api/admin/enquiries (Authenticated)
app.get('/api/admin/enquiries', requireAdmin, (req, res) => {
  try {
    const all = readEnquiriesData().sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
    res.json({ success: true, count: all.length, data: all });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to retrieve enquiries' });
  }
});

// 22. Contact & Lead Intake: POST /api/enquiries
app.post('/api/enquiries', enquiryLimiter, async (req, res) => {
  try {
    const { name, phone, service, message, source } = req.body || {};

    if (!name || typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 150) {
      return res.status(400).json({ success: false, error: 'Valid name is required (2-150 chars)' });
    }
    const digitsOnly = typeof phone === 'string' ? phone.replace(/\D/g, '') : '';
    if (digitsOnly.length < 10) {
      return res.status(400).json({ success: false, error: 'Valid 10-digit phone number is required' });
    }

    const cleanPhone = digitsOnly.slice(-10);
    const newEnquiry = {
      id: `enq-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      name: name.trim(),
      phone: cleanPhone,
      service: (typeof service === 'string' && service.trim() ? service.trim() : 'General Enquiry').slice(0, 150),
      message: (typeof message === 'string' ? message.trim() : '').slice(0, 3000),
      source: (typeof source === 'string' && source.trim() ? source.trim() : 'website').slice(0, 80),
      created_at: new Date().toISOString()
    };

    await withDataLock(() => {
      const all = readEnquiriesData();
      all.push(newEnquiry);
      writeEnquiriesData(all);
    });

    const waDetails = newEnquiry.message
      ? `\nService: ${newEnquiry.service}\nDetails: ${newEnquiry.message}`
      : `\nService: ${newEnquiry.service}`;
    const waText = encodeURIComponent(`Hello Cloud Technologiess, my name is ${newEnquiry.name} (${newEnquiry.phone}).${waDetails}`);
    const waUrl = `https://wa.me/918830464841?text=${waText}`;

    res.status(201).json({
      success: true,
      message: 'Enquiry received successfully. Connecting with Founder...',
      data: newEnquiry,
      whatsappUrl: waUrl
    });
  } catch (err) {
    console.error('[Enquiries] Error recording enquiry:', err);
    res.status(500).json({ success: false, error: 'Server error recording enquiry' });
  }
});

// =========================================================
// ERROR HANDLER & GRACEFUL SHUTDOWN
// =========================================================
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, error: 'Invalid JSON payload' });
  }
  console.error('[Server] Unhandled error:', err);
  return res.status(err.status || 500).json({ success: false, error: 'Internal server error' });
});

let server = null;

function gracefulShutdown(signal) {
  console.log(`\n[Server] Received ${signal}. Shutting down gracefully...`);
  if (!server) return process.exit(0);
  server.close(() => {
    console.log('[Server] HTTP server closed.');
    process.exit(0);
  });
  setTimeout(() => {
    console.error('[Server] Forced shutdown after timeout.');
    process.exit(1);
  }, 10000).unref();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('uncaughtException', (err) => {
  console.error('[Server] Uncaught exception:', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Server] Unhandled rejection:', reason);
  process.exit(1);
});

server = app.listen(PORT, HOST, () => {
  console.log(`=======================================================`);
  console.log(`🚀 Cloud Technologies API Server v2.0.0 on http://${HOST}:${PORT} [${NODE_ENV}]`);
  console.log(`📂 Persistent Data Dir: ${DATA_DIR}`);
  console.log(`🖼️  Persistent Uploads Dir: ${UPLOADS_DIR}`);
  console.log(`🔒 Auth: Ephemeral CSPRNG sessions (${Math.round(SESSION_TTL_MS / 3600000 * 10) / 10}h TTL), zero hardcoded creds`);
  console.log(`=======================================================`);
});

module.exports = { app, server, syncStaticFallbackFiles };
