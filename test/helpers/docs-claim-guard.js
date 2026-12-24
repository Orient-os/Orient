'use strict';

// Deliberately bounded documentation contract, not a natural-language
// verifier or a substitute for review. Claims are explicitly classified.
// Only the actual sealed registry supplied by the composition test is evidence
// of registration, not a copied list or a scan of tool factory source.
const workspace = ['workspace.read','workspace.list','workspace.search'];
const memory = ['memory.search','memory.list','memory.add','memory.delete','memory.history'];
const REQUIRED = new Map([
  ['Registered workspace read/list/search',workspace],
  ['Read-only workspace search/read',workspace],
  ['Local memory save → HTTP response → UI display → repository restart → retrieval and tenant isolation',['memory.add','memory.list','memory.search']],
  ['Full durable personal-memory lifecycle and relevance-quality guarantees',memory],
  ['Personal memory',memory],
  ['Governed project edits with diff/rollback',['project.propose_changes','project.execute_change']]
]);
const PLANNED_TOOLS = new Set([
  'Local assistant web search, voice input/output and hotel booking',
  'Web search, voice and hotel booking',
  'External personal-workflow integrations (messaging, bookings, contacts across providers)'
]);
const ID=/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/;
const NOT_CLAIMED=/^(?:Planned|Not verified)\b/i;

function checkMatrix(markdown,registered,label='matrix') {
  if(!(registered instanceof Set))throw new TypeError('actual registry set required');
  const lines=markdown.split(/\r?\n/);
  const headers=lines.flatMap((line,i)=>/^\|\s*Capability\s*\|\s*(?:Status|Current classification)\s*\|/.test(line)?[i]:[]);
  if(headers.length!==1)throw new Error(label+': exactly one capability table required');
  const [header]=headers;
  if(header<0||!/^\|(?:\s*:?-+:?\s*\|){2,}$/.test(lines[header+1]||''))throw new Error(label+': capability table missing');
  let count=0;const seen=new Set(),columns=lines[header].split('|').length;
  let i=header+2;
  for(;i<lines.length;i++){
    const line=lines[i];
    if(!line.startsWith('|'))break;
    const cells=line.split('|');
    if(cells.length!==columns||cells.at(-1).trim()!=='')throw new Error(label+': malformed capability row '+(i+1));
    const title=cells[1].trim(),status=cells[2].trim(),where=label+': '+title;
    if(!title||seen.has(title))throw new Error(where+': duplicate or missing capability title');
    seen.add(title);
    const markers=[...status.matchAll(/<!--\s*orient:([^<>]*?)\s*-->/g)];
    if(markers.length!==1 || (status.match(/orient:/g)||[]).length!==1 ||
      !status.endsWith(markers[0][0]) || !status.slice(0,-markers[0][0].length).trim())
      throw new Error(where+': exactly one claim marker required at end of status');
    const visible=status.slice(0,-markers[0][0].length).trim(),marker=markers[0][1].trim();
    const negative=NOT_CLAIMED.test(visible);
    if(PLANNED_TOOLS.has(title)&&(!negative||marker!=='not-claimed'))
      throw new Error(where+': planned capability requires a new reviewed tool/evidence contract before promotion');
    if(marker==='not-claimed'){
      if(!negative)throw new Error(where+': not-claimed marker cannot label a positive status');
      if(REQUIRED.has(title))throw new Error(where+': required tool claim removed');
    }else if(marker==='non-tool'){
      if(negative)throw new Error(where+': planned or unverified row needs not-claimed marker');
      if(REQUIRED.has(title))throw new Error(where+': required tool claim removed');
    }else if(marker.startsWith('tools ')){
      if(negative)throw new Error(where+': planned or unverified row cannot claim registered tools');
      const ids=marker.slice(6).split(',').map(x=>x.trim());
      if(!ids.length||ids.some(x=>!ID.test(x))||new Set(ids).size!==ids.length)throw new Error(where+': invalid tool claim marker');
      const required=REQUIRED.get(title);
      if(required&&required.some(x=>!ids.includes(x)))throw new Error(where+': required tool claim missing from marker');
      for(const id of ids)if(!registered.has(id))throw new Error(where+': unregistered tool '+id);
    }else throw new Error(where+': invalid claim marker');
    count++;
  }
  if(!count)throw new Error(label+': capability table has no rows');
  if(lines.slice(i).some(line=>line.trimStart().startsWith('|')))throw new Error(label+': additional capability table rows are unguarded');
  return count;
}

const RUN_LINK=/https:\/\/github\.com\/Orient-os\/Orient\/actions\/runs\/[1-9][0-9]+(?:\/job\/[1-9][0-9]+)?(?=[\s)\]>]|$)/i;
const POSITIVE=/\bCI(?:\s+(?:run|job)\s*#?\d+)?[\s:–—-]*(?:(?:has|was|is|all)\s+)?(?:\d+\/\d+\s+(?:(?:jobs?|checks?)\s+)?)?(?:\b(?:pass|passed|succeeded|green|successful|success)\b|✅)/i;
function checkCIClaims(markdown,label='document') {
  for(const [i,line] of markdown.split(/\r?\n/).entries()){
    const plain=line.replace(/\[([^\]]+)\]\([^)]*\)/g,'$1').replace(/[*`_]/g,'');
    // This exact evidence rule is not a claim about any executed CI run.
    if(/^\s*(?:-\s*)?CI green is evidence only for the jobs and assertions that ran\.\s*$/i.test(plain))continue;
    if(POSITIVE.test(plain)&&!RUN_LINK.test(line))throw new Error(label+':'+(i+1)+': unsourced CI claim; cite the exact ORIENT Actions run');
  }
}
module.exports={checkMatrix,checkCIClaims};
