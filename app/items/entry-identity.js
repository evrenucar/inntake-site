const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// A scope names this library, not a person/device. Existing entry IDs never
// change. Old token connections record GitHub's immutable repository ID on
// their next ordinary sync before they can create new scoped playlist IDs.
export function playlistIdentityScope(binding, localNamespace) {
  if (binding && typeof binding.branch === 'string' && binding.branch && binding.branch.length <= 128 && !/[\s\x00-\x1f]/.test(binding.branch)) {
    const id = Number(binding.repoId);
    if (Number.isSafeInteger(id) && id > 0) return 'github-repo:' + id + ':' + binding.branch;
    throw Error('Sync this library once to confirm its repository before importing another playlist.');
  }
  if (!uuid.test(localNamespace || '')) throw Error('Could not establish this library’s playlist identity.');
  return 'local-library:' + localNamespace;
}

export async function playlistScopeForStore(store, binding, uuidFactory = () => crypto.randomUUID()) {
  if (binding?.repoId || binding?.repo || binding?.repoFullName) return playlistIdentityScope(binding);
  // The library-wide browser lock spans the read and first write, including
  // separate tabs. A per-module promise alone would not protect this UUID.
  return store.exclusive(async () => {
    let value = await store.read();
    if (!uuid.test(value || '')) {
      value = uuidFactory();
      playlistIdentityScope(null, value);
      await store.write(value);
    }
    return playlistIdentityScope(null, value);
  });
}

const sort = value => Array.isArray(value) ? value.map(sort) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sort(value[key])])) : value;

// Only bookkeeping is ignored. User text, collection order (the primary),
// attachments and image bytes remain part of the identity conflict check.
export function entryContent(item) {
  const result = {...item};
  for (const key of ['revision','updatedAt','captureHash','canonical','note']) delete result[key];
  if (result.linkPreview) { result.linkPreview = {...result.linkPreview}; delete result.linkPreview.retrievedAt; }
  for (const key of ['tags','relatedIds','sourcePaths']) result[key] = result[key] || [];
  result.urls = result.urls || (result.url ? [result.url] : []);
  if (result.image && !result.sourcePaths.some(path => /^sources\/[0-9a-f-]{36}\/image\.(png|jpe?g|gif|webp)$/.test(path))) {
    const type = /^data:image\/(png|jpeg|gif|webp);/.exec(result.image)?.[1];
    if (type) result.sourcePaths = [...result.sourcePaths, 'sources/' + result.id + '/image.' + (type === 'jpeg' ? 'jpg' : type)];
  }
  for (const key of ['createdAt']) if (typeof result[key] === 'string' && Number.isFinite(Date.parse(result[key]))) result[key] = new Date(result[key]).toISOString();
  return JSON.stringify(sort(result));
}

// An archive with no source list records the primary URL as its only source.
// Compare that representation on restore without changing saved sync fingerprints.
export function sameEntryContent(left, right) {
  const archived = item => item.url && Array.isArray(item.urls) && !item.urls.length
    ? {...item, urls:[item.url]} : item;
  return entryContent(archived(left)) === entryContent(archived(right));
}
