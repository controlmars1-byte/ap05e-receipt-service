'use strict';
const fs=require('node:fs'), crypto=require('node:crypto');
const PATH='/hub/dashboard';
const digest=(data,encoding)=>crypto.createHash('sha256').update(data).digest(encoding);
function createPublicTvHandler({enabled=false,fixtureFile,fixtureSha256}={}){
 let artifact=null, headers=null;
 if(enabled&&fixtureFile&&typeof fixtureSha256==='string'&&/^[a-f0-9]{64}$/.test(fixtureSha256)){
  try{
   if(!fs.statSync(fixtureFile).isFile()||fs.statSync(fixtureFile).size>256*1024)throw Error('Unsupported asset');
   const data=fs.readFileSync(fixtureFile);
   const markup=data.toString('utf8');
   if(digest(data,'hex')!==fixtureSha256||!markup.includes('Public TV demo · no live data')||!markup.includes('Synthetic preview · read-only · not connected'))throw Error('No verified demo marker');
   const scripts=[...markup.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m=>"'sha256-"+digest(m[1],'base64')+"'");
   if(!scripts.length)throw Error('No verified scripts');
   headers={
    'Content-Type':'text/html; charset=utf-8','Content-Length':String(data.length),'Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Robots-Tag':'noindex, noarchive',
    'Content-Security-Policy':"default-src 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; frame-ancestors 'none'; connect-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src "+scripts.join(' ')
   };
   artifact=data;
  }catch{/* Leave existing legacy routes and fallback in place if the private build input is absent or invalid. */}
 }
 return function maybePublicTv(req,res,path,url){
  const view=url.searchParams.get('view');
  if(!artifact||path!==PATH||!['GET','HEAD'].includes(req.method)||(view!==null&&view!=='robot'))return false;
  res.writeHead(200,headers);res.end(req.method==='HEAD'?undefined:artifact);return true;
 };
}
module.exports={createPublicTvHandler};
