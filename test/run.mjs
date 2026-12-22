// Test runner: each group gets a throw-away Postgres database + DATA_DIR + server on a free port; suites in a group share them.
//   TEST_DATABASE_URL=postgres://postgres:pg@localhost:5432/postgres npm test     (admin connection; temp databases are created and dropped)
// Env: TEST_S3_ENDPOINT=http://localhost:4569 (+ TEST_S3_KEY/SECRET for another server) also tests the S3 adapter (npm run s3, or MinIO).
//      CHROME=/path/to/chrome to use a specific browser; SHOTS=dir for screenshots (default: a fresh folder under the OS temp dir).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { serverDown, serverUp } from './server-up.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.TEST_DATABASE_URL) { console.error('TEST_DATABASE_URL is required (Postgres) — see CLAUDE.md'); process.exit(1); }
const { Client } = createRequire(import.meta.url)('pg');
const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL });
await admin.connect();

const GROUPS = [['test/infra.mjs', 'test/provision.mjs'], ['test/bookshelf.mjs', 'test/push.mjs'], ['test/family.mjs', 'test/emoji.mjs'], ['test/import.mjs'], ['test/story.mjs'], ['test/weather.mjs'], ['test/auth.mjs'], ['test/devices.mjs'], ['test/passkey.mjs'], ['test/visual.mjs'], ['test/viewers.mjs'], ['test/offline.mjs'], ['test/ui.mjs', 'test/backup.mjs']]
  .filter((g) => !process.env.TEST_ONLY || process.env.TEST_ONLY.split(',').some((o) => o.trim() && g.some((f) => f.includes(o.trim()))));   // e.g. TEST_ONLY=ui, or a list: TEST_ONLY=story,offline (CI runs the groups in parallel parts)
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });

async function group(suites) {
  const dbName = 'mb_test_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  await admin.query(`CREATE DATABASE ${dbName}`);
  const u = new URL(process.env.TEST_DATABASE_URL); u.pathname = '/' + dbName;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-test-'));
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), DATA_DIR: data, DATABASE_URL: u.toString(), FAMILY_CODE: '271205', VIEW_TOKEN: 'grandma', VIEW_PIN: '835911', SESSION_SECRET: 'test-secret', BACKUP_TOKEN: 'test-backup-token-0123456789abcdef\n ' };
  delete env.ANTHROPIC_API_KEY; delete env.BUCKET;
  // server-side PDF: use Playwright's browser when installed, else the sandbox's preinstalled Chromium
  const { chromium } = createRequire(import.meta.url)('playwright-core');
  if (!env.CHROMIUM_PATH && !fs.existsSync(chromium.executablePath())) env.CHROMIUM_PATH = process.env.CHROME || '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
  const server = spawn(process.execPath, ['server/index.js'], { cwd: root, env, stdio: ['ignore', 'inherit', 'inherit'] });
  const base = `http://localhost:${port}`;
  let code = 0;
  try {
    await serverUp(base, server);
    for (const f of suites) {
      code = await new Promise((res) => spawn(process.execPath, [f], { cwd: root, env: { ...env, BASE: base, CODE: '271205' }, stdio: 'inherit' }).on('exit', (c) => res(c || 0)));
      if (code) break;
    }
  } catch (e) { console.error(e.message); code = 1; }
  await serverDown(server);
  fs.rmSync(data, { recursive: true, force: true });
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  return code;
}

let code = 0;
for (const g of GROUPS) { code = await group(g); if (code) break; }
await admin.end();
process.exit(code);
