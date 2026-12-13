export function conflictDecisionAllowed(conflict, side, canonical = false) {
  return ['local','remote'].includes(side) || !canonical && side === 'both' && conflict.canKeepBoth === true;
}

export function renderSyncConflict(conflict, {document = globalThis.document, value = '', remoteLabel = 'GitHub', onChange = () => {}, canonical = false} = {}) {
  const {label = 'Saved entry', fields = [], mine, github} = conflict;
  const field=document.createElement('section');field.className='field';
  const heading=document.createElement('strong');heading.textContent=label;field.append(heading);
  const reason=document.createElement('span');reason.className='hint';
  const names={body:'Full entry',title:'Title',collections:'Collections',image:'Image',sourcePaths:'Attachments',category:'Category',core:'Essential reference'};
  reason.textContent=fields.length?'Both changed: '+fields.map(name=>names[name]||'Saved details').join(', ')+'.':'This entry or setting differs between this device and '+remoteLabel+'.';field.append(reason);
  for(const [caption,entry]of [['Mine',mine],[remoteLabel,github]]){
    if(!entry?.text)continue;
    const details=document.createElement('details'),summary=document.createElement('summary'),text=document.createElement('pre');
    const time=entry.updatedAt&&Number.isFinite(Date.parse(entry.updatedAt))?new Date(entry.updatedAt).toLocaleString(undefined,{dateStyle:'short',timeStyle:'short'}):'';
    summary.textContent=caption+(time?' · '+time:'');text.textContent=entry.text;
    text.style.maxHeight='14em';text.style.overflow='auto';text.style.whiteSpace='pre-wrap';details.append(summary,text);field.append(details);
  }
  const pick=document.createElement('select');pick.setAttribute('aria-label','What to keep for '+label);
  for(const [caption,side]of [['Choose what to keep',''],['Mine (this device)','local'],[remoteLabel+' (synced copy)','remote'],...(!canonical&&conflict.canKeepBoth?[['Keep both text entries','both']]:[])]){
    const option=document.createElement('option');option.textContent=caption;option.value=side;pick.append(option);
  }
  pick.value=value;
  if(!canonical&&conflict.canKeepBoth){const hint=document.createElement('span');hint.className='hint';hint.textContent='Keep both saves the copy from '+remoteLabel+' as another entry.';field.append(hint);}
  pick.addEventListener('change',()=>onChange(pick.value));field.append(pick);return field;
}
