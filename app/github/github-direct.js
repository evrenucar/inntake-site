// Browser archive transport. GitHub App secrets stay on the authentication service;
// only a selected-repository installation token lives in this closure, until expiry.
const oid = /^[a-f\d]{40}$/;
const repoPattern = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;
const maxFile = 16 * 1024 * 1024;
const maximumInlineFile = 64 * 1024;
const maximumTreeBytes = 512 * 1024;
const maximumTreeEntries = 200;
const utf8 = new TextEncoder();
const strictUtf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const dataPath = path => typeof path === 'string' && (path === 'collections.json' || /^entries\/[0-9a-f-]{36}\.md$/.test(path) ||
  (path.startsWith('sources/') && !/^sources\/migrations(?:\/|$)/i.test(path) && !/[\\\x00-\x1f]/.test(path) && path.split('/').every(part => part && !part.startsWith('.'))));
const hash = value => { if (!oid.test(value)) throw Error('GitHub returned an invalid revision.'); return value; };
const conflict = () => Object.assign(Error('GitHub changed during sync. Your edits are saved; checking again.'), {status: 409, code: 'remote_head_changed'});
async function decode(content, checkpoint) {
  const input = content.replace(/\s/g, ''), chunks = [];
  let length = 0;
  for (let start = 0; start < input.length; start += 65536) {
    const binary = atob(input.slice(start, start + 65536));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    chunks.push(bytes); length += bytes.length;
    await checkpoint();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}
async function base64(bytes, checkpoint) {
  const chunks = [];
  for (let start = 0; start < bytes.length; start += 49152) {
    const end = Math.min(start + 49152, bytes.length), binary = [];
    for (let i = start; i < end; i += 16384) binary.push(String.fromCharCode(...bytes.subarray(i, Math.min(i + 16384, end))));
    chunks.push(btoa(binary.join('')));
    await checkpoint();
  }
  return chunks.join('');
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

function inlineMetadata(path, bytes) {
  if (bytes.length > maximumInlineFile || !(path === 'collections.json' || /^entries\/[0-9a-f-]{36}\.md$/.test(path))) return null;
  try {
    const content = strictUtf8.decode(bytes), encoded = utf8.encode(content);
    return encoded.length === bytes.length && encoded.every((byte, i) => byte === bytes[i]) ? content : null;
  } catch { return null; }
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
  let token = null, issuing = null, epoch, manifest, defaultBranch, generation = 0, lastMutation = -Infinity, refEtag = null, refHead = null;
  let yieldAt = performance.now() + 8;
  async function yieldForInput() {
    if (performance.now() < yieldAt) return;
    await new Promise(resolve => setTimeout(resolve, 0));
    yieldAt = performance.now() + 8;
  }
  function clearCredential() { generation++; token = null; manifest = null; refEtag = null; refHead = null; }
  broker.onCredentialsChanged?.(clearCredential);

  function checkOnline() {
    if (globalThis.navigator?.onLine === false) throw TypeError('Offline · changes saved on this device');
    if (globalThis.document?.hidden === true) throw Object.assign(Error('Sync paused · changes saved on this device'), {code: 'background_pause'});
  }
  function headers(secret) {
    return {Authorization: 'Bearer ' + secret, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28'};
  }
  async function send(url, secret, method = 'GET', body, accountCheck, extraHeaders) {
    checkOnline();
    if (method !== 'GET') {
      await pause(Math.max(0, lastMutation + 1000 - clock()));
      checkOnline();
      if (accountCheck?.beforeWrite) await accountCheck.beforeWrite(url.includes('/git/refs'));
      else await accountCheck?.();
      lastMutation = clock();
    }
    if (url.startsWith(repoUrl) && (epoch !== broker.credentialEpoch || token?.value !== secret)) {
      throw Object.assign(Error('Connection changed. Your edits are saved.'), {code: 'binding_changed', authRequired: true});
    }
    const controller = new AbortController();
    const abortOffline = () => controller.abort();
    const abortHidden = () => { if (globalThis.document?.hidden) controller.abort(); };
    const timer = setTimeout(() => controller.abort(), 20000);
    globalThis.window?.addEventListener?.('offline', abortOffline);
    globalThis.document?.addEventListener?.('visibilitychange', abortHidden);
    try {
      const response = await network(url, {method, cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        signal: controller.signal, headers: {...headers(secret), ...(extraHeaders || {}), ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
        ...(body === undefined ? {} : {body: JSON.stringify(body)})});
      const data = response.ok ? await response.json() : null;
      return {response, data};
    } catch (error) {
      checkOnline();
      if (error instanceof SyntaxError) throw Object.assign(new Error('GitHub returned an invalid response. Your edits are saved.', {cause: error}),
        {code: 'github_payload', stage: 'github'});
      throw Object.assign(new Error('Could not reach GitHub. Changes are saved on this device; sync will retry.', {cause: error}),
        {code: 'github_network', stage: 'github', retryable: true});
    } finally {
      clearTimeout(timer);
      globalThis.window?.removeEventListener?.('offline', abortOffline);
      globalThis.document?.removeEventListener?.('visibilitychange', abortHidden);
    }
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
      const {response, data: scope} = await send('https://api.github.com/installation/repositories?per_page=2', received.token);
      if (!response.ok) throw denied(response);
      requireCurrentConnection();
      const selected = scope.repositories?.[0];
      if (scope.total_count !== 1 || scope.repositories?.length !== 1 || selected?.id !== binding.repoId ||
          selected.full_name?.toLowerCase() !== repo || selected.private !== true || selected.owner?.id !== binding.ownerId) throw Error('GitHub access must be limited to this one private repository.');
      token = {value: received.token, expires};
      return token.value;
    })();
    try { return await issuing; } finally { issuing = null; }
  }
  async function request(path, method = 'GET', body, expectedHead, accountCheck) {
    let {response, data} = await send(repoUrl + path, await credential(), method, body, accountCheck);
    if (response.status === 401) {
      const fresh = await credential(true);
      // A write is retried only after checking that its observed branch is current.
      if (method !== 'GET' && await head() !== expectedHead) throw conflict();
      ({response, data} = await send(repoUrl + path, fresh, method, body, accountCheck));
    }
    if (!response.ok) {
      if (method !== 'GET' && [409, 422].includes(response.status)) throw conflict();
      if ([401, 403, 429].includes(response.status)) throw denied(response);
      const error = Error('GitHub request failed (' + response.status + '). Your edits are saved.');
      error.status = response.status;
      throw error;
    }
    return data;
  }
  async function head() {
    const conditional = refEtag && refHead ? {'If-None-Match': refEtag} : undefined;
    let {response, data} = await send(repoUrl + refPath, await credential(), 'GET', undefined, undefined, conditional);
    if (response.status === 401) {
      const fresh = await credential(true);
      ({response, data} = await send(repoUrl + refPath, fresh, 'GET', undefined, undefined, conditional));
    }
    if (response.status === 304 && refHead) return refHead;
    if ([404, 409].includes(response.status)) { refEtag = null; refHead = null; return null; }
    if (!response.ok) {
      if ([401, 403, 429].includes(response.status)) throw denied(response);
      const error = Error('GitHub request failed (' + response.status + '). Your edits are saved.');
      error.status = response.status;
      throw error;
    }
    refHead = hash(data?.object?.sha);
    refEtag = response.headers?.get?.('etag') || null;
    return refHead;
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
  async function verifyTree(tree, expected) {
    const listing = await request('/git/trees/' + tree + '?recursive=1');
    if (listing.sha !== tree || listing.truncated !== false || !Array.isArray(listing.tree)) throw Error('GitHub returned an incomplete or different upload tree. Your library is unchanged.');
    const seen = new Set(), files = new Set();
    for (const entry of listing.tree) {
      if (typeof entry.path !== 'string' || seen.has(entry.path)) throw Error('GitHub returned a duplicate or invalid upload path. Your library is unchanged.');
      seen.add(entry.path);
      if (entry.type === 'tree') {
        if (entry.mode !== '040000' || !oid.test(entry.sha) || !(entry.path === 'entries' || entry.path === 'sources' ||
            entry.path.startsWith('sources/') && dataPath(entry.path))) throw Error('GitHub returned an unexpected upload directory. Your library is unchanged.');
        continue;
      }
      if (entry.type !== 'blob' || entry.mode !== '100644' || !dataPath(entry.path) || !expected.has(entry.path) ||
          expected.get(entry.path) !== entry.sha || entry.size > maxFile) throw Error('GitHub returned different uploaded file checksums. Your library is unchanged.');
      files.add(entry.path);
      await yieldForInput();
    }
    if (files.size !== expected.size) throw Error('GitHub returned an incomplete upload tree. Your library is unchanged.');
  }

  return {
    setReport(callback) { report = callback; },
    clearCredential,
    hasValidToken: () => epoch === broker.credentialEpoch && Boolean(token && token.expires - clock() > 60000),
    async pullArchive({ifHeadNot, headOnly = false, knownBlobs = {}, limit = 64} = {}) {
      if (headOnly && ifHeadNot) {
        const current = await head();
        if (current === ifHeadNot) return {unchanged: true, head: current, tree: manifest?.head === current ? manifest.tree : null};
        return {unchanged: false, head: current};
      }
      if (!manifest) report?.('Checking GitHub…', {phase: 'checking', completed: 0, total: 0});
      const remote = await readManifest();
      if (ifHeadNot && remote.head === ifHeadNot) return {unchanged: true, head: remote.head, tree: remote.tree};
      const missing = Object.entries(remote.blobShas).filter(([path, id]) => knownBlobs[path] !== id);
      // Notes/settings can be previewed only after their complete verified set.
      // Prioritize primary entry images right after metadata; the full install is unchanged.
      const metadata = missing.filter(([path]) => path === 'collections.json' || path.startsWith('entries/'));
      let ordered;
      if (metadata.length) {
        ordered = metadata;
      } else {
        const images = [], other = [];
        for (const entry of missing) {
          if (/^sources\/[^/]+\/image\.[^/]+$/i.test(entry[0])) images.push(entry);
          else other.push(entry);
        }
        ordered = images.length ? [...images, ...other] : other;
      }
      const selected = ordered.slice(0, Math.max(1, Math.min(64, limit)));
      const files = new Array(selected.length);
      const total = Object.keys(remote.blobShas).length;
      let completed = total - missing.length, lastReport = -Infinity;
      const progress = force => {
        if (!force && clock() - lastReport < 150) return;
        lastReport = clock();
        report?.('Downloading library · ' + completed + '/' + total, {phase: 'downloading', completed, total});
      };
      progress(true);
      const cachedMap = typeof store.readValues === 'function'
        ? await store.readValues('blobs', selected.map(([, id]) => id))
        : null;
      const inflightBlobs = new Map();
      const pendingWrites = new Map();
      let flushing = Promise.resolve();
      const flushWrites = () => {
        if (!pendingWrites.size) return flushing;
        const batch = [...pendingWrites];
        pendingWrites.clear();
        flushing = flushing.then(() => store.writeValues('blobs', batch));
        return flushing;
      };
      const fetchVerifiedBlob = (path, id) => {
        let work = inflightBlobs.get(id);
        if (!work) {
          work = (async () => {
            const blob = await request('/git/blobs/' + id);
            if (blob.sha !== id || blob.encoding !== 'base64' || typeof blob.content !== 'string' || blob.size > maxFile || blob.content.length > maxFile * 1.5) throw Error('GitHub returned an unreadable or oversized file.');
            const bytes = await decode(blob.content, yieldForInput);
            if (bytes.length !== blob.size || bytes.length > maxFile || await blobHash(bytes) !== id) throw Error('Git blob verification failed for ' + path);
            // A failed page must not discard already verified downloads. The
            // visible library is still committed only after the whole snapshot.
            pendingWrites.set(id, bytes);
            if (pendingWrites.size >= 20) await flushWrites();
            return bytes;
          })();
          inflightBlobs.set(id, work);
        }
        return work;
      };
      let next = 0, failure;
      try {
        await Promise.all(Array.from({length: Math.min(6, selected.length)}, async () => {
          while (next < selected.length && !failure) {
            const index = next++, [path, id] = selected[index];
            try {
              let bytes = cachedMap ? cachedMap.get(id) : await store.readValue('blobs', id);
              if (!bytes) bytes = await fetchVerifiedBlob(path, id);
              // This adapter runs in the same browser as its consumer. Keep the
              // verified bytes instead of encoding and decoding every image again.
              files[index] = {path, bytes, gitSha: id, persisted: true};
              completed++; progress(false);
            } catch (error) { failure = error; }
          }
        }));
      } finally {
        if (failure) await flushWrites().catch(() => {});
        else await flushWrites();
      }
      if (failure) throw failure;
      progress(true);
      return {...remote, files, partial: missing.length > files.length};
    },
    async pushArchive({expectedHead, changes = [], deletions = [], message = 'Sync Inntake library', accountCheck}) {
      if (broker.requiresWorkspaceLease && !accountCheck) {
        if (!broker.workspaceLease) throw Error('Could not verify the owner of this device library.');
        accountCheck = await broker.workspaceLease({ownerId: binding.ownerId});
      }
      const write = (path, method, body, head) => request(path, method, body, head, accountCheck);
      let current = await readManifest();
      if (current.head !== expectedHead) throw conflict();
      const records = [];
      const seen = new Set();
      for (const record of changes) {
        if (!dataPath(record.path) || seen.has(record.path) || !(record.bytes instanceof Uint8Array) && typeof record.content !== 'string') throw Error('Refused an invalid library file.');
        seen.add(record.path);
        const bytes = record.bytes instanceof Uint8Array ? record.bytes : record.encoding === 'utf-8' ? utf8.encode(record.content) : record.encoding === 'base64' ? await decode(record.content, yieldForInput) : null;
        if (!bytes || bytes.length > maxFile || await digest(bytes) !== record.sha256) throw Error('File checksum verification failed for ' + record.path);
        records.push({path: record.path, bytes, id: await blobHash(bytes), content: inlineMetadata(record.path, bytes)});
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
          const seed = await write('/contents/collections.json', 'PUT', {
            message: 'Initialize Inntake library', content: await base64(utf8.encode('{"version":1,"parents":{}}\n'), yieldForInput),
          }, null);
          expectedHead = branch === defaultBranch ? hash(seed.commit?.sha) : null;
          manifest = null;
          current = await readManifest();
          if (current.head !== expectedHead) throw conflict();
        }
      }
      let checkpoint = await store.readValue('state', 'directUpload');
      if (checkpoint?.binding !== bindingKey) checkpoint = {binding: bindingKey, blobs: {}};
      const tree = [], expected = new Map(Object.entries(current.blobShas)), staged = new Set();
      let lastReport = -Infinity;
      const progress = force => {
        if (!force && clock() - lastReport < 150) return;
        lastReport = clock();
        report?.('Uploading library · ' + staged.size + '/' + records.length, {phase: 'uploading', completed: staged.size, total: records.length});
      };
      progress(true);
      let uploadedBlobs = 0;
      for (const {path, bytes, id, content} of records) {
        expected.set(path, id);
        const alreadyStored = current.blobShas[path] === id || checkpoint.blobs[id] === true;
        if (!alreadyStored && content !== null) {
          // GitHub creates these tiny UTF-8 blobs as part of a bounded tree
          // request. Large/binary/source files retain resumable blob uploads.
          tree.push({path, mode: '100644', type: 'blob', content});
          continue;
        }
        if (!alreadyStored) {
          const result = await write('/git/blobs', 'POST', {encoding: 'base64', content: await base64(bytes, yieldForInput)}, expectedHead);
          if (hash(result.sha) !== id) throw Error('GitHub returned a different file checksum.');
          uploadedBlobs++;
          checkpoint.blobs[id] = true;
          await store.writeValues('state', [['directUpload', checkpoint]]);
        }
        tree.push({path, mode: '100644', type: 'blob', sha: id});
        staged.add(path); progress(false);
      }
      for (const path of deletions) { tree.push({path, mode: '100644', type: 'blob', sha: null}); expected.delete(path); }
      if (uploadedBlobs > 0 && await head() !== expectedHead) throw conflict();
      let uploadedTree = current.tree, chunk = [], chunkBytes = 128;
      async function uploadChunk() {
        if (!chunk.length) return;
        const updated = await write('/git/trees', 'POST', {...(uploadedTree ? {base_tree: uploadedTree} : {}), tree: chunk}, expectedHead);
        uploadedTree = hash(updated.sha);
        for (const entry of chunk) if (Object.hasOwn(entry, 'content')) staged.add(entry.path);
        progress(true);
        chunk = []; chunkBytes = 128;
      }
      for (const entry of tree) {
        const size = utf8.encode(JSON.stringify(entry)).length + 1;
        if (size + 128 > maximumTreeBytes) throw Error('A library upload path exceeds the request limit. Your edits are saved.');
        if (chunk.length >= maximumTreeEntries || chunkBytes + size > maximumTreeBytes) await uploadChunk();
        chunk.push(entry); chunkBytes += size;
        await yieldForInput();
      }
      await uploadChunk();
      report?.('Verifying uploaded library…', {phase: 'committing', completed: records.length, total: records.length});
      await verifyTree(uploadedTree, expected);
      if (await head() !== expectedHead) throw conflict();
      const commit = await write('/git/commits', 'POST', {message, tree: uploadedTree, parents: current.head ? [current.head] : []}, expectedHead);
      const committed = hash(commit.sha);
      if (expectedHead) await write(writeRefPath, 'PATCH', {sha: committed, force: false}, expectedHead);
      else await write('/git/refs', 'POST', {ref: 'refs/heads/' + branch, sha: committed}, expectedHead);
      manifest = null;
      refEtag = null;
      refHead = committed;
      await store.writeValues('state', [['directUpload', null]]);
      return {head: committed};
    },
  };
}
