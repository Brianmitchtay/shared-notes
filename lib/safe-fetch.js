// Fetches a URL that a user typed in (a calendar feed) without letting it reach
// anything private. A server that fetches user-supplied URLs can otherwise be
// pointed at itself or its network (localhost services, other ports on this
// machine, cloud metadata addresses): "server-side request forgery".
//
// Rules:
// - http(s) only (webcal:// is read as https://).
// - Every address the host name resolves to must be public. The connection
//   is made to the address that was checked, so DNS can't switch it after the
//   check, and literal IPs are checked too. This machine's own addresses are
//   refused even though they're public, since connecting to them from here
//   would bypass the firewall.
// - Redirects are followed by hand (at most 5) and each hop is checked again.
// - Hard limits on time and size, also after decompression.
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import zlib from 'node:zlib';

const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 15_000;
export const MAX_BYTES = 5 * 1024 * 1024;
const USER_AGENT = 'Familia-calendar/1.0 (private family calendar; feed reader)';

const blocked = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23],
  ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) blocked.addSubnet(addr, prefix, 'ipv6');

function ownAddresses() {
  return new Set(Object.values(os.networkInterfaces()).flat().filter(Boolean).map((i) => i.address.toLowerCase()));
}

export function isPublicAddress(ip) {
  let addr = String(ip).toLowerCase().split('%')[0];
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (mapped) addr = mapped[1];
  const family = net.isIP(addr);
  if (!family) return false;
  if (ownAddresses().has(addr)) return false;
  if (family === 6 && /^::ffff:/.test(addr)) return false; // other IPv4-mapped forms
  return !blocked.check(addr, family === 4 ? 'ipv4' : 'ipv6');
}

export class FetchError extends Error {}

// A dns.lookup replacement that only hands back public addresses.
function guardedLookup(hostname, options, cb) {
  dns.lookup(hostname, { all: true, verbatim: true }, (err, addrs) => {
    if (err) return cb(new FetchError(`Couldn't find ${hostname}`));
    if (!addrs.length || !addrs.every((a) => isPublicAddress(a.address))) {
      return cb(new FetchError('That address is private or local, so it was not fetched'));
    }
    if (options.all) cb(null, addrs);
    else cb(null, addrs[0].address, addrs[0].family);
  });
}

export function normalizeUrl(input) {
  let s = String(input || '').trim();
  if (/^webcals?:\/\//i.test(s)) s = s.replace(/^webcals?:/i, 'https:');
  let u;
  try { u = new URL(s); } catch { throw new FetchError("That doesn't look like a web address"); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new FetchError('Only http(s) and webcal addresses work');
  if (u.username || u.password) throw new FetchError('Addresses with a username or password are not supported');
  return u;
}

// GET `url`. Returns { status, body (string), etag, lastModified, url (final) }.
// status 304 (with no body) when `etag`/`lastModified` say nothing changed.
export async function safeFetch(input, { etag, lastModified } = {}) {
  let url = normalizeUrl(input);
  const deadline = Date.now() + TIMEOUT_MS;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && !isPublicAddress(host)) throw new FetchError('That address is private or local, so it was not fetched');
    const res = await request(url, { etag, lastModified }, deadline);
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      if (!res.location) throw new FetchError('The server sent a redirect with no address');
      url = normalizeUrl(new URL(res.location, url).href);
      continue;
    }
    return { ...res, url: url.href };
  }
  throw new FetchError('Too many redirects');
}

function request(url, { etag, lastModified }, deadline) {
  return new Promise((resolveP, rejectP) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return rejectP(new FetchError('The server took too long to answer'));
    // The socket timeout below only catches a stalled connection; this caps the
    // whole exchange, including a slow trickle of data.
    const timer = setTimeout(() => req.destroy(new FetchError('The server took too long to answer')), remaining);
    const resolve = (v) => { clearTimeout(timer); resolveP(v); };
    const reject = (e) => { clearTimeout(timer); rejectP(e); };
    const headers = { 'User-Agent': USER_AGENT, Accept: 'text/calendar, */*;q=0.5', 'Accept-Encoding': 'gzip, deflate, br' };
    if (etag) headers['If-None-Match'] = etag;
    if (lastModified) headers['If-Modified-Since'] = lastModified;
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.get(url, { headers, lookup: guardedLookup, timeout: remaining }, (res) => {
      const status = res.statusCode;
      const done = (body) => resolve({
        status, body, location: res.headers.location,
        etag: res.headers.etag || null, lastModified: res.headers['last-modified'] || null,
      });
      if ([301, 302, 303, 307, 308, 304].includes(status)) { res.resume(); return done(''); }
      if (status < 200 || status >= 300) { res.resume(); return reject(new FetchError(`The server answered ${status}`)); }
      if (Number(res.headers['content-length']) > MAX_BYTES) { res.destroy(); return reject(new FetchError('That calendar is too big (over 5 MB)')); }

      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      const stream = enc === 'gzip' ? res.pipe(zlib.createGunzip())
        : enc === 'deflate' ? res.pipe(zlib.createInflate())
        : enc === 'br' ? res.pipe(zlib.createBrotliDecompress())
        : res;
      const chunks = [];
      let size = 0;
      stream.on('data', (c) => {
        size += c.length;
        if (size > MAX_BYTES) { req.destroy(); stream.destroy(); reject(new FetchError('That calendar is too big (over 5 MB)')); }
        else chunks.push(c);
      });
      stream.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
      stream.on('error', () => reject(new FetchError("Couldn't read the server's answer")));
    });
    req.on('timeout', () => req.destroy(new FetchError('The server took too long to answer')));
    req.on('error', (e) => reject(e instanceof FetchError ? e : new FetchError(`Couldn't connect: ${e.code || e.message}`)));
  });
}
