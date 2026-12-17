import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UserError, ensureWork, hash, load, pool, run, used, writeFile } from './lib.mjs';

// ---------------------------------------------------------------- text for the voice

const WORDS = {
  en: {
    mjs: 'M J S', cjs: 'C J S', js: 'J S', ts: 'T S', jsx: 'J S X', tsx: 'T S X', py: 'P Y', rb: 'R B', rs: 'R S', kt: 'K T', cs: 'C S',
    md: 'M D', sh: 'S H', yml: 'yaml', txt: 'text', npm: 'N P M', npx: 'N P X', src: 'source', nginx: 'engine X', kubectl: 'kube control',
    stdin: 'standard in', stdout: 'standard out', stderr: 'standard error', localhost: 'local host', env: 'env', regex: 'reg ex',
    'e.g.': 'for example', 'i.e.': 'that is', 'vs.': 'versus', vs: 'versus', 'c++': 'C plus plus', 'c#': 'C sharp', '.net': 'dot net',
    'and/or': 'and or', 'i/o': 'I O', 'ci/cd': 'C I C D', crud: 'crud', cors: 'cors', sqlite: 'S Q lite',
  },
  km: {
    mjs: 'M J S', cjs: 'C J S', js: 'J S', ts: 'T S', jsx: 'J S X', tsx: 'T S X', py: 'P Y', md: 'M D', sh: 'S H', yml: 'yaml', txt: 'text',
    npm: 'N P M', npx: 'N P X', src: 'source', nginx: 'engine X', localhost: 'local host', 'c++': 'C plus plus', 'c#': 'C sharp', '.net': 'dot net',
    'ci/cd': 'C I C D', 'i/o': 'I O',
  },
};

// Khmer sentences name code in Latin letters. "slash" and "dot" between those names only make them harder to follow there.
const SAY = {
  en: {
    '/': 'slash', '.': 'dot', '--': 'dash dash', '-': 'dash', version: 'version', point: 'point', line: 'line', minus: 'minus', to: 'to', number: 'number',
    '===': 'equals', '==': 'equals', '=': 'equals', '!==': 'is not equal to', '!=': 'is not equal to', '>=': 'is at least', '<=': 'is at most',
    '>': 'is greater than', '<': 'is less than', '&&': 'and', '||': 'or', '&': 'and', '+': 'plus', '*': 'times', '×': 'times', '÷': 'divided by',
    '=>': 'to', '->': 'to', '→': 'to', '@': 'at', '~': 'about', '≈': 'about', '%': 'percent',
  },
  km: {
    '/': '', '.': '', '--': '', '-': '', version: 'version', point: 'ចុច', line: 'បន្ទាត់', minus: 'ដក', to: 'ដល់', number: 'លេខ',
    '===': 'ស្មើ', '==': 'ស្មើ', '=': 'ស្មើ', '!==': 'មិនស្មើ', '!=': 'មិនស្មើ', '>=': 'ធំជាងឬស្មើ', '<=': 'តូចជាងឬស្មើ',
    '>': 'ធំជាង', '<': 'តូចជាង', '&&': 'និង', '||': 'ឬ', '&': 'និង', '+': 'បូក', '*': 'គុណ', '×': 'គុណ', '÷': 'ចែក',
    '=>': 'ទៅ', '->': 'ទៅ', '→': 'ទៅ', '@': 'at', '~': 'ប្រហែល', '≈': 'ប្រហែល', '%': 'ភាគរយ',
  },
};

const UNITS = {
  en: {
    ms: 'millisecond', s: 'second', sec: 'second', min: 'minute', h: 'hour', kb: 'kilobyte', mb: 'megabyte', gb: 'gigabyte', tb: 'terabyte',
    px: 'pixel', fps: 'frame per second', k: 'thousand', x: 'time',
  },
  km: {
    ms: 'មិល្លីវិនាទី', s: 'វិនាទី', sec: 'វិនាទី', min: 'នាទី', h: 'ម៉ោង', kb: 'គីឡូបៃ', mb: 'មេកាបៃ', gb: 'ជីកាបៃ', tb: 'តេរ៉ាបៃ',
    px: 'ភីកសែល', fps: 'ហ្វ្រេមក្នុងមួយវិនាទី', k: 'ពាន់', x: 'ដង',
  },
};

const ACRONYMS = new Set(
  'API APK ASCII AWS CDN CI CLI CPU CSRF CSS CSV DB DNS DOM FAQ GPU GUI HTML HTTP HTTPS ID IDE IO IP JSON JWT KPI OS PDF PNG PR QA RAM REST RPC SDK SEO SMS SQL SSH SSL SVG TCP TLS TTL UI URI URL USB UTC UUID UX VAT VM XML YAML'.split(' '),
);

const unit = (n, name, language) => {
  const word = UNITS[language][name.toLowerCase()];
  if (language === 'km' || name.toLowerCase() === 'k' || Number(n) === 1) return `${n} ${word}`;
  return `${n} ${word.startsWith('frame') ? 'frames per second' : `${word}s`}`;
};

/** getHTTPResponse, order_items, MAX_RETRIES -> words */
function identifier(name, language, list) {
  const known = (word) => list.get(word) ?? list.get(word.toLowerCase());
  if (known(name)) return known(name);
  const parts = name.match(/[A-Z]{2,}s(?![a-z])|[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+|[^A-Za-z\d_-]+/g) || [];
  const shout = name.includes('_') && name === name.toUpperCase();
  return parts
    .map((part) => {
      if (known(part)) return known(part);
      if (part.length === 1 || (parts.length === 1 && !shout)) return part;
      if (/^[A-Z]{2,}s?$/.test(part)) return shout && !ACRONYMS.has(part) ? part.toLowerCase() : part;
      return ACRONYMS.has(part.toUpperCase()) ? part.toUpperCase() : part.toLowerCase();
    })
    .join(' ');
}

/** One run of Latin text without spaces -> words */
function token(raw, language, list) {
  const say = SAY[language];
  const [, body, end] = /^(.*?)([,;:!?.]*)$/s.exec(raw);
  const known = (word) => list.get(word) ?? list.get(word.toLowerCase());
  // "e.g." owns its dot
  if (end.startsWith('.') && known(`${body}.`)) return known(`${body}.`) + end.slice(1);
  if (!body) return raw;
  const wrap = (text) => text + end;
  const id = (name) => identifier(name, language, list);

  if (say[body] !== undefined) return wrap(say[body]);
  if (known(body)) return wrap(known(body));

  let m;
  if (/^[A-Za-z]+(?:['’][a-z]+)?$/.test(body) && !/[a-z][A-Z]/.test(body)) return wrap(body);
  if (/^[a-z]+(?:-[a-z]+)+$/i.test(body)) return wrap(body.split('-').map((word) => known(word) || word).join('-'));
  if (/^\d{4}-\d\d-\d\d/.test(body) || /^[$€£]?\d[\d,]*(?:\.\d+)?(?:st|nd|rd|th)?$/.test(body) || /^\d+[:/]\d+$/.test(body)) return wrap(body);
  if ((m = /^([$€£]?[\d.,]*\d)%$/.exec(body))) return wrap(`${m[1]} ${say['%']}`);
  if ((m = /^(\d[\d.,]*)(ms|sec|s|min|h|kb|mb|gb|tb|px|fps|k|x)$/i.exec(body))) return wrap(unit(m[1], m[2], language));
  if ((m = /^([\d.]+%?)[-–](\d[\d.]*)(%|[a-z]{1,3})?$/i.exec(body))) return wrap(`${m[1]} ${say.to} ${token(m[2] + (m[3] || ''), language, list)}`);
  if ((m = /^-(\d[\d.,]*)(.*)$/.exec(body))) return wrap(`${say.minus} ${token(m[1] + m[2], language, list)}`);
  if ((m = /^([~≈])(\d.*)$/.exec(body))) return wrap(`${say['~']} ${token(m[2], language, list)}`);
  if ((m = /^#(\d+)$/.exec(body))) return wrap(`${say.number} ${m[1]}`);
  if ((m = /^(v?)(\d+(?:\.\d+)*)$/i.exec(body)) && (m[1] || m[2].split('.').length > 2)) {
    return wrap(`${m[1] ? `${say.version} ` : ''}${m[2].split('.').join(` ${say.point} `)}`);
  }
  if ((m = /^(--?)([a-z][\w-]*)(?:=(.+))?$/i.exec(body))) {
    return wrap([say[m[1]], id(m[2]), m[3] && token(m[3], language, list)].filter(Boolean).join(' '));
  }

  const text = body.replace(/^[a-z][a-z+.-]*:\/\//i, '').replace(/^\.\.?\//, '').replace(/^~\//, '').replace(/\/$/, '');
  const pieces = text.split(/([/.@]|:(?=\d)|[^A-Za-z\d_\uE000-\uF8FF-]+)/).filter(Boolean);
  const file = /\.[a-z]\w*(?::\d+)?$/i.test(text);
  const spoken = pieces.map((piece, i) => {
    if (piece === ':') return file ? say.line : '';
    if (piece === '.' || piece === '/' || piece === '@') return say[piece];
    if (/^[A-Za-z\d_\uE000-\uF8FF-]+$/.test(piece)) return i && pieces[i - 1] === '.' ? known(piece) || id(piece) : id(piece);
    return piece.replace(/[^,;']/g, '');
  });
  return wrap(spoken.filter(Boolean).join(' ').replace(/ ([,;])| ?(') ?/g, '$1$2'));
}

/** The caption text in the words the voice should read. `words` is the project's word list for this language. */
export function speakable(text, language = 'en', words = {}) {
  const say = SAY[language] || SAY.en;
  const lang = SAY[language] ? language : 'en';
  const own = Object.entries(words || {}).filter(([word]) => word);
  const list = new Map([...Object.entries(WORDS[lang]), ...own]);

  // Project words are replaced first and kept apart, so no later rule can change them.
  const kept = [];
  let out = String(text ?? '');
  for (const [word, spoken] of own.sort((a, b) => b[0].length - a[0].length)) {
    const before = /^\w/.test(word) ? '(?<![A-Za-z0-9_])' : '';
    const after = /\w$/.test(word) ? '(?![A-Za-z0-9_])' : '';
    out = out.replace(new RegExp(before + word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + after, 'g'), () => String.fromCharCode(0xe000 + kept.push(spoken) - 1));
  }

  out = out
    .replace(/\p{Extended_Pictographic}\uFE0F?/gu, (c) => (/[©®™↔↕]/.test(c) ? '' : ' '))
    .replace(/[`“”"]/g, '')
    .replace(/[‘’]/g, "'")
    .replace(/(?<!\p{L})'|'(?!\p{L})/gu, '')
    .replace(/\(\)|(?<=\S)\((?=\S)/g, ' ')
    .replace(/\s*[()]\s*/g, ', ')
    .replace(/<\/?([a-z][\w-]*)(?:\s[^<>]*)?>/gi, '$1')
    .replace(/\s[-−]\s(?=\d)/g, ` ${say.minus} `)
    .replace(/\s*[—–]\s*(?=\D)|\s+(?:[—–-]|--)(?=\s)/g, ', ')
    .replace(/…|\.{3}/g, ',')
    .replace(/(\d)\s+(ms|s|kb|mb|gb|tb|px|fps)\b(?!')/gi, '$1$2')
    .replace(/\b(HTTP|status|code|error|response|an?)\s+([1-5])0([1-9])\b/gi, (_, w, a, b) => (lang === 'en' ? `${w} ${a} oh ${b}` : `${w} ${a}0${b}`))
    .replace(/(?<=[\w)\]'"\s]|^)(!==|===|!=|==|>=|<=|=>|->|&&|\|\||[=<>→×÷]|(?<=\d)[*+](?=\d))(?=[\w('"[\s-]|$)/g, ' $1 ')
    .replace(/[\x21-\x7e\uE000-\uF8FF–≈→×÷]+/g, (run) => token(run, lang, list))
    .replace(/[|\\^*_{}[\]<>#~=]/g, ' ')
    .replace(/[\uE000-\uF8FF]/g, (c) => kept[c.charCodeAt(0) - 0xe000] ?? '');
  if (!/[\p{L}\d]/u.test(out)) return '';
  return out.replace(/\s+/g, ' ').replace(/ ([,.;:!?។៕៖])/g, '$1').replace(/,[,\s]*(?=[,.;:!?។៕៖])/g, '').replace(/^[,\s]+|[,\s]+$/g, '');
}

// ---------------------------------------------------------------- length and captions

const segmenters = {};
const segments = (text, language, granularity) =>
  (segmenters[language + granularity] ??= new Intl.Segmenter(language, { granularity })).segment(text);
const width = (text) => (/^[\x20-\x7e]*$/.test(text) ? text.length : [...segments(text, 'km', 'grapheme')].length);

// Seconds, fitted to about 30 real clips per language of the default voices (typical error 0.2 s per clip).
const PACE = {
  en: { start: 0.43, letter: 0.059, spelled: 0.32, stop: 0.53, comma: 0.21 },
  km: { start: 0.18, letter: 0.067, spelled: 0.1, stop: 0.14, comma: 0, cluster: 0.126 },
};

/** Seconds of speech at normal speed. */
export function estimateSeconds(text, language = 'en') {
  const pace = PACE[language] || PACE.en;
  const clean = String(text ?? '').trim();
  if (!clean) return 0;
  const count = (pattern) => (clean.match(pattern) || []).length;
  const seconds =
    pace.start +
    count(/\p{Ll}/gu) * pace.letter +
    count(/\b[A-Z0-9]\b|[A-Z](?=[A-Z])|\d/g) * pace.spelled +
    Math.max(0, count(/[.!?។៕](?=\s|$|\p{Script=Khmer})/gu) - 1) * pace.stop +
    count(/[,;:៖](?=\s)/g) * pace.comma +
    (pace.cluster ? width(clean.replace(/[\x21-\x7e\s]/g, '')) * pace.cluster : 0);
  return Math.round(seconds * 100) / 100;
}

/** Words with the space after them, so that joining them gives the text back. */
function captionWords(text, language, limit) {
  const words = [];
  if (language === 'km') {
    for (const { segment, isWordLike } of segments(text, 'km', 'word')) {
      // Punctuation and spaces stay with the word before them. Latin runs such as lib/pricing.js stay whole.
      const last = words.at(-1);
      const glued = last && !/\s$/.test(last) && (!isWordLike || segment.startsWith('ៗ') || (/[\x21-\x7e]$/.test(last) && /^[\x21-\x7e]/.test(segment)) || /[«(“"]$/.test(last));
      if (last && (glued || /^\s+$/.test(segment))) words[words.length - 1] += segment;
      else words.push(segment);
    }
  } else words.push(...(text.match(/\S+\s*/g) || []));
  return words.flatMap((word) => {
    if (width(word.trimEnd()) <= limit) return [word];
    const parts = [];
    for (const piece of word.match(/[^/._-]*[/._-]+|[^/._-]+/g)) {
      for (const bit of piece.match(new RegExp(`.{1,${limit}}`, 'gsu'))) {
        if (parts.length && width(parts.at(-1) + bit.trimEnd()) <= limit) parts[parts.length - 1] += bit;
        else parts.push(bit);
      }
    }
    return parts;
  });
}

const CLAUSE = {
  en: /^(?:and|but|or|so|because|which|that|when|where|while|if|then|before|after|until|with|from|for|to|in|on|at|by|of|as|than)$/i,
  km: /^(?:ហើយ|និង|ប៉ុន្តែ|តែ|ឬ|ដូច្នេះ|ព្រោះ|ដែល|ពេល|នៅ|បើ|បន្ទាប់|មុន|ដោយ|ដើម្បី|ពី|ជាមួយ|រួច|ក្នុង|ទៅ|សម្រាប់|ទើប)$/,
};

/** Split narration into captions of at most two lines, ending at phrase ends when possible. */
export function captionChunks(text, language = 'en') {
  const limit = language === 'km' ? 35 : 42;
  const words = captionWords(String(text ?? '').replace(/\s+/g, ' ').trim(), language, limit);
  const n = words.length;
  if (!n) return [];
  const widths = words.map(width);
  const total = widths.reduce((a, b) => a + b, 0);

  const fits = (from, to) => {
    let lines = 1;
    let line = 0;
    for (let i = from; i < to; i++) {
      if (line && line + width(words[i].trimEnd()) > limit) {
        lines++;
        line = 0;
      }
      line += widths[i];
    }
    return lines <= 2;
  };
  const ideal = total / Math.ceil(total / (limit * 1.8));
  const endCost = (i) => {
    if (i === n || /[.!?។៕]["')\]»”]*\s*$/.test(words[i - 1])) return 0;
    if (/[,;:៖—–]\s*$/.test(words[i - 1])) return 8;
    if (CLAUSE[language === 'km' ? 'km' : 'en'].test(words[i - 1].trim())) return 70;
    if (CLAUSE[language === 'km' ? 'km' : 'en'].test(words[i].trim())) return 20;
    if (language !== 'km' && !/\s$/.test(words[i - 1])) return 90;
    return language === 'km' && /\s$/.test(words[i - 1]) ? 20 : 45;
  };

  const best = [{ cost: 0, from: 0 }];
  for (let to = 1; to <= n; to++) {
    best[to] = { cost: Infinity, from: to - 1 };
    for (let from = to - 1; from >= 0; from--) {
      if (from < to - 1 && !fits(from, to)) break;
      const size = widths.slice(from, to).reduce((a, b) => a + b, 0);
      const short = Math.max(0, ideal - size) / ideal;
      const lonely = to - from === 1 && n > 1 && size < limit * 0.6 ? 400 : 0;
      const cost = best[from].cost + 30 + 60 * short * short + endCost(to) + lonely;
      if (cost < best[to].cost) best[to] = { cost, from };
    }
  }

  const chunks = [];
  for (let to = n; to > 0; to = best[to].from) chunks.unshift(words.slice(best[to].from, to));
  const seconds = chunks.map((chunk) => estimateSeconds(`${speakable(chunk.join(''), language)} `, language) || 0.1);
  const sum = seconds.reduce((a, b) => a + b, 0);
  return chunks.map((chunk, i) => ({ words: chunk, weight: seconds[i] / sum }));
}

// ---------------------------------------------------------------- speech

const RATE = 48000;
const EDGE_VOICE = /^[a-z]{2,3}-.+Neural$/;
// The service drops about two of three Khmer requests after 3 s without any sound, whatever the text.
// So every clip gets more parallel requests the longer it waits, and the first success wins.
const inFlight = (age) => (age < 800 ? 1 : age < 1600 ? 2 : age < 5000 ? 3 : age < 9000 ? 5 : 8);
const MAX_LIVE = 60;
const CONNECT_MS = 5000;
const SILENT_MS = 25_000;

export const voiceFor = (set, language) => (language === 'km' ? set.voiceKm : set.voiceEn);

/** A man's voice gets the boy as narrator, every other voice the girl. */
export const avatarFor = (voice) => (/-(Piseth|Brian|Andrew|Christopher|Eric|Guy|Roger|Steffan)(Multilingual)?Neural$/.test(voice) ? 'boy' : 'girl');

/** The word list for the chosen voice. English words spelled in Khmer letters only help a voice that cannot read English. */
export function wordsFor(profile, set, language) {
  const words = profile.words?.[language] || {};
  if (!/Multilingual/.test(voiceFor(set, language))) return words;
  return Object.fromEntries(Object.entries(words).filter(([word, spoken]) => /\p{Script=Khmer}/u.test(word) || !/\p{Script=Khmer}/u.test(spoken)));
}

const xml = (text) =>
  text.replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, ' ').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Ask the Edge service for every text. onAudio(i, mp3) is called as clips arrive. Returns the reason when some are missing. */
async function edge(texts, voice, rate, onAudio) {
  const { MsEdgeTTS, OUTPUT_FORMAT } = load('msedge-tts');
  const jobs = texts.map((text, i) => ({ i, text: xml(text), requests: new Set(), done: false }));
  // The last few Khmer clips, or one changed sentence, get all their requests at once: 4 s instead of 9 s on average.
  const atOnce = (open) => (voice.startsWith('km-') ? Math.floor(8 / open) : 1);
  const start = Date.now();
  let lastClip = start;
  let live = 0;
  let connected = false;
  let refused = 0;
  let reason = null;

  await new Promise((finish, fail) => {
    let timer;
    const stop = (why) => {
      reason = why;
      clearInterval(timer);
      for (const job of jobs) for (const tts of job.requests) tts.close();
      if (why !== 'refused') finish();
    };
    const request = async (job) => {
      const tts = new MsEdgeTTS({ connectionTimeoutMs: CONNECT_MS, synthesisTimeoutMs: 8000 });
      job.requests.add(tts);
      live++;
      let opened = false;
      try {
        await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
        opened = connected = true;
        refused = 0;
        // 1007 is the service's answer to a voice name it does not know. The package hides that text.
        tts._ws?.on('close', (code, why) => {
          if (code !== 1007 || reason) return;
          stop('refused');
          fail(new UserError(`the voice service refused "${voice}": ${why} Choose another one with vm set`));
        });
        const parts = [];
        for await (const part of tts.toStream(job.text, { rate }).audioStream) parts.push(part);
        if (parts.length && !job.done && !reason) {
          job.done = true;
          lastClip = Date.now();
          onAudio(job.i, Buffer.concat(parts));
          for (const other of job.requests) other.close();
        }
      } catch (err) {
        if (!opened && !job.done && !reason && ++refused >= (connected ? 10 : Math.min(3, jobs.length))) stop(err.cause?.code || (/timed out/.test(err.message) ? 'no connection' : err.message));
      }
      tts.close();
      live--;
      job.requests.delete(tts);
      fill();
    };
    const fill = () => {
      if (reason) return;
      const open = jobs.filter((job) => !job.done);
      const age = Date.now() - start;
      if (!open.length) return stop(null);
      if (Date.now() - lastClip > SILENT_MS) return stop('it answers without sound');
      while (live < MAX_LIVE) {
        const next = open.reduce((a, b) => (b.requests.size < a.requests.size ? b : a));
        if (next.requests.size >= Math.max(inFlight(age), atOnce(open.length))) break;
        request(next);
      }
    };
    timer = setInterval(fill, 100);
    fill();
  });
  return reason;
}

/** Any audio -> WAV pcm_s16le 48 kHz mono, without the long silence at both ends. Returns its seconds. */
async function toWav(input, file) {
  const trim = (keep) => `silenceremove=start_periods=1:start_threshold=-50dB:start_silence=${keep}`;
  const filter = `aresample=${RATE},${trim(0.05)},areverse,${trim(0.25)},areverse`;
  const { code, out, err } = await run(
    'ffmpeg',
    ['-v', 'error', '-i', Buffer.isBuffer(input) ? 'pipe:0' : input, '-af', filter, '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'],
    { input: Buffer.isBuffer(input) ? input : undefined, encoding: 'buffer', timeout: 30_000 },
  );
  if (code === 127) throw new UserError('ffmpeg is missing: run vm doctor');
  if (code || !out.length) throw new Error(`ffmpeg could not read a voice clip: ${err.trim().split('\n')[0] || 'no sound in it'}`);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + out.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(out.length, 40);
  writeFile(file, Buffer.concat([head, out]));
  return out.length / 2 / RATE;
}

const wavSeconds = (file) => (used(file) ? (fs.statSync(file).size - 44) / 2 / RATE : 0);

/** Speak with the Mac's own voice. false when this computer has no `say`. */
async function macSay(text, voice, rate, file) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-say-'));
  try {
    const aiff = path.join(dir, 'clip.aiff');
    const { code, err } = await run('say', [...(voice ? ['-v', voice] : []), '-r', String(Math.round(175 * rate)), '-o', aiff], { input: text, timeout: 60_000 });
    if (code === 127) return 0;
    if (code) throw new UserError(`the Mac voice failed: ${err.trim().split('\n')[0]}`);
    return await toWav(aiff, file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** One clip per item. Texts are spoken as they are: call speakable() first. */
export async function speakAll(project, items, { language = 'en', settings: set }) {
  ensureWork(project);
  const voice = voiceFor(set, language);
  const rate = Number(set.voiceRate) || 1;
  if (rate < 0.5 || rate > 2) throw new UserError(`voiceRate ${set.voiceRate} is out of range: use 0.5 to 2`);
  const online = EDGE_VOICE.test(voice);
  if (language === 'km' && !online) throw new UserError(`"${voice}" cannot speak Khmer: use km-KH-PisethNeural or km-KH-SreymomNeural`);

  const fileFor = (text, name) => path.join(project.cache, `voice-${hash([text, name, rate])}.wav`);
  const made = new Map();
  const texts = [...new Set(items.map((item) => item.text.trim()).filter(Boolean))];
  const use = (text, file, seconds, engine) => seconds > 0 && made.set(text, { file, seconds, engine });
  const warnings = [];

  if (online) {
    for (const text of texts) use(text, fileFor(text, voice), wavSeconds(fileFor(text, voice)), 'edge');
    const todo = texts.filter((text) => !made.has(text));
    const converting = [];
    let broken;
    const reason = todo.length
      ? await edge(todo, voice, rate, (i, mp3) => {
          const file = fileFor(todo[i], voice);
          converting.push(toWav(mp3, file).then((seconds) => use(todo[i], file, seconds, 'edge')).catch((err) => (broken = err)));
        })
      : null;
    await Promise.all(converting);
    if (broken) throw broken;
    const missing = texts.filter((text) => !made.has(text)).length;
    if (missing) {
      const what = `the online voice did not speak ${missing} of ${texts.length} clips (${reason})`;
      warnings.push(language === 'km' ? `${what}: they have captions only. Build again later to add the voice` : `${what}: the Mac voice speaks them. Build again later for the better voice`);
    }
  }

  if (language !== 'km') {
    const name = online || voice === 'say' ? '' : voice;
    const todo = texts.filter((text) => !made.has(text));
    // `say` speaks with another voice, without an error, when it does not know the name.
    if (name && todo.length && !(await run('say', ['-v', '?'])).out.split('\n').some((line) => line.toLowerCase().startsWith(`${name.toLowerCase()} `))) {
      throw new UserError(`voice "${name}" not found. Use an Edge voice such as en-US-AndrewNeural, or a name from: say -v '?'`);
    }
    await pool(todo, os.availableParallelism(), async (text) => {
      const file = fileFor(text, `say ${name}`);
      use(text, file, wavSeconds(file) || (await macSay(text, name, rate, file)), 'say');
    });
    if (texts.some((text) => !made.has(text))) warnings.push('no Mac voice on this computer: some beats have captions only');
  }

  const clips = items.map(({ key, text }) => ({
    key,
    ...(made.get(text.trim()) || { file: null, seconds: Math.round((estimateSeconds(text, language) / rate) * 100) / 100, engine: 'none' }),
  }));
  return { clips, warnings };
}
