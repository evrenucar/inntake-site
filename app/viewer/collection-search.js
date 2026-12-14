const folded=value=>String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLocaleLowerCase();
const tokens=value=>[...new Set(value.match(/[\p{L}\p{N}]+/gu)||[])].filter(word=>word.length<=64);
export function collectionSearchRows(names,pathFor=name=>[name]) {
  return names.map(name=>{const path=pathFor(name),key=folded(path.join(' / ')),nameKey=folded(name);return {name,path:path.join(' / '),parent:path.slice(0,-1).join(' / '),key,nameKey,tokens:tokens(key)};});
}
const typoLimit = word => word.length < 4 || word.length > 64 ? 0 : word.length < 8 ? 1 : 2;
// Banded optimal-string-alignment distance: at most two edits, including one
// adjacent transposition. Long terms and large queries retain literal search.
function typoDistance(a,b,max){
  if(Math.abs(a.length-b.length)>max)return max+1;
  let previous=Array(b.length+1).fill(max+1),before=null;
  for(let j=0;j<=Math.min(b.length,max);j++)previous[j]=j;
  for(let i=1;i<=a.length;i++){
    const current=Array(b.length+1).fill(max+1);if(i<=max)current[0]=i;let best=current[0];
    for(let j=Math.max(1,i-max);j<=Math.min(b.length,i+max);j++){
      current[j]=Math.min(previous[j]+1,current[j-1]+1,previous[j-1]+(a[i-1]===b[j-1]?0:1));
      if(before&&j>1&&a[i-1]===b[j-2]&&a[i-2]===b[j-1])current[j]=Math.min(current[j],before[j-2]+1);
      best=Math.min(best,current[j]);
    }if(best>max)return max+1;before=previous;previous=current;
  }return previous[b.length];
}
export function matchingCollections(rows,query,limit=60){
  const cap=Math.max(0,Math.min(rows.length,Number.isFinite(limit)?Math.floor(limit):60)),q=folded(query).trim(),words=q.split(/\s+/).filter(Boolean);if(!cap)return [];if(!q)return rows.slice(0,cap);
  const fuzzyWords=q.match(/[\p{L}\p{N}]+/gu)||[],literal=[],pending=[];
  rows.forEach((row,index)=>{if(words.every(word=>row.key.includes(word)))literal.push({row,index,rank:row.nameKey===q?0:row.nameKey.startsWith(q)?1:2});else pending.push({row,index});});
  literal.sort((a,b)=>a.rank-b.rank||a.index-b.index);if(literal.length>=cap||!fuzzyWords.length||fuzzyWords.length>8)return literal.slice(0,cap).map(item=>item.row);
  const fuzzy=[];
  for(const item of pending){let score=0,match=true;for(const word of fuzzyWords){if(item.row.key.includes(word))continue;const max=typoLimit(word);if(!max){match=false;break;}let best=max+1;
      for(const token of item.row.tokens||[]){if(Math.abs(token.length-word.length)<=max)best=Math.min(best,typoDistance(word,token,max));if(best===1)break;}
      if(best>max){match=false;break;}score+=best;
    }if(match)fuzzy.push({...item,score});
  }
  fuzzy.sort((a,b)=>a.score-b.score||a.index-b.index);return [...literal,...fuzzy].slice(0,cap).map(item=>item.row);
}
// Search collection names themselves. Matching an ancestor should not make
// all of its children plausible destinations for an address-bar shortcut.
export function addressCollection(name, names) {
  const query = folded(name).trim();
  const rows = collectionSearchRows(names);
  const exact = rows.filter(row => row.nameKey === query);
  if (exact.length === 1) return {collection: exact[0].name};
  const matches = matchingCollections(rows, query);
  if (matches.length === 1) {
    const row = matches[0];
    // A short substring can suggest an option, but cannot select it.
    const words = tokens(query);
    const strong = word => {
      const max = typoLimit(word);
      return word.length >= 3 && row.tokens.some(token => token.startsWith(word) ||
        (max > 0 && typoDistance(word, token, max) <= max));
    };
    if (words.length && words.every(strong)) return {collection: row.name};
  }
  return {collection: '', suggestions: matches.map(row => row.name)};
}

export function createCollectionSearch({dialog,input,results,inlineWrap,inlineInput,inlineTree,inlineButton,getRows,icon,choose,create=null,onInlineToggle=()=>{},onInlineQuery=()=>{},getInlineButtons=()=>[]}){
  let lastFocus=null,inlineOpen=false,inlineCreate=null,creating=false;
  const overlay={field:input,list:results,rows:[],active:0,buttons:()=>[...results.children]},inline={field:inlineInput,list:inlineTree,rows:[],active:0,buttons:getInlineButtons};
  const bound=new WeakSet();
  function activate(state,index,focus=false){const buttons=state.buttons();if(!buttons[index])return;state.active=index;
    for(const [at,button]of buttons.entries())if(state===inline)button.dataset.searchActive=String(at===index);else button.setAttribute('aria-selected',String(at===index));
    state.field.setAttribute('aria-activedescendant',buttons[index].id);
    if(focus)buttons[index].focus({preventScroll:true});buttons[index].scrollIntoView?.({block:'nearest'});
  }
  function bind(button,state,index,name,isCreate=false){if(bound.has(button))return;bound.add(button);
    button.addEventListener('focus',()=>activate(state,index));
    if(state===overlay||isCreate)button.addEventListener('click',()=>isCreate?selectCreate(name):select(name));
    button.addEventListener('keydown',event=>{if(event.altKey||event.ctrlKey||event.metaKey)return;if(['ArrowDown','ArrowUp'].includes(event.key)){event.preventDefault();const count=state.buttons().length;if(count)activate(state,(index+(event.key==='ArrowDown'?1:-1)+count)%count,true);}else if(event.key==='Escape'&&state===inline){event.preventDefault();event.stopPropagation?.();closeInline();inlineButton.focus();}});
  }
  function createResult(state,name){
    const button=document.createElement('button');button.type='button';button.className='collection-search-result'+(state===inline?' collection-chip':'');button.dataset.searchMatch='true';button.dataset.createCollection=name;button.id=state.list.id+'-create';button.setAttribute('role','option');button.setAttribute('aria-selected','true');button.textContent=`Create: “${name}”`;state.list.append(button);state.rows=[{name,create:true}];state.active=0;state.field.setAttribute('aria-activedescendant',button.id);bind(button,state,0,name,true);if(state===inline)inlineCreate=button;
  }
  function render(state){const {field,list}=state;if(state===inline&&inlineCreate){inlineCreate.remove();inlineCreate=null;}state.rows=matchingCollections(getRows(),field.value);state.active=Math.min(state.active,Math.max(0,state.rows.length-1));field.setAttribute('aria-controls',list.id);field.setAttribute('aria-activedescendant','');
    if(state===inline){onInlineQuery(field.value,state.rows);if(create&&field.value.trim()&&!state.rows.length){list.querySelector('.collection-search-empty')?.remove();createResult(state,field.value.trim());return;}const byName=new Map(getRows().map(row=>[row.name,row]));state.rows=[];for(const [index,button]of state.buttons().entries()){button.id='collection-tree-match-'+index;state.rows.push(byName.get(button.dataset.collection));bind(button,state,index,button.dataset.collection);}return;}
    list.replaceChildren();if(!state.rows.length&&create&&field.value.trim()){createResult(state,field.value.trim());return;}if(!state.rows.length){const empty=document.createElement('p');empty.className='collection-search-empty';empty.textContent='No collections';list.append(empty);return;}
    field.setAttribute('aria-activedescendant',list.id+'-option-'+state.active);
    state.rows.forEach((row,index)=>{const button=document.createElement('button');button.type='button';button.className='collection-search-result';button.id=list.id+'-option-'+index;button.setAttribute('role','option');button.setAttribute('aria-selected',String(index===state.active));button.setAttribute('aria-label',row.path);button.append(icon(row.name));const label=document.createElement('span'),name=document.createElement('span');name.textContent=row.name;label.append(name);if(row.parent){const parent=document.createElement('small');parent.textContent=row.parent;label.append(parent);}button.append(label);bind(button,state,index,row.name);list.append(button);});
  }
  function wire(state){const {field}=state;field.addEventListener('input',()=>{state.active=0;render(state);});field.addEventListener('keydown',event=>{if(event.isComposing)return;
    if(['ArrowDown','ArrowUp'].includes(event.key)){event.preventDefault();if(state.rows.length){const next=state===inline?(event.key==='ArrowDown'?0:state.rows.length-1):(state.active+(event.key==='ArrowDown'?1:-1)+state.rows.length)%state.rows.length;activate(state,next,state===inline);}}
    else if(event.key==='Enter'&&state.rows[state.active]){event.preventDefault();const row=state.rows[state.active];if(row.create)selectCreate(row.name);else select(row.name);}
    else if(event.key==='Escape'&&state===inline){event.preventDefault();event.stopPropagation?.();closeInline();inlineButton.focus();}
  });}
  wire(overlay);wire(inline);
  function closeInline(){if(!inlineOpen)return;inlineOpen=false;inlineWrap.hidden=true;inlineInput.value='';inlineInput.setAttribute('aria-activedescendant','');inlineButton.setAttribute('aria-expanded','false');onInlineToggle(false);}
  function selectCreate(name){if(dialog.open){creating=true;dialog.close();}closeInline();create?.(name);}
  function select(name){if(dialog.open)dialog.close();closeInline();choose(name);}
  function open(){closeInline();lastFocus=document.activeElement;input.value='';overlay.active=0;render(overlay);if(!dialog.open)dialog.showModal();input.focus();}
  dialog.addEventListener('close',()=>{if(creating){creating=false;return;}lastFocus?.focus?.({preventScroll:true});});dialog.addEventListener('click',event=>{if(event.target!==dialog)return;const rect=dialog.getBoundingClientRect();if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)dialog.close();});
  inlineButton.addEventListener('click',()=>{if(inlineOpen){closeInline();return;}inlineOpen=true;inlineWrap.hidden=false;inlineButton.setAttribute('aria-expanded','true');onInlineToggle(true);inlineInput.value='';inline.active=0;render(inline);inlineInput.focus();});
  // Bubble-phase dismissal lets a real collection click finish before restoring
  // the normal tree. Tab/focus alone never dismisses an active search.
  document.addEventListener('click',event=>{if(inlineOpen&&!inlineWrap.contains(event.target)&&!inlineTree.contains(event.target)&&!inlineButton.contains(event.target))closeInline();});
  return {open,closeInline,refresh(){if(dialog.open)render(overlay);if(inlineOpen)render(inline);}};
}
