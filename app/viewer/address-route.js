// A bare domain is shorthand for HTTPS. Give it precedence over collection
// names so example.com/a.example is always a path on example.com.
const bareHost = /^(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z](?:[a-z\d-]*[a-z\d])?(?::\d+)?(?:[/?#]|$)/i;
const isLink = value => /^https?:/i.test(value) || bareHost.test(value);
const invalid = Object.freeze({url: '', collection: ''});

// null leaves unrelated anchors alone. The capture controller applies the
// same final validation and tracking cleanup as Paste & save.
export function addressRequest(hash) {
  if (!hash?.startsWith('#')) return null;
  let value = hash.slice(1);
  const wrapped = value.startsWith('save=');
  if (wrapped) {
    // Decode the handoff once. Never decode query fields or page fragments.
    try { value = decodeURIComponent(value.slice(5)); }
    catch { return invalid; }
  }
  let collection = '';
  if (!isLink(value)) {
    const slash = value.indexOf('/');
    const name = value.slice(0, slash);
    const rest = value.slice(slash + 1);
    if (slash < 1 || /[:?#=\\]/.test(name) || !isLink(rest)) return wrapped ? invalid : null;
    // The explicit @ also permits collection names that look like domains.
    try { collection = decodeURIComponent(name.replace(/^@/, '')).trim(); }
    catch { return invalid; }
    if (!collection || collection.length > 100 || /[\x00-\x1f\x7f]/.test(collection)) return invalid;
    value = rest;
  }
  if (value.length > 8192 || /[\s\x00-\x1f\x7f<>\\]/.test(value)) return invalid;
  // Some static hosts reduce the double slash in /=https://… to a single one.
  const url = bareHost.test(value) ? 'https://' + value : value.replace(/^(https?:)\/(?!\/)/i, '$1//');
  return {url, collection};
}

export function takeAddressRequest({location, history}) {
  const request = addressRequest(location.hash);
  if (request !== null) {
    // Keep the current library and item parameters and consume this request
    // before waiting for storage. Refresh or Back must not replay it.
    history.replaceState(history.state, '', location.pathname + location.search);
  }
  return request;
}
