#!/usr/bin/env node
/**
 * Local all-in-one server: serves the Web UI and built-in WS-to-TCP bridge
 * on http://127.0.0.1:8080 (zero external dependencies).
 */

import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { attachBridgeUpgrade } from '../bridge/nro-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
};

const ALLOWED_STATIC_PREFIXES = new Set([
  'index.html',
  'styles.css',
  'app.js',
  'shared',
  'bridge',
  'favicon.svg',
]);

export function startLocalAppServer({ port = 8080, quiet = false } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const urlPath = (req.url || '/').split('?')[0];
      const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath.replace(/^\/+/, ''));
      const firstSegment = rel.split('/')[0];
      if (!ALLOWED_STATIC_PREFIXES.has(firstSegment) || rel.includes('..')) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const targetPath = path.resolve(ROOT_DIR, rel);
      if (!targetPath.startsWith(ROOT_DIR + path.sep) && targetPath !== ROOT_DIR) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const data = await fs.readFile(targetPath);
      const ext = path.extname(targetPath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(data);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    }
  });

  attachBridgeUpgrade(server, { allowAllOrigins: false, quiet });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      if (!quiet) {
        console.log(`[NroResTool] Web UI + Bridge đang chạy tại: http://127.0.0.1:${addr.port}`);
      }
      resolve(server);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number.parseInt(process.env.PORT || '8080', 10) || 8080;
  startLocalAppServer({ port }).catch((err) => {
    console.error('Lỗi khởi động server:', err.message);
    process.exit(1);
  });
}
