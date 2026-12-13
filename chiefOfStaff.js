'use strict';
// Chief of Staff state (13 Dec 2026): exactly ONE active chief. Single source of truth = /workspace/notes/.chief-of-staff.json on the box,
// mirrored to chief-backlog/chief-of-staff.json in the repo (persists across Render deploys; updated through the GitHub contents API when a token is configured).
// GET /hub/chief-of-staff -> state. POST /hub/chief-of-staff {seat:'grok'|'dot'|'astra'|'claude'} (or chief name) -> switch (the dashboard tab click is the only switch).
const fs=require('fs');const path=require('path');
const clock=require('./boardClock');
const SEATS={
  grok:{active_chief:'Master Bot',board:'Chief of Grok',lane:6},
  dot:{active_chief:'Chief Dot',board:'Chief of Dots',lane:3},
  astra:{active_chief:'Chief of ChatGPT',board:'Chief of ChatGPT',lane:1},
  claude:{active_chief:'Chief of Claude',board:'Chief of Claude',lane:8},
};
const REPO_FILE=path.join(__dirname,'chief-backlog','chief-of-staff.json');
const boxFile=()=>process.env.CHIEF_OF_STAFF_PATH||'/workspace/notes/.chief-of-staff.json';
function build(seat,at){const s=SEATS[seat];const d=at?new Date(at):new Date();return {active_chief:s.active_chief,seat,board:s.board,lane:s.lane,updated_at:d.toISOString(),updated_aedt:clock.label(d.getTime())};}
function load(){try{const j=JSON.parse(fs.readFileSync(REPO_FILE,'utf8'));if(j&&SEATS[j.seat])return Object.assign(build(j.seat,j.updated_at),{updated_at:j.updated_at||new Date().toISOString(),updated_aedt:j.updated_aedt||clock.label(Date.parse(j.updated_at)||Date.now())});}catch{}return build('grok');}
let state=load();
function resolve(v){if(!v)return null;const s=String(v).trim().toLowerCase();if(SEATS[s])return s;if(s==='chatgpt'||s==='chief of chatgpt')return 'astra';if(s==='claude'||s==='chief of claude')return 'claude';if(s==='dots'||s==='chief of dots'||s==='chief dot')return 'dot';if(s==='master bot'||s==='chief of grok')return 'grok';return null;}
function persist(st){
  const out={box:false,repo:false,github:false};const body=JSON.stringify(st,null,2)+'\n';
  try{const p=boxFile();if(fs.existsSync(path.dirname(p))){fs.writeFileSync(p,body,{mode:0o644});out.box=true;}}catch{}
  try{fs.writeFileSync(REPO_FILE,body);out.repo=true;}catch{}
  const tok=process.env.CHIEF_GITHUB_TOKEN||process.env.GITHUB_TOKEN;
  if(tok&&typeof fetch==='function'){
    const repo=process.env.CHIEF_GITHUB_REPO||'controlmars1-byte/ap05e-receipt-service';const api='https://api.github.com/repos/'+repo+'/contents/chief-backlog/chief-of-staff.json';
    const h={Authorization:'Bearer '+tok,Accept:'application/vnd.github+json','User-Agent':'ap05e-receipt-service'};
    (async()=>{try{const cur=await fetch(api+'?ref=main',{headers:h});const sha=cur.ok?(await cur.json()).sha:undefined;
      await fetch(api,{method:'PUT',headers:Object.assign({'Content-Type':'application/json'},h),body:JSON.stringify({message:'Chief of Staff -> '+st.board+' [skip ci]',content:Buffer.from(body).toString('base64'),sha,branch:'main'})});}catch{}})();
    out.github='queued';
  }
  return out;
}
function get(){return Object.assign({ok:true},state);}
function set(v){const seat=resolve(v);if(!seat)return {ok:false,error:'unknown chief'};state=build(seat);const p=persist(state);return Object.assign({ok:true,persisted:p},state);}
function sameOrigin(req){const o=req.headers.origin;if(!o)return true;try{return new URL(o).host===req.headers.host;}catch{return false;}}
async function route({req,res,p,send,readJson}){
  if(p!=='/hub/chief-of-staff')return false;
  const headers={'Cache-Control':'no-store, private','X-Content-Type-Options':'nosniff'};
  if(req.method==='GET'){send(res,200,get(),headers);return true;}
  if(req.method==='POST'){
    if(!sameOrigin(req)){send(res,403,{ok:false,error:'cross-origin switch refused'},headers);return true;}
    let b={};try{b=(await readJson(req))||{};}catch{}
    const r=set(b.seat||b.chief||b.active_chief);send(res,r.ok?200:400,r,headers);return true;
  }
  send(res,405,{ok:false,error:'method not allowed'},headers);return true;
}
module.exports={SEATS,get,set,route,resolve,_reset:()=>{state=load();}};
