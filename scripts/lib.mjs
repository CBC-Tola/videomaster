import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Packages live outside the plugin folder so a plugin update does not delete them.
export const HOME_DIR = process.env.VIDEOMASTER_HOME || path.join(os.homedir(), '.claude', 'videomaster');

export const DEFAULTS = {
  language: 'en',
  voiceEn: 'en-US-AndrewNeural',
  voiceKm: 'km-KH-SreymomNeural',
  voiceRate: 0.9,
  captions: true,
  theme: 'dark',
  maxMinutes: 5,
  approvePlan: 'ask',
  sound: 'soft',
  soundVolume: 'low',
  avatar: false,
};

// Limits that lint announces and the build then uses.
export const CODE_ROWS = 22;
export const BEAT_SECONDS = 15;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const clock = (s) => `${Math.floor(Math.round(s) / 60)}:${String(Math.round(s) % 60).padStart(2, '0')}`;

/** An error the user or Claude can act on. vm prints only its message. */
export class UserError extends Error {}

export function readJson(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw new UserError(`cannot read ${file}: ${err.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    // Node may quote a piece of the file, and that can be a password.
    const [message, quoted] = err.message.split(/, (?:\.\.\.)?"(.*)"(?:\.\.\.)? is not valid JSON$/s);
    throw new UserError(`${file} is not valid JSON: ${message}${quoted ? ` near line ${text.slice(0, text.indexOf(quoted)).split('\n').length}` : ''}`);
  }
}

/** app.json and plan.json: an object, {} when the file does not exist. */
export function readObject(file) {
  const value = readJson(file, {});
  if (!isObject(value)) throw new UserError(`${file} must hold an object: {…}`);
  return value;
}

export function writeFile(file, data, options) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, data, options);
  fs.renameSync(tmp, file);
}

export const writeJson = (file, value, options) => writeFile(file, JSON.stringify(value, null, 2) + '\n', options);

/** Does it exist? Also marks it as used today, because a build deletes old files from the cache. */
export function used(file) {
  try {
    const now = new Date();
    fs.utimesSync(file, now, now);
    return true;
  } catch {
    return false;
  }
}

export const hash = (value) =>
  createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex').slice(0, 16);

export function git(root, ...args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 }).trimEnd();
  } catch {
    return null;
  }
}

/** The project being explained, and where its work files are. */
export function findProject(cwd = process.cwd()) {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.videomaster'))) break;
    const up = path.dirname(dir);
    if (up === dir) {
      dir = git(cwd, 'rev-parse', '--show-toplevel') || path.resolve(cwd);
      break;
    }
    dir = up;
  }
  const work = path.join(dir, '.videomaster');
  return {
    root: dir,
    work,
    cache: path.join(work, 'cache'),
    app: path.join(work, 'app.json'),
    map: path.join(work, 'map.md'),
    plan: path.join(work, 'plan.json'),
    video: (id) => {
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(id || '')) throw new UserError(`bad video id "${id}": use letters, digits and dashes`);
      const folder = path.join(work, id);
      return {
        id,
        dir: folder,
        storyboard: path.join(folder, 'storyboard.json'),
        report: path.join(folder, 'report.json'),
        sheet: path.join(folder, 'sheet.jpg'),
        mp4: path.join(folder, `${id}.mp4`),
        srt: path.join(folder, `${id}.srt`),
      };
    },
  };
}

/** Create .videomaster/ and keep it out of git without touching the project's own .gitignore. */
export function ensureWork(project) {
  fs.mkdirSync(project.cache, { recursive: true });
  // The test login, the app log and pictures of the app are only for this user.
  fs.chmodSync(project.work, 0o700);
  const ignore = path.join(project.work, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
}

/** defaults < plugin options < project (vm set) < plan.json "set" */
export function settings(project) {
  const known = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k, v]) => k in DEFAULTS && v !== '' && v != null));
  return {
    ...DEFAULTS,
    ...known(readJson(path.join(HOME_DIR, 'options.json'), {})),
    ...known(readObject(project.app).settings),
    ...known(readObject(project.plan).set),
  };
}

const BEAT_FIELDS = ['say', 'speak', 'focus', 'mark', 'do', 'shot'];

/** A scene with one beat may hold the fields of that beat itself. */
function withBeats(scene) {
  if (scene.beats) return scene;
  const pick = (ofBeat) => Object.fromEntries(Object.entries(scene).filter(([key]) => BEAT_FIELDS.includes(key) === ofBeat));
  return { ...pick(false), beats: [pick(true)] };
}

/**
 * Read a storyboard and give every scene a `beats` array.
 * A translated storyboard holds only { from, language, title, scenes: [{ title, sub, points, say: [...] }] }
 * and takes everything else from the original.
 */
export function loadStoryboard(project, id) {
  const file = project.video(id).storyboard;
  let board = readJson(file);
  if (board.from) {
    const base = readJson(project.video(board.from).storyboard);
    if (base.from) throw new UserError(`${file}: "from" must name an original storyboard, not a translation`);
    const texts = board.scenes || [];
    if (texts.length !== base.scenes.length) throw new UserError(`${file}: has ${texts.length} scenes, "${board.from}" has ${base.scenes.length}`);
    board = {
      ...base,
      title: board.title || base.title,
      language: board.language,
      from: board.from,
      scenes: base.scenes.map(withBeats).map((scene, i) => {
        const t = texts[i];
        const say = [].concat(t.say || []);
        if (say.length !== scene.beats.length) throw new UserError(`${file}: scene ${i + 1} has ${say.length} say lines, needs ${scene.beats.length}`);
        return {
          ...scene,
          title: t.title || scene.title,
          ...(scene.sub && { sub: t.sub || scene.sub }),
          ...(scene.points && { points: t.points || scene.points }),
          beats: scene.beats.map(({ speak: _s, ...beat }, b) => ({ ...beat, say: say[b] })),
        };
      }),
    };
  }
  if (!Array.isArray(board.scenes)) throw new UserError(`${file}: "scenes" must be a list`);
  return {
    ...board,
    language: board.language || settings(project).language,
    scenes: board.scenes.map(withBeats),
  };
}

/** Code files that changed since the last build, with the scenes that show them. */
export function staleFiles(project, id, board) {
  return Object.entries(readJson(project.video(id).report, {})?.files || {}).flatMap(([file, { hash: built }]) => {
    const scenes = board.scenes.flatMap((scene, s) => (typeof scene.file === 'string' && path.normalize(scene.file) === path.normalize(file) ? [s + 1] : []));
    const full = path.resolve(project.root, file);
    const now = fs.statSync(full, { throwIfNoEntry: false })?.isFile() ? hash(fs.readFileSync(full)) : null;
    return scenes.length && now !== built ? [{ file, scenes }] : [];
  });
}

/** "14-19" or "27" or 27 -> [14, 19] */
export function parseRange(value) {
  const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(String(value ?? ''));
  if (!m) return null;
  const from = Number(m[1]);
  const to = Number(m[2] ?? m[1]);
  return from >= 1 && to >= from ? [from, to] : null;
}

/** Resolve a storyboard path and refuse anything outside the project. */
export function projectFile(project, rel) {
  const full = path.resolve(project.root, rel);
  const real = fs.existsSync(full) ? fs.realpathSync(full) : full;
  const root = fs.realpathSync(project.root);
  if (real !== root && !real.startsWith(root + path.sep)) throw new UserError(`"${rel}" is outside the project`);
  return full;
}

export const IGNORED = /(^|\/)(node_modules|bower_components|vendor|Pods|Carthage|DerivedData|__pycache__|coverage|dist|\.(git|idea|vscode|gradle|next|nuxt|output|svelte-kit|dart_tool|venv|cache|videomaster|turbo|expo))(\/|$)|(^|\/)\.DS_Store$/;
// Only for folders without git, where no .gitignore tells build output apart.
const BUILD_OUTPUT = new Set(['build', 'out', 'target', 'obj', 'venv', 'tmp', 'logs']);

/** Every file of the project that people write, without build output and packages. */
export function listFiles(root) {
  const listed = git(root, 'ls-files', '-co', '--exclude-standard', '-z');
  if (listed !== null) return [...new Set(listed.split('\0'))].filter((f) => f && !IGNORED.test(f));
  const files = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
    // In a .NET project bin is build output, in others it holds the commands.
    const dotnet = entries.some(({ name }) => name === 'obj' || /\.\w+proj$/.test(name));
    for (const entry of entries) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (files.length >= 20_000) return;
      if (IGNORED.test(rel)) continue;
      if (entry.isDirectory()) {
        if (!BUILD_OUTPUT.has(entry.name) && !(dotnet && entry.name === 'bin')) walk(rel);
      } else if (entry.isFile()) files.push(rel);
    }
  };
  walk('');
  return files;
}

const DATA = /\.(db|sqlite3?|log|pid)(-\w+)?$/i;

/** Changes when a source file or a .env file changes, with or without a commit. */
export function codeVersion(project) {
  const folders = new Set(['', path.normalize(readObject(project.app).web?.cwd || '.')]);
  const env = [...folders].flatMap((dir) => {
    const full = path.join(project.root, dir);
    return fs.existsSync(full) ? fs.readdirSync(full).filter((f) => f.startsWith('.env')).map((f) => path.join(dir, f)) : [];
  });
  return hash(
    [...listFiles(project.root).filter((f) => !DATA.test(f)), ...env].map((f) => {
      const stat = fs.statSync(path.join(project.root, f), { throwIfNoEntry: false });
      return stat?.isFile() ? `${f} ${stat.size} ${stat.mtimeMs}` : f;
    }),
  );
}

/** Never build against production. */
export const isLocal = (host) =>
  /^(?:localhost|.*\.(?:localhost|local|test|internal)|127\.\d+\.\d+\.\d+|0\.0\.0\.0|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|\[::1\])$/i.test(host);

/** Load an npm package from HOME_DIR. */
export function load(name) {
  try {
    return createRequire(path.join(HOME_DIR, 'package.json'))(name);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') throw new UserError(`package "${name}" is missing: run vm setup`);
    throw err;
  }
}

export const packageFile = (rel) => path.join(HOME_DIR, 'node_modules', rel);

/** Run a program without a shell. Never throws on a non-zero exit code. */
export function run(cmd, args = [], { cwd, input, timeout = 120_000, env, encoding = 'utf8' } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeout);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    const done = (code, error) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out);
      resolve({ code, out: encoding === 'buffer' ? stdout : stdout.toString('utf8'), err: error || Buffer.concat(err).toString('utf8'), timedOut });
    };
    child.on('error', (e) => done(127, e.message));
    child.on('close', (code) => done(timedOut ? 124 : code ?? 1));
    if (input !== undefined) {
      // A program that ends early closes the pipe. Its exit code and message say why.
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

/** Run fn over items, at most n at a time, results in order. Rejects on the first error. */
export async function pool(items, n, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i], i);
      }
    }),
  );
  return results;
}

/** The installed Chrome, or Playwright's own Chromium when `vm setup` had to download it. */
export async function launchBrowser(options = {}) {
  const { chromium } = load('playwright-core');
  try {
    return await chromium.launch({ channel: 'chrome', ...options });
  } catch (first) {
    try {
      return await chromium.launch(options);
    } catch {
      throw new UserError(`cannot start Chrome: ${first.message.split('\n')[0]}. Run vm setup`);
    }
  }
}
