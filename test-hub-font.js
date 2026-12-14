'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const hubFont = require('./hubFont');
const { dashboardPolicy } = require('./dashboardSecurity');

assert.equal(hubFont.resolveSteps(undefined, undefined), hubFont.DEFAULT_STEPS);
assert.equal(hubFont.resolveSteps('', ''), hubFont.DEFAULT_STEPS);
assert.equal(hubFont.resolveSteps('3', undefined), 3);
assert.equal(hubFont.resolveSteps('4', '0'), 0);
assert.equal(hubFont.resolveSteps('1', undefined), hubFont.DEFAULT_STEPS);
assert.equal(hubFont.resolveSteps('big', '2'), 2);
assert.equal(hubFont.resolveSteps(' 4 ', null), 4);
assert.equal(hubFont.parseStep('5'), null);

assert.equal(hubFont.bumpFontSize('14px'), 'calc(14px + var(--hub-font-add, 0px))');
assert.equal(hubFont.bumpFontSize('16px'), 'calc(16px + var(--hub-font-add, 0px))');
assert.equal(hubFont.bumpFontSize('24px'), 'calc(24px + var(--hub-font-add, 0px))');
assert.equal(hubFont.bumpFontSize('1.1rem'), 'calc(1.1rem + var(--hub-font-add, 0px))');
assert.equal(hubFont.bumpFontSize('1em'), '1em');
assert.equal(hubFont.bumpFontSize('100%'), '100%');
assert.equal(hubFont.bumpFontSize('0.85em'), 'calc(0.85em + 0.15 * var(--hub-font-add, 0px))');
assert.equal(hubFont.bumpFontSize('inherit'), 'inherit');
assert.equal(
  hubFont.bumpFontSize('clamp(14px, 1.15vw, 18px)'),
  'clamp(calc(14px + var(--hub-font-add, 0px)), calc(1.15vw + var(--hub-font-add, 0px)), calc(18px + var(--hub-font-add, 0px)))'
);
assert.equal(
  hubFont.bumpFontSize('clamp(14px,1.15vw,18px)'),
  'clamp(calc(14px + var(--hub-font-add, 0px)), calc(1.15vw + var(--hub-font-add, 0px)), calc(18px + var(--hub-font-add, 0px)))'
);
assert.equal(hubFont.bumpFontSize('calc(14px + 2px)'), 'calc((14px + 2px) + var(--hub-font-add, 0px))');
const already = hubFont.bumpFontSize('12px');
assert.equal(hubFont.bumpFontSize(already), already);

const html = fs.readFileSync(require.resolve('./dashboard.html'), 'utf8');
for (const steps of [0, 2, 3, 4]) {
  const out = hubFont.applyHtml(html, steps);
  assert.match(out, new RegExp('data-font-steps="' + steps + '"'));
  assert.match(out, new RegExp('--hub-font-add:' + (steps * 2) + 'px'));
  assert.match(out, /id="hub-font-scale"/);
  assert.equal(out.includes('font-size:20px'), true);
  const script = out.match(/<script id="hub-font-scale">([\s\S]*?)<\/script>/)[1];
  new Function(script);
  const policy = dashboardPolicy(out);
  const scriptSrc = policy.split(';').find(part => part.startsWith(' script-src '));
  assert.ok(scriptSrc);
  assert.ok(!scriptSrc.includes("'unsafe-inline'"));
  const hash = require('node:crypto').createHash('sha256').update(script).digest('base64');
  assert.ok(scriptSrc.includes('sha256-' + hash));
}
assert.throws(() => hubFont.applyHtml(html, 1));

const toggle = fs.readFileSync(require.resolve('./scripts/hub-font-toggle.sh'), 'utf8');
assert.match(toggle, /RENDER_API_KEY/);
assert.doesNotMatch(toggle, /rnd_/);
assert.match(toggle, /srv-dce6nbq9lscs73enrd40/);
assert.match(toggle, /HUB_FONT_STEPS/);
assert.doesNotMatch(toggle, /Bearer [A-Za-z0-9]{8,}/);

console.log('hub font steps ok (default ' + hubFont.DEFAULT_STEPS + ')');
