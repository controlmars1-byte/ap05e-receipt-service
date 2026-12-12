'use strict';
const crypto=require('node:crypto');
const HASH=x=>"'sha256-"+crypto.createHash('sha256').update(x.replace(/\r\n?/g,'\n'),'utf8').digest('base64')+"'";
function dashboardPolicy(html){
 // Only hash trusted, shipped dashboard source. Never hash DB or user input.
 const scripts=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(m=>HASH(m[1]));
 const handlers=[...html.matchAll(/\son[a-z]+\s*=\s*"([^"]*)"/gi)].map(m=>HASH(m[1]));
 const all=[...new Set([...scripts,...handlers])].join(' ');
 const attrs=[...new Set(handlers)].join(' ');
 return "default-src 'none'; script-src 'unsafe-hashes' "+all+"; script-src-attr 'unsafe-hashes' "+attrs+"; style-src 'unsafe-inline'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
}
module.exports={dashboardPolicy};
