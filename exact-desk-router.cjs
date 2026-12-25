'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const PAGE = '/hub/dashboard';
const IMAGE = '/hub/approved-desk.png';
const HTML_SHA256 = '47d8e747b9d546d4074434a53635a546db53ab646f1a2a08c028b31afdb1717d';
const IMAGE_SHA256 = '1d3994bb6db676b954d104b52ec142b8317a35d912bf1d85d1a7498fb1112d69';
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const CSP = "default-src 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; frame-ancestors 'none'; connect-src 'none'; img-src 'self'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'none'";
function createExactDeskHandler({directory=path.join(__dirname,'exact-desk')}={}) {
  let page=null, image=null;
  try {
    const html = fs.readFileSync(path.join(directory,'index.html'));
    const png = fs.readFileSync(path.join(directory,'approved-desk.png'));
    if(sha(html)!==HTML_SHA256 || sha(png)!==IMAGE_SHA256) throw Error('Unverified native assets');
    page=html;image=png;
  } catch { /* Preserve existing routes if either exact, verified file is missing. */ }
  return function exactDesk(req,res,p,url) {
    if(!page||!image||!['GET','HEAD'].includes(req.method))return false;
    let body,type;
    if(p===PAGE && url.searchParams.get('view')===null){body=page;type='text/html; charset=utf-8';}
    else if(p===IMAGE){body=image;type='image/png';}
    else return false;
    res.writeHead(200,{'Content-Type':type,'Content-Length':String(body.length),'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Robots-Tag':'noindex, noarchive','Content-Security-Policy':CSP});
    res.end(req.method==='HEAD'?undefined:body);
    return true;
  };
}
module.exports={createExactDeskHandler};
