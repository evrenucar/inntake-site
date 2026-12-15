// INNTAKE + version byte, 96-bit nonce, encrypted ZIP and 128-bit GCM tag.
// The header is authenticated. It contains no title, path or recovery key.
import {maxArchive} from './backup-zip.js';
import {base64Bytes} from './base64.js';

const header = new Uint8Array([0x49, 0x4e, 0x4e, 0x54, 0x41, 0x4b, 0x45, 1]);
const nonceLength = 12, tagLength = 16;
const overhead = header.length + nonceLength + tagLength;
const unlockError = 'Could not unlock this backup. Check the recovery key and file.';

function keyText(raw) {
  return 'INN1-' + btoa(String.fromCharCode(...raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function createRecoveryKey() {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  try { return keyText(raw); }
  finally { raw.fill(0); }
}

async function importKey(text, usage) {
  const value = typeof text === 'string' ? text.trim() : '';
  if (!/^INN1-[a-zA-Z0-9_-]{43}$/.test(value)) throw Error(unlockError);
  const raw = base64Bytes(value.slice(5).replace(/-/g, '+').replace(/_/g, '/') + '=');
  try {
    if (keyText(raw) !== value) throw Error(unlockError);
    return await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [usage]);
  } finally { raw.fill(0); }
}

function params(iv) {
  return {name:'AES-GCM', iv, additionalData:header, tagLength:tagLength * 8};
}

function isZip(bytes) {
  return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4;
}

export async function sealBackup(zip, key) {
  if (!zip?.size || zip.size > maxArchive) throw Error('Choose an Inntake ZIP up to 128 MiB.');
  const secret = await importKey(key, 'encrypt');
  const nonce = crypto.getRandomValues(new Uint8Array(nonceLength));
  const bytes = new Uint8Array(await zip.arrayBuffer());
  try {
    if (!isZip(bytes)) throw Error('Expected an Inntake ZIP backup.');
    const cipher = await crypto.subtle.encrypt(params(nonce), secret, bytes);
    return new Blob([header, nonce, cipher], {type:'application/octet-stream'});
  } finally { bytes.fill(0); }
}

export async function openBackup(file, key) {
  // Check size before allocating or decoding an untrusted file.
  if (!file?.size || file.size <= overhead || file.size > maxArchive + overhead) {
    throw Error('Choose an encrypted Inntake backup containing up to 128 MiB.');
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!header.every((byte, i) => byte === bytes[i])) throw Error('Unsupported encrypted backup. Choose an Inntake .inntake file.');
  const offset = header.length + nonceLength;
  const nonce = bytes.subarray(header.length, offset);
  const secret = await importKey(key, 'decrypt');
  let plain;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt(params(nonce), secret, bytes.subarray(offset)));
    if (!isZip(plain)) throw Error(unlockError);
    // The usual Inntake parser still checks the manifest, entries and attachments.
    return new Blob([plain], {type:'application/zip'});
  } catch { throw Error(unlockError); }
  finally { plain?.fill(0); }
}
