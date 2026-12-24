// Seeded deterministic PRNG for the failure lab (no dependency). The same seed always yields the same sequence, on every machine and Node version:
// the generators draw ONLY from this PRNG (never Math.random, never Date.now), which is what makes datasets reproducible from seeds.

const mulberry32 = (seed) => () => {
  seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Mixes a string label into a numeric seed so independent streams (one per purpose) never share a sequence. */
export function deriveSeed(seed, label) {
  let h = (Number(seed) >>> 0) ^ 0x9e3779b9;
  for (let i = 0; i < label.length; i++) { h = Math.imul(h ^ label.charCodeAt(i), 0x85ebca6b); h ^= h >>> 13; }
  return h >>> 0;
}

export function createRng(seed, label = '') {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new RangeError('seed must be an integer between 0 and 4294967295');
  const next = mulberry32(label ? deriveSeed(seed, label) : seed);
  const rng = {
    next,
    /** integer in [min, max] inclusive */
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    chance: (p) => next() < p,
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    hex: (n) => Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(next() * 16)]).join(''),
    /** deterministic id in the UUID text format the envelope schema requires (version/variant nibbles set like a v4 UUID) */
    uuid: () => `${rng.hex(8)}-${rng.hex(4)}-4${rng.hex(3)}-${'89ab'[Math.floor(next() * 4)]}${rng.hex(3)}-${rng.hex(12)}`,
    fork: (sub) => createRng(seed, `${label}/${sub}`),
  };
  return rng;
}
