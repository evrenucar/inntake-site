// Clipboard HTML is transport only. No incoming HTML is inserted or rendered.
const kinds=new Set(['image/png','image/jpeg','image/webp','image/gif']);
const maxBytes=12*1024*1024,maxText=200000,maxImages=12,maxHTML=48*1024*1024;
const escape=value=>String(value).replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
function encode(value){const bytes=new TextEncoder().encode(JSON.stringify(value));let binary='';for(let at=0;at<bytes.length;at+=8192)binary+=String.fromCharCode(...bytes.subarray(at,at+8192));return btoa(binary);}
function imageInfo(dataURL,title='Image'){
  const match=/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]*={0,2})$/.exec(String(dataURL));
  if(!match||!kinds.has(match[1])||!match[2]||match[2].length%4!==0||match[2].length>17*1024*1024)throw Error('The copied image is unsupported or too large.');
  const size=match[2].length/4*3-(match[2].endsWith('==')?2:match[2].endsWith('=')?1:0);if(!size||size>12*1024*1024)throw Error('The copied image is larger than 12 MB.');
  return {type:match[1],encoded:match[2],size,name:String(title||'Image').slice(0,200)};
}
export function clipboardImage(dataURL,title='Image'){
  const info=imageInfo(dataURL,title),binary=atob(info.encoded),bytes=new Uint8Array(binary.length);for(let index=0;index<binary.length;index++)bytes[index]=binary.charCodeAt(index);
  return new File([bytes],info.name,{type:info.type});
}

export function validateClipboardBlocks(blocks){
  if(!Array.isArray(blocks)||blocks.length>512)throw Error('This clipboard entry is too large.');
  let images=0,size=0,text=0;return blocks.map(block=>{
    if(!block||typeof block!=='object')throw Error('Invalid clipboard content.');
    if(block.type==='text'&&typeof block.text==='string'){text+=block.text.length;if(text>maxText)throw Error('The copied text is too long.');return {type:'text',text:block.text};}
    if(block.type==='image'&&typeof block.dataURL==='string'){if(++images>maxImages)throw Error('Copy up to 12 images at a time.');const file=imageInfo(block.dataURL,block.title);size+=file.size;if(size>maxBytes)throw Error('Copy images up to 12 MB in total.');return {type:'image',title:file.name,dataURL:block.dataURL};}
    throw Error('Unsupported clipboard content.');
  });
}
export function richClipboard(blocks){
  blocks=validateClipboardBlocks(blocks);const payload=encode({version:1,blocks});
  const html='<div data-inntake-clipboard="1" data-inntake-payload="'+payload+'">'+blocks.map(block=>block.type==='text'?'<span style="white-space:pre-wrap">'+escape(block.text)+'</span>':'<img alt="'+escape(block.title)+'" src="'+block.dataURL+'">').join('')+'</div>';
  if(html.length>maxHTML)throw Error('The copied entry is too large.');
  return {html,text:blocks.map(block=>block.type==='text'?block.text:'['+block.title+']').join('')};
}
export function readRichClipboard(html){
  if(typeof html!=='string'||html.length>maxHTML)return null;
  // Read only our inert metadata attributes. Never construct an HTML document:
  // a forged marker is merely untrusted JSON and cannot authorize URLs/paths.
  const attribute=(tag,name)=>{const match=new RegExp('(?:^|\\s)'+name+'\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))','i').exec(tag);return match?.[1]??match?.[2]??match?.[3]??null;};
  for(const match of html.matchAll(/<div\b[^>]*>/gi)){
    const tag=match[0];if(attribute(tag,'data-inntake-clipboard')!=='1')continue;
    const payload=attribute(tag,'data-inntake-payload');if(!payload||!/^[A-Za-z0-9+/=]+$/.test(payload))return null;
    try {const binary=atob(payload),bytes=new Uint8Array(binary.length);for(let index=0;index<binary.length;index++)bytes[index]=binary.charCodeAt(index);const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));if(value.version!==1)return null;return validateClipboardBlocks(value.blocks);}catch{return null;}
  }return null;
}

export function readClipboardHTML(html){
  const blocks=readRichClipboard(html);
  if(!blocks&&typeof html==='string'&&/data-inntake-clipboard\b/i.test(html)){const error=Error('This copied entry could not be read. Nothing was pasted; copy it again.');error.inntakeClipboardInvalid=true;throw error;}
  return blocks;
}

export async function clipboardImageData(blob){
  if(!blob||!kinds.has(blob.type)||blob.size>12*1024*1024)throw Error('This image cannot be copied.');
  return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(Error('Could not read the copied image.'));reader.readAsDataURL(blob);});
}
