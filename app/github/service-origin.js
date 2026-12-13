export const SAFE_BRANCH = /^[a-z\d][a-z\d._/-]{0,127}$/i;
export const SAFE_REPO_NAME = /^[a-z\d][a-z\d_.-]{0,99}$/i;
export const SAFE_FULL_REPO = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;

export function isSafeGitHubWebUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'github.com' && !url.username && !url.password;
  } catch { return false; }
}

export function resolveServiceOrigin(config = globalThis.__INNTAKE_ACCESS_CONFIG__) {
  if (!config || !config.serviceOrigin) return '';
  const {serviceOrigin, allowedOrigins} = config;
  if (!Array.isArray(allowedOrigins) || !allowedOrigins.includes(serviceOrigin)) {
    throw new Error('Access service origin is not in the explicit allowlist.');
  }
  let parsed;
  try { parsed = new URL(serviceOrigin); }
  catch { throw new Error('Invalid access service origin.'); }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  const validScheme = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback);
  if (!validScheme || parsed.origin !== serviceOrigin || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Invalid access service origin.');
  }
  return parsed.origin;
}
