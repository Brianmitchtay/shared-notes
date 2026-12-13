import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { isPublicAddress, normalizeUrl, safeFetch, FetchError } from '../lib/safe-fetch.js';

test('private, local and special addresses are not public', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::a00:1']) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
});

test('webcal becomes https; other schemes and credentials are refused', () => {
  assert.equal(normalizeUrl('webcal://example.com/a.ics').href, 'https://example.com/a.ics');
  assert.equal(normalizeUrl(' https://example.com/a.ics ').href, 'https://example.com/a.ics');
  for (const bad of ['file:///etc/passwd', 'ftp://example.com/a', 'gopher://x', 'not a url', 'https://u:p@example.com/']) {
    assert.throws(() => normalizeUrl(bad), FetchError, bad);
  }
});

// A real server on this machine stands in for an internal service.
function localServer(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s));
  });
}

test('URLs that reach this machine are refused, by IP or by name', async (t) => {
  const s = await localServer((req, res) => res.end('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'));
  t.after(() => s.close());
  const port = s.address().port;
  for (const url of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://[::1]:${port}/`, `http://0.0.0.0:${port}/`]) {
    await assert.rejects(safeFetch(url), FetchError, url);
  }
});

test('the cloud metadata address is refused', async () => {
  await assert.rejects(safeFetch('http://169.254.169.254/latest/meta-data/'), FetchError);
});
