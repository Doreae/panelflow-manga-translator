import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const ALLOWED_FILES = new Set(['index.html', 'app.js', 'translator-core.js', 'manifest.webmanifest']);

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  const fileName = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');

  if (!ALLOWED_FILES.has(fileName)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  try {
    const content = await fs.readFile(path.join(ROOT, fileName));
    const ext = path.extname(fileName);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(content);
  } catch {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Failed to read file');
  }
});

function getLanIps() {
  const ips = [];
  for (const nets of Object.values(os.networkInterfaces())) {
    for (const net of nets || []) {
      if (net.family === 'IPv4' && !net.internal) ips.push(net.address);
    }
  }
  return ips;
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\nPanelFlow running!`);
  console.log(`  PC:    http://localhost:${PORT}`);
  for (const ip of getLanIps()) {
    console.log(`  Phone: http://${ip}:${PORT}  (same Wi-Fi)`);
  }
  console.log('\nPress Ctrl+C to stop.\n');
});
