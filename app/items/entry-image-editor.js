import {richClipboard,clipboardImage,clipboardImageData} from './entry-clipboard.js';
import {createEntryTextSurface} from './entry-text-surface.js';
import {imageMarker,imageTokens,imageMarkdown,editableImageBody,replaceImageToken,cropImageBlob,normalizedCrop,readEditorImageBlob,safeImagePath,validateEditorImageBlob} from './entry-images.js';
const node=(tag,cls,text)=>{const value=document.createElement(tag);if(cls)value.className=cls;if(text)value.textContent=text;return value;};
// Crop coordinates are normalized to the image; handles never cross or escape it.
export function moveCropRect(rect, handle, dx, dy) {
  const min=.02,clamp=(value,low,high)=>Math.max(low,Math.min(high,value));
  if(handle==='move')return {...rect,x:clamp(rect.x+dx,0,1-rect.width),y:clamp(rect.y+dy,0,1-rect.height)};
  let left=rect.x,top=rect.y,right=rect.x+rect.width,bottom=rect.y+rect.height;
  if(handle.includes('w'))left=clamp(left+dx,0,right-min);
  if(handle.includes('e'))right=clamp(right+dx,left+min,1);
  if(handle.includes('n'))top=clamp(top+dy,0,bottom-min);
  if(handle.includes('s'))bottom=clamp(bottom+dy,top+min,1);
  return {x:left,y:top,width:right-left,height:bottom-top};
}
export function entryEditorParts(body) {
  const clean=String(body||'').replaceAll(imageMarker,''),tokens=imageTokens(clean);
  let text=clean;for(const token of [...tokens].reverse())text=text.slice(0,token.start)+text.slice(token.end);
  const heading=/^\s*#[ \t]+([^\r\n]*)(?:\r?\n|$)/.exec(text);
  return {title:heading?.[1]||'',body:(heading?text.slice(heading[0].length):text).trim(),tokens};
}
// One native editing host retains caret/IME behavior; only Markdown is saved.
export function createEntryImageEditor({container,input,upload,resolveImage,previewImage = ()=>null,onChange,onError,readOnly=()=>false,setTimer=setTimeout,clearTimer=clearTimeout}) {
  let source=null,undo=[],redo=[],pending=Promise.resolve(),operation=0,lastText='',focusedToken=null,managedEver=false,preparingUndo=0;
  const providerUndoCache=new Map(),clipboardImages=new Map();let clipboardSequence=0;
  function prepareClipboardImage(token,warm=false){if(warm&&clipboardImages.size>=4&&!clipboardImages.has(token.path))return null;if(clipboardImages.has(token.path)){const existing=clipboardImages.get(token.path);if(warm||!existing.error)return existing;clipboardImages.delete(token.path);}const record={value:null,promise:null,error:null};record.promise=(async()=>{const blob=await validateEditorImageBlob(await readEditorImageBlob(await resolveImage(null,token.path)));record.value=await clipboardImageData(blob);return record.value;})();record.promise.catch(error=>{record.error=error;});clipboardImages.set(token.path,record);return record;}
  function copySelection(event,fragment,kind){
    const sequence=++clipboardSequence;
    const blocks=[],push=text=>{if(!text)return;const last=blocks.at(-1);if(last?.type==='text')last.text+=text;else blocks.push({type:'text',text});};
    const walk=element=>{if(element.nodeType===3){push(element.nodeValue||'');return;}if(element.matches?.('.entry-image-figure')){const token=imageTokens(element.dataset.markdown)[0],photo=element.querySelector('img'),path=token?.path||element.dataset.clipboardPath;if(path)blocks.push({type:'image',title:photo?.alt||token?.title||'Image',record:prepareClipboardImage({path})});return;}if(['BUTTON','SCRIPT','STYLE','IFRAME','IMG','INPUT'].includes(element.tagName))return;if(element.tagName==='BR'){push('\n');return;}for(const child of element.childNodes||[]){const block=['DIV','P','H1','H2','H3','LI','PRE','BLOCKQUOTE','FIGURE'].includes(child.tagName),ends=()=>blocks.at(-1)?.type==='text'&&blocks.at(-1).text.endsWith('\n');if(block&&blocks.length&&!ends())push('\n');walk(child);if(block&&child!==element.lastChild&&!ends())push('\n');}};walk(fragment);
    if(!blocks.some(block=>block.type==='image'))return;
    const materialize=()=>richClipboard(blocks.map(block=>block.type==='image'?{type:'image',title:block.title,dataURL:block.record.value}:block));
    if(blocks.every(block=>block.type!=='image'||block.record.value)){const ready=materialize();event.clipboardData.setData('text/plain',ready.text);event.clipboardData.setData('text/html',ready.html);return;}
    if(kind==='cut'){onError?.(Error('Images are preparing. Cut again in a moment; your entry has not changed.'));return false;}
    if(globalThis.ClipboardItem&&globalThis.navigator?.clipboard?.write){const ready=Promise.all(blocks.filter(block=>block.type==='image').map(block=>block.record.promise)).then(()=>{if(sequence!==clipboardSequence)throw Error('A newer copy replaced this selection.');return materialize();});navigator.clipboard.write([new ClipboardItem({'text/html':ready.then(value=>new Blob([value.html],{type:'text/html'})),'text/plain':ready.then(value=>new Blob([value.text],{type:'text/plain'}))})]).catch(error=>{if(sequence===clipboardSequence)onError?.(error);});}
    else onError?.(Error('Images are preparing. Copy again in a moment to include them.'));
  }
  function pasteSelection(blocks,options){if(!source||readOnly())return;const id=source.id,version=operation,before=input.value;queue(async()=>{const validated=await Promise.all(blocks.map(block=>block.type==='image'?validateEditorImageBlob(clipboardImage(block.dataURL,block.title)):null));const parts=[];for(const [index,block] of blocks.entries()){if(source?.id!==id||operation!==version)return;if(block.type==='text')parts.push({text:block.text});else{const file=validated[index],path=await upload(file,id);parts.push({figure:{path,title:block.title,markdown:imageMarkdown(path,block.title)}});}}if(source?.id!==id||operation!==version)return;
      if(options.replaceAll&&input.value===before){const text=parts.map(part=>part.text??part.figure.markdown).join(''),lines=text.split('\n'),title=(lines.shift()||'').replace(/^#[ \t]+/,'');commit('# '+title+'\n\n'+lines.join('\n').replace(/^\n/,''),{managed:true});}
      else if(options.replaceAll){commit(strip(input.value).trimEnd()+'\n\n'+parts.map(part=>part.text??part.figure.markdown).join(''),{managed:true});}
      else {
        const preview = await previewMarkdown();
        if(source?.id!==id||operation!==version)return;
        insertAtSelection(parts,options.insert,preview);
      }
    });}

  const imageDragType='application/x-inntake-entry-image';let imageDrag=null,dragSerial=0;
  const dropMarker=node('div','entry-image-drop-target');dropMarker.hidden=true;dropMarker.setAttribute('aria-hidden','true');document.body.append(dropMarker);
  const focusTimers=new Set();
  function cancelFocusTimers(){for(const timer of focusTimers)clearTimer(timer);focusTimers.clear();}
  const dialog=node('dialog','entry-image-focus');dialog.setAttribute('aria-label','Image');dialog.setAttribute('closedby','any');
  const toolbar=node('div','entry-image-toolbar'),cropButton=node('button','','Crop'),saveButton=node('button','','Save new version'),cancelButton=node('button','','Cancel'),closeButton=node('button','','Close');
  for(const button of [cropButton,saveButton,cancelButton,closeButton])button.type='button';
  toolbar.append(cropButton,cancelButton,closeButton);
  const stage=node('div','entry-crop-stage'),image=node('img'),selection=node('div','entry-crop-selection');image.alt='Saved image';image.draggable=false;
  selection.tabIndex=0;selection.setAttribute('role','button');selection.setAttribute('aria-label','Move crop area with arrow keys');
  const handles=[];
  for(const [key,label]of [['nw','top left'],['n','top'],['ne','top right'],['e','right'],['se','bottom right'],['s','bottom'],['sw','bottom left'],['w','left']]){
    const handle=node('button','entry-crop-handle entry-crop-'+key);handle.type='button';handle.dataset.cropHandle=key;handle.setAttribute('aria-label','Resize crop '+label+' with arrow keys');selection.append(handle);handles.push(handle);
  }
  saveButton.className='entry-crop-save';stage.append(image,selection,saveButton);
  let crop={x:0,y:0,width:1,height:1},cropping=false,cropGeneration=0;
  const cropStatus=node('p','entry-image-error');cropStatus.setAttribute('role','alert');cropStatus.hidden=true;
  dialog.append(toolbar,cropStatus,stage);document.body.append(dialog);
  const dirty=()=>{const width=image.naturalWidth||100,height=image.naturalHeight||100,x=Math.round(crop.x*width),y=Math.round(crop.y*height);return x!==0||y!==0||Math.min(width-x,Math.max(1,Math.round(crop.width*width)))!==width||Math.min(height-y,Math.max(1,Math.round(crop.height*height)))!==height;};
  image.addEventListener('load',()=>drawCrop());
  function mode(value){if(!value&&dragging){if(selection.hasPointerCapture?.(dragging.id))selection.releasePointerCapture(dragging.id);dragging=null;}cropping=value;cropButton.hidden=value||readOnly();cancelButton.hidden=!value;selection.hidden=!value;stage.classList.toggle('cropping',value);drawCrop();}
  function drawCrop(){selection.style.left=crop.x*100+'%';selection.style.top=crop.y*100+'%';selection.style.width=crop.width*100+'%';selection.style.height=crop.height*100+'%';saveButton.hidden=!cropping||!dirty();}
  image.addEventListener('dblclick',()=>{if(!readOnly())mode(true);});
  cropButton.addEventListener('click',()=>mode(true));cancelButton.addEventListener('click',()=>{cropGeneration++;crop={x:0,y:0,width:1,height:1};mode(false);});closeButton.addEventListener('click',()=>dialog.close());
  dialog.addEventListener('close',()=>{cropGeneration++;mode(false);});
  dialog.addEventListener('click',event=>{if(event.target!==dialog)return;const rect=dialog.getBoundingClientRect();if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)dialog.close();});
  let dragging=null;
  selection.addEventListener('pointerdown',event=>{if(!cropping||readOnly()||event.button!==0)return;const rect=stage.getBoundingClientRect();if(!rect.width||!rect.height)return;dragging={id:event.pointerId,x:event.clientX,y:event.clientY,rect:{...crop},width:rect.width,height:rect.height,handle:event.target.dataset?.cropHandle||'move'};selection.setPointerCapture(event.pointerId);event.preventDefault();});
  selection.addEventListener('pointermove',event=>{if(!cropping||!dialog.open||!dragging||event.pointerId!==dragging.id)return;crop=moveCropRect(dragging.rect,dragging.handle,(event.clientX-dragging.x)/dragging.width,(event.clientY-dragging.y)/dragging.height);drawCrop();});
  const end=event=>{if(dragging?.id===event.pointerId){if(event.type==='pointercancel'){crop={...dragging.rect};drawCrop();}dragging=null;if(selection.hasPointerCapture(event.pointerId))selection.releasePointerCapture(event.pointerId);}};selection.addEventListener('pointerup',end);selection.addEventListener('pointercancel',end);
  selection.addEventListener('keydown',event=>{if(!cropping||readOnly()||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key))return;const step=event.shiftKey?.05:.01;crop=moveCropRect(crop,event.target.dataset?.cropHandle||'move',event.key==='ArrowLeft'?-step:event.key==='ArrowRight'?step:0,event.key==='ArrowUp'?-step:event.key==='ArrowDown'?step:0);event.preventDefault();event.stopPropagation();drawCrop();});
  const strip=body=>String(body||'').replaceAll(imageMarker,'');
  const canonical=(body,managed=managedEver||input.value.includes(imageMarker))=>strip(body).trimEnd()+(managed?'\n\n'+imageMarker+'\n':'');
  function remember(before){if(before===input.value)return null;const effective=/^\s*#(?:\s|$)/.test(before)||!source?.title?before:'# '+source.title+'\n\n'+before;const snapshot={body:effective};undo.push(snapshot);while(undo.length>32||undo.reduce((sum,item)=>sum+item.body.length,0)>2_000_000)undo.shift();redo=[];return snapshot;}
  function notify(){lastText=input.value;onChange?.();}
  function bodyFromDOM(){const {title,body}=textSurface.plainParts({images:true});return canonical('# '+title+'\n\n'+body);}
  function preserveProviderUndo(snapshot,before){
    if(!snapshot||before.includes(imageMarker)||imageTokens(before).length||!input.value.includes(imageMarker))return;
    const preview=previewImage(source);if(!preview)return;
    const baseline=snapshot.body,target={id:source.id,version:operation,path:preview.path,title:preview.title||'Original preview'},key=target.id+':'+target.version+':'+target.path;
    snapshot.capture=async()=>{
      if(source?.id!==target.id||operation!==target.version)return false;
      preparingUndo++;
      try{
        let capture=providerUndoCache.get(key);
        if(!capture){capture=(async()=>{const original=await validateEditorImageBlob(await readEditorImageBlob(await resolveImage(null,target.path)));if(source?.id!==target.id||operation!==target.version)return null;return ownImage(target.path,target.id)?target.path:upload(original,target.id);})();providerUndoCache.set(key,capture);}
        const path=await capture;
        if(!path||source?.id!==target.id||operation!==target.version)return false;
        snapshot.body=canonical(baseline+'\n\n'+imageMarkdown(path,target.title),true);snapshot.capture=null;snapshot.error=null;return true;
      }catch(error){providerUndoCache.delete(key);if(source?.id===target.id&&operation===target.version){snapshot.error=error;throw error;}return false;}finally{preparingUndo--;}
    };
    queue(snapshot.capture);
  }
  function editFromDOM(){if(readOnly())return;const before=input.value;
    // Native replacement/cut can remove a virtual preview without an image token.
    if(!before.includes(imageMarker)&&previewImage(source)&&!container.querySelector('.entry-image-figure'))managedEver=true;
    input.value=bodyFromDOM();const snapshot=remember(before);preserveProviderUndo(snapshot,before);notify();
  }
  function historyStep(forward){if(readOnly()||!source)return;
    const id=source.id,version=operation,from=forward?redo:undo,snapshot=(forward?redo:undo).at(-1);
    if(!snapshot)return;
    const apply=snapshot=>{if(source?.id!==id||operation!==version||from!==(forward?redo:undo)||from.at(-1)!==snapshot)return;from.pop();(forward?undo:redo).push({body:input.value});managedEver=managedEver||snapshot.body.includes(imageMarker);input.value=canonical(snapshot.body,managedEver);draw(true);notify();textSurface.focusEnd();};
    if(preparingUndo||snapshot.capture)queue(async()=>{if(source?.id!==id||operation!==version||from!==(forward?redo:undo)||from.at(-1)!==snapshot)return;if(snapshot.capture&&!await snapshot.capture())return;apply(snapshot);});
    else apply(snapshot);
  }
  const textSurface=createEntryTextSurface({container,readOnly,onEdit:editFromDOM,onHistory:historyStep,
    onReplace(text){const lines=String(text).replace(/\r\n?/g,'\n').split('\n'),line=(lines.shift()||'').replace(/^#\s+/,''),title=line.slice(0,200);commit('# '+title+'\n\n'+(line.slice(200)?line.slice(200)+'\n':'')+lines.join('\n'),{managed:true});textSurface.focusEnd();},
    onImageFiles:(files,options)=>addFiles(files,options),onImageDrag:handleImageDrag,onClipboardCopy:(...args)=>{try{return copySelection(...args);}catch(error){onError?.(error);return false;}},onClipboardPaste:pasteSelection,onClipboardError:error=>onError?.(error)});
  function commit(value,{history=true,render=true,managed=managedEver||input.value.includes(imageMarker),historyBefore}={}){const before=historyBefore??input.value,restoreFocus=container.contains(document.activeElement);managedEver=managedEver||managed||String(value).includes(imageMarker);input.value=canonical(value,managedEver);const snapshot=history?remember(before):null;preserveProviderUndo(snapshot,before);if(render)draw();notify();if(restoreFocus&&!container.contains(document.activeElement))textSurface.focusEnd();}
  const focusAt=()=>textSurface.focusEnd();
  function figure(token){const fig=node('figure','entry-image-figure');fig.dataset.markdown=token.markdown;fig.dataset.clipboardPath=token.path;prepareClipboardImage(token,true);fig.contentEditable='false';const open=node('button','entry-inline-image'),photo=node('img');open.type='button';open.setAttribute('aria-label','View '+token.title);photo.alt=token.title;photo.loading='lazy';photo.decoding='async';photo.draggable=false;resolveImage(photo,token.path);open.append(photo);let openDelay;open.addEventListener('click',event=>{clearTimer(openDelay);focusTimers.delete(openDelay);if(event.detail===0)focusImage(token.path,false,token.occurrence||0);else {openDelay=setTimer(()=>{focusTimers.delete(openDelay);focusImage(token.path,false,token.occurrence||0);},300);focusTimers.add(openDelay);}});open.addEventListener('dblclick',event=>{clearTimer(openDelay);focusTimers.delete(openDelay);event.preventDefault();focusImage(token.path,true,token.occurrence||0);});fig.append(open);
    if(!readOnly()){
      const grip=node('button','entry-image-grip','↕');grip.type='button';grip.draggable=true;grip.setAttribute('aria-label','Move image');grip.title='Drag to move; arrow keys move one line';
      grip.addEventListener('dragstart',event=>{cancelFocusTimers();if(!beginImageDrag(fig,token)){event.preventDefault();return;}event.dataTransfer?.setData(imageDragType,imageDrag.nonce);if(event.dataTransfer)event.dataTransfer.effectAllowed='move';event.stopPropagation();});
      grip.addEventListener('dragend',clearImageDrag);
      grip.addEventListener('keydown',event=>{if(!['ArrowUp','ArrowDown'].includes(event.key))return;event.preventDefault();event.stopPropagation();const rows=[...container.children],at=rows.indexOf(fig),index=event.key==='ArrowUp'?Math.max(1,at-1):Math.min(rows.length,at+2);beginImageDrag(fig,token);finishImageMove(rows[index]||null);});
      let touch=null;
      grip.addEventListener('pointerdown',event=>{if(!['touch','pen'].includes(event.pointerType)||event.button!==0)return;cancelFocusTimers();event.preventDefault();event.stopPropagation();beginImageDrag(fig,token);touch={id:event.pointerId,x:event.clientX,y:event.clientY,moved:false};grip.setPointerCapture(event.pointerId);});
      grip.addEventListener('pointermove',event=>{if(!touch||event.pointerId!==touch.id)return;if(Math.hypot(event.clientX-touch.x,event.clientY-touch.y)>4)touch.moved=true;if(touch.moved){const scroller=container.closest('#editor');if(scroller){const bounds=scroller.getBoundingClientRect();if(event.clientY<bounds.top+32)scroller.scrollTop-=16;else if(event.clientY>bounds.bottom-32)scroller.scrollTop+=16;}updateImageTarget(event.clientY);}});
      const finishTouch=event=>{if(!touch||event.pointerId!==touch.id)return;const moved=touch.moved;touch=null;if(grip.hasPointerCapture?.(event.pointerId))grip.releasePointerCapture(event.pointerId);if(event.type==='pointercancel'||!moved)clearImageDrag();else finishImageMove(imageDrag?.beforeNode??null);};
      grip.addEventListener('pointerup',finishTouch);grip.addEventListener('pointercancel',finishTouch);
      const remove=node('button','entry-image-remove','×');remove.type='button';remove.setAttribute('aria-label','Remove image');remove.title='Remove image';remove.addEventListener('click',event=>{event.preventDefault();event.stopPropagation();cancelFocusTimers();removeImage(token);});fig.append(grip,remove);
    }return fig;}
  const tokenFor=(path,occurrence=0)=>imageTokens(input.value).filter(row=>row.path===path)[occurrence];
  const ownImage=(path,id)=>safeImagePath(path)?.startsWith('sources/'+id+'/');
  function removeImage(token){
    const target={...token,id:source.id,version:operation};
    if(!target.derived&&ownImage(target.path,target.id)){const current=tokenFor(target.path,target.occurrence||0);if(current)commit(replaceImageToken(input.value,current),{managed:true});return;}
    queue(async()=>{
      if(source?.id!==target.id||operation!==target.version)return;
      const current=tokenFor(target.path,target.occurrence||0);if(!current&&!target.derived)return;
      if(target.derived&&input.value.includes(imageMarker))return;
      const original=await validateEditorImageBlob(await readEditorImageBlob(await resolveImage(null,target.path)));
      const local=ownImage(target.path,target.id)?target.path:await upload(original,target.id);
      if(source?.id!==target.id||operation!==target.version)return;
      const latest=tokenFor(target.path,target.occurrence||0);if(!latest&&!target.derived)return;
      const baseline=target.derived?input.value+'\n\n'+imageMarkdown(local,target.title):replaceImageToken(input.value,latest,imageMarkdown(local,target.title));
      commit(target.derived?input.value:replaceImageToken(input.value,latest),{managed:true,historyBefore:canonical(baseline,true)});
    });
  }
  function clearImageDrag(){imageDrag=null;dropMarker.hidden=true;}
  function beginImageDrag(fig,token){clearImageDrag();if(readOnly()||!source||!container.contains(fig))return false;imageDrag={fig,token:{...token},id:source.id,version:operation,nonce:globalThis.crypto?.randomUUID?.()||String(++dragSerial),beforeNode:null};return true;}
  function validImageDrag(){return imageDrag&&source?.id===imageDrag.id&&operation===imageDrag.version&&container.contains(imageDrag.fig)&&!readOnly();}
  function updateImageTarget(clientY){if(!validImageDrag()){clearImageDrag();return;}
    const rows=[...container.children],host=container.getBoundingClientRect();let before=null,top=host.bottom;
    for(let index=1;index<rows.length;index++){const bounds=rows[index].getBoundingClientRect();if(clientY<(bounds.top+bounds.bottom)/2){before=rows[index];top=bounds.top;break;}top=bounds.bottom;}
    imageDrag.beforeNode=before;dropMarker.style.left=(host.left+4)+'px';dropMarker.style.top=top+'px';dropMarker.style.width=Math.max(24,host.width-8)+'px';dropMarker.hidden=false;
  }
  function finishImageMove(beforeNode){if(!validImageDrag()){clearImageDrag();return;}const target={...imageDrag,beforeNode};clearImageDrag();
    const move=()=>{if(source?.id!==target.id||operation!==target.version||!container.contains(target.fig)||target.beforeNode&&!container.contains(target.beforeNode))return;
      const rows=[...container.children],at=rows.indexOf(target.fig);if(target.beforeNode===target.fig||(rows[at+1]||null)===target.beforeNode)return;
      container.insertBefore(target.fig,target.beforeNode);const path=imageTokens(target.fig.dataset.markdown)[0]?.path,ordinal=[...container.querySelectorAll('.entry-image-figure')].filter(fig=>imageTokens(fig.dataset.markdown)[0]?.path===path).indexOf(target.fig),after=bodyFromDOM();commit(after,{managed:true,historyBefore:target.baseline,render:false});draw(true);
      [...container.querySelectorAll('.entry-image-figure')].filter(fig=>imageTokens(fig.dataset.markdown)[0]?.path===path)[ordinal]?.querySelector('.entry-image-grip')?.focus({preventScroll:true});
    };
    if(!target.token.derived){move();return;}
    queue(async()=>{if(source?.id!==target.id||operation!==target.version)return;const original=await validateEditorImageBlob(await readEditorImageBlob(await resolveImage(null,target.token.path))),path=ownImage(target.token.path,target.id)?target.token.path:await upload(original,target.id);
      if(source?.id!==target.id||operation!==target.version||!container.contains(target.fig))return;target.fig.dataset.markdown=imageMarkdown(path,target.token.title||'Original preview');target.baseline=canonical(bodyFromDOM(),true);move();
    });
  }
  function handleImageDrag(event,phase){const types=[...event.dataTransfer?.types||[]];if(!types.includes(imageDragType))return false;
    if(!validImageDrag()){clearImageDrag();return true;}
    if(phase==='over'){updateImageTarget(event.clientY);return true;}
    if(event.dataTransfer.getData(imageDragType)!==imageDrag.nonce){clearImageDrag();return true;}
    updateImageTarget(event.clientY);finishImageMove(imageDrag?.beforeNode??null);return true;
  }
  function draw(force=false){clearImageDrag();cancelFocusTimers();const activePaths=new Set(imageTokens(input.value).map(token=>token.path));if(!input.value.includes(imageMarker)&&!activePaths.size){const preview=previewImage(source);if(preview)activePaths.add(preview.path);}for(const path of clipboardImages.keys())if(!activePaths.has(path))clipboardImages.delete(path);const clean=strip(input.value),heading=/^\s*#[ \t]+([^\r\n]*)(?:\r?\n|$)/.exec(clean),content=(heading?clean.slice(heading[0].length).replace(/^\n/,''):clean).trimEnd(),counts=new Map(),layout=[],figures=[];
    for(const line of content.split('\n')){const tokens=imageTokens(line);if(!tokens.length){layout.push({text:line});continue;}let at=0;for(const token of tokens){if(token.start>at)layout.push({text:line.slice(at,token.start)});token.occurrence=counts.get(token.path)||0;counts.set(token.path,token.occurrence+1);const rendered=figure(token);figures.push(rendered);layout.push({figure:rendered});at=token.end;}if(at<line.length)layout.push({text:line.slice(at)});}
    if(!input.value.includes(imageMarker)&&!figures.length){const derived=previewImage(source);if(derived){const rendered=figure({...derived,derived:true,markdown:''});figures.push(rendered);layout.push({figure:rendered});}}
    const title=heading?.[1]||(/^\s*#(?:\s|$)/.test(input.value)?'':source?.title||'');textSurface.render(title,content,figures,{force,layout});
  }
  function queue(work){const run=pending.then(work);pending=run.catch(error=>onError?.(error));return pending;}
  // The first user image can arrive before the automatic preview save has
  // refreshed the catalog. Keep the visible preview in the Markdown order.
  async function previewMarkdown(){
    if(input.value.includes(imageMarker)||imageTokens(input.value).length)return '';
    const preview=previewImage(source);
    if(preview?.path && safeImagePath(preview.path))return imageMarkdown(preview.path,preview.title);
    if(!preview?.persist)return '';
    try {
      const path=await preview.persist();
      return path && !input.value.includes(imageMarker) ? imageMarkdown(path,preview.title) : '';
    } catch {return '';}
  }
  function insertAtSelection(parts,insert,preview){
    const existing=container.querySelector('.entry-image-figure');
    if(preview&&existing&&!existing.dataset.markdown)existing.dataset.markdown=preview;
    const wasManaged=managedEver;
    managedEver=true;
    if(!insert(parts,figure)){
      managedEver=wasManaged;
      if(preview&&existing?.dataset.markdown===preview)existing.dataset.markdown='';
      onError?.(Error('The insertion point changed. Paste again to add this content.'));
      return;
    }
    draw(true);
    textSurface.caretAfterImage(parts.at(-1)?.figure?.path);
  }
  function addFiles(files,{replaceAll=false,insert}={}){
    if(!source||readOnly())return;
    const id=source.id,version=operation,before=input.value;
    queue(async()=>{
      const additions=[];
      for(const file of files.slice(0,12)){
        if(source?.id!==id||operation!==version)return;
        const path=await upload(file,id);
        if(source?.id!==id||operation!==version)return;
        const title=file.name||'Image';
        additions.push({figure:{path,title,markdown:imageMarkdown(path,title)}});
      }
      if(!additions.length)return;
      const preview=replaceAll?'':await previewMarkdown();
      if(source?.id!==id||operation!==version)return;
      if(insert&&!replaceAll)return insertAtSelection(additions,insert,preview);
      const markdown=additions.map(part=>part.figure.markdown);
      if(preview)markdown.unshift(preview);
      const body=replaceAll&&input.value===before?'# ':strip(input.value);
      commit(body.trimEnd()+'\n\n'+markdown.join('\n\n'),{managed:true});
      focusAt();
    });
  }
  container.addEventListener('keydown',event=>{if(readOnly()||!(event.ctrlKey||event.metaKey)||event.key.toLowerCase()!=='z')return;event.preventDefault();historyStep(event.shiftKey);});
  async function focusImage(path,edit,occurrence=0){const token=tokenFor(path,occurrence)||(!input.value.includes(imageMarker)&&previewImage(source)?.path===path?{...previewImage(source),derived:true}:null);if(!token)return;focusedToken={id:source.id,path,derived:token.derived,occurrence,markdown:token.markdown};cropGeneration++;cropStatus.textContent='';cropStatus.hidden=true;mode(Boolean(edit)&&!readOnly());crop={x:0,y:0,width:1,height:1};drawCrop();resolveImage(image,path);if(!dialog.open)dialog.showModal();}
  saveButton.addEventListener('click',()=>{if(!focusedToken||readOnly()||!cropping||!dirty())return;const target={...focusedToken},rect={...crop},generation=cropGeneration;cropStatus.textContent='';cropStatus.hidden=true;saveButton.disabled=true;queue(async()=>{try{const url=await resolveImage(null,target.path),original=await readEditorImageBlob(url);const blob=await cropImageBlob(original,rect);if(generation!==cropGeneration||!dialog.open)return;const retain=target.derived||!ownImage(target.path,target.id),originalPath=retain?await upload(original,target.id):target.path;if(source?.id!==target.id||generation!==cropGeneration||!dialog.open)return;const path=await upload(blob,target.id);if(source?.id!==target.id||generation!==cropGeneration||!dialog.open)return;const token=tokenFor(target.path,target.occurrence);if((!token||token.markdown!==target.markdown)&&!target.derived)throw Error('The image changed. Its original is still saved.');const baseline=retain?(target.derived?input.value+'\n\n'+imageMarkdown(originalPath,'Original preview'):replaceImageToken(input.value,token,imageMarkdown(originalPath,token.title))):undefined;commit(token?replaceImageToken(input.value,token,imageMarkdown(path,token.title)):input.value+'\n\n'+imageMarkdown(path,'Preview image'),{managed:true,historyBefore:baseline===undefined?undefined:canonical(baseline,true)});dialog.close();focusAt(input.value.length);}catch(error){if(generation===cropGeneration&&dialog.open){cropStatus.textContent=error.message||'Could not save this crop. Retry or cancel.';cropStatus.hidden=false;onError?.(error);}}finally{saveButton.disabled=false;}});});
  return {load(next,body){const nextBody=next.images?.length?editableImageBody(body,next.images):body;if(source?.id===next.id&&input.value===lastText&&input.value===nextBody&&JSON.stringify(source.images||[])===JSON.stringify(next.images||[]))return;cancelFocusTimers();if(source?.id!==next.id&&dialog.open)dialog.close();operation++;clearImageDrag();providerUndoCache.clear();clipboardImages.clear();clipboardSequence++;source=next;input.value=nextBody;managedEver=input.value.includes(imageMarker);undo=[];redo=[];lastText=input.value;draw();},refresh(next){source=next;if(input.value!==lastText){lastText=input.value;draw();}},addFiles,async flush(){let observed;do{observed=pending;await observed;}while(observed!==pending);},closeFocus:()=>dialog.close(),focusImage,reset(){cancelFocusTimers();operation++;clearImageDrag();providerUndoCache.clear();clipboardImages.clear();clipboardSequence++;source=null;managedEver=false;container.replaceChildren();if(dialog.open)dialog.close();},getImages:()=>imageTokens(input.value)};
}
