// QUOTA_GB_PER_USER: one limit for everything a user stores (videos, photos and rendered results), and space
// held for uploads that are still on their way in, so uploads that start together cannot all use the same free space.
const cfg = require('./config');
const { httpError } = require('./util');

const sources = []; // { bytes(ownerId), load() } from the modules that store files
const held = new Map(); // owner -> bytes held by uploads that are not in a source yet

/** bytes(ownerId): stored now, answered at once. load(): optional, makes sure bytes() knows about everything on disk. */
const register = (source) => { sources.push(source); };

const limitBytes = () => (cfg.QUOTA_GB_PER_USER > 0 ? cfg.QUOTA_GB_PER_USER * 2 ** 30 : 0);

function hold(owner, bytes) {
  // Nothing here waits, so no other upload can get in between the check and the hold.
  const used = sources.reduce((sum, s) => sum + s.bytes(owner), held.get(owner) || 0);
  if (used + bytes > limitBytes()) throw httpError(413, `Storage quota exceeded (${cfg.QUOTA_GB_PER_USER} GB per user). Delete old files first.`);
  held.set(owner, (held.get(owner) || 0) + bytes);
}

/**
 * Holds space for an upload, or throws 413. Call release() when its bytes() source counts it, in the same step,
 * or when it failed. grow(total) raises the hold when the upload turns out to be larger.
 */
async function reserve(owner, bytes) {
  if (!limitBytes() || !owner) return { grow() {}, release() {} };
  for (const s of sources) if (s.load) await s.load();
  hold(owner, bytes);
  let mine = bytes;
  return {
    grow(total) {
      if (total <= mine) return;
      hold(owner, total - mine);
      mine = total;
    },
    release() {
      const left = (held.get(owner) || 0) - mine;
      mine = 0;
      if (left > 0) held.set(owner, left); else held.delete(owner);
    },
  };
}

module.exports = { register, reserve };
