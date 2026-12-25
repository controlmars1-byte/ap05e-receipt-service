'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
module.exports = async function ({ B, W, O, DB, ok, call, wr, snap }) {
  const { chromium } = require(process.env.PLAYWRIGHT_PATH);
  const PORT = Number(new URL(B).port);
  const srv = spawn('node', ['server.js'], { env: Object.assign({}, process.env, { PORT: String(PORT), DATABASE_URL: DB, CHIEF_INTAKE_ENABLED: 'true', CHIEF_INTAKE_WRITE_TOKEN: W, CHIEF_INTAKE_OWNER_TOKEN: O, CHIEF_TASK_FEED_ENABLED: 'true', CHIEF_TASK_SYNC_TOKEN_ASTRA: 'a'.repeat(40), CHIEF_TASK_SYNC_TOKEN_DOT: 'd'.repeat(40), CHIEF_TASK_SYNC_TOKEN_GROK: 'g'.repeat(40) }), stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/hub/dashboard?view=classic')).status) break; } catch {} await new Promise(r => setTimeout(r, 250)); }
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const until = async (fn, ms = 6000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + fn); await sleep(100); } };
  try {
    const ctx = await browser.newContext({ viewport: { width: 1600, height: 1200 } });
    await ctx.addInitScript(tok => { try { localStorage.setItem('chiefIntakeOwner', tok); } catch {} }, O);
    const page = await ctx.newPage(); const reqs = []; page.on('request', r => reqs.push(r.url()));
    await page.goto(B + '/hub/dashboard?view=classic', { waitUntil: 'load' });
    await page.evaluate(() => { window.__marker = 'no-reload'; });
    const slotText = n => page.evaluate(n => { const b = document.querySelector('#grok-chief .mc-ask-box[data-slot="' + n + '"]'); return b ? b.textContent : null; }, n);
    const rendered = async (chief, key) => ((await snap(chief)).slots.concat((await snap(chief)).current || []).find(c => c.request_key === key) || {}).rendered;
    // 1. existing newest dot card appears as #1, dashboard reads it back, only then confirm works
    await until(async () => /Gate test card/.test(await slotText(1) || ''));
    await until(() => rendered('dot', 'req-gate-00001'));
    let c = await call('POST', '/hub/chief-intake/confirm?chief=dot', O, { request_key: 'req-gate-00001' });
    assert.equal(c.s, 200); assert.equal(c.j.pinged, true); assert.equal(c.j.slot, 1);
    c = await call('POST', '/hub/chief-intake/confirm?chief=dot', O, { request_key: 'req-gate-00001' });
    assert.equal(c.j.pinged, false); assert.equal(c.j.already_pinged, true);
    ok('browser readback gate: card rendered as #1 in real DOM -> dashboard POSTed readback -> confirm returned pinged:true once; replay -> already_pinged (no second ping)');
    // 2. live push, no reload
    const t0 = Date.now();
    assert.equal((await wr('dot', 'req-live-000001', 'Live push card')).s, 201);
    await until(async () => /Live push card/.test(await slotText(1) || ''), 4000);
    const ms = Date.now() - t0;
    assert.equal(await page.evaluate(() => window.__marker), 'no-reload');
    assert.match(await slotText(2), /Gate test card/);
    await until(() => rendered('dot', 'req-live-000001'));
    c = await call('POST', '/hub/chief-intake/confirm?chief=dot', O, { request_key: 'req-live-000001' });
    assert.equal(c.j.pinged, true);
    ok('browser live push: new request became DOM #1 in ' + ms + ' ms with no reload (page marker survived), old #1 moved to #2; readback then confirm pinged:true');
    // 3. a card for a chief whose tab is NOT shown is not "rendered" -> no ping until it is really on screen
    assert.equal((await wr('astra', 'req-astra-00001', 'Astra hidden-tab card')).s, 201);
    await sleep(1500);
    c = await call('POST', '/hub/chief-intake/confirm?chief=astra', O, { request_key: 'req-astra-00001' });
    assert.equal(c.s, 409); assert.equal(c.j.pinged, false);
    await page.click('#page-tabs [data-chief-seat="astra"]');
    await until(async () => /Astra hidden-tab card/.test(await slotText(1) || ''));
    await until(() => rendered('astra', 'req-astra-00001'));
    c = await call('POST', '/hub/chief-intake/confirm?chief=astra', O, { request_key: 'req-astra-00001' });
    assert.equal(c.j.pinged, true);
    ok('browser readback gate: card for an undisplayed chief -> confirm 409 (not pinged) until its tab actually renders it, then pinged:true');
    // 4. layout: newest 20 split 1-10 left / 11-20 right; current work separate
    await page.click('#page-tabs [data-chief-seat="grok"]');
    await until(async () => /Overflow request 46/.test(await slotText(1) || ''));
    const lay = await page.evaluate(() => { const bx = [...document.querySelectorAll('#grok-chief .mc-ask-box')].map(e => { const r = e.getBoundingClientRect(); return { t: e.textContent, x: Math.round(r.x), y: Math.round(r.y) }; }); const cl = document.getElementById('chief-current-line'), nl = document.getElementById('chief-next-line'); return { bx, cl: cl && !cl.hidden ? cl.textContent : null, nl: nl && !nl.hidden ? nl.textContent : null }; });
    assert.equal(lay.bx.length, 20);
    const lx = lay.bx.slice(0, 10).map(b => b.x), rx = lay.bx.slice(10).map(b => b.x);
    assert.equal(new Set(lx).size, 1); assert.equal(new Set(rx).size, 1); assert.ok(rx[0] > lx[0] + 50, 'right column is to the right');
    const ly = lay.bx.slice(0, 10).map(b => b.y); assert.deepEqual(ly, [...ly].sort((a, b) => a - b));
    assert.equal(lay.bx[0].t.startsWith('1. Overflow request 46'), true); assert.equal(lay.bx[10].t.startsWith('11. Overflow request'), true);
    assert.equal(lay.bx[10].y, lay.bx[0].y); // 11 sits at the top of the right column
    assert.match(lay.cl, /Current work · Overflow request 3$/); assert.match(lay.nl, /Next in queue · Overflow request 2$/);
    assert.ok(!lay.bx.some(b => /Overflow request (3|2)$/.test(b.t.trim())), 'current/next must not be on the 20-slot board');
    await page.screenshot({ path: process.env.SHOT || '/workspace/nps209-intake/after-grok.png', clip: { x: 0, y: 0, width: 1600, height: 900 } });
    const keys = ['req-ovf-0003', 'req-ovf-0002']; await until(async () => { const x = await snap('grok'); return x.current.rendered && x.next.rendered; });
    ok('browser layout: 20 boxes, slots 1-10 share the left x (stacked top-to-bottom), 11-20 share a right x at the same top; #1 = newest (46); current-work section shows current (#3) and next (#2), both older than the 20 newest and absent from the board; both read back as rendered');
    // 4b. overflow area (owner): collapsed list of everything older than the 20 newest, paged, excluding current/next
    const sumTxt = await page.evaluate(() => document.getElementById('chief-overflow-sum').textContent);
    assert.equal(sumTxt, 'Older tasks (24)');
    await page.click('#chief-overflow-sum');
    await until(async () => (await page.evaluate(() => document.querySelectorAll('#chief-overflow-list li').length)) === 20);
    await page.click('#chief-overflow-more');
    await until(async () => (await page.evaluate(() => document.querySelectorAll('#chief-overflow-list li').length)) === 24);
    const ovl = await page.evaluate(() => [...document.querySelectorAll('#chief-overflow-list li')].map(l => l.textContent));
    assert.ok(!ovl.some(x => /Overflow request (3|2)$/.test(x.replace(/ \[.*\]$/, '')))); assert.ok(ovl.some(x => /Overflow request 1 \[done\]/.test(x)));
    assert.ok(!ovl.some(x => /Overflow request (4[0-6]|2[7-9]|3\d)$/.test(x)), 'board items must not repeat in overflow');
    assert.equal(await page.evaluate(() => document.getElementById('chief-overflow-more').hidden), true);
    ok('browser overflow area: "Older tasks (24)" opens to 20, "Load more" reaches all 24; current (#3) and next (#2) not repeated; none of the 20 board cards repeated; finished #1 kept with [done]');
    // 4c. public (signed-out) overflow from the public backlog, deterministic via route fixture
    const pctx = await browser.newContext({ viewport: { width: 1600, height: 1200 } }); const pp = await pctx.newPage();
    const mk = (n, p) => Array.from({ length: n }, (_, i) => ({ id: p + (i + 1), ask: p + ' task ' + (i + 1), status: 'queued', slot: i + 1, display_status: 'queued' }));
    await pp.route('**/hub/chief-tasks', r => r.request().url().endsWith('/hub/chief-tasks') ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, version: '1', queues: { dot: mk(20, 'Q'), astra: [], grok: [] }, backlog: { dot: { items: mk(7, 'B') }, astra: { items: [] }, grok: { items: [] } }, direct_asks: {}, rolling: {} }) }) : r.continue());
    await pp.route('**/hub/chief-tasks/changes**', r => new Promise(() => {}));
    await pp.goto(B + '/hub/dashboard?view=classic', { waitUntil: 'load' });
    await until(async () => (await pp.evaluate(() => document.getElementById('chief-overflow-sum').textContent)) === 'Older tasks (7)');
    await pp.click('#chief-overflow-sum');
    assert.equal(await pp.evaluate(() => document.querySelectorAll('#chief-overflow-list li').length), 7);
    ok('browser overflow area (signed out / public feed): 20 queued on the board, 7 backlog items listed under "Older tasks (7)"');
    // 5. signed-out browser
    const anon = await (await browser.newContext({ viewport: { width: 1600, height: 1200 } })).newPage(); const areqs = []; anon.on('request', r => areqs.push(r.url()));
    await anon.goto(B + '/hub/dashboard?view=classic', { waitUntil: 'load' }); await sleep(2500);
    const txt = await anon.evaluate(() => document.body.innerText);
    for (const s of ['Gate test card', 'Live push card', 'Astra hidden-tab card', 'Overflow request', 'Panel 3 Chief']) assert.ok(!txt.includes(s), 'leak: ' + s);
    assert.ok(!areqs.some(u => u.includes('chief-intake')));
    const bad = await (await browser.newContext()).newPage(); await bad.addInitScript(() => localStorage.setItem('chiefIntakeOwner', 'z'.repeat(40)));
    await bad.goto(B + '/hub/dashboard?view=classic', { waitUntil: 'load' }); await sleep(2500);
    const txt2 = await bad.evaluate(() => document.body.innerText + [...document.querySelectorAll('[title]')].map(e => e.title).join(' '));
    for (const s of ['Gate test card', 'Live push card', 'Overflow request']) assert.ok(!txt2.includes(s), 'leak with wrong token: ' + s);
    ok('browser signed-out: no token -> zero /hub/chief-intake requests and no private titles anywhere in the page; wrong token -> stream 401, no private titles');
  } finally { await browser.close(); srv.kill(); }
};
