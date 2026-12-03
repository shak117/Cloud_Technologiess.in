// Cloud Technologies — Manual Static Fallback Snapshot Generator
// Run explicitly via `npm run sync-fallback` inside server/ when updating bundled fallback arrays.

const fs = require('fs');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '.env') });

const ROOT_DIR = path.join(__dirname, '..');
const STORAGE_ROOT = process.env.STORAGE_DIR
  ? path.resolve(process.env.STORAGE_DIR)
  : path.join(ROOT_DIR, '.persistent-storage');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(STORAGE_ROOT, 'data');

const portfolioFile = fs.existsSync(path.join(DATA_DIR, 'portfolio.json'))
  ? path.join(DATA_DIR, 'portfolio.json')
  : path.join(__dirname, 'data', 'portfolio.json');
const galleryFile = fs.existsSync(path.join(DATA_DIR, 'gallery.json'))
  ? path.join(DATA_DIR, 'gallery.json')
  : path.join(__dirname, 'data', 'gallery.json');

const portfolio = JSON.parse(fs.readFileSync(portfolioFile, 'utf8'));
const gallery = JSON.parse(fs.readFileSync(galleryFile, 'utf8'));

const jsDir = path.join(ROOT_DIR, 'js');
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

console.log(`[sync-fallback] Updated js/portfolio-data.js (${portfolio.length} clients) and js/gallery-data.js (${gallery.length} items).`);
