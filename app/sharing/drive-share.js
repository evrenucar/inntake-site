// The guest reader must not load the owner store, Drive credentials or sync code.
import {boundedBytes, decodeShareKey, encodeShareKey, openShare, parseShareFragment, safeShareUrl, SHARE_LIMITS} from './share-bundle.js';

export const DRIVE_API = 'https://www.googleapis.com/drive/v3';
export const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
export const SHARE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export function googleConfig(win = globalThis, doc = win.document) {
  const config = win.__INNTAKE_GOOGLE_CONFIG__ || {};
  const meta = name => doc?.querySelector?.('meta[name="inntake-' + name + '"]')?.content?.trim() || '';
  return {clientId: config.clientId || meta('google-client-id'), apiKey: config.apiKey || meta('drive-browser-key')};
}

function validate({fileId, shareId, resourceKey}) {
  if (!FILE_ID_PATTERN.test(fileId || '') || !SHARE_ID_PATTERN.test(shareId || '') ||
      (resourceKey != null && !/^[a-zA-Z0-9_-]{1,256}$/.test(resourceKey))) {
    throw Error('This Google Drive share link is incomplete. Ask the owner for the full link.');
  }
}

export function makeDriveShareUrl(baseUrl, reference, key) {
  validate(reference);
  const safe = safeShareUrl(baseUrl);
  if (!safe) throw Error('Invalid sharing host.');
  const url = new URL(safe);
  url.search = new URLSearchParams({provider: 'gdrive', fileId: reference.fileId, id: reference.shareId});
  if (reference.resourceKey) url.searchParams.set('resourceKey', reference.resourceKey);
  url.hash = 'key=' + encodeShareKey(typeof key === 'string' ? decodeShareKey(key) : key);
  return url.href;
}

export function parseDriveShareLocation(href) {
  const {hash, searchParams: params} = new URL(href);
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
