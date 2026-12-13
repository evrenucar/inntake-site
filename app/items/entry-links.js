import {resolveEntryReference} from './entry-reference.js';

const memberships = value => [...new Set((value || []).filter(name => typeof name === 'string' && name.trim() && name === name.trim()))];

// Membership is the reference: one canonical entry, with its first collection
// as the current primary. Removing that membership promotes the next one.
export function entryLinkInfo(source, activeCollection = '') {
  const collections = memberships(Array.isArray(source?.collections) ? source.collections : source?.collection ? [source.collection] : []);
  const primary = collections[0] || '';
  return {collections, primary, linkedCount: Math.max(0, collections.length - 1),
    isLinked: Boolean(activeCollection && collections.includes(activeCollection) && activeCollection !== primary),
    sourceCollection: activeCollection && collections.includes(activeCollection) && activeCollection !== primary ? primary : ''};
}

export function resolveLocalEntryReference(value, sources) {
  const id = resolveEntryReference(value);
  if (!id) return null;
  return {id, source: (sources || []).find(source => source.id === id) || null};
}

export function planEntryLink(source, item, collection, availableCollections) {
  if (!source?.id || !resolveEntryReference(source.id) || !item || typeof item.revision !== 'string') throw Error('Refresh the original entry before linking it.');
  if (item.trashed || source.trashed) throw Error('Restore this entry from Trash before linking it.');
  const info = entryLinkInfo({...source, collections: Array.isArray(item.collections) ? item.collections : source.collections});
  if (!collection || info.collections.includes(collection)) return {action:'open', id:source.id, ...info};
  if (typeof collection !== 'string' || collection !== collection.trim() || !availableCollections?.includes(collection)) throw Error('Choose an existing collection.');
  return {action:'link', id:source.id, ...info, body:{revision:item.revision, collections:[...info.collections, collection]}};
}
