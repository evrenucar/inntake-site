// A list, or one heading before each URL. Mixed prose remains ordinary capture.
export function captureBatchLinks(value, cleanLink) {
  const lines=String(value).split(/\r?\n/).map(line=>line.trim().replace(/\\+$/,'').trim()).filter(Boolean);
  if(lines.length<2)return null;
  const urls=[];let heading=false;
  for(const line of lines){
    const candidate=line.replace(/^[-*]\s+(?=<?https?)/i,'').replace(/^<([^<>]+)>$/,'$1').replace(/\\([:._-])/g,'$1');
    const url=cleanLink(candidate);
    if(url){const parsed=new URL(url),host=parsed.hostname.toLowerCase(),decode=value=>value.replace(/%([0-9a-f]{2})/gi,(encoded,hex)=>{const char=String.fromCharCode(parseInt(hex,16));return /[A-Za-z0-9_-]/.test(char)?char:encoded;});
      // Repair encoded YouTube IDs without rewriting signed paths/query values.
      urls.push(/^(?:(?:www|m|music)\.)?youtube\.com$/.test(host)?url.replace(/([?&]v=)([^&#]*)/i,(_match,key,id)=>key+decode(id)):/^(?:www\.)?youtu\.be$/.test(host)?url.replace(/^(https?:\/\/[^/]+\/)([^?#]*)/i,(_match,base,id)=>base+decode(id)):url);heading=false;}
    else {if(heading||/^(?:<?https?[:\\]|[a-z][a-z\d+.-]*:\/\/)/i.test(candidate)||line.length>300)return null;heading=true;}
  }
  if(heading||urls.length<2)return null;
  if(urls.length>100)throw Error('Paste up to 100 links at a time.');
  const seen=new Set();return urls.filter(url=>{const key=new URL(url).href;if(seen.has(key))return false;seen.add(key);return true;});
}
