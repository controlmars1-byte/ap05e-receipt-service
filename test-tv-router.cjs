'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createPublicTvHandler} = require('./tv-router.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'public-demo-route-test-'));
try {
  const fixtureFile = path.join(tmp, 'test.html');
  const script = 'void 0;';
  const body = Buffer.from('<p>Public TV demo · no live data</p><p>Synthetic preview · read-only · not connected</p><script>' + script + '</script>');
  const sha = (contents, encoding) => crypto.createHash('sha256').update(contents).digest(encoding);
  fs.writeFileSync(fixtureFile, body);

  function request(handler, method, entry) {
    const url = new URL(entry, 'http://fixture.test');
    const out = {};
    const res = {writeHead(status, headers) {out.status = status; out.headers = headers;}, end(contents) {out.body = contents;}};
    out.handled = handler({method}, res, url.pathname, url);
    return out;
  }

  const cfg = {enabled: true, fixtureFile, fixtureSha256: sha(body, 'hex')};
  const handle = createPublicTvHandler(cfg);
  const entry = '/hub/dashboard#example-bookmark';
  const result = request(handle, 'GET', entry);
  assert.equal(result.handled, true);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, body);
  assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.match(result.headers['Content-Security-Policy'], /connect-src 'none'/);
  assert.ok(result.headers['Content-Security-Policy'].includes("'sha256-" + sha(script, 'base64') + "'"));
  assert.equal(request(handle, 'HEAD', entry).body, undefined);
  assert.equal(request(handle, 'GET', '/hub/dashboard?view=robot').status, 200);

  for (const passThrough of ['/hub/dashboard?view=classic#example-bookmark', '/hub/dashboard?view=unexpected', '/hub/ui', '/hub/overnight', '/hub/state', '/hub/block-queue', '/hub/receipt']) {
    assert.deepEqual(request(handle, 'GET', passThrough), {handled:false});
  }
  assert.deepEqual(request(handle, 'POST', entry), {handled:false});

  const invalidLabel = Buffer.from('<script>void 0;</script>');
  fs.writeFileSync(fixtureFile, invalidLabel);
  for (const inactive of [{}, {...cfg, enabled:false}, {...cfg, fixtureFile:path.join(tmp,'missing')}, cfg, {...cfg, fixtureSha256:sha(invalidLabel,'hex')}]) {
    assert.deepEqual(request(createPublicTvHandler(inactive), 'GET', entry), {handled:false});
  }
  console.log('public TV adapter: verified opt-in, legacy passthrough, digest, CSP, HEAD and invalid-input fallback');
} finally {
  fs.rmSync(tmp, {recursive:true, force:true});
}
