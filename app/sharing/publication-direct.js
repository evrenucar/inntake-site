// A publication credential is separate from the private archive credential.
// Only opaque encrypted bundles and the fixed repository marker are accepted.
const repoPattern = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;
const idPattern = /^[A-Za-z0-9_-]{22}$/;
const shaPattern = /^[a-f\d]{40}$/;
const marker = {format: 'inntake-publications', version: 1};
const maximumBundle = 48 * 1024 * 1024;
const encoder = new TextEncoder();
export async function publicationBlobSha(bytes) {
  const prefix = encoder.encode('blob ' + bytes.length + '\0'), raw = new Uint8Array(prefix.length + bytes.length);
  raw.set(prefix); raw.set(bytes, prefix.length);
  return [...new Uint8Array(await crypto.subtle.digest('SHA-1', raw))].map(n => n.toString(16).padStart(2, '0')).join('');
}
function fail(message, code) { return Object.assign(Error(message), {code}); }
async function encoded(bytes) {
  const chunks = []; let deadline = performance.now() + 8;
  for (let at = 0; at < bytes.length; at += 32766) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(at, at + 32766))));
    if (performance.now() > deadline) { await new Promise(resolve => setTimeout(resolve, 0)); deadline = performance.now() + 8; }
  }
  return chunks.join('');
}
function decoded(content) {
  const binary = atob(content.replace(/\s/g, ''));
  return Uint8Array.from(binary, byte => byte.charCodeAt(0));
}
export function validPublicationBranch(branch) {
  return typeof branch === 'string' && /^[a-z\d][a-z\d._/-]{0,127}$/i.test(branch) && !branch.includes('..') && !branch.endsWith('.') && branch.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
}
export function validPublicationBinding(binding) {
  return binding?.purpose === 'publication' && binding.bound === true && binding.verified === true &&
    Number.isSafeInteger(binding.ownerId) && binding.ownerId > 0 && Number.isSafeInteger(binding.repoId) && binding.repoId > 0 &&
    typeof binding.bindingId === 'string' && !!binding.bindingId && repoPattern.test(binding.repoFullName) &&
    !binding.repoFullName.split('/').some(part => ['.', '..'].includes(part)) && validPublicationBranch(binding.branch) && binding.markerVersion === 1;
}
export function publicationPath(id) {
  if (!idPattern.test(id)) throw Error('Invalid share identifier.');
  return 'shares/' + id + '.bin';
}
export function createPublicationClient({broker, binding, network = globalThis.fetch?.bind(globalThis), clock = Date.now} = {}) {
  if (!validPublicationBinding(binding)) throw Error('Connect a dedicated public publishing repository first.');
  const repo = binding.repoFullName.toLowerCase(), base = 'https://api.github.com/repos/' + repo;
  let credential = null, issuing = null, generation = 0, epoch = broker.credentialEpoch;
  function clearCredential() { generation++; credential = null; }
  const unsubscribe = broker.onCredentialsChanged?.(clearCredential);
  function online() {
    if (globalThis.navigator?.onLine === false) throw fail('Offline · sharing changes are saved on this device.', 'publication_offline');
    if (globalThis.document?.hidden === true) throw fail('Sharing paused until this app is open.', 'publication_background');
  }
  async function send(url, token, method = 'GET', body, accountCheck) {
    online();
    if (method !== 'GET') {
      if (accountCheck?.beforeWrite) await accountCheck.beforeWrite(url.includes('/git/refs'));
      else await accountCheck?.();
    }
    let response;
    try { response = await network(url, {method, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: {Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(body ? {'Content-Type': 'application/json'} : {})},
      ...(body ? {body: JSON.stringify(body)} : {}), ...(typeof AbortSignal?.timeout === 'function' ? {signal: AbortSignal.timeout(30000)} : {})}); }
    catch (cause) { const error=fail(cause?.message || 'Could not reach GitHub.', 'publication_network');error.cause=cause;throw error; }
    return response;
  }
  async function token() {
    online();
    if (epoch !== broker.credentialEpoch) { clearCredential(); epoch = broker.credentialEpoch; }
    if (credential && credential.expires - clock() > 60000) return credential.value;
    if (issuing) return issuing;
    const currentGeneration = generation;
    issuing = (async () => {
      const received = await broker.getPublicationToken({ownerId: binding.ownerId, bindingId: binding.bindingId, repoId: binding.repoId, repoFullName: binding.repoFullName, branch: binding.branch});
      const expires = Date.parse(received?.expiresAt);
      if (received?.purpose !== 'publication' || received.ownerId !== binding.ownerId || received.bindingId !== binding.bindingId ||
          received.repoId !== binding.repoId || received.repoFullName?.toLowerCase() !== repo || received.branch !== binding.branch ||
          typeof received.token !== 'string' || !received.token || !Number.isFinite(expires) || expires - clock() < 10000 || expires - clock() > 65 * 60000 ||
          received.permissions?.contents !== 'write' || received.permissions?.metadata !== 'read' || Object.keys(received.permissions).some(key => !['contents', 'metadata'].includes(key))) throw Error('Could not verify this publishing credential. Reconnect GitHub.');
      const response = await send('https://api.github.com/installation/repositories?per_page=2', received.token);
      if (!response.ok) {
        const limited = response.status === 429 || response.headers?.get?.('retry-after') || response.headers?.get?.('x-ratelimit-remaining') === '0';
        const auth = !limited && [401, 403].includes(response.status);
        const error = fail(auth ? 'GitHub denied publishing access. Reconnect GitHub.' : limited ? 'GitHub requested a pause. Try sharing again later.' : 'GitHub is temporarily unavailable. Try sharing again later.', auth ? 'publication_auth' : 'publication_request_failed');
        error.status = response.status;
        if (limited) error.retryAfter = Number(response.headers?.get?.('retry-after')) * 1000 || 30000;
        throw error;
      }
      const scope = await response.json(), selected = scope.repositories?.[0];
      if (scope.total_count !== 1 || scope.repositories?.length !== 1 || selected?.id !== binding.repoId || selected.full_name?.toLowerCase() !== repo ||
          selected.private !== false || selected.owner?.id !== binding.ownerId) throw Error('Publishing access must be limited to this one public repository.');
      if (generation !== currentGeneration || epoch !== broker.credentialEpoch) throw fail('GitHub connection changed. Try again.', 'publication_binding_changed');
      credential = {value: received.token, expires};
      return received.token;
    })();
    try { return await issuing; } finally { issuing = null; }
  }
  async function request(path, method = 'GET', body, allowMissing = false, accountCheck) {
    const secret = await token(), started = generation;
    const response = await send(base + path, secret, method, body, accountCheck);
    if (started !== generation || epoch !== broker.credentialEpoch) throw fail('GitHub connection changed. Try again.', 'publication_binding_changed');
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) {
      if ([401, 403].includes(response.status)) clearCredential();
      const error = fail([409, 422].includes(response.status) ? 'Publishing changed on another device. Sync your library, then try again.' :
        'Could not finish sharing (' + response.status + '). Your library is saved.', [409, 422].includes(response.status) ? 'publication_conflict' : 'publication_request_failed');
      error.status = response.status;
      if (response.status === 429 || response.headers?.get?.('retry-after')) error.retryAfter = Number(response.headers.get('retry-after')) * 1000 || 30000;
      throw error;
    }
    return response.json();
  }
  async function verify() {
    const info = await request('');
    if (info.id !== binding.repoId || info.owner?.id !== binding.ownerId || info.full_name?.toLowerCase() !== repo || info.private !== false || info.visibility !== 'public' || info.default_branch !== binding.branch) throw Error('The publishing repository changed. Reconnect it before sharing.');
    const head = (await request('/git/ref/heads/' + binding.branch.split('/').map(encodeURIComponent).join('/'))).object?.sha;
    if (!shaPattern.test(head)) throw Error('Could not verify the publishing revision.');
    const record = await request('/contents/.inntake-publication.json?ref=' + head);
    if (record?.type !== 'file' || record.encoding !== 'base64' || typeof record.content !== 'string' || record.size > 256) throw Error('This is not a dedicated Inntake publishing repository.');
    let value;
    try { value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(decoded(record.content))); } catch {}
    if (!value || value.format !== marker.format || value.version !== marker.version || Object.keys(value).sort().join(',') !== 'format,version') throw Error('This is not a dedicated Inntake publishing repository.');
    return head;
  }
  async function current(id, head, revoked = false) {
    const result = await request('/contents/' + publicationPath(id).replace(/\.bin$/, revoked ? '.revoked' : '.bin') + '?ref=' + head, 'GET', undefined, true);
    if (result && (result.type !== 'file' || !shaPattern.test(result.sha))) throw Error('The shared snapshot path changed unexpectedly.');
    return result;
  }
  async function mutate({id, bytes, expectedSha, create = false, removeId, previousId}) {
    if (broker.requiresWorkspaceLease && !broker.workspaceLease) throw Error('Could not verify the owner of this device library.');
    const accountCheck = await broker.workspaceLease?.({ownerId: binding.ownerId});
    const write = (path, method, body) => request(path, method, body, false, accountCheck);
    if (bytes && (!(bytes instanceof Uint8Array) || bytes.length < 32 || bytes.length > maximumBundle)) throw Error('The encrypted share exceeds the 48 MiB publication limit.');
    publicationPath(id); if (removeId) publicationPath(removeId); if (previousId) publicationPath(previousId);
    const head = await verify();
    // Independent reads share the same verified immutable head. All complete
    // before any mutation; credential/marker/revocation checks and CAS remain.
    const [commit,before,revoked,previousRevoked] = await Promise.all([
      request('/git/commits/' + head),current(id,head),
      bytes ? current(id,head,true) : null, bytes && removeId ? current(removeId,head,true) : null]);
    const treeSha = commit.tree?.sha;
    if (!shaPattern.test(treeSha)) throw Error('Could not verify the publishing tree.');
    const changes = [], targetSha = bytes ? await publicationBlobSha(bytes) : null;
    if (bytes) {
      if (revoked || previousRevoked) throw fail('This share was stopped. Publish a new link after syncing.', 'publication_conflict');
      if (before?.sha === targetSha && !removeId) return {sha: targetSha};
      if (create ? !!before : !before || !shaPattern.test(expectedSha) || before.sha !== expectedSha) throw fail('This share changed or was stopped. Sync before publishing a new link.', 'publication_conflict');
      const blob = await write('/git/blobs', 'POST', {encoding: 'base64', content: await encoded(bytes)});
      if (blob.sha !== targetSha) throw Error('The encrypted upload checksum did not match.');
      changes.push({path: publicationPath(id), mode: '100644', type: 'blob', sha: targetSha});
    }
    const revokedIds = bytes ? (removeId ? [removeId] : []) : [...new Set([id, previousId].filter(Boolean))];
    if (revokedIds.length) {
      const cancelled = encoder.encode('revoked\n'), cancelledSha = await publicationBlobSha(cancelled);
      let stored = false;
      for (const cancelledId of revokedIds) {
        const existing = cancelledId === id ? before : await current(cancelledId, head);
        if (existing) changes.push({path: publicationPath(cancelledId), mode: '100644', type: 'blob', sha: null});
        if (!await current(cancelledId, head, true)) {
          if (!stored) {
            const blob = await write('/git/blobs', 'POST', {encoding: 'base64', content: await encoded(cancelled)});
            if (blob.sha !== cancelledSha) throw Error('Could not verify the stopped-share marker.');
            stored = true;
          }
          changes.push({path: publicationPath(cancelledId).replace(/\.bin$/, '.revoked'), mode: '100644', type: 'blob', sha: cancelledSha});
        }
      }
    }
    if (!changes.length) return {removed: false};
    const tree = await write('/git/trees', 'POST', {base_tree: treeSha, tree: changes});
    if (!shaPattern.test(tree.sha)) throw Error('Could not verify the encrypted upload tree.');
    const next = await write('/git/commits', 'POST', {message: bytes ? 'Update encrypted Inntake share' : 'Stop encrypted Inntake share', tree: tree.sha, parents: [head]});
    if (!shaPattern.test(next.sha)) throw Error('Could not verify the sharing commit.');
    await write('/git/refs/heads/' + binding.branch.split('/').map(encodeURIComponent).join('/'), 'PATCH', {sha: next.sha, force: false});
    return bytes ? {sha: targetSha} : {removed: true};
  }
  return {
    binding, clearCredential,
    dispose() { clearCredential(); unsubscribe?.(); },
    async inspect(id, previousId) {
      const head = await verify();
      const [before,revoked,previous]=await Promise.all([current(id,head),current(id,head,true),previousId?current(previousId,head):null]);
      return {sha:before?.sha||null,revoked:!!revoked,previousExists:!!previous};
    },
    put: (id, bytes, options = {}) => mutate({id, bytes, ...options}),
    remove: (id, options = {}) => mutate({id, ...options}),
    rotate: (previousId, id, bytes) => mutate({id, bytes, create: true, removeId: previousId}),
    verify,
  };
}
