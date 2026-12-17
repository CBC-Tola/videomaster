import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BEAT_SECONDS, PLUGIN_ROOT, UserError, clock, ensureWork, hash, loadStoryboard, pool, projectFile, readJson, readObject, run, settings, used, writeFile, writeJson } from './lib.mjs';
import { captureBoard } from './capture.mjs';
import { lintVideo } from './lint.mjs';
import { withLock } from './project.mjs';
import { AVATAR, avatarFrames, contactSheet, renderJobs } from './render.mjs';
import { LEAD, SAMPLE_RATE, addSounds, soundKey } from './sound.mjs';
import { avatarFor, captionChunks, speakAll, speakable, voiceFor, wordsFor } from './voice.mjs';

const FPS = 30;
const BYTES_PER_FRAME = (SAMPLE_RATE / FPS) * 2;
const PAUSE = 0.35;
const SCENE_PAUSE = 0.6;
const FADE_FRAMES = 9;
const LOUDNESS = -16;
const WIDE_FRAMES = 2 * FPS;
const AVATAR_FPS = 15;
const KEEP_DAYS = 14;
const LIMITS = { capture: 300, voice: 180, pictures: 180, video: 300 };
const CPUS = os.availableParallelism();

// Measured on 12 parts of 6 s: libx264 superfast 1.4 s, veryfast 2.1 s, medium 4.2 s, h264_videotoolbox 10.8 s.
// On still pictures superfast is also the sharpest of these four.
const ENCODER = `-c:v libx264 -preset superfast -tune stillimage -crf 18 -profile:v high -pix_fmt yuv420p -r ${FPS} -g 60`.split(' ');
const TO_VIDEO = 'scale=1920:1080:out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709';

const name = (beat) => `scene ${beat.s + 1} beat ${beat.b + 1}`;

/** Make a video from its storyboard. Everything that did not change comes from the cache. */
export async function buildVideo(project, id) {
  const began = performance.now();
  const video = project.video(id);
  const before = readJson(video.report, {});
  const made = { ...before.made };
  const stages = {};
  const errors = [];
  const warnings = [];
  const running = {};
  let stuck = false;

  // Stages overlap. A stage's time is the time during which at least one of its jobs runs.
  async function stage(stageName, work) {
    const state = (running[stageName] ??= { jobs: 0, since: 0 });
    if (!state.jobs++) state.since = performance.now();
    let timer;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => {
        stuck = true;
        reject(new UserError(`took longer than ${LIMITS[stageName]} s`));
      }, LIMITS[stageName] * 1000);
    });
    try {
      return await Promise.race([work(), limit]);
    } catch (err) {
      const reason = err instanceof UserError ? err.message : err.stack.split('\n').slice(0, 2).join(' ');
      const text = reason.startsWith('scene ') ? reason : `${stageName}: ${reason}`;
      if (!errors.includes(text)) errors.push(text);
    } finally {
      clearTimeout(timer);
      if (!--state.jobs) stages[stageName] = (stages[stageName] || 0) + (performance.now() - state.since) / 1000;
    }
  }

  async function finish(result = {}) {
    const total = (performance.now() - began) / 1000;
    for (const key of Object.keys(stages)) stages[key] = Math.round(stages[key] * 100) / 100;
    const report = { ok: !errors.length, errors, warnings, seconds: 0, stages, buildSeconds: Math.round(total * 100) / 100, files: before.files, made, ...result };
    writeJson(video.report, report);
    await setStatus(project, id, report.ok ? 'built' : 'failed');
    print(report);
    // Work that hangs would keep this process alive.
    if (stuck) process.exit(1);
    return report;
  }

  ensureWork(project);
  const lintStart = performance.now();
  const lint = await lintVideo(project, id);
  stages.lint = (performance.now() - lintStart) / 1000;
  errors.push(...lint.errors);
  // Lint can only estimate lengths. The real ones are known below.
  warnings.push(...lint.warnings.filter((w) => errors.length || !/expected length|s on one picture/.test(w)));
  if (errors.length) return finish();

  const set = settings(project);
  const board = loadStoryboard(project, id);
  const words = wordsFor(readObject(project.app), set, board.language);
  const beats = readBeats(project, id, board, set);
  const withShot = beats.filter((beat) => beat.needsShot);
  const narrator = set.avatar ? stage('pictures', () => narratorOf(project, avatarFor(voiceFor(set, board.language)), set.theme)) : null;

  const voice = stage('voice', async () => {
    const items = beats.map((beat) => ({ key: name(beat), text: speakable(beat.speak ?? beat.say, board.language, words) }));
    const { clips, warnings: problems } = await speakAll(project, items, { language: board.language, settings: set, words });
    warnings.push(...problems);
    setTimes(beats, clips, set.sound === 'none' ? 0 : LEAD * FPS);
    return true;
  });
  const capture = withShot.length && stage('capture', () => captureBoard(project, board));
  const encode = async (drawn, list) => {
    const [face] = await Promise.all([narrator, drawn, voice]);
    if ((await drawn) && (await voice) && (face || !set.avatar)) await stage('video', () => pool(list, CPUS, (beat) => makePart(project, beat, set, Math.min(4, Math.ceil(CPUS / list.length)), face)));
  };

  const noShot = beats.filter((beat) => !beat.needsShot);
  const early = stage('pictures', () => draw(project, noShot));
  const late = withShot.length
    ? capture.then((captured) => {
        errors.push(...(captured?.errors || []));
        giveShots(beats, captured?.shots || new Map(), errors);
        return stage('pictures', () => draw(project, withShot));
      })
    : true;
  const sheet = Promise.all([early, late]).then((drawn) => drawn.every(Boolean) && stage('pictures', async () => makeSheet(project, video, beats, made, await narrator)));
  const sound = voice.then((spoken) => spoken && stage('video', () => makeSound(project, beats, set)));
  await Promise.all([encode(early, noShot), encode(late, withShot), sheet, sound]);
  warnings.push(...pictureWarnings(beats));

  const track = await sound;
  if (!track || !beats.every((beat) => beat.part)) return finish();
  if (!(await stage('video', () => join(project, video, board, beats, track, made, !set.captions)))) return finish();

  const seconds = beats.reduce((sum, beat) => sum + beat.frames, 0) / FPS;
  for (const beat of beats) {
    if (Math.round(beat.spoken) > BEAT_SECONDS) warnings.push(`${name(beat)}: ${Math.round(beat.spoken)} s on one picture, the limit is ${BEAT_SECONDS}: split it`);
  }
  const minutes = readObject(project.plan).videos?.find((v) => v.id === id)?.minutes;
  if (seconds > set.maxMinutes * 60) warnings.push(`length ${clock(seconds)} is over the limit of ${set.maxMinutes} minutes`);
  else if (minutes > 0 && Math.abs(seconds / (minutes * 60) - 1) > 0.2) warnings.push(`length ${clock(seconds)}, the plan says ${clock(minutes * 60)}`);

  cleanCache(project);
  return finish({
    seconds: Math.round(seconds * 100) / 100,
    files: sourceFiles(beats),
    mp4: video.mp4,
    srt: video.srt,
    sheet: video.sheet,
    beats: beats.map((beat) => ({ scene: beat.s + 1, beat: beat.b + 1, start: Math.round((beat.start / FPS) * 100) / 100, seconds: Math.round((beat.frames / FPS) * 100) / 100 })),
  });
}

/** One flat list of beats, each with its stills: one per caption chunk, and the whole screen before a close-up of it. */
function readBeats(project, id, board, set) {
  const part = partOf(project, id, board);
  return board.scenes.flatMap((scene, s) =>
    scene.beats.map((beat, b) => {
      const source = scene.type === 'code' && fs.readFileSync(projectFile(project, scene.file));
      const last = b === scene.beats.length - 1;
      const chunks = captionChunks(beat.say, board.language);
      const { beats: _beats, target: _target, run: _run, request: _request, body: _body, ...shown } = scene;
      const data = {
        ...shown,
        language: board.language,
        theme: set.theme,
        part,
        scene: { n: s + 1, of: board.scenes.length },
        focus: beat.focus,
        ...(scene.type === 'bullets' && { shown: last ? scene.points.length : Math.min(b + 1, scene.points.length) }),
        ...(source && { code: source.toString('utf8') }),
        ...(set.avatar && !set.captions && { avatar: true }),
      };
      const stills = set.captions ? chunks.map((chunk) => ({ chunk, data: { ...data, caption: chunk.words } })) : [{ data: { ...data, caption: null } }];
      const newScreen = ['web', 'mac'].includes(scene.target) && beat.mark && (b === 0 || beat.do || beat.shot);
      if (newScreen) stills.unshift({ data: { ...stills[0].data, wide: true } });
      return {
        ...beat,
        s,
        b,
        last,
        target: scene.target,
        ...(source && { file: scene.file, version: hash(source) }),
        needsShot: ['screen', 'terminal', 'api'].includes(scene.type),
        chunks,
        stills,
      };
    }),
  );
}

/** "Part 2 of 5" for the videos of a tour. A translation has the part number of its original. */
function partOf(project, id, board) {
  const parts = (readObject(project.plan).videos || []).filter((v) => v.part);
  const n = parts.find((v) => v.id === (board.from || id))?.part;
  return n && parts.length > 1 ? { n, of: parts.length } : undefined;
}

/** Length of every beat in whole frames, and the share of each caption chunk. */
function setTimes(beats, clips, lead) {
  let start = 0;
  beats.forEach((beat, i) => {
    beat.clip = clips[i].file;
    beat.spoken = clips[i].seconds;
    beat.start = start;
    beat.lead = lead;
    beat.frames = Math.ceil((beat.spoken + (beat.last ? SCENE_PAUSE : PAUSE)) * FPS);
    start += beat.frames;

    const total = beat.chunks.reduce((sum, chunk) => sum + chunk.weight, 0);
    let weight = 0;
    let from = 0;
    for (const chunk of beat.chunks) {
      weight += chunk.weight;
      const to = chunk === beat.chunks.at(-1) ? beat.frames : lead + Math.round((weight / total) * beat.spoken * FPS);
      Object.assign(chunk, { from, frames: to - from });
      from = to;
    }
    for (const still of beat.stills) still.frames = still.chunk?.frames ?? beat.frames;
    const [first, next] = beat.stills;
    if (first.data.wide) {
      first.frames = Math.min(WIDE_FRAMES, Math.floor(next.frames / 2));
      next.frames -= first.frames;
    }
  });
}

/** A beat whose capture failed borrows the nearest picture of its app, so there is still a video to look at. */
function giveShots(beats, shots, errors) {
  const reported = errors.length > 0;
  for (const beat of beats.filter((b) => b.needsShot)) {
    let shot = shots.get(`${beat.s}.${beat.b}`);
    if (!shot) {
      if (!reported) errors.push(`${name(beat)}: nothing was captured`);
      const near = beats
        .filter((b) => b.needsShot && shots.has(`${b.s}.${b.b}`) && (b.s === beat.s || (beat.target && b.target === beat.target)))
        .sort((x, y) => Math.abs(beats.indexOf(x) - beats.indexOf(beat)) - Math.abs(beats.indexOf(y) - beats.indexOf(beat)))[0];
      if (near) shot = { ...shots.get(`${near.s}.${near.b}`), mark: null };
    }
    for (const still of beat.stills) Object.assign(still.data, shot ? { shot } : { type: 'title' });
  }
}

const rendererKey = () => ['templates/scenes.html', 'scripts/render.mjs'].map((file) => hash(fs.readFileSync(path.join(PLUGIN_ROOT, file))));

async function draw(project, beats) {
  const renderer = rendererKey();
  const missing = new Map();
  for (const beat of beats) {
    const { shot } = beat.stills[0].data;
    if (shot?.image) used(shot.image);
    const image = shot?.image && hash(fs.readFileSync(shot.image));
    for (const still of beat.stills) {
      // The name of a screenshot changes with every commit, its content usually does not.
      const data = image ? { ...still.data, shot: { ...shot, image } } : still.data;
      still.file = path.join(project.cache, `pic-${hash([renderer, data])}.png`);
      if (!used(still.file)) missing.set(still.file, still.data);
    }
  }
  if (missing.size) {
    const files = [...missing.keys()];
    const temps = files.map(tempName);
    const results = await renderJobs(project, files.map((file, i) => ({ out: temps[i], data: missing.get(file) })));
    files.forEach((file, i) => {
      writeJson(`${file}.json`, results[i].warnings);
      fs.renameSync(temps[i], file);
    });
  }
  return true;
}

function pictureWarnings(beats) {
  const found = new Map();
  for (const beat of beats) {
    beat.warnings = new Set(beat.stills.flatMap((still) => (still.file && used(`${still.file}.json`) ? readJson(`${still.file}.json`, []) : [])));
    for (const text of beat.warnings) {
      const key = `${beat.s} ${text}`;
      found.set(key, [...(found.get(key) || []), beat]);
    }
  }
  return [...found].flatMap(([key, list]) => {
    const text = key.slice(key.indexOf(' ') + 1);
    const everywhere = list.length > 1 && list.length === beats.filter((b) => b.s === list[0].s).length;
    return everywhere ? `scene ${list[0].s + 1}: ${text}` : list.map((beat) => `${name(beat)}: ${text}`);
  });
}

async function makePart(project, beat, set, threads, narrator) {
  const fade = beat.last ? `,fade=t=out:start_frame=${beat.frames - FADE_FRAMES}:nb_frames=${FADE_FRAMES}:color=${set.theme === 'light' ? 'white' : 'black'}` : '';
  const stills = beat.stills.filter((still) => still.frames > 0);
  const faces = narrator && facesOf(beat);
  const key = hash([ENCODER, TO_VIDEO, fade, stills.map((still) => [path.basename(still.file), still.frames]), ...(faces ? [path.basename(narrator.file), AVATAR, faces] : [])]);
  const part = path.join(project.cache, `part-${key}.mov`);
  if (!used(part)) {
    const loops = stills.map((still, i) => `[${i}:v]${TO_VIDEO},loop=loop=-1:size=1,trim=end_frame=${still.frames},setpts=N/${FPS}/TB[v${i}]`);
    const joined = `${loops.join(';')};${stills.map((_, i) => `[v${i}]`).join('')}concat=n=${stills.length}`;
    const graph = faces
      ? `${joined}[all];[${stills.length}:v]scale=out_color_matrix=bt709:out_range=tv,format=yuva420p[face];[all][face]overlay=${AVATAR.x}:${AVATAR.y}${fade}[v]`
      : `${joined}${fade}[v]`;
    const face = faces ? ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${AVATAR.size}x${AVATAR.size}`, '-framerate', AVATAR_FPS, '-i', 'pipe:0'] : [];
    const pixels = faces && Buffer.concat(faces.map((i) => narrator.cells[i]));
    await create(part, (out) => ffmpeg([...stills.flatMap((still) => ['-framerate', FPS, '-i', still.file]), ...face, '-filter_complex', graph, '-map', '[v]', ...ENCODER, '-threads', threads, out], 'error', pixels));
  }
  beat.part = part;
}

/** The narrator's pictures as raw pixels. They are drawn once for each avatar and theme. */
async function narratorOf(project, who, theme) {
  const file = path.join(project.cache, `avatar-${hash([rendererKey(), who, theme, AVATAR])}.rgba`);
  if (!used(file)) await create(file, async (out) => fs.writeFileSync(out, await avatarFrames(who, theme)));
  const pixels = fs.readFileSync(file);
  const size = AVATAR.size ** 2 * 4;
  return { who, theme, file, cells: Array.from({ length: 6 }, (_, i) => pixels.subarray(i * size, (i + 1) * size)) };
}

/**
 * Which picture of the narrator each moment of a beat shows: 0 to 2 is the mouth, plus 3 while the eyes are closed.
 * The mouth follows the loudness of the voice, compared with the loud moments of the same sentence.
 */
function facesOf(beat) {
  const samples = SAMPLE_RATE / AVATAR_FPS;
  const voice = beat.clip ? samplesOf(beat.clip) : Buffer.alloc(0);
  const from = (beat.lead * SAMPLE_RATE) / FPS;
  const loud = Array.from({ length: Math.ceil((beat.frames * AVATAR_FPS) / FPS) }, (_, k) => {
    let sum = 0;
    for (let s = Math.max(0, k * samples - from); s < (k + 1) * samples - from && s * 2 + 1 < voice.length; s += 4) sum += voice.readInt16LE(s * 2) ** 2;
    return Math.sqrt(sum);
  });
  const top = [...loud].sort((a, b) => a - b)[Math.floor(loud.length * 0.9)] || 1;
  const blink = 40 + ((beat.s * 7 + beat.b * 3) % 16);
  return loud.map((level, k) => (level < top * 0.12 ? 0 : level < top * 0.5 ? 1 : 2) + ((k + 8) % blink < 2 ? 3 : 0));
}

/**
 * The whole narration as one track. Every clip starts on the exact sample of its beat's first frame,
 * so sound and picture cannot drift apart, and the loudness is measured without touching the video.
 */
async function makeSound(project, beats, set) {
  const pcm = Buffer.alloc(beats.reduce((sum, beat) => sum + beat.frames, 0) * BYTES_PER_FRAME);
  for (const beat of beats) {
    if (beat.clip) samplesOf(beat.clip).copy(pcm, (beat.start + beat.lead) * BYTES_PER_FRAME, 0, (beat.frames - beat.lead) * BYTES_PER_FRAME);
  }
  const plan = set.sound === 'none' ? [] : soundPlan(beats);
  const track = path.join(project.cache, `sound-${hash(plan.length ? [hash(pcm), plan, soundKey(set.sound), set.soundVolume] : pcm)}.m4a`);
  if (used(track)) return track;

  const raw = tempName(track);
  fs.writeFileSync(raw, pcm);
  try {
    const input = ['-f', 's16le', '-ar', SAMPLE_RATE, '-ac', 1, '-i', raw];
    const measured = await ffmpeg([...input, '-af', 'ebur128=framelog=quiet', '-f', 'null', '-'], 'info');
    const level = Number([...measured.matchAll(/\bI:\s+(-?[\d.]+) LUFS/g)].at(-1)?.[1]);
    const gain = level > -60 ? LOUDNESS - level : 0;
    if (plan.length) {
      // The voice alone sets the gain, so it is as loud with sounds as without them.
      addSounds(pcm, plan, set.sound, set.soundVolume, 10 ** (gain / 20));
      fs.writeFileSync(raw, pcm);
    }
    const output = ['-af', `volume=${gain.toFixed(2)}dB,alimiter=limit=0.84:level=0:latency=1`, '-ac', 2, '-ar', SAMPLE_RATE, '-b:a', '160k'];
    await create(track, async (out) => {
      // Apple's encoder is about 5 times faster, but only ffmpeg builds for macOS have it.
      await ffmpeg([...input, ...output, '-c:a', 'aac_at', out]).catch(() => ffmpeg([...input, ...output, '-c:a', 'aac', out]));
    });
  } finally {
    fs.rmSync(raw, { force: true });
  }
  return track;
}

/** When each sound plays: [seconds, moment]. A new scene has its own sound, so its first beat gets no tick. */
function soundPlan(beats) {
  const taps = (beat) => beat.do?.some(([verb]) => verb === 'tap');
  const plan = beats.flatMap((beat, i) => {
    const at = beat.start / FPS;
    if (!i) return [[at, 'open']];
    if (beat.b) return [[at, taps(beat) ? 'tap' : 'step']];
    return taps(beat) ? [[at, 'scene'], [at + LEAD / 2, 'tap']] : [[at, 'scene']];
  });
  const last = beats.at(-1);
  return [...plan, [(last.start + last.lead) / FPS + last.spoken + 0.03, 'close']];
}

function samplesOf(file) {
  const wav = fs.readFileSync(file);
  for (let at = 12; at + 8 <= wav.length; ) {
    const size = wav.readUInt32LE(at + 4);
    if (wav.toString('latin1', at, at + 4) === 'data') return wav.subarray(at + 8, at + 8 + size);
    at += 8 + size + (size % 2);
  }
  throw new UserError(`${file} is not a WAV file: delete it and build again`);
}

// A caption track beside captions drawn in the picture would show them twice.
async function join(project, video, board, beats, track, made, withTrack) {
  const srt = captionsOf(beats);
  const chapters = chaptersOf(board, beats);
  const key = hash([beats.map((beat) => beat.part), track, srt, chapters, board.language, withTrack]);
  writeFile(video.srt, srt);
  if (made.video === key && fs.existsSync(video.mp4)) return true;

  const language = { en: 'eng', km: 'khm' }[board.language] || 'und';
  const list = tempName(path.join(project.cache, 'list.txt'));
  const meta = tempName(path.join(project.cache, 'chapters.txt'));
  fs.writeFileSync(list, beats.map((beat) => `file '${beat.part.replaceAll("'", "'\\''")}'\n`).join(''));
  fs.writeFileSync(meta, chapters);
  try {
    await create(video.mp4, (out) =>
      ffmpeg([
        ...['-f', 'concat', '-safe', 0, '-i', list, '-i', track, '-i', meta, ...(withTrack ? ['-f', 'srt', '-i', video.srt] : [])],
        ...['-map', '0:v', '-map', '1:a', ...(withTrack ? ['-map', '3:0'] : []), '-map_metadata', 2, '-map_chapters', 2],
        ...['-c', 'copy', '-metadata:s:a:0', `language=${language}`, ...(withTrack ? ['-c:s', 'mov_text', '-metadata:s:s:0', `language=${language}`] : [])],
        ...['-movflags', '+faststart', out],
      ]),
    );
  } finally {
    fs.rmSync(list, { force: true });
    fs.rmSync(meta, { force: true });
  }
  made.video = key;
  return true;
}

function captionsOf(beats) {
  const time = (frames) => {
    const ms = Math.round((frames / FPS) * 1000);
    const pad = (value, size = 2) => String(value).padStart(size, '0');
    return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
  };
  return beats
    .flatMap((beat) => beat.chunks.filter((chunk) => chunk.frames > 0).map((chunk) => [beat.start + chunk.from, chunk]))
    .map(([from, chunk], i) => `${i + 1}\n${time(from)} --> ${time(from + chunk.frames)}\n${twoLines(chunk.words)}\n`)
    .join('\n');
}

function twoLines(words) {
  const text = words.join('').trim();
  if (text.length <= 42) return text;
  let length = 0;
  const ends = words.slice(0, -1).map((word) => (length += word.length));
  const middle = ends.reduce((best, end) => (Math.abs(end - text.length / 2) < Math.abs(best - text.length / 2) ? end : best), 0);
  const joined = words.join('');
  return `${joined.slice(0, middle).trim()}\n${joined.slice(middle).trim()}`.trim();
}

function chaptersOf(board, beats) {
  const escape = (text) => String(text).replace(/\s+/g, ' ').replace(/[=;#\\]/g, '\\$&');
  const chapters = [];
  board.scenes.forEach((scene, s) => {
    const list = beats.filter((beat) => beat.s === s);
    const end = list.at(-1).start + list.at(-1).frames;
    if (chapters.length && end - list[0].start < FPS) chapters.at(-1).end = end;
    else chapters.push({ title: scene.title, start: list[0].start, end });
  });
  const blocks = chapters.map((c) => `[CHAPTER]\nTIMEBASE=1/${FPS}\nSTART=${c.start}\nEND=${c.end}\ntitle=${escape(c.title)}\n`);
  return `;FFMETADATA1\ntitle=${escape(board.title)}\n${blocks.join('')}`;
}

async function makeSheet(project, video, beats, made, narrator) {
  const pictures = beats.map((beat) => ({ file: beat.stills.at(-1).file, label: `${beat.s + 1}.${beat.b + 1}` }));
  const key = hash(narrator ? [pictures, path.basename(narrator.file)] : pictures);
  if (made.sheet === key && fs.existsSync(video.sheet)) return;
  await create(video.sheet, (out) => contactSheet(project, pictures, out, narrator));
  made.sheet = key;
}

/** The code files that the video shows, so status and lint can say when the video is out of date. */
function sourceFiles(beats) {
  const files = {};
  for (const { file, version, s } of beats) {
    if (!file) continue;
    files[file] ??= { hash: version, scenes: [] };
    if (!files[file].scenes.includes(s + 1)) files[file].scenes.push(s + 1);
  }
  return files;
}

const setStatus = (project, id, status) =>
  withLock(path.join(project.work, 'plan.lock'), () => {
    const plan = readObject(project.plan);
    const entry = plan.videos?.find((v) => v.id === id);
    if (!entry || entry.status === status) return;
    entry.status = status;
    writeJson(project.plan, plan);
  });

function print(report) {
  const { errors, warnings, stages, buildSeconds } = report;
  if (errors.length) console.log(`errors (${errors.length}):\n${errors.join('\n')}`);
  if (warnings.length) console.log(`warnings (${warnings.length}):\n${warnings.join('\n')}`);
  const times = Object.entries(stages).map(([stageName, seconds]) => `${stageName} ${seconds.toFixed(1)}`);
  if (report.mp4) console.log(`length ${clock(report.seconds)}, ${report.beats.length} beats`);
  else console.log('no video was made');
  console.log(`build time ${buildSeconds.toFixed(1)} s (${times.join(', ')}; stages overlap)`);
  if (report.mp4) console.log(`video ${report.mp4}\nsheet ${report.sheet}`);
}

// ---------------------------------------------------------------- files

function cleanCache(project) {
  const oldest = Date.now() - KEEP_DAYS * 86_400_000;
  for (const entry of fs.readdirSync(project.cache, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(project.cache, entry.name);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat?.mtimeMs < oldest) fs.rmSync(file, { force: true });
  }
}

function tempName(file) {
  const { dir, name: base, ext } = path.parse(file);
  return path.join(dir, `${base}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp${ext}`);
}

/** Make a file under another name first: a second build never sees half a file. */
async function create(file, make) {
  const temp = tempName(file);
  try {
    await make(temp);
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

async function ffmpeg(args, level = 'error', input) {
  const result = await run('ffmpeg', ['-hide_banner', '-nostats', '-v', level, '-y', ...args.map(String)], { timeout: LIMITS.video * 1000, input });
  if (result.code === 127) throw new UserError('ffmpeg is missing: brew install ffmpeg');
  if (result.code) throw new UserError(`ffmpeg failed: ${result.err.trim().split('\n').slice(-3).join(' ')}`);
  return result.err;
}
