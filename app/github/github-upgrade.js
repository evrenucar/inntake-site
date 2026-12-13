// Preserve the device library and old sync connection until sign-in sync succeeds.
// This record contains a ZIP and binding metadata, never a GitHub credential.
export function createConnectionUpgrade({read, write, backup, clock = Date.now}) {
  const key = 'githubSigninUpgrade';
  return {
    async pending() { return (await read(key)) || null; },
    async begin() {
      const existing = await read(key);
      if (existing) return existing;
      const prior = await read('sync');
      if (!prior || prior.mode === 'service') throw new Error('No token connection to switch.');
      const zip = await backup();
      if (!(zip instanceof Blob) || !zip.size) throw new Error('Could not back up this device. Nothing changed.');
      const record = {prior, zip, createdAt: clock()};
      await write([[key, record]]);
      return record;
    },
    async prepare(binding, confirmed = false) {
      const record = await read(key);
      if (!record) return;
      if (!binding?.bound || !binding.verified) throw new Error('Verify the private repository first.');
      const target = binding.repoFullName.toLowerCase() + '#' + binding.branch;
      if (record.readyTarget !== target && !confirmed) throw new Error('Confirm the repository for this device first.');
      const current = await read('sync');
      await write([[key, {...record, readyTarget: target}]]);
      // Dropping only the old merge ancestor enables a UUID-aware first merge.
      // All records, images and local changes remain in their original stores.
      if (current?.mode !== 'service' && current?.binding !== target) await write([['sync', null]]);
    },
    async complete() {
      const record = await read(key);
      const current = await read('sync');
      if (!record || current?.mode !== 'service') return;
      await write([['githubConnectionBackup', record], [key, null], ['githubCredential', null]]);
    },
    async cancel() {
      const record = await read(key);
      if (!record) return;
      await write([['sync', record.prior], [key, null]]);
    },
  };
}
