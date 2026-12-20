// What the browser is told about the built front end: the front page and loader are never kept, built files are kept for a year, and an old
// page asking for a file that no longer exists gets a plain "not found" (so it reloads itself), never the front page in place of a script.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { app as appPool } from './helpers.js';
import { buildServer } from '../src/api/server.js';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let server: FastifyInstance; let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'nb-static-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), '<p>app</p>');
  writeFileSync(join(dir, 'heal.js'), '/* heal */');
  writeFileSync(join(dir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(join(dir, 'assets', 'index-abc123.js'), 'console.log(1)');
  writeFileSync(join(dir, 'assets', 'pdf.worker.min-abc123.mjs'), 'export {}');
  server = buildServer({ pool: appPool, sessionSecret: 'test-secret', staticDir: dir });
});
afterAll(async () => { await server.close(); rmSync(dir, { recursive: true, force: true }); });

describe('static files and caching', () => {
  it('never keeps the front page or the loader', async () => {
    for (const url of ['/', '/c/abc/Sales', '/heal.js']) {
      const r = await server.inject({ method: 'GET', url });
      expect(r.statusCode).toBe(200);
      expect(r.headers['cache-control']).toBe('no-store');
    }
  });
  it('keeps built files for a year and other files for an hour', async () => {
    expect((await server.inject({ method: 'GET', url: '/assets/index-abc123.js' })).headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect((await server.inject({ method: 'GET', url: '/favicon.svg' })).headers['cache-control']).toBe('public, max-age=3600');
  });
  it('serves a module file (.mjs, such as the PDF reader\'s worker) as JavaScript, because a browser refuses a worker that arrives as a download', async () => {
    const r = await server.inject({ method: 'GET', url: '/assets/pdf.worker.min-abc123.mjs', headers: { 'accept-encoding': 'identity' } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('text/javascript');
    expect(r.body).toBe('export {}');
  });
  it('answers a missing script, style or font with "not found", never with the front page', async () => {
    for (const url of ['/assets/index-OLD999.js', '/assets/index-OLD999.css', '/fonts/missing.woff2', '/nothing.png']) {
      const r = await server.inject({ method: 'GET', url });
      expect(r.statusCode).toBe(404);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.body).not.toContain('<p>app</p>');
    }
  });
  it('still opens the app for page addresses', async () => {
    const r = await server.inject({ method: 'GET', url: '/invite/abc123' });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('<p>app</p>');
  });
});
