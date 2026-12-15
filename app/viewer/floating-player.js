// The live iframe stays in its original card. Only the card's presentation
// changes, so browsing never reloads the cross-origin player.
export function floatingPlayerRect(rect, viewport) {
  // The card border and toolbar sit outside the minimum 200px video viewport.
  const margin=8,bar=44+2,availableWidth=Math.max(1,viewport.width-margin*2),availableHeight=Math.max(1,viewport.height-margin*2);
  const maximum=Math.max(1,Math.min(720,availableWidth,Math.max(1,availableHeight-bar)*16/9));
  const minimum=Math.min(220,maximum),width=Math.max(minimum,Math.min(maximum,rect?.width||Math.min(360,maximum)));
  const height=Math.min(availableHeight,Math.max(200,(width-2)*9/16)+bar);
  const left=Math.max(margin,Math.min(viewport.width-width-margin,rect?.left??viewport.width-width-16));
  const top=Math.max(margin,Math.min(viewport.height-height-margin,rect?.top??viewport.height-height-16));
  return {left,top,width,height};
}
export function createFloatingPlayer({card,handle,resize,viewport=()=>({width:window.innerWidth,height:window.innerHeight}),host=window}={}) {
  let floating=false,rect,gesture=null;
  const listeners=[];
  const listen=(target,name,fn)=>{target.addEventListener(name,fn);listeners.push(()=>target.removeEventListener(name,fn));};
  function draw(){if(!floating)return;rect=floatingPlayerRect(rect,viewport());for(const key of ['left','top','width','height'])card.style[key]=rect[key]+'px';}
  function finish(event){if(!gesture||event&&event.pointerId!==gesture.pointerId)return;try{gesture.target.releasePointerCapture?.(gesture.pointerId);}catch{}gesture=null;card.classList.remove('player-adjusting');}
  function start(kind,event){if(!floating||gesture||event.isPrimary===false||event.button!==undefined&&event.button!==0)return;event.preventDefault();event.stopPropagation();gesture={kind,target:event.currentTarget,pointerId:event.pointerId,x:event.clientX,y:event.clientY,rect:{...rect}};try{gesture.target.setPointerCapture?.(event.pointerId);}catch{}card.classList.add('player-adjusting');}
  function move(event){if(!gesture||event.pointerId!==gesture.pointerId)return;event.preventDefault();const dx=event.clientX-gesture.x,dy=event.clientY-gesture.y;rect=gesture.kind==='move'?{...gesture.rect,left:gesture.rect.left+dx,top:gesture.rect.top+dy}:{...gesture.rect,width:gesture.rect.width+(Math.abs(dx)>=Math.abs(dy)*16/9?dx:dy*16/9)};draw();}
  for(const [target,kind]of [[handle,'move'],[resize,'resize']]){
    listen(target,'pointerdown',event=>start(kind,event));listen(target,'pointermove',move);listen(target,'pointerup',finish);listen(target,'pointercancel',finish);listen(target,'lostpointercapture',finish);
    listen(target,'keydown',event=>{if(!floating||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key))return;event.preventDefault();const step=event.shiftKey?32:12,direction=['ArrowLeft','ArrowUp'].includes(event.key)?-1:1;if(kind==='resize')rect={...rect,width:rect.width+step*direction};else rect={...rect,[['ArrowLeft','ArrowRight'].includes(event.key)?'left':'top']:rect[['ArrowLeft','ArrowRight'].includes(event.key)?'left':'top']+step*direction};draw();});
  }
  listen(host,'resize',draw);
  return {
    get floating(){return floating;},
    setFloating(value){value=!!value;if(value===floating){draw();return;}finish();floating=value;card.classList.toggle('floating-video',value);handle.hidden=resize.hidden=!value;if(value)draw();else for(const key of ['left','top','width','height'])card.style[key]='';},
    dispose(){finish();for(const off of listeners)off();card.classList.remove('floating-video');for(const key of ['left','top','width','height'])card.style[key]='';handle.remove();resize.remove();},
  };
}
