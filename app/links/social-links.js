// Navigation keeps the saved URL. Preview lookups use only recognized public
// paths and never send a social site's query string or fragment to a relay.
const redditHost = /^(?:(?:www|old|new|m|mobile|np|sh)\.)?reddit\.com$/i;
const redditRoute = /^\/(?:(r|user|u)\/([a-z0-9_-]+)\/)?(comments|s|gallery)\/([a-z0-9_-]+)(?:\/([^/]+)(?:\/(?:comment\/)?([a-z0-9]+))?)?\/?$/i;

function slugTitle(slug) {
  if (!slug || /^(?:comment|_)$/i.test(slug)) return '';
  try {
    const title = decodeURIComponent(slug).replace(/[\u0000-\u001f\u007f_-]+/g, ' ').replace(/\s+/g,' ').trim();
    return title && /\p{L}/u.test(title) ? (title[0].toUpperCase() + title.slice(1)).slice(0,200) : '';
  } catch { return ''; }
}

function reddit(url) {
  const local = {platform:'reddit', title:url.hostname, previewUrl:''};
  if (url.hostname === 'redd.it') {
    if (!/^\/[a-z0-9]+\/?$/i.test(url.pathname)) return local;
    return {...local, kind:'short', title:'Reddit post', previewUrl:'https://redd.it' + url.pathname};
  }
  if (!redditHost.test(url.hostname)) return local;
  const match = redditRoute.exec(url.pathname);
  if (!match) {
    const community = /^\/r\/([\w]+)\/?$/i.exec(url.pathname);
    if (community) local.title = 'r/' + community[1] + ' on Reddit';
    return local;
  }
  const [, scope, name, route, id, slug, reply] = match;
  const context = !scope ? '' : scope.toLowerCase() === 'r' ? ' in r/' + name : ' by u/' + name;
  const previewUrl = 'https://www.reddit.com' + url.pathname;
  if (route.toLowerCase() === 's') {
    return slug ? local : {...local, kind:'share', title:context ? 'Post' + context : 'Reddit post', previewUrl};
  }
  if (!/^[a-z0-9]+$/i.test(id)) return local;
  if (route.toLowerCase() === 'gallery') {
    return slug ? local : {...local, kind:'gallery', title:'Reddit gallery' + context, previewUrl};
  }
  const title = slugTitle(slug);
  const queryReply = url.searchParams.has('comment') || url.searchParams.has('comment_id');
  if (reply || queryReply) {
    // Removing a query-selected reply would yield a different preview target.
    const caption = title ? 'Comment on ' + title : scope?.toLowerCase() === 'r' ? 'Comment' + context : 'Reddit comment';
    return {...local, kind:'comment', title:caption.slice(0,200), previewUrl:reply ? previewUrl : ''};
  }
  return {...local, kind:'post', title:title || (context ? 'Post' + context : 'Reddit post'), previewUrl};
}

const instagramReserved = new Set(['about','accounts','api','challenge','create','direct','download','emails','explore','graphql','legal','login','p','privacy','reel','reels','share','stories','tv','web']);
const xReserved = new Set(['account','compose','explore','hashtag','home','i','intent','login','logout','messages','notifications','privacy','search','settings','share','signup','status','web']);
const pathOnly = url => 'https://' + url.hostname + url.pathname;
const instagramKind = route => route === 'p' ? 'post' : route === 'tv' ? 'video' : 'reel';

function instagram(url) {
  const local = {platform:'instagram', title:url.hostname, previewUrl:''};
  if (!/^(?:(?:www|m|mobile)\.)?instagram\.com$/.test(url.hostname)) return local;
  const path = url.pathname;
  // Share tokens are opaque. Do not send them to a relay or guess a permalink.
  const shared = /^\/share\/(?:(p|reels?|tv)\/)?[a-z0-9_-]+\/?$/i.exec(path);
  if (shared) return {...local, kind:'share', title:'Instagram ' + (shared[1] ? instagramKind(shared[1].toLowerCase()) : 'link')};
  if (/^\/stories\/highlights\/\d+\/?$/i.test(path)) return {...local, kind:'highlight', title:'Instagram highlight'};
  if (/^\/stories\/[a-z\d_.]+(?:\/\d+)?\/?$/i.test(path)) return {...local, kind:'story', title:'Instagram story'};
  const post = /^\/(?:([a-z\d_.]+)\/)?(p|reels?|tv)\/[a-z\d_-]+(?:\/c\/(\d+))?\/?$/i.exec(path);
  if (post && !instagramReserved.has(post[1]?.toLowerCase())) {
    const kind = instagramKind(post[2].toLowerCase());
    const selectors = new Set([...url.searchParams.keys()].map(key => key.toLowerCase()));
    const comment = post[3] || ['comment','comment_id','reply_comment_id'].some(key => selectors.has(key));
    if (comment) return {...local, kind:'comment', title:'Comment on Instagram ' + kind};
    // A landing page might show a different slide than the one the user saved.
    const previewUrl = selectors.has('img_index') ? '' : pathOnly(url);
    return {...local, kind, title:'Instagram ' + kind, previewUrl};
  }
  const profile = /^\/([a-z\d_.]{1,30})\/?$/i.exec(path);
  return profile && !instagramReserved.has(profile[1].toLowerCase())
    ? {...local, kind:'profile', title:'@' + profile[1] + ' on Instagram'} : local;
}

function xPost(url) {
  const local = {platform:'x', title:url.hostname, previewUrl:''};
  if (!/^(?:(?:www|m|mobile)\.)?(?:twitter|x)\.com$/.test(url.hostname)) return local;
  const post = /^\/(?:(?:i\/(?:web\/)?)?status|([a-z\d_]{1,30})\/status(?:es)?)\/\d+(?:\/(?:photo|video)\/\d+)?\/?$/i.exec(url.pathname);
  if (post && !xReserved.has(post[1]?.toLowerCase())) {
    const title = post[1] ? 'Post by @' + post[1] + ' on X' : 'Post on X';
    return {...local, kind:'post', title, previewUrl:pathOnly(url)};
  }
  const profile = /^\/([a-z\d_]{1,30})\/?$/i.exec(url.pathname);
  return profile && !xReserved.has(profile[1].toLowerCase())
    ? {...local, kind:'profile', title:'@' + profile[1] + ' on X'} : local;
}

export function socialLink(url) {
  const host = url.hostname;
  if (host === 'redd.it' || host === 'reddit.com' || host.endsWith('.reddit.com')) return reddit(url);
  if (host === 'instagram.com' || host.endsWith('.instagram.com')) return instagram(url);
  if (host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')) return xPost(url);
  return null;
}

export function genericSocialTitle(url, title) {
  if (typeof url === 'string') {
    // Catalog display calls this for every captured link, including unrelated sites.
    if (!/^https?:\/\/(?:[a-z0-9.-]+\.)?(?:(?:reddit|instagram|twitter|x)\.com|redd\.it)(?:[/:?#]|$)/i.test(url)) return false;
    url = new URL(url);
  }
  const link = socialLink(url);
  if (!link) return false;
  const value = String(title || '').trim().toLowerCase().replace(/\s+/g,' ');
  if (!value || [url.hostname, url.href.toLowerCase()].includes(value)) return true;
  if (/^(?:log ?in|sign ?in|register|blocked|access denied|page not found|just a moment|verify you are human)(?:[ .…!]*$|[ .…!]*[•|–—-])/.test(value)) return true;
  if (/^(?:account suspended|something went wrong|this page (?:is not|isn['’]t) available)[.!]?$/.test(value)) return true;
  if (link.platform === 'instagram') {
    return /^(?:(?:(?:www|m|mobile)\.)?instagram(?:\.com)?(?:\s*[-–—•|:]\s*(?:log ?in|sign ?up|photos and videos|something went wrong))?|(?:log ?in|sign ?in|sign ?up) (?:to|for) instagram|sorry,? this page isn['’]t available|instagram photos and videos)[.!]?$/.test(value);
  }
  if (link.platform === 'x') {
    return /^(?:(?:(?:www|m|mobile)\.)?(?:twitter|x)(?:\.com)?(?:[.\s–—-]+it['’]s what['’]s happening\.?)?|(?:log ?in|sign ?in|sign ?up) (?:to|for) (?:twitter|x)|log ?in|(?:post|tweet) unavailable|this (?:post|tweet) is unavailable|happening now|javascript is not available)(?:\s*[/|–—-]\s*(?:x|twitter))?[.!]?$/.test(value);
  }
  return link.platform === 'reddit' && /^(?:(?:(?:www|old|m|new|np|mobile|sh)\.)?reddit(?:\.com)?|redd\.it|comment|view post|shared url|log in to reddit|reddit\s*[-:|–—]\s*(?:dive into anything|the (?:heart|front page) of the internet))\.?$/.test(value);
}
