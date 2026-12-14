import {readClipboardHTML} from './entry-clipboard.js';
// A single native editing host. Only plain text and trusted image references leave it.
const blocks=new Set(['DIV','P','H1','H2','H3','H4','H5','H6','LI','PRE','BLOCKQUOTE','FIGURE']);
export function surfaceText(root,{images=false}={}) {
  function read(node){
    if(node.nodeType===3)return node.nodeValue||'';
    if(node.nodeType!==1&&node.nodeType!==11)return '';
    if(node.matches?.('.entry-image-figure'))return images?node.dataset.markdown||'':'';
    if(['BUTTON','INPUT','SCRIPT','STYLE','IFRAME','OBJECT','IMG'].includes(node.tagName))return '';
    if(node.tagName==='BR')return '\n';
    let value='';for(const child of node.childNodes||[]){const text=read(child);if(blocks.has(child.tagName)&&value&&!value.endsWith('\n'))value+='\n';value+=text;if(blocks.has(child.tagName)&&child!==node.lastChild&&!value.endsWith('\n'))value+='\n';}return value;
  }
  return read(root).replace(/\r\n?/g,'\n');
}
// A catalog refresh can arrive between two keystrokes, after autosave has
// cleared the draft. Keep native text nodes and selection in the editing host.
export function refreshEntrySurface(container, rows, makeLine) {
  const doc = container.ownerDocument;
  const selection = doc.activeElement === container ? doc.defaultView.getSelection() : null;
  const old = [...container.childNodes];
  const text = old.map(el => el.matches?.('.entry-image-figure') ? '\uFFFC' : surfaceText(el).replace(/\n$/, ''));
  const desired = rows.map(row => row.figure ? '\uFFFC' : row.text);
  const available = new Map();
  // Match repeated lines in document order. Keep the title distinct from body lines.
  for (let i = old.length - 1; i >= 0; i--) {
    if (!old[i].matches?.('.entry-text-line')) continue;
    const key = (i ? 'body:' : 'title:') + text[i];
    if (!available.has(key)) available.set(key, []);
    available.get(key).push(old[i]);
  }
  const next = rows.map((row,i) => row.figure ||
    available.get((i ? 'body:' : 'title:') + row.text)?.pop() || makeLine(row.text, i === 0));
  if (next.length === old.length && next.every((el,i) => el === old[i])) return;

  const keep = new Set(next);
  const before = text.join('\n'), after = desired.join('\n');
  function remember(node, offset) {
    const selectedRange = selection.getRangeAt(0);
    const followInsertion = !selectedRange.collapsed &&
      selectedRange.startContainer === node && selectedRange.startOffset === offset;
    if (node === container) {
      const start = offset === old.length ? before.length : text.slice(0,offset).reduce((n,s) => n+s.length+1, 0);
      return {start,followInsertion};
    }
    let line = node;
    while (line.parentNode && line.parentNode !== container) line = line.parentNode;
    if (keep.has(line)) return {node,offset};
    const range = doc.createRange();
    range.selectNodeContents(line);
    range.setEnd(node,offset);
    const start = text.slice(0,old.indexOf(line)).reduce((n,s) => n+s.length+1, 0);
    return {start:start+range.toString().length,followInsertion};
  }
  function restore(point) {
    if (point.node) return [point.node,point.offset];
    let pos = globalThis.inntakeEntryText.mapSelection(before,after,point.start,point.followInsertion);
    for (const [i,line] of next.entries()) {
      if (pos <= desired[i].length) {
        if (rows[i].figure) return [container,i+pos];
        if (!pos && !desired[i]) return [line,0];
        const walker = doc.createTreeWalker(line, 4); // SHOW_TEXT
        for (let child = walker.nextNode(); child; child = walker.nextNode()) {
          if (pos <= child.length) return [child,pos];
          pos -= child.length;
        }
        return [line,line.childNodes.length];
      }
      pos -= desired[i].length+1;
    }
    return [container,next.length];
  }
  const selected = selection?.rangeCount && container.contains(selection.anchorNode) && container.contains(selection.focusNode);
  const anchor = selected && remember(selection.anchorNode,selection.anchorOffset);
  const focus = selected && remember(selection.focusNode,selection.focusOffset);
  const scroller = selected && container.closest('#editor');
  const rect = scroller && selection.getRangeAt(0).getBoundingClientRect();
  for (const child of old) if (!keep.has(child)) child.remove();
  let cursor = container.firstChild;
  for (const el of next) {
    if (el !== cursor) container.insertBefore(el,cursor);
    else cursor = cursor.nextSibling;
  }
  if (selected) {
    const [a,ai] = restore(anchor), [f,fi] = restore(focus);
    if (a !== selection.anchorNode || ai !== selection.anchorOffset || f !== selection.focusNode || fi !== selection.focusOffset) {
      selection.setBaseAndExtent(a,ai,f,fi);
    }
    if (rect?.height && selection.rangeCount) {
      const current = selection.getRangeAt(0).getBoundingClientRect();
      if (current.height) scroller.scrollTop += current.top - rect.top;
    }
  }
}

export function createEntryTextSurface({container,readOnly,onEdit,onReplace,onHistory,onImageFiles,onImageDrag,onClipboardCopy,onClipboardPaste,onClipboardError}) {
  const doc=container.ownerDocument||document;
  container.setAttribute('role','textbox');container.setAttribute('aria-multiline','true');container.tabIndex=0;
  const selection=()=>doc.defaultView?.getSelection?.()||globalThis.getSelection?.();
  const currentRange=()=>{const selected=selection();if(!selected?.rangeCount)return null;const range=selected.getRangeAt(0);return container.contains(range.commonAncestorContainer)?range:null;};
  function fullSelection(){
    const range=currentRange();if(!range||range.collapsed)return false;
    const prefix=doc.createRange(),suffix=doc.createRange();prefix.selectNodeContents(container);prefix.setEnd(range.startContainer,range.startOffset);suffix.selectNodeContents(container);suffix.setStart(range.endContainer,range.endOffset);
    // Native selections may end in the last text node, rather than at host N.
    // Unselected image pixels count, including virtual previews; controls do not.
    const meaningful=fragment=>surfaceText(fragment).trim().length>0||!!fragment.querySelector?.('img');
    return !meaningful(prefix.cloneContents())&&!meaningful(suffix.cloneContents());
  }
  function focusEnd(){container.focus();const range=doc.createRange(),last=[...container.children].filter(node=>!node.matches('.entry-image-figure')).at(-1)||container;range.selectNodeContents(last);range.collapse(false);const selected=selection();selected?.removeAllRanges();selected?.addRange(range);}
  function caretAfterImage(path){
    if(!path||doc.activeElement!==container)return;
    const image=[...container.children].find(node=>node.dataset.clipboardPath===path);
    if(!image)return;
    const range=doc.createRange();range.setStartAfter(image);range.collapse(true);
    const selected=selection();selected?.removeAllRanges();selected?.addRange(range);
  }
  function plainParts({images=false}={}){const text=surfaceText(container,{images}),lines=text.split('\n'),first=lines.shift()||'',title=first.slice(0,200),overflow=first.slice(200),body=(overflow?overflow+'\n':'')+lines.join('\n');return {title,body:body.replace(/^\n/,'').trimEnd()};}
  function selectedText(){const range=currentRange();return range?surfaceText(range.cloneContents(),{images:true}):'';}
  function line(value, title=false) {
    const element = doc.createElement('div');
    element.className = 'entry-text-line ' + (title ? 'entry-title-segment' : 'entry-body-segment');
    element.textContent = value;
    if (!value) element.append(doc.createElement('br'));
    return element;
  }
  // Browsers otherwise clone the title div (or put a <br> inside it).
  // Make a real body line before the first character is entered.
  function splitTitle(range, text) {
    const title = container.firstElementChild;
    if (!range || !title?.classList.contains('entry-title-segment') ||
        !title.contains(range.startContainer) || !title.contains(range.endContainer)) return false;
    const leading = doc.createRange(), trailing = doc.createRange();
    leading.selectNodeContents(title);
    leading.setEnd(range.startContainer, range.startOffset);
    trailing.selectNodeContents(title);
    trailing.setStart(range.endContainer, range.endOffset);
    const values = text.split('\n');
    const head = surfaceText(leading.cloneContents()).replace(/\n$/, '') + values.shift();
    const tail = surfaceText(trailing.cloneContents()).replace(/\n$/, '');
    const caret = values.at(-1).length;
    values[values.length-1] += tail;
    title.textContent = head;
    if (!head) title.append(doc.createElement('br'));
    const body = values.map(value => line(value));
    title.after(...body);
    const last = body.at(-1);
    selection().collapse(last.firstChild.nodeType === 3 ? last.firstChild : last, caret);
    onEdit();
    return true;
  }
  function replaceText(text){
    if(readOnly())return;const range=currentRange();if(!range){focusEnd();return replaceText(text);}
    if(fullSelection()){onReplace(text);return;}
    text = text.replace(/\r\n?/g, '\n');
    if (text.includes('\n') && splitTitle(range,text)) return;
    range.deleteContents();const inserted=doc.createTextNode(text);range.insertNode(inserted);range.setStartAfter(inserted);range.collapse(true);const selected=selection();selected.removeAllRanges();selected.addRange(range);onEdit();
  }
  // Cmd/Ctrl+A, arrows, Home/End and Shift selections belong to the browser.
  for(const name of ['copy','cut'])container.addEventListener(name,event=>{
    const range=currentRange();if(!range||range.collapsed)return;
    event.preventDefault();
    if(!event.clipboardData){onClipboardError?.(Error('Clipboard access is unavailable. Your entry has not changed.'));return;}
    try{const fragment=range.cloneContents();event.clipboardData.setData('text/plain',selectedText());
      const copied=onClipboardCopy?.(event,fragment,name);if(copied===false&&name==='cut')return;
    }catch(error){onClipboardError?.(error);return;}
    if(name==='cut'&&!readOnly()){range.deleteContents();onEdit();}
  });
  container.addEventListener('paste',event=>{
    if(readOnly()){event.preventDefault();return;}
    const files=[...event.clipboardData?.files||[]].filter(file=>file.type.startsWith('image/'));
    event.preventDefault();event.stopPropagation();
    let rich;try{rich=readClipboardHTML(event.clipboardData?.getData?.('text/html'));}catch(error){onClipboardError?.(error);return;}
    if(rich||files.length){
      // Saving the draft and uploading images can move the browser selection.
      const range=currentRange()?.cloneRange();
      const options={replaceAll:fullSelection(),insert(parts,makeFigure){
        if(!range||!container.contains(range.commonAncestorContainer))return false;
        const title=container.querySelector('.entry-title-segment');
        if(parts[0]?.figure&&range.collapsed&&title&&(title.contains(range.startContainer)||(range.startContainer===container&&!range.startOffset))){
          range.setStartAfter(title);range.collapse(true);
        }
        range.deleteContents();
        const fragment=doc.createDocumentFragment();
        for(const part of parts)fragment.append(part.figure?makeFigure(part.figure):doc.createTextNode(part.text));
        range.insertNode(fragment);onEdit();return true;
      }};
      if(rich)onClipboardPaste?.(rich,options);
      else onImageFiles(files,range?options:{});
      return;
    }
    // Never let HTML into the live DOM, even temporarily.
    const text=event.clipboardData?.getData('text/plain');if(text)replaceText(text);
  });
  container.addEventListener('dragover',event=>{event.preventDefault();onImageDrag?.(event,'over');});
  container.addEventListener('drop',event=>{
    event.preventDefault();event.stopPropagation();if(readOnly())return;
    if(onImageDrag?.(event,'drop'))return;
    if([...event.dataTransfer?.types||[]].includes('application/x-inntake-entry-image'))return;
    const files=[...event.dataTransfer?.files||[]].filter(file=>file.type.startsWith('image/'));
    if(files.length)onImageFiles(files);else {const text=event.dataTransfer?.getData('text/plain');if(text)replaceText(text);}
  });
  let composing=false;
  container.addEventListener('compositionstart',()=>{composing=true;});
  container.addEventListener('compositionend',()=>{composing=false;onEdit();});
  container.addEventListener('input',event=>{if(!composing&&!event.isComposing&&!readOnly()){onEdit();}});
  container.addEventListener('beforeinput',event=>{
    if(readOnly()){event.preventDefault();return;}
    if(event.inputType==='historyUndo'||event.inputType==='historyRedo'){event.preventDefault();onHistory(event.inputType==='historyRedo');return;}
    if (!composing && !event.isComposing && event.cancelable &&
        ['insertParagraph','insertLineBreak'].includes(event.inputType) && splitTitle(currentRange(),'\n')) {
      event.preventDefault();
      return;
    }
    if(!composing&&!event.isComposing&&fullSelection()&&event.inputType?.startsWith('delete')){event.preventDefault();onReplace('');}
    // Paste/drop are handled above as plaintext; block formatting/HTML insertion.
    if(event.inputType?.startsWith('format')||event.inputType==='insertFromYank')event.preventDefault();
  });
  return {plainParts,selectedText,fullSelection,focusEnd,caretAfterImage,
    get composing(){return composing;},
    render(title,body,figures,{force=false,layout,refresh=false}={}){
      const editable = readOnly()?'false':'true';
      if (container.contentEditable !== editable) container.contentEditable = editable;
      if (container.getAttribute('aria-readonly') !== String(readOnly())) container.setAttribute('aria-readonly',String(readOnly()));
      const rows=layout||[{text:body},...figures.map(figure=>({figure}))],desiredText=[title,...rows.filter(row=>!row.figure).map(row=>row.text)],existingText=[...container.children].filter(node=>!node.matches('.entry-image-figure'));
      if(refresh) return refreshEntrySurface(container,[{text:title},...rows],line);
      if(!force&&existingText.length===desiredText.length&&existingText.every((node,index)=>surfaceText(node).replace(/\n$/,'')===desiredText[index])){
        for(const figure of container.querySelectorAll('.entry-image-figure'))figure.remove();
        let at=1;for(const row of rows){if(row.figure)container.insertBefore(row.figure,existingText[at]||null);else at++;}return;
      }
      container.replaceChildren(line(title,true),...rows.map(row=>row.figure||line(row.text)));
    },reset(){container.replaceChildren();}
  };
}
