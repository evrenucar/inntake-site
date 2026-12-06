// Canonical UUIDs remain unchanged. The compact reference is a reversible
// representation of all 128 bits, never a shortened prefix or a second ID.
export const ENTRY_ID_ALPHABET='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuidInput = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const compactInput=/^[1-9A-HJ-NP-Za-km-z]{22}$/;
const maxUuid=(1n<<128n)-1n;
export function compactEntryId(uuid) {
  if(typeof uuid!=='string'||!uuidInput.test(uuid))return '';
  let value=BigInt('0x'+uuid.replaceAll('-','')),encoded='';
  while(value){encoded=ENTRY_ID_ALPHABET[Number(value%58n)]+encoded;value/=58n;}
  return encoded.padStart(22,ENTRY_ID_ALPHABET[0]);
}
export function resolveEntryReference(input) {
  if(typeof input!=='string')return '';
  const value=input.trim();
  if(uuidInput.test(value))return value.toLowerCase();
  if(!compactInput.test(value))return '';
  let number=0n;
  for(const char of value)number=number*58n+BigInt(ENTRY_ID_ALPHABET.indexOf(char));
  if(number>maxUuid)return '';
  const hex=number.toString(16).padStart(32,'0');
  const uuid=[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
  return compactEntryId(uuid)===value?uuid:'';
}
export function entryReference(source) {
  return typeof source?.id === 'string' && idPattern.test(source.id) ? source.id : '';
}

// A small editor-only control; no new identity store or document schema.
export function renderEntryReference(container, source, {
  document = container?.ownerDocument || globalThis.document,
  clipboard = globalThis.navigator?.clipboard,
  onStatus = () => {},
} = {}) {
  if (!container) return null;
  container.replaceChildren();
  const uuid=entryReference(source),id=compactEntryId(uuid);
  container.hidden=!id;
  if (!id) return null;
  const button=document.createElement('button');
  button.type='button';button.className='entry-id-copy';
  button.textContent='ID '+id+' · Copy';
  button.title='Original UUID: '+uuid;button.setAttribute('aria-label','Copy entry ID '+id+'; original UUID '+uuid);
  let input;
  button.addEventListener('click',async()=>{
    try {
      if (typeof clipboard?.writeText!=='function') throw Error('Clipboard unavailable');
      await clipboard.writeText(id);
      if(container.children[0]!==button)return;
      if(input)input.hidden=true;
      onStatus('Entry ID copied.');
    } catch {
      if(container.children[0]!==button)return;
      // A regular readonly field supports manual copy when clipboard permission
      // is denied (including insecure LAN previews); no false success message.
      if(!input){input=document.createElement('input');input.type='text';input.readOnly=true;input.className='entry-id-value';input.setAttribute('aria-label','Entry ID');container.append(input);}
      input.value=id;input.title='Original UUID: '+uuid;input.hidden=false;input.focus({preventScroll:true});input.select();
      onStatus('Copy the selected entry ID.');
    }
  });
  container.append(button);
  return button;
}
