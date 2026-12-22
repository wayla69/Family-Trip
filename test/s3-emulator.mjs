// A small S3 stand-in for the bucket adapter's tests: one bucket, path-style, kept in memory, and only the calls server/storage.js makes.
//   node test/s3-emulator.mjs        (PORT, default 4569; TEST_S3_BUCKET / TEST_S3_KEY / TEST_S3_SECRET as in test/infra.mjs)
// Requests must carry a valid AWS Signature V4, as a real bucket asks; anything it does not know is refused with 501, never guessed.
import http from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const PORT = Number(process.env.PORT) || 4569, BUCKET = process.env.TEST_S3_BUCKET || 'mb-test';
const KEY = process.env.TEST_S3_KEY || 'mb-test-key', SECRET = process.env.TEST_S3_SECRET || 'mb-test-secret';
const objects = new Map();   // key → { body, type, at }

const sha = (b) => createHash('sha256').update(b).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const xml = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

function signed(req, url, body) {
  const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]{64})$/.exec(req.headers.authorization || '');
  if (!m || m[1] !== KEY) return false;
  const [, , day, region, names, sig] = m, hash = req.headers['x-amz-content-sha256'], at = req.headers['x-amz-date'] || '';
  if (!at.startsWith(day) || (hash !== 'UNSIGNED-PAYLOAD' && hash !== sha(body))) return false;
  const query = [...url.searchParams].map(([k, v]) => `${enc(k)}=${enc(v)}`).sort().join('&');
  const heads = names.split(';').map((h) => `${h}:${String(req.headers[h] ?? '').trim().replace(/ +/g, ' ')}\n`).join('');
  const text = ['AWS4-HMAC-SHA256', at, `${day}/${region}/s3/aws4_request`, sha([req.method, url.pathname, query, heads, names, hash].join('\n'))].join('\n');
  const key = ['s3', 'aws4_request'].reduce(hmac, hmac(hmac('AWS4' + SECRET, day), region));
  return timingSafeEqual(hmac(key, text), Buffer.from(sig, 'hex'));
}

function list(q) {
  const prefix = q.get('prefix') || '', max = Math.min(Number(q.get('max-keys')) || 1000, 1000), after = q.get('continuation-token') || '';
  const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > after).sort(), page = keys.slice(0, max), more = keys.length > max;
  return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${BUCKET}</Name><Prefix>${xml(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${more}</IsTruncated>`
    + (more ? `<NextContinuationToken>${xml(page.at(-1))}</NextContinuationToken>` : '')
    + page.map((k) => { const o = objects.get(k); return `<Contents><Key>${xml(k)}</Key><LastModified>${o.at.toISOString()}</LastModified><Size>${o.body.length}</Size></Contents>`; }).join('') + '</ListBucketResult>';
}

http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks), url = new URL(req.url, 'http://s3');
  const send = (status, data = '', headers = {}) => { res.writeHead(status, { 'content-length': Buffer.byteLength(data), ...headers }); res.end(req.method === 'HEAD' ? undefined : data); };
  const fail = (status, code) => send(status, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`, { 'content-type': 'application/xml' });
  if (!signed(req, url, body)) return fail(403, 'SignatureDoesNotMatch');
  const [, bucket, ...rest] = url.pathname.split('/'), key = decodeURIComponent(rest.join('/')), o = objects.get(key);
  if (bucket !== BUCKET) return fail(404, 'NoSuchBucket');
  if (!key) {
    if (req.method === 'HEAD') return send(200);
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') return send(200, list(url.searchParams), { 'content-type': 'application/xml' });
    return fail(501, 'NotImplemented');
  }
  if (req.method === 'PUT') { objects.set(key, { body, type: req.headers['content-type'] || 'application/octet-stream', at: new Date() }); return send(200, '', { etag: `"${createHash('md5').update(body).digest('hex')}"` }); }
  if (req.method === 'DELETE') { objects.delete(key); return send(204); }
  if (req.method !== 'GET' && req.method !== 'HEAD') return fail(501, 'NotImplemented');
  if (!o) return fail(404, 'NoSuchKey');
  const head = { 'content-type': o.type, 'last-modified': o.at.toUTCString(), 'accept-ranges': 'bytes' };
  if (!req.headers.range) return send(200, o.body, head);
  const r = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range); if (!r) return fail(501, 'NotImplemented');
  const a = Number(r[1]), b = Math.min(Number(r[2]), o.body.length - 1);
  if (a > b) return fail(416, 'InvalidRange');
  send(206, o.body.subarray(a, b + 1), { ...head, 'content-range': `bytes ${a}-${b}/${o.body.length}` });
}).listen(PORT, () => console.log(`S3 stand-in: http://localhost:${PORT}/${BUCKET}`));
