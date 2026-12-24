'use strict';

// Explicitly bounded documentation contract, not a natural-language verifier.
// Registration evidence comes from the actual composed sealed registry.
const workspace = ['workspace.read','workspace.list','workspace.search'];
const memory = ['memory.search','memory.list','memory.add','memory.delete','memory.history'];
const CAP='docs/CAPABILITY_MATRIX.md', PRODUCT='docs/product/CAPABILITY-AND-EVIDENCE-MATRIX.md';
const PROTECTED = new Map([
  ['cap-workspace-reg',{file:CAP,title:'Registered workspace read/list/search',tools:workspace}],
  ['product-workspace-reg',{file:PRODUCT,title:'Read-only workspace search/read',tools:workspace}],
  ['cap-memory-flow',{file:CAP,title:'Local memory save → HTTP response → UI display → repository restart → retrieval and tenant isolation',tools:['memory.add','memory.list','memory.search']}],
  ['cap-memory-lifecycle',{file:CAP,title:'Full durable personal-memory lifecycle and relevance-quality guarantees',tools:memory}],
  ['product-memory',{file:PRODUCT,title:'Personal memory',tools:memory}],
  ['product-project-edits',{file:PRODUCT,title:'Governed project edits with diff/rollback',tools:['project.propose_changes','project.execute_change']}],
  ['cap-planned-online',{file:CAP,title:'Local assistant web search, voice input/output and hotel booking',planned:true}],
  ['product-planned-online',{file:PRODUCT,title:'Web search, voice and hotel booking',planned:true}],
  ['cap-planned-integrations',{file:CAP,title:'External personal-workflow integrations (messaging, bookings, contacts across providers)',planned:true}]
]);
const TITLE_TO_ID = new Map([...PROTECTED].map(([id,row])=>[row.title,id]));
const ID=/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/;
const NOT_CLAIMED=/^(?:Planned|Not verified)\b/i;

function checkMatrix(markdown,registered,label='matrix') {
  if(!(registered instanceof Set))throw new TypeError('actual registry set required');
  const lines=markdown.split(/\r?\n/);
  const headers=lines.flatMap((line,i)=>/^\|\s*Capability\s*\|\s*(?:Status|Current classification)\s*\|/.test(line)?[i]:[]);
  if(headers.length!==1)throw new Error(label+': exactly one capability table required');
  const [header]=headers;
  if(!/^\|(?:\s*:?-+:?\s*\|){2,}$/.test(lines[header+1]||''))throw new Error(label+': capability table missing separator');
  let count=0;const seen=new Set(),seenIds=new Set(),columns=lines[header].split('|').length;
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
    const visible=status.slice(0,-markers[0][0].length).trim(),negative=NOT_CLAIMED.test(visible);
    let marker=markers[0][1].trim(),protectedRow;
    const binding=/^id=([a-z0-9-]+);\s+(.+)$/.exec(marker);
    if(binding){
      const [,id,claim]=binding;
      protectedRow=PROTECTED.get(id);
      if(!protectedRow||protectedRow.title!==title||
         ([CAP,PRODUCT].includes(label)&&protectedRow.file!==label)||seenIds.has(id))
        throw new Error(where+': protected row ID, exact title or table mismatch');
      seenIds.add(id);marker=claim;
    }
    if(TITLE_TO_ID.has(title)&&!protectedRow){
      if(PROTECTED.get(TITLE_TO_ID.get(title)).planned)throw new Error(where+': planned capability requires its stable protected row ID');
      throw new Error(where+': required tool claim and stable protected row ID missing');
    }
    if(protectedRow?.planned&&(!negative||marker!=='not-claimed'))
      throw new Error(where+': planned capability requires a new reviewed tool/evidence contract before promotion');
    if(marker==='not-claimed'){
      if(!negative)throw new Error(where+': not-claimed marker cannot label a positive status');
      if(protectedRow?.tools)throw new Error(where+': required tool claim removed');
    }else if(marker==='non-tool'){
      if(negative)throw new Error(where+': planned or unverified row needs not-claimed marker');
      if(protectedRow?.tools)throw new Error(where+': required tool claim removed');
    }else if(marker.startsWith('tools ')){
      if(negative)throw new Error(where+': planned or unverified row cannot claim registered tools');
      const ids=marker.slice(6).split(',').map(x=>x.trim());
      if(!ids.length||ids.some(x=>!ID.test(x))||new Set(ids).size!==ids.length)throw new Error(where+': invalid tool claim marker');
      const required=protectedRow?.tools;
      if(required&&required.some(x=>!ids.includes(x)))throw new Error(where+': required tool claim missing from marker');
      for(const id of ids)if(!registered.has(id))throw new Error(where+': unregistered tool '+id);
    }else throw new Error(where+': invalid claim marker');
    count++;
  }
  if(!count)throw new Error(label+': capability table has no rows');
  // Other ordinary Markdown tables are permitted. A second capability
  // header or an explicit orient claim outside the designated table is not.
  if(lines.slice(i).some(line=>line.trimStart().startsWith('|')&&line.includes('<!-- orient:')))
    throw new Error(label+': claim marker outside capability table');
  for(const [id,row] of PROTECTED)if(row.file===label&&!seenIds.has(id))
    throw new Error(label+': missing protected row '+id);
  return count;
}

// Validate a traceable evidence URL structurally, not by fetching a run.
// Strip sentence-final punctuation only, and validate the exact host/path.
function hasEvidenceLink(line) {
  for(const token of line.match(/https:\/\/[^\s<>()\[\]"'\x60]+/gi)||[]){
    let u;
    try{u=new URL(token.replace(/[.,;:!?]+$/,''));}catch{continue;}
    if(u.protocol!=='https:'||u.hostname!=='github.com'||u.port||u.username||u.password)continue;
    const run=/^\/Orient-os\/Orient\/actions\/runs\/[1-9]\d*(?:\/(?:job\/[1-9]\d*|attempts\/[1-9]\d*(?:\/job\/[1-9]\d*)?))?\/?$/i;
    const checks=/^\/Orient-os\/Orient\/commit\/[0-9a-f]{40}\/checks\/?$/i;
    if(run.test(u.pathname)||checks.test(u.pathname))return true;
  }
  return false;
}
const POSITIVE=/\bCI(?:\s+(?:run|job|checks?)(?:\s*#?\d+)?|\s+#?\d+)?[\s:–—-]*(?:(?:has|was|is|all)\s+)?(?:\d+\/\d+\s+(?:(?:jobs?|checks?)\s+)?)?(?:\b(?:pass|passed|succeeded|green|successful|success)\b|✅)/gi;
// Restrict to an immediately attached caution, not a blanket exemption for
// an entire line which may also contain an affirmative unsourced claim.
const CAUTION=/^\s+(?:(?:is|are)\s+(?:not|no|never)\b|(?:does|do)\s+not\b|cannot\b|is\s+evidence\s+only\b)/i;
function checkCIClaims(markdown,label='document') {
  let count=0;
  for(const [i,line] of markdown.split(/\r?\n/).entries()){
    const plain=line.replace(/\[([^\]]+)\]\([^)]*\)/g,'$1').replace(/[*`_]/g,'');
    for(const match of plain.matchAll(POSITIVE)){
      if(CAUTION.test(plain.slice(match.index+match[0].length)))continue;
      count++;
      if(!hasEvidenceLink(line))throw new Error(label+':'+(i+1)+': unsourced CI claim; cite an exact ORIENT Actions run/job or full-SHA checks page');
    }
  }
  return count;
}
module.exports={checkMatrix,checkCIClaims};
