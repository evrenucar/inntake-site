// This target is outside the owner /app/ service-worker scope. Even an old
// installed owner shell cannot turn a public link into a private-library load.
const target=new URL('../share/',location.href);
target.search=location.search;target.hash=location.hash;
location.replace(target.href);
