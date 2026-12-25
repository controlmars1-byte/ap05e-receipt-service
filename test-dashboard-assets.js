'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {once} = require('node:events');
const {createHash} = require('node:crypto');
const {server} = require('./server');

test('compressed dashboard and matching cached Three.js engine', async t => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = (path, encoding) => fetch(base + path, {headers:{'Accept-Encoding':encoding}});
  const response = await get('/hub/dashboard?view=classic', 'gzip');
  assert.equal(response.headers.get('content-encoding'), 'gzip');
  const html = await response.text();
  assert.ok(html.length < 400000);
  const plain = await get('/hub/ui', 'identity');
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(await plain.text(), html);
  const asset = await get('/hub/desk-three-r170.min.js', 'gzip');
  assert.match(asset.headers.get('cache-control'), /max-age=/);
  const hash = 'sha256-' + createHash('sha256').update(Buffer.from(await asset.arrayBuffer())).digest('base64');
  assert.ok(html.includes("engine.integrity='" + hash + "'"));
  assert.ok(response.headers.get('content-security-policy').includes("'" + hash + "'"));
  assert.ok(html.includes('id="desk-owner"'));
});
