import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { runBot } from './bot.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DOCS_DIR = path.join(ROOT, 'docs');
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const REFRESH_TOKEN = process.env.REFRESH_TOKEN || '';
const REFRESH_COOLDOWN_MS = Number(process.env.REFRESH_COOLDOWN_MS) || 60_000;

const app = express();
app.use(express.json());

// Basic security headers
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Explicit content type for iCalendar feed
app.get('/events.ics', async (_req, res, next) => {
  try {
    const ics = await fs.readFile(path.join(DOCS_DIR, 'events.ics'), 'utf-8');
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.send(ics);
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(404).send('Not found');
    next(err);
  }
});

// JSON API endpoints matching repository data files
app.get('/api/events', async (_req, res, next) => {
  try {
    const raw = await fs.readFile(path.join(DOCS_DIR, 'events.json'), 'utf-8');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(raw);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return res.json({ updated: null, status: [], events: [] });
    }
    next(err);
  }
});

app.get('/api/config', async (_req, res, next) => {
  try {
    const raw = await fs.readFile(path.join(ROOT, 'config.json'), 'utf-8');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(raw);
  } catch (err) {
    next(err);
  }
});

function isAuthorizedRefresh(req) {
  if (!REFRESH_TOKEN) return true;
  const auth = req.get('authorization') || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const headerToken = req.get('x-refresh-token') || '';
  const candidate = bearer || headerToken;
  if (!candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(REFRESH_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

let refreshPromise = null;
let lastRefreshAt = 0;
app.post('/api/refresh', async (req, res, next) => {
  try {
    if (!isAuthorizedRefresh(req)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const now = Date.now();
    if (!refreshPromise && now - lastRefreshAt < REFRESH_COOLDOWN_MS) {
      return res.status(429).json({ error: 'Too many refresh requests. Try again later.' });
    }
    if (!refreshPromise) {
      lastRefreshAt = now;
      refreshPromise = runBot().finally(() => {
        refreshPromise = null;
      });
    }
    const result = await refreshPromise;
    res.json({
      updated: result.updated,
      count: result.events.length,
      status: result.status,
    });
  } catch (err) {
    next(err);
  }
});

// Serve the original static site in docs/ untouched
app.use(express.static(DOCS_DIR));

// Fallback to docs/index.html for unknown GET routes
app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(DOCS_DIR, 'index.html'), (err) => {
    if (err) next(err);
  });
});

// Global error handler
app.use((err, _req, res, _next) => {
  console.error('[server error]', err);
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(PORT, HOST, () => {
  console.log(`Server listening on http://${HOST}:${PORT}`);
});
