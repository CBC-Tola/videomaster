import { hash } from './lib.mjs';

export const SAMPLE_RATE = 48_000;
/** Seconds that the voice waits after the picture changes, so that a sound never covers a word. */
export const LEAD = 0.2;

const RATE = SAMPLE_RATE;
const WINDOW = RATE / 20;
const LEVELS = { low: 0.03, medium: 0.055, high: 0.1 };

// The noise must be the same in every build, or the sound track would never come from the cache.
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * 2 - 1;
  };
}

/** A sine that glides from one pitch to another and dies away. */
function tone(seconds, from, to, decay, gain = 1) {
  const out = new Float32Array(Math.round(seconds * RATE));
  let phase = 0;
  for (let i = 0; i < out.length; i++) {
    const t = i / RATE;
    phase += (2 * Math.PI * from * (to / from) ** (t / seconds)) / RATE;
    out[i] = gain * Math.sin(phase) * Math.min(1, t / 0.003) * Math.exp(-t / decay);
  }
  return out;
}

const swell = (t, seconds) => Math.sin((Math.PI * t) / seconds) ** 2;
const hit = (decay) => (t) => Math.min(1, t / 0.001) * Math.exp(-t / decay);

/** Noise through a band filter whose pitch glides: a click when it is short, a swish when it is long. */
function noise(seconds, from, to, q, envelope, gain = 1, seed = 1) {
  const out = new Float32Array(Math.round(seconds * RATE));
  const next = random(seed);
  // Two filters in a row: one alone lets too much hiss through.
  const state = [0, 0, 0, 0];
  for (let i = 0; i < out.length; i++) {
    const t = i / RATE;
    const f = 2 * Math.sin((Math.PI * from * (to / from) ** (t / seconds)) / RATE);
    state[0] += f * state[1];
    state[1] += f * (next() - state[0] - state[1] / q);
    state[2] += f * state[3];
    state[3] += f * (state[1] - state[2] - state[3] / q);
    out[i] = gain * state[3] * envelope(t, seconds);
  }
  return out;
}

/** Several sounds on one time line: [seconds, samples] pairs. */
function layer(...parts) {
  const out = new Float32Array(Math.max(...parts.map(([at, samples]) => Math.round(at * RATE) + samples.length)));
  for (const [at, samples] of parts) {
    const start = Math.round(at * RATE);
    for (let i = 0; i < samples.length; i++) out[start + i] += samples[i];
  }
  return out;
}

const pop = (hz, gain = 1) => tone(0.08, hz, hz * 2, 0.025, gain);
const key = (hz, seed, gain = 1) => layer([0, noise(0.035, hz, hz, 2.5, hit(0.006), gain, seed)], [0, tone(0.035, 190, 150, 0.012, gain * 0.5)]);
const C = 523.25;
const G = 783.99;

const SETS = {
  soft: {
    open: () => layer([0, tone(0.4, C, C, 0.12)], [0.09, tone(0.4, G, G, 0.13, 0.8)]),
    scene: () => noise(0.32, 400, 1500, 1.5, swell),
    step: () => tone(0.1, 880, 880, 0.028),
    tap: () => tone(0.05, 1320, 1100, 0.012),
    close: () => layer([0, tone(0.26, G, G, 0.09)], [0.09, tone(0.26, C, C, 0.1, 0.9)]),
  },
  pop: {
    open: () => layer([0, pop(400)], [0.07, pop(500)], [0.14, pop(630)]),
    scene: () => layer([0, tone(0.14, 300, 600, 0.05)], [0.1, tone(0.12, 450, 900, 0.04, 0.8)]),
    step: () => pop(440),
    tap: () => tone(0.05, 700, 1400, 0.016),
    close: () => layer([0, pop(630)], [0.08, pop(500)], [0.16, pop(400)]),
  },
  keys: {
    open: () => layer([0, key(2600, 1)], [0.06, key(2300, 2, 0.9)], [0.11, key(2800, 3)], [0.16, key(2400, 4, 0.9)]),
    scene: () => layer([0, key(1500, 5)], [0.11, key(1900, 6, 0.5)]),
    step: () => key(2600, 7),
    tap: () => layer([0, noise(0.012, 4200, 4200, 3, hit(0.003), 1, 8)], [0.07, noise(0.012, 3600, 3600, 3, hit(0.003), 0.6, 9)]),
    close: () => layer([0, key(2600, 10)], [0.08, key(2300, 11, 0.9)], [0.17, key(1500, 12)]),
  },
};
// The swish of a new scene is at its loudest when the picture changes.
const EARLY = { soft: { scene: 0.2 } };

/** Every sound gets the same loudness: its loudest 50 ms count, and a single peak may not stand out. */
function even(samples) {
  let sum = 0;
  let loudest = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] ** 2 - (i >= WINDOW ? samples[i - WINDOW] ** 2 : 0);
    loudest = Math.max(loudest, sum);
    peak = Math.max(peak, Math.abs(samples[i]));
  }
  const scale = Math.min(1 / Math.sqrt(loudest / WINDOW), 4 / peak);
  const fade = Math.min(samples.length, RATE / 200);
  return samples.map((v, i) => v * scale * Math.min(1, (samples.length - i) / fade));
}

const made = new Map();

/** The five sounds of a set: open, scene, step, tap and close. */
export function soundsOf(set) {
  if (!made.has(set)) made.set(set, Object.fromEntries(Object.entries(SETS[set]).map(([moment, make]) => [moment, even(make())])));
  return made.get(set);
}

/** Changes when a sound of the set changes. */
export const soundKey = (set) => hash(Object.values(soundsOf(set)).map((samples) => hash(Buffer.from(samples.buffer))));

/**
 * Mix sounds into a voice track of 16-bit mono samples. `plan` is a list of [seconds, moment].
 * `voiceGain` is the gain that the track still gets, so the sounds end at the same loudness in every video.
 */
export function addSounds(pcm, plan, set, volume, voiceGain) {
  const sounds = soundsOf(set);
  const scale = (LEVELS[volume] * 32767) / voiceGain;
  const end = pcm.length / 2;
  for (const [at, moment] of plan) {
    const samples = sounds[moment];
    const start = Math.max(0, Math.round((at - (EARLY[set]?.[moment] || 0)) * RATE));
    for (let i = 0; i < samples.length && start + i < end; i++) {
      const value = pcm.readInt16LE((start + i) * 2) + Math.round(samples[i] * scale);
      pcm.writeInt16LE(Math.max(-32768, Math.min(32767, value)), (start + i) * 2);
    }
  }
}
