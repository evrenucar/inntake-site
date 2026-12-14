// The guest reader must not load the owner store, Drive credentials or sync code.
import {boundedBytes, decodeShareKey, encodeShareKey, openShare, parseShareFragment, safeShareUrl, SHARE_LIMITS, validShareId} from './share-bundle.js';

export const DRIVE_API = 'https://www.googleapis.com/drive/v3';
export const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
export const SHARE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export function googleConfig(win = globalThis, doc = win.document) {
  const config = win.__INNTAKE_GOOGLE_CONFIG__ || {};
  const meta = name => doc?.querySelector?.('meta[name="inntake-' + name + '"]')?.content?.trim() || '';
  return {clientId: config.clientId || meta('google-client-id'), apiKey: config.apiKey || meta('drive-browser-key')};
}

function validate({fileId, shareId, resourceKey}) {
  if (!FILE_ID_PATTERN.test(fileId || '') || !validShareId(shareId) ||
      (resourceKey != null && !/^[a-zA-Z0-9_-]{1,256}$/.test(resourceKey))) {
    throw Error('This Google Drive share link is incomplete. Ask the owner for the full link.');
  }
}

export function makeDriveShareUrl(baseUrl, reference, key) {
  validate(reference);
  const safe = safeShareUrl(baseUrl);
  if (!safe) throw Error('Invalid sharing host.');
  const url = new URL(safe);
  const parts = ['d',reference.fileId];
  if (reference.resourceKey) parts.push(reference.resourceKey);
  url.search = '';
  url.hash = [...parts,reference.shareId,encodeShareKey(typeof key === 'string' ? decodeShareKey(key) : key)].join('/');
  return url.href;
}

export function parseDriveShareLocation(href) {
  const {hash, search, searchParams: params} = new URL(href);
  if (hash.startsWith('#d/')) {
    if (search || hash.length > 460) throw Error('Invalid Google Drive share link.');
    const parts = hash.slice(3).split('/');
    if (parts.length !== 3 && parts.length !== 4) throw Error('Invalid Google Drive share link.');
    const key = decodeShareKey(parts.pop()), shareId = parts.pop();
    const reference = {fileId:parts[0],shareId,resourceKey:parts[1] ?? null};
    validate(reference);
    return {...reference,key};
  }
  const names = [...params.keys()];
  if (params.get('provider') !== 'gdrive' || names.length !== new Set(names).size ||
      names.some(name => !['provider', 'fileId', 'id', 'resourceKey'].includes(name))) throw Error('Invalid Google Drive share link.');
  const reference = {fileId: params.get('fileId'), shareId: params.get('id'), resourceKey: params.get('resourceKey')};
  validate(reference);
  return {...reference, key: parseShareFragment(hash)};
}

export async function fetchPublicDriveShare({fileId, shareId, resourceKey, key, apiKey, network = globalThis.fetch?.bind(globalThis)}) {
  validate({fileId, shareId, resourceKey});
  const url = new URL(DRIVE_API + '/files/' + fileId);
  url.searchParams.set('alt', 'media');
  if (apiKey) url.searchParams.set('key', apiKey);
  const response = await network(url.href, {
    method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'origin',
    headers: resourceKey ? {'X-Goog-Drive-Resource-Keys': fileId + '/' + resourceKey} : {},
    signal: globalThis.AbortSignal?.timeout?.(30000),
  });
  if (!response.ok) throw Error('This share is unavailable or has been stopped.');
  const wire = await boundedBytes(response, SHARE_LIMITS.bundleBytes);
  return openShare(wire, key, shareId);
}
