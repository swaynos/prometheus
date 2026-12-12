import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnMcpClient } from './helpers.mjs';

test('successful pages expose bounded, redacted background access failures without replay', async () => {
  const hits = [];
  const api = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    hits.push(url.pathname);
    res.writeHead(Number(url.pathname.split('/').at(-1)), {
      'access-control-allow-origin': '*',
      'content-type': 'text/plain',
    });
    res.end('PRIVATE_RESPONSE_BODY');
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${api.address().port}`;
  const site = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    if (req.url === '/clean') return res.end('<h1>Clean</h1>');
    res.end(`<!doctype html><h1>Login</h1><script>
      (async () => {
        const paths = ['/auth/401', '/auth/403', '/auth/500', '/auth/403'];
        if (location.pathname === '/many') {
          paths.length = 0;
          for (let i = 0; i < 25; i++) paths.push('/endpoint-' + i + '/403');
        }
        for (const path of paths) {
          await fetch(${JSON.stringify(apiBase)} + path + '?token=PRIVATE_QUERY#PRIVATE_FRAGMENT');
        }
        document.body.insertAdjacentHTML('beforeend', '<p id="done">Done</p>');
      })();
    </script>`);
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${site.address().port}`;
  const c = spawnMcpClient({
    PROMETHEUS_BROWSER_CHANNEL: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL || 'default',
  });
  try {
    const result = c.textOf(await c.call('browser_navigate', { url: base }));
    assert.match(result, /status 200/);
    await c.call('browser_wait_for', { selector: '#done' });
    const text = c.textOf(await c.call('browser_status'));
    const status = JSON.parse(text);
    assert.equal(status.lastDenial, undefined, 'API failure is not document denial');
    assert.deepEqual(status.backgroundAccessFailures, [
      { url: `${apiBase}/auth/401`, status: 401, resourceType: 'fetch' },
      { url: `${apiBase}/auth/403`, status: 403, resourceType: 'fetch' },
    ]);
    assert.doesNotMatch(text, /PRIVATE_QUERY|PRIVATE_FRAGMENT|PRIVATE_RESPONSE_BODY/);
    assert.deepEqual(hits, ['/auth/401', '/auth/403', '/auth/500', '/auth/403']);

    await c.call('browser_navigate', { url: `${base}/clean` });
    assert.equal(JSON.parse(c.textOf(await c.call('browser_status'))).backgroundAccessFailures, undefined);
    await c.call('browser_navigate', { url: `${base}/many` });
    await c.call('browser_wait_for', { selector: '#done' });
    const bounded = JSON.parse(c.textOf(await c.call('browser_status'))).backgroundAccessFailures;
    assert.equal(bounded.length, 20);
    assert.equal(bounded[0].url, `${apiBase}/endpoint-5/403`);
    await c.call('browser_close');
    assert.equal(JSON.parse(c.textOf(await c.call('browser_status'))).backgroundAccessFailures, undefined);
  } finally {
    await c.close();
    for (const server of [site, api]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
});
