// Browser archive transport. GitHub App secrets stay on the authentication service;
// only a selected-repository installation token lives in this closure, until expiry.
const oid = /^[a-f\d]{40}$/;
const repoPattern = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;
const maxFile = 16 * 1024 * 1024;
const utf8 = new TextEncoder();
const dataPath = path => typeof path === 'string' && (path === 'collections.json' || /^entries\/[0-9a-f-]{36}\.md$/.test(path) ||
  (path.startsWith('sources/') && !/^sources\/migrations(?:\/|$)/i.test(path) && !/[\\\x00-\x1f]/.test(path) && path.split('/').every(part => part && !part.startsWith('.'))));
const hash = value => { if (!oid.test(value)) throw Error('GitHub returned an invalid revision.'); return value; };
const conflict = () => Object.assign(Error('GitHub changed during sync. Your edits are saved; checking again.'), {status: 409, code: 'remote_head_changed'});
const decode = content => Uint8Array.from(atob(content.replace(/\s/g, '')), char => char.charCodeAt(0));
function base64(bytes) {
  let value = '';
  for (let i = 0; i < bytes.length; i += 16384) value += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(value);
}
async function digest(bytes, algorithm = 'SHA-256') {
  return [...new Uint8Array(await crypto.subtle.digest(algorithm, bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
async function blobHash(bytes) {
  const prefix = utf8.encode('blob ' + bytes.length + '\0');
  const data = new Uint8Array(prefix.length + bytes.length);
  data.set(prefix); data.set(bytes, prefix.length);
  return digest(data, 'SHA-1');
}

export function createDirectArchiveClient({broker, binding, store, network = globalThis.fetch?.bind(globalThis), clock = Date.now,
  pause = ms => new Promise(resolve => setTimeout(resolve, ms)), report} = {}) {
  const repo = String(binding?.repoFullName || '').toLowerCase();
  const branch = String(binding?.branch || '');
  if (!repoPattern.test(repo) || repo.split('/').some(part => ['.', '..'].includes(part)) || !Number.isSafeInteger(binding?.repoId) || binding.repoId < 1 ||
      !Number.isSafeInteger(binding.ownerId) || binding.ownerId < 1 || typeof binding.bindingId !== 'string' || !binding.bindingId) throw Error('Invalid private repository binding.');
  if (!/^[a-z\d][a-z\d._/-]{0,127}$/i.test(branch) || branch.includes('..') || branch.endsWith('.') || branch.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) throw Error('Invalid data branch.');
  const refPath = '/git/ref/heads/' + branch.split('/').map(encodeURIComponent).join('/');
  const writeRefPath = refPath.replace('/git/ref/', '/git/refs/');
  const repoUrl = 'https://api.github.com/repos/' + repo;
  const bindingKey = binding.ownerId + ':' + binding.bindingId + ':' + binding.repoId + ':' + repo + '#' + branch;
  let token = null, issuing = null, epoch, manifest, defaultBranch, generation = 0, lastMutation = -Infinity;
  function clearCredential() { generation++; token = null; manifest = null; }
  broker.onCredentialsChanged?.(clearCredential);

  function checkOnline() {
    if (globalThis.navigator?.onLine === false) throw TypeError('Offline · changes saved on this device');
    if (globalThis.document?.hidden === true) throw Object.assign(Error('Sync paused · changes saved on this device'), {code: 'background_pause'});
  }
  function headers(secret) {
    return {Authorization: 'Bearer ' + secret, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28'};
  }
  async function send(url, secret, method = 'GET', body) {
    checkOnline();
    if (method !== 'GET') {
      await pause(Math.max(0, lastMutation + 1000 - clock()));
      checkOnline();
      lastMutation = clock();
    }
    if (url.startsWith(repoUrl) && (epoch !== broker.credentialEpoch || token?.value !== secret)) {
      throw Object.assign(Error('Connection changed. Your edits are saved.'), {code: 'binding_changed', authRequired: true});
    }
    return network(url, {method, cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(20000), headers: {...headers(secret), ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
      ...(body === undefined ? {} : {body: JSON.stringify(body)})});
  }
  function denied(response) {
    const limited = response.status === 429 || response.headers?.has?.('retry-after') || response.headers?.get?.('x-ratelimit-remaining') === '0';
    const error = Error(limited ? 'GitHub requested a pause. Sync will retry.' : 'GitHub denied access. Reconnect in Settings. Your edits are saved.');
    error.status = response.status;
    error.authRequired = !limited && [401, 403].includes(response.status);
    if (limited) error.retryAfter = Math.max(Number(response.headers.get('retry-after')) * 1000 || 0, Number(response.headers.get('x-ratelimit-reset')) * 1000 - clock() || 0, 1000);
    return error;
  }
  async function credential(force = false) {
    checkOnline();
    if (epoch !== broker.credentialEpoch) { clearCredential(); epoch = broker.credentialEpoch; }
    if (!force && token && token.expires - clock() > 60000) return token.value;
    if (issuing) return issuing;
    issuing = (async () => {
      token = null;
      const startingGeneration = generation;
      const requireCurrentConnection = () => {
        if (generation !== startingGeneration || epoch !== broker.credentialEpoch) throw Object.assign(Error('Connection changed. Your edits are saved.'), {code: 'binding_changed', authRequired: true});
      };
      const received = await broker.getSyncToken({ownerId: binding.ownerId, bindingId: binding.bindingId, repoId: binding.repoId, repoFullName: binding.repoFullName, branch});
      requireCurrentConnection();
      const expires = Date.parse(received?.expiresAt);
      if (typeof received?.token !== 'string' || !received.token || received.repoId !== binding.repoId ||
          received.ownerId !== binding.ownerId || received.bindingId !== binding.bindingId ||
          received.repoFullName?.toLowerCase() !== repo || received.branch !== branch ||
          !Number.isFinite(expires) || expires - clock() < 10000 || expires - clock() > 65 * 60000 ||
          received.permissions?.contents !== 'write' || received.permissions?.metadata !== 'read' ||
          Object.keys(received.permissions).some(key => !['contents', 'metadata'].includes(key))) {
        throw Error('Could not verify access to this private repository. Reconnect in Settings.');
      }
      // Confirm actual GitHub scope, not just the broker's description of it.
      const response = await send('https://api.github.com/installation/repositories?per_page=2', received.token);
      if (!response.ok) throw denied(response);
      const scope = await response.json();
      requireCurrentConnection();
      const selected = scope.repositories?.[0];
      if (scope.total_count !== 1 || scope.repositories?.length !== 1 || selected?.id !== binding.repoId ||
          selected.full_name?.toLowerCase() !== repo || selected.private !== true || selected.owner?.id !== binding.ownerId) throw Error('GitHub access must be limited to this one private repository.');
      token = {value: received.token, expires};
      return token.value;
    })();
    try { return await issuing; } finally { issuing = null; }
  }
  async function request(path, method = 'GET', body, expectedHead) {
    let response = await send(repoUrl + path, await credential(), method, body);
    if (response.status === 401) {
      const fresh = await credential(true);
      // A write is retried only after checking that its observed branch is current.
      if (method !== 'GET' && await head() !== expectedHead) throw conflict();
      response = await send(repoUrl + path, fresh, method, body);
    }
    if (!response.ok) {
      if (method !== 'GET' && [409, 422].includes(response.status)) throw conflict();
      if ([401, 403, 429].includes(response.status)) throw denied(response);
      const error = Error('GitHub request failed (' + response.status + '). Your edits are saved.');
      error.status = response.status;
      throw error;
    }
    return response.json();
  }
  async function head() {
    try { return hash((await request(refPath)).object?.sha); }
    catch (error) { if ([404, 409].includes(error.status)) return null; throw error; }
  }
  async function readManifest() {
    const current = await head();
    if (manifest?.head === current) return manifest;
    const info = await request('');
    if (info.id !== binding.repoId || info.full_name?.toLowerCase() !== repo || info.private !== true || info.visibility !== 'private') throw Error('The selected private repository changed. Reconnect in Settings.');
    defaultBranch = info.default_branch;
    if (!current) return manifest = {head: null, tree: null, blobShas: {}};
    const tree = hash((await request('/git/commits/' + current)).tree?.sha);
    const listing = await request('/git/trees/' + tree + '?recursive=1');
    if (listing.truncated || !Array.isArray(listing.tree)) throw Error('GitHub returned an incomplete file list. Your library is unchanged.');
    const blobShas = Object.create(null);
    for (const entry of listing.tree) {
      if (entry.type === 'tree' && (['entries', 'sources'].includes(entry.path) || dataPath(entry.path))) continue;
      if (entry.type !== 'blob' || entry.mode !== '100644' || !dataPath(entry.path)) throw Error('This branch contains files outside the Inntake library. Choose its data-only branch.');
      if (entry.size > maxFile) throw Error('A library file exceeds the 16 MiB sync limit.');
      blobShas[entry.path] = hash(entry.sha);
    }
    return manifest = {head: current, tree, blobShas};
  }

  return {
    setReport(callback) { report = callback; },
    clearCredential,
    async pullArchive({ifHeadNot, knownBlobs = {}, limit = 25} = {}) {
      const remote = await readManifest();
      if (ifHeadNot && remote.head === ifHeadNot) return {unchanged: true, head: remote.head, tree: remote.tree};
      const missing = Object.entries(remote.blobShas).filter(([path, id]) => knownBlobs[path] !== id);
      const selected = missing.slice(0, Math.max(1, Math.min(25, limit)));
      const files = new Array(selected.length);
      let next = 0, failure;
      await Promise.all(Array.from({length: Math.min(4, selected.length)}, async () => {
        while (next < selected.length && !failure) {
          const index = next++, [path, id] = selected[index];
          try {
            const blob = await request('/git/blobs/' + id);
            if (blob.sha !== id || blob.encoding !== 'base64' || typeof blob.content !== 'string' || blob.size > maxFile || blob.content.length > maxFile * 1.5) throw Error('GitHub returned an unreadable or oversized file.');
            const bytes = decode(blob.content);
            if (bytes.length !== blob.size || bytes.length > maxFile || await blobHash(bytes) !== id) throw Error('Git blob verification failed for ' + path);
            files[index] = {path, encoding: 'base64', content: blob.content, sha256: await digest(bytes)};
          } catch (error) { failure = error; }
        }
      }));
      if (failure) throw failure;
      return {...remote, files, partial: missing.length > files.length};
    },
    async pushArchive({expectedHead, changes = [], deletions = [], message = 'Sync Inntake library'}) {
      let current = await readManifest();
      if (current.head !== expectedHead) throw conflict();
      const records = [];
      const seen = new Set();
      for (const record of changes) {
        if (!dataPath(record.path) || seen.has(record.path) || typeof record.content !== 'string') throw Error('Refused an invalid library file.');
        seen.add(record.path);
        const bytes = record.encoding === 'utf-8' ? utf8.encode(record.content) : record.encoding === 'base64' ? decode(record.content) : null;
        if (!bytes || bytes.length > maxFile || await digest(bytes) !== record.sha256) throw Error('File checksum verification failed for ' + record.path);
        records.push({path: record.path, bytes, id: await blobHash(bytes)});
      }
      for (const path of deletions) {
        if (!/^entries\/[0-9a-f-]{36}\.md$/.test(path) || seen.has(path)) throw Error('Refused an invalid library deletion.');
        seen.add(path);
      }
      if (!records.length && !deletions.length) return {head: current.head};
      if (current.head === null) {
        // Git Database writes require a first commit. Only a proven empty repo
        // gets this tiny Contents bootstrap; existing branches/files are untouched.
        let empty = false;
        try {
          const refs = await request('/git/matching-refs/heads/');
          empty = Array.isArray(refs) && refs.length === 0;
        } catch (error) { if (error.status !== 409) throw error; empty = true; }
        if (empty) {
          const seed = await request('/contents/collections.json', 'PUT', {
            message: 'Initialize Inntake library', content: base64(utf8.encode('{"version":1,"parents":{}}\n')),
          }, null);
          expectedHead = branch === defaultBranch ? hash(seed.commit?.sha) : null;
          manifest = null;
          current = await readManifest();
          if (current.head !== expectedHead) throw conflict();
        }
      }
      let checkpoint = await store.readValue('state', 'directUpload');
      if (checkpoint?.binding !== bindingKey) checkpoint = {binding: bindingKey, blobs: {}};
      const tree = [];
      let completed = 0;
      for (const {path, bytes, id} of records) {
        if (current.blobShas[path] !== id && checkpoint.blobs[id] !== true) {
          const result = await request('/git/blobs', 'POST', {encoding: 'base64', content: base64(bytes)}, expectedHead);
          if (hash(result.sha) !== id) throw Error('GitHub returned a different file checksum.');
          checkpoint.blobs[id] = true;
          await store.writeValues('state', [['directUpload', checkpoint]]);
        }
        tree.push({path, mode: '100644', type: 'blob', sha: id});
        if (++completed % 20 === 0) report?.('Saving library files · ' + completed + '/' + records.length);
      }
      for (const path of deletions) tree.push({path, mode: '100644', type: 'blob', sha: null});
      if (await head() !== expectedHead) throw conflict();
      const updated = await request('/git/trees', 'POST', {...(current.tree ? {base_tree: current.tree} : {}), tree}, expectedHead);
      const commit = await request('/git/commits', 'POST', {message, tree: hash(updated.sha), parents: current.head ? [current.head] : []}, expectedHead);
      const committed = hash(commit.sha);
      if (expectedHead) await request(writeRefPath, 'PATCH', {sha: committed, force: false}, expectedHead);
      else await request('/git/refs', 'POST', {ref: 'refs/heads/' + branch, sha: committed}, expectedHead);
      manifest = null;
      await store.writeValues('state', [['directUpload', null]]);
      return {head: committed};
    },
  };
}
