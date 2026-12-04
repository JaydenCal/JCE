// Minimal AWS Signature Version 4 signer for S3 GET requests, WebCrypto only (Cloudflare Workers, Node 18+, browsers).
// It never logs and never returns the secret: only the headers to send. Keys are passed in by the caller from the Worker environment.

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sha256Hex(data) {
  return hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data));
}

async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

// RFC 3986 encoding of a path segment as S3 expects it (the object keys used here are plain, but encode anyway).
const encodePath = (p) => p.split('/').map((s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');

/**
 * Sign a bodyless request. Returns { url, headers } where headers includes Authorization, x-amz-date and x-amz-content-sha256.
 * `headers` are extra headers to sign too (for example Range and x-amz-request-payer). Header names are lower-cased.
 */
export async function signS3Get({ url, headers = {}, accessKeyId, secretAccessKey, region = 'ap-southeast-2', service = 's3', date = new Date() }) {
  if (!accessKeyId || !secretAccessKey) throw new Error('AWS credentials missing');
  const u = new URL(url);
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, ''); // 20130524T000000Z
  const day = amzDate.slice(0, 8);
  const all = { host: u.host, 'x-amz-content-sha256': EMPTY_SHA256, 'x-amz-date': amzDate };
  for (const [k, v] of Object.entries(headers)) all[k.toLowerCase()] = String(v).trim();
  const names = Object.keys(all).sort();
  const canonicalHeaders = names.map((n) => `${n}:${all[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const query = [...u.searchParams.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  const canonical = ['GET', encodePath(decodeURIComponent(u.pathname)), query, canonicalHeaders, signedHeaders, EMPTY_SHA256].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonical)].join('\n');
  let k = await hmac(`AWS4${secretAccessKey}`, day);
  k = await hmac(k, region);
  k = await hmac(k, service);
  k = await hmac(k, 'aws4_request');
  const signature = hex(await hmac(k, toSign));
  const out = { ...all };
  delete out.host; // fetch sets Host itself
  out.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { url: u.toString(), headers: out, signature, signedHeaders };
}
