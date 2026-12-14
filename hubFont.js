'use strict';
// One step adds 2px to every specified font-size (px, rem, em, %, vw, clamp()).
// HUB_FONT_STEPS is 0, 2, 3 or 4. 0 is the exact current size.
// DEFAULT_STEPS is what the server uses when HUB_FONT_STEPS is unset.
// The three preview branches differ only by this number.
const DEFAULT_STEPS = 4;
const ALLOWED = new Set([0, 2, 3, 4]);
const ADD_MARK = '--hub-font-add';

function parseStep(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (!/^(0|2|3|4)$/.test(text)) return null;
  return Number(text);
}

// Query wins, then the env var, then this branch's default.
function resolveSteps(envValue, queryValue) {
  const query = parseStep(queryValue);
  if (query !== null) return query;
  const env = parseStep(envValue);
  if (env !== null) return env;
  return DEFAULT_STEPS;
}

function trimNum(n) {
  return String(Math.round(n * 10000) / 10000);
}

function splitCommas(value) {
  const parts = [];
  let depth = 0;
  let buf = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(buf);
      buf = '';
    } else buf += ch;
  }
  parts.push(buf);
  return parts;
}

const LENGTH = /^(-?(?:\d+\.?\d*|\.\d+))(px|rem|em|vw|vh|vmin|vmax|%)$/i;

// Add one --hub-font-add to a single font-size term.
// 1em and 100% already track a bumped parent, so they stay as written.
// A fractional em/% is adjusted so the used size still grows by exactly one add.
function bumpTerm(value) {
  const v = String(value).trim();
  if (!v || v.includes(ADD_MARK)) return v;
  if (/^calc\(/i.test(v)) {
    const inner = v.slice(v.indexOf('(') + 1, v.lastIndexOf(')'));
    return 'calc((' + inner + ') + var(' + ADD_MARK + ', 0px))';
  }
  const match = v.match(LENGTH);
  if (!match) return v;
  const n = parseFloat(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === 'em' || unit === '%') {
    const ratio = unit === '%' ? n / 100 : n;
    const rest = 1 - ratio;
    if (Math.abs(rest) < 1e-9) return v;
    const sign = rest > 0 ? '+' : '-';
    return 'calc(' + v + ' ' + sign + ' ' + trimNum(Math.abs(rest)) + ' * var(' + ADD_MARK + ', 0px))';
  }
  return 'calc(' + v + ' + var(' + ADD_MARK + ', 0px))';
}

// Rewrite one font-size value so it grows by var(--hub-font-add).
// When that variable is 0px the used size matches the original.
function bumpFontSize(value) {
  if (value == null) return value;
  const v = String(value).trim();
  if (!v || v.includes(ADD_MARK)) return v;
  if (/^clamp\(/i.test(v)) {
    const inner = v.slice(v.indexOf('(') + 1, v.lastIndexOf(')'));
    return 'clamp(' + splitCommas(inner).map(part => bumpTerm(part)).join(', ') + ')';
  }
  return bumpTerm(v);
}

// Bigger type stays inside the boxes that already exist. Step 0 does not match.
function fitCss() {
  const on = 'html:not([data-font-steps="0"])';
  return [
    on + ' #grid .card .name,',
    on + ' #grid .card .active-task,',
    on + ' #grid .card .meta,',
    on + ' #grid .card .lane-link-chip,',
    on + ' #grid .pending-tasks > div{overflow:hidden;}',
    on + ' #grid .card .name,',
    on + ' #grid .card .active-task{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;}',
    on + ' #grid .card .meta,',
    on + ' #grid .card .lane-link-chip,',
    on + ' #grid .pending-tasks > div{text-overflow:ellipsis;white-space:nowrap;}',
    on + ' #grok-chief .mc-ask-box,',
    on + ' #grok-chief .mc-ask-box.filled{display:-webkit-box!important;-webkit-box-orient:vertical!important;-webkit-line-clamp:2!important;line-clamp:2!important;overflow:hidden!important;}',
    on + ' #rm-stacked-bars .rm-layer-hdr,',
    on + ' #grok-next-task,',
    on + ' h1,',
    on + ' .grok-section-label{overflow-wrap:anywhere;}',
    on + ' #page-2-wrap td,',
    on + ' #page-2-wrap th,',
    on + ' #sleep-grid .sleep-snap{overflow-wrap:anywhere;}',
    on + ' #hub-color-legend{max-width:100%;overflow:hidden;}',
    on + ' #grid .agent-icon-btn{overflow:hidden;text-overflow:ellipsis;}',
    /* Colored agent/desk names match the 11px card meta around them. The 4-step add still applies once. */
    'html[data-font-steps="4"] #grid .agent-name-label,',
    'html[data-font-steps="4"] #grok-selected-chief{font-size:calc(11px + var(--hub-font-add, 0px))!important;}'
  ].join('');
}

function clientScript() {
  return [
    '(function(){',
    bumpFontSize.toString(),
    bumpTerm.toString(),
    splitCommas.toString(),
    trimNum.toString(),
    'var ADD_MARK=' + JSON.stringify(ADD_MARK) + ';',
    'var LENGTH=' + LENGTH.toString() + ';',
    'function stepsNow(){',
    '  var q=new URLSearchParams(location.search).get("font");',
    '  if(q==="0"||q==="2"||q==="3"||q==="4")return Number(q);',
    '  var a=document.documentElement.getAttribute("data-font-steps");',
    '  if(a==="0"||a==="2"||a==="3"||a==="4")return Number(a);',
    '  return ' + DEFAULT_STEPS + ';',
    '}',
    'function applyVars(steps){',
    '  var root=document.documentElement;',
    '  root.setAttribute("data-font-steps",String(steps));',
    '  root.style.setProperty("--hub-font-steps",String(steps));',
    '  root.style.setProperty("--hub-font-add",(steps*2)+"px");',
    '}',
    'applyVars(stepsNow());',
    'var proto=CSSStyleDeclaration.prototype;',
    'var origSet=proto.setProperty;',
    'proto.setProperty=function(name,value,priority){',
    '  if(String(name||"").toLowerCase()==="font-size"&&value!=null&&String(value).indexOf(ADD_MARK)===-1)value=bumpFontSize(String(value));',
    '  return origSet.call(this,name,value,priority);',
    '};',
    'try{',
    '  var fontDesc=Object.getOwnPropertyDescriptor(proto,"fontSize");',
    '  if(fontDesc&&fontDesc.set&&fontDesc.get){',
    '    Object.defineProperty(proto,"fontSize",{configurable:true,enumerable:fontDesc.enumerable,get:fontDesc.get,set:function(v){this.setProperty("font-size",v);}});',
    '  }',
    '}catch(e){}',
    'function patchDecl(style){',
    '  if(!style||!style.getPropertyValue)return;',
    '  var fs=style.getPropertyValue("font-size");',
    '  if(!fs||fs.indexOf(ADD_MARK)!==-1)return;',
    '  var lh=style.getPropertyValue("line-height"),lhp=style.getPropertyPriority("line-height");',
    '  var ff=style.getPropertyValue("font-family"),fw=style.getPropertyValue("font-weight");',
    '  style.setProperty("font-size",fs,style.getPropertyPriority("font-size"));',
    '  if(lh&&!style.getPropertyValue("line-height"))style.setProperty("line-height",lh,lhp);',
    '  if(ff&&!style.getPropertyValue("font-family"))style.setProperty("font-family",ff);',
    '  if(fw&&!style.getPropertyValue("font-weight"))style.setProperty("font-weight",fw);',
    '}',
    'function walk(rules){if(!rules)return;for(var i=0;i<rules.length;i++){var rule=rules[i];if(rule.style)patchDecl(rule.style);if(rule.cssRules)walk(rule.cssRules);}}',
    'function patchSheet(sheet){if(!sheet)return;try{walk(sheet.cssRules);}catch(e){}}',
    'function patchAllSheets(){for(var i=0;i<document.styleSheets.length;i++)patchSheet(document.styleSheets[i]);}',
    'function patchElement(el){',
    '  if(!el||el.nodeType!==1||!el.style)return;',
    '  var fs=el.style.getPropertyValue("font-size");',
    '  if(fs&&fs.indexOf(ADD_MARK)===-1)el.style.setProperty("font-size",fs,el.style.getPropertyPriority("font-size"));',
    '}',
    'function patchInline(root){',
    '  if(!root||!root.querySelectorAll)return;',
    '  if(root.style)patchElement(root);',
    '  root.querySelectorAll("[style*=font-size]").forEach(patchElement);',
    '}',
    'patchAllSheets();',
    'patchInline(document);',
    'new MutationObserver(function(recs){',
    '  for(var i=0;i<recs.length;i++){',
    '    var rec=recs[i];',
    '    if(rec.type==="attributes")patchElement(rec.target);',
    '    if(rec.type==="childList"){',
    '      rec.addedNodes.forEach(function(n){',
    '        if(!n||n.nodeType!==1)return;',
    '        patchElement(n);',
    '        if(n.querySelectorAll)n.querySelectorAll("[style*=font-size]").forEach(patchElement);',
    '        if(n.tagName==="STYLE")patchSheet(n.sheet);',
    '      });',
    '    }',
    '  }',
    '}).observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:["style"]});',
    'document.addEventListener("DOMContentLoaded",function(){patchAllSheets();patchInline(document);});',
    'window.__hubFontPatchInline=function(){patchAllSheets();patchInline(document);};',
    '})();'
  ].join('\n');
}

function applyHtml(html, steps) {
  const n = parseStep(steps);
  if (n === null) throw new Error('HUB_FONT_STEPS must be 0, 2, 3 or 4');
  const add = (n * 2) + 'px';
  if (!html.includes('<html lang="en">')) throw new Error('dashboard html tag not found');
  html = html.replace(
    '<html lang="en">',
    '<html lang="en" data-font-steps="' + n + '" style="--hub-font-steps:' + n + ';--hub-font-add:' + add + '">'
  );
  const block = '<style id="hub-font-fit">' + fitCss() + '</style><script id="hub-font-scale">' + clientScript() + '</script>';
  if (!html.includes('</head>')) throw new Error('dashboard head not found');
  if (block.includes('</script>') || block.includes('</style>')) {
    // The closing tags are the ones we just wrote as the wrappers, which is expected.
    // Reject a second closing tag inside the generated script or style.
    const styleInner = fitCss();
    const scriptInner = clientScript();
    if (styleInner.includes('</') || scriptInner.includes('</')) throw new Error('font injection closed early');
  }
  html = html.replace('</head>', block + '</head>');
  return html;
}

module.exports = {
  DEFAULT_STEPS,
  ALLOWED,
  parseStep,
  resolveSteps,
  bumpFontSize,
  bumpTerm,
  fitCss,
  clientScript,
  applyHtml
};
