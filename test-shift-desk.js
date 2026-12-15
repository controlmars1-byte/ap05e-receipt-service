'use strict';
// Shift Desk on a throwaway state dir with stand-in chat and Mira CLIs (no real room, no real agent turn):
// nobody on duty asks once, "Switch to …" sets the one agent, each message is handed out once to that agent only,
// @-mentions are left to Mira, agents' own lines are never work, hold and an active queue worker both wait.
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path'); const { spawnSync } = require('child_process');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-desk-'));
const QD = path.join(tmp, 'queue'); const CD = path.join(tmp, 'chat'); const ROOM = 'g-test';
fs.mkdirSync(QD, { recursive: true }); fs.mkdirSync(path.join(CD, 'rooms', ROOM), { recursive: true });
const U = 'usr_owner';
fs.writeFileSync(path.join(CD, 'rooms', ROOM, 'room.json'), JSON.stringify({ id: ROOM, createdBy: U }));
fs.writeFileSync(path.join(QD, 'report.json'), JSON.stringify({ room: ROOM, port: 1 }));
const LOG = path.join(tmp, 'room.jsonl'); const CALLS = path.join(tmp, 'calls.jsonl');
fs.writeFileSync(LOG, JSON.stringify({ seq: 1, kind: 'room', by: U }) + '\n');

// stand-in chat CLI: read --format jsonl / post --reply --name --cid --json -
const chatBin = path.join(tmp, 'chat.js');
fs.writeFileSync(chatBin, `#!/usr/bin/env node
const fs=require('fs');const a=process.argv.slice(2);const LOG=${JSON.stringify(LOG)};
const lines=()=>fs.readFileSync(LOG,'utf8').trim().split('\\n').map(JSON.parse);
const o=k=>{const i=a.indexOf('--'+k);return i>=0?a[i+1]:undefined};
if(a[0]==='read'){process.stdout.write(lines().slice(-Number(o('last')||50)).map(l=>JSON.stringify(l)).join('\\n')+'\\n');}
else if(a[0]==='post'){const t=fs.readFileSync(0,'utf8');const ls=lines();const dup=ls.find(l=>l.cid&&l.cid===o('cid'));
 if(dup){console.log(JSON.stringify({ok:true,seq:dup.seq,address:'${ROOM}#'+dup.seq}));process.exit(0);}
 const seq=ls[ls.length-1].seq+1;fs.appendFileSync(LOG,JSON.stringify({seq,kind:'message',by:'a-grok--x',name:o('name'),reply:Number(o('reply'))||undefined,cid:o('cid'),text:t})+'\\n');
 console.log(JSON.stringify({ok:true,seq,address:'${ROOM}#'+seq}));}
else process.exit(3);`);
// stand-in mirasim: ui-cli prompt/send answer at once, rename ok
const uiBin = path.join(tmp, 'mirasim.js');
fs.writeFileSync(uiBin, `#!/usr/bin/env node
const fs=require('fs');const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(CALLS)},JSON.stringify(a)+'\\n');
const o=k=>{const i=a.indexOf('--'+k);return i>=0?a[i+1]:undefined};const v=a[3];
if(v==='prompt'||v==='send'){const t=o('text');const m=/message #(\\d+)/.exec(t);
 console.log(JSON.stringify({sessionKey:o('session')||(o('agent')+':S1'),settled:true,text:'ANSWER from '+(o('agent')||o('session'))+' to #'+(m&&m[1])}));}
else console.log('{}');`);
fs.chmodSync(chatBin, 0o755); fs.chmodSync(uiBin, 0o755);

const env = Object.assign({}, process.env, { TEAM_QUEUE_DIR: QD, MIRASIM_CHAT_DIR: CD, MIRASIM_CHAT_BIN: chatBin, MIRASIM_BIN: uiBin, TEAM_DESK: 'off', TEAM_REPORT: 'off' });
const cli = path.join(__dirname, 'scripts', 'team-autopilot.js');
const tick = () => { const r = spawnSync(process.execPath, [cli, 'tick', '--trigger', 'test'], { env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout).shift_desk; };
const say = (text, extra) => { const ls = fs.readFileSync(LOG, 'utf8').trim().split('\n').map(JSON.parse); const seq = ls[ls.length - 1].seq + 1;
  fs.appendFileSync(LOG, JSON.stringify(Object.assign({ seq, kind: 'message', by: U, text }, extra || {})) + '\n'); return seq; };
const room = () => fs.readFileSync(LOG, 'utf8').trim().split('\n').map(JSON.parse);
const calls = () => (fs.existsSync(CALLS) ? fs.readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []).filter(c => c[3] === 'prompt' || c[3] === 'send');
const desk = () => JSON.parse(fs.readFileSync(path.join(QD, 'queue.json'), 'utf8')).shift;
const settle = () => { for (let i = 0; i < 100 && desk().handling; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); assert.equal(desk().handling, null, 'desk turn finished'); };

// 1. nobody on duty: asked once, nothing handed out; agent lines are never work
fs.appendFileSync(LOG, JSON.stringify({ seq: 2, kind: 'message', by: 'ai-developer', text: 'setup note' }) + '\n');
const m1 = say('Shift Desk Gemini test 01');
assert.equal(tick().desk, 'no agent on duty');
assert.equal(room().filter(l => l.reply === m1 && /Nobody is on duty/.test(l.text)).length, 1);
tick(); assert.equal(room().filter(l => /Nobody is on duty/.test(l.text || '')).length, 1, 'asked once only');
assert.equal(calls().length, 0);

// 2. Switch to Gemini: confirmed, the waiting message goes to Gemini only, answer posted as a reply
const s1 = say('Switch to Gemini');
let t = tick(); assert.equal(t.on_duty, 'GEMINI'); assert.match(t.desk, /handing #3 to Gemini/);
assert.ok(room().some(l => l.reply === s1 && /Gemini is on duty now/.test(l.text)));
settle();
assert.equal(calls().length, 1); assert.equal(calls()[0][calls()[0].indexOf('--agent') + 1], 'antigravity');
const a1 = room().find(l => l.reply === m1 && / \(on duty\): ANSWER/.test(l.text)); assert.ok(a1, 'Gemini answer is a reply to the message');
assert.equal(a1.name, 'Gemini · Shift Desk');
assert.equal(desk().handled.find(h => h.seq === m1).ok, true);
tick(); tick(); assert.equal(calls().length, 1, 'never handed out twice');

// 3. Switch to Astra; an @-mention is left to Mira; only Astra gets the work message, on gpt-6.3-astra
say('Switch to Astra');
say('@Grok Bot hello', { mentions: ['ai-grok'] });
const m2 = say('Shift Desk Astra test 01');
t = tick(); assert.equal(t.on_duty, 'ASTRA'); settle();
assert.equal(calls().length, 2); const c2 = calls()[1];
assert.equal(c2[c2.indexOf('--agent') + 1], 'codex'); assert.equal(c2[c2.indexOf('--model') + 1], 'gpt-6.3-astra');
assert.ok(room().some(l => l.reply === m2 && /Astra \(on duty\): ANSWER from codex to #/.test(l.text)));

// 4. second message to the same agent reuses its session; two waiting messages go one at a time
say('Switch to Grok');
const m3 = say('Shift Desk Grok test 01'); const m4 = say('second for grok');
tick(); settle(); assert.equal(calls().length, 3); assert.equal(calls()[2][calls()[2].indexOf('--assistant') + 1], 'ai-grok');
tick(); settle(); assert.equal(calls().length, 4); assert.equal(calls()[3][3], 'send', 'same Grok session continued');
assert.ok(room().some(l => l.reply === m3) && room().some(l => l.reply === m4 && / \(on duty\): ANSWER/.test(l.text)));

// 5. hold on and an active queue worker both make the desk wait
spawnSync(process.execPath, [cli, 'hold', 'on', 'test'], { env });
say('held message'); assert.equal(tick().desk, 'hold on'); assert.equal(calls().length, 4);
spawnSync(process.execPath, [cli, 'hold', 'off'], { env });
process.env.TEAM_QUEUE_DIR = QD; const q = require('./teamQueue');
q.withLock(s => q.addTask(s, { id: 'X', title: 'X', workspace: 'Agent Desk Hub v2 Test', plan: [{ owner: 'LOCAL_QWEN', action: 'format' }], inputs: [] }));
const k = q.withLock(s => q.planTick(s, { trigger: 'test' })); assert.equal(k.start[0].task_id, 'X'); q.withLock(s => q.setPid(s, 'X', k.start[0].run_id, process.pid));
const busy = spawnSync(process.execPath, [cli, 'tick'], { env, encoding: 'utf8' }); assert.match(String(busy.stdout), /one worker at a time/, busy.stderr);
assert.equal(calls().length, 4, 'no desk turn while a queue worker is active');

console.log('shift desk: all checks passed');
