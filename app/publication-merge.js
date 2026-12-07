import {validPublicationBinding} from './publication-direct.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const shareId = /^[A-Za-z0-9_-]{22}$/, shareKey = /^[A-Za-z0-9_-]{43}$/;
const plain = value => !!value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const sorted = value => Array.isArray(value) ? value.map(sorted) : plain(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
const equal = (a,b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const copy = value => value === undefined ? undefined : structuredClone(value);
const failed = Symbol('conflict');
const rowFields = new Set(['id','key','state','action','previousId','autoUpdate','sha','digest','content','pendingSha','pendingDigest','pendingContent','publishedAt','stoppedAt']);
function atomic(base, left, right, hasBase) {
  if (equal(left,right)) return copy(left);
  if (hasBase && equal(left,base)) return copy(right);
  if (hasBase && equal(right,base)) return copy(left);
  return failed;
}
function validRow(row) {
  return plain(row) && shareId.test(row.id) && ['pending','published','stopping','stopped'].includes(row.state) &&
    (row.state === 'stopped' || shareKey.test(row.key)) && (!row.previousId || shareId.test(row.previousId));
}
function valid(config) {
  return plain(config) && config.version === 1 && (config.binding === null || validPublicationBinding(config.binding)) &&
    plain(config.shares) && Object.entries(config.shares).every(([root,row]) => uuid.test(root) && validRow(row));
}
function timestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
}
function without(row, keys) {return Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)));}
function cleanPublished(row) {
  return row.state === 'published' && /^[0-9a-f]{40}$/.test(row.sha || '') && /^[0-9a-f]{64}$/.test(row.digest || '') &&
    ['action','previousId','pendingSha','pendingDigest','pendingContent'].every(key => row[key] === undefined);
}
function completionEquivalent(left,right) {
  const field = left?.state === 'published' ? 'publishedAt' : left?.state === 'stopped' ? 'stoppedAt' : null;
  if (left?.state === 'published' && (!cleanPublished(left) || !right || !cleanPublished(right))) return failed;
  if (!field || !timestamp(left[field]) || !timestamp(right?.[field]) || !equal(without(left,[field]),without(right,[field]))) return failed;
  return {...copy(left),[field]:new Date(Math.max(Date.parse(left[field]),Date.parse(right[field]))).toISOString()};
}
function mergeRow(base,left,right,hasBase) {
  const exact=atomic(base,left,right,hasBase);if(exact!==failed)return exact;
  if(!left||!right)return failed; // Missing records never win over a changed link.
  const completed=completionEquivalent(left,right);if(completed!==failed)return completed;
  if(!hasBase||!base)return failed;
  const unknown=Object.keys({...base,...left,...right}).filter(key=>!rowFields.has(key));
  if(unknown.some(key=>!equal(left[key],right[key])))return failed;
  // Treat every link ID/key, revision pointer and lifecycle transition as one
  // unit. Only the automatic-update preference can commute with a single
  // confirmed published revision change; Stop/Rotate remain explicit.
  if(![base,left,right].every(row=>cleanPublished(row)&&row.id===base.id&&row.key===base.key))return failed;
  const preference=atomic(base.autoUpdate,left.autoUpdate,right.autoUpdate,true);
  if(preference===failed)return failed;
  const core=atomic(without(base,['autoUpdate']),without(left,['autoUpdate']),without(right,['autoUpdate']),true);
  if(core===failed)return failed;
  return {...core,...(preference===undefined?{}:{autoUpdate:preference})};
}

// Called only for a conflicting private settings row. With no proven Git
// baseline, only byte-equivalent link controls plus terminal completion times
// may converge. No share secret, link identity, binding or revocation is guessed.
export function mergePublicationSettings(base,left,right,{hasBase=false}={}) {
  if(!valid(left)||!valid(right)||hasBase&&!valid(base))return null;
  const unknown=Object.keys({...left,...right,...(base||{})}).filter(key=>!['version','binding','shares'].includes(key));
  if(unknown.some(key=>!equal(left[key],right[key])))return null;
  // A changed binding cannot absorb concurrent controls from another repository.
  if(!equal(left.binding,right.binding))return null;
  const binding=copy(left.binding);
  const shares={};
  for(const root of new Set([...Object.keys(left.shares),...Object.keys(right.shares),...Object.keys(base?.shares||{})])) {
    const value=mergeRow(base?.shares[root],left.shares[root],right.shares[root],hasBase);
    if(value===failed)return null;
    if(value!==undefined)shares[root]=value;
  }
  // Distinct roots are independent only when their physical publication and
  // revocation targets are distinct, including stopped tombstones and rotations.
  const targets=new Map();
  for(const [root,row] of Object.entries(shares))for(const id of [row.id,row.previousId].filter(Boolean)){
    if(targets.has(id)&&targets.get(id)!==root)return null;
    targets.set(id,root);
  }
  return {...copy(left),binding,shares};
}
