import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS, HOME_DIR, IGNORED, PLUGIN_ROOT, UserError, clock, codeVersion, ensureWork, git, hash, isLocal, isObject, launchBrowser, listFiles, loadStoryboard, packageFile, readJson, readObject, run, settings, sleep, staleFiles, writeJson } from './lib.mjs';
import { findSecrets, knownSecrets, safeLines } from './lint.mjs';

const START_LIMIT = 60_000;

const mtime = (file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};
/** The first items, at most `max` and about 600 characters, and how many are left. */
const cut = (items, max, sep = ', ') => {
  let length = 0;
  let n = 0;
  while (n < items.length && n < max && (length += items[n].length) < 600) n++;
  n ||= Math.min(1, items.length);
  return items.slice(0, n).join(sep) + (items.length > n ? `${sep}+${items.length - n} more` : '');
};
const age = (ms) => {
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 60) return `${minutes} min`;
  return minutes < 48 * 60 ? `${Math.round(minutes / 60)} h` : `${Math.round(minutes / 1440)} days`;
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

/** Only one vm process at a time runs fn. The lock of a process that died is taken over. */
export async function withLock(file, fn) {
  const started = Date.now();
  for (;;) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const holder = Number(readText(file));
    const taken = mtime(file);
    if ((holder && !alive(holder)) || (taken && Date.now() - taken > START_LIMIT * 1.5)) fs.rmSync(file, { force: true });
    else if (Date.now() - started > START_LIMIT * 1.5) throw new UserError(`another vm command is still busy (pid ${holder})`);
    else await sleep(80);
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// ---------------------------------------------------------------- settings

const EN_VOICES = ['Andrew', 'Aria', 'Ava', 'Brian', 'Christopher', 'Emma', 'Eric', 'Guy', 'Jenny', 'Michelle', 'Roger', 'Steffan'];
const KM_VOICES = {
  Sreymom: 'km-KH-SreymomNeural',
  Piseth: 'km-KH-PisethNeural',
  Brian: 'en-US-BrianMultilingualNeural',
  Emma: 'en-US-EmmaMultilingualNeural',
};
const oneOf = (...values) => ({ hint: values.join(' or '), parse: (v) => (values.includes(v.toLowerCase()) ? v.toLowerCase() : undefined) });
const number = (min, max) => ({ hint: `a number from ${min} to ${max}`, parse: (v) => (v !== '' && Number(v) >= min && Number(v) <= max ? Number(v) : undefined) });
const voice = (names, locale, full, extra = []) => ({
  hint: [...names, ...extra].join(', '),
  parse: (v) => {
    const name = names.find((n) => n.toLowerCase() === v.toLowerCase());
    return name ? `${locale}-${name}Neural` : full.test(v) || extra.includes(v) ? v : undefined;
  },
});

const onOff = { hint: 'on or off', parse: (v) => ({ true: true, on: true, yes: true, 1: true, false: false, off: false, no: false, 0: false })[v.toLowerCase()] };

const SETTINGS = {
  language: { hint: 'en or km', parse: (v) => ({ en: 'en', english: 'en', km: 'km', khmer: 'km' })[v.toLowerCase()] },
  voiceEn: voice(EN_VOICES, 'en-US', /^en-[A-Z]{2}-\w+Neural$/, ['say']),
  voiceKm: {
    hint: 'Sreymom or Piseth, or Brian or Emma for Khmer with many English words',
    parse: (v) => Object.entries(KM_VOICES).find((names) => names.some((name) => name.toLowerCase() === v.toLowerCase()))?.[1],
  },
  voiceRate: number(0.5, 2),
  captions: onOff,
  theme: oneOf('dark', 'light'),
  maxMinutes: number(1, 60),
  approvePlan: oneOf('ask', 'auto'),
  sound: oneOf('soft', 'pop', 'keys', 'none'),
  soundVolume: oneOf('low', 'medium', 'high'),
  avatar: onOff,
};

function settingValue(key, raw) {
  if (!Object.hasOwn(SETTINGS, key)) throw new UserError(`unknown setting "${key}". Settings: ${Object.keys(SETTINGS).join(', ')}`);
  const value = SETTINGS[key].parse(String(raw).trim());
  if (value === undefined) throw new UserError(`${key} cannot be "${raw}": use ${SETTINGS[key].hint}`);
  return value;
}

/** Save one setting for this project. */
export async function setSetting(project, key, raw) {
  if (!key) return Object.entries(settings(project)).map(([k, v]) => `${k} = ${v}   (${SETTINGS[k].hint})`).join('\n');
  if (!raw) throw new UserError(`usage: vm set ${key} <value>`);
  const value = settingValue(key, raw);
  await changeProfile(project, (profile) => {
    profile.settings = { ...profile.settings, [key]: value };
  });
  const now = settings(project)[key];
  return `${key} = ${value}` + (now === value ? '' : `\nnote: plan.json has "set": {"${key}": ${JSON.stringify(now)}}, and that wins for these videos`);
}

/** SessionStart: plugin options reach hooks as environment variables, but not Bash commands. Keep them in a file. */
export function saveOptions() {
  const options = {};
  for (const key of Object.keys(DEFAULTS)) {
    const raw = process.env[`CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`] ?? process.env[`CLAUDE_PLUGIN_OPTION_${key}`];
    if (!raw) continue;
    try {
      options[key] = settingValue(key, raw);
    } catch {
      // an invalid option falls back to the default
    }
  }
  const file = path.join(HOME_DIR, 'options.json');
  if (readText(file) !== JSON.stringify(options, null, 2) + '\n') writeJson(file, options);
}

// ---------------------------------------------------------------- app profile

const PROFILE = {
  web: ['start', 'cwd', 'url', 'ready', 'env', 'login', 'mask'],
  android: ['serial', 'avd', 'app', 'install', 'mask'],
  ios: ['device', 'app', 'install', 'mask'],
  mac: ['app', 'electron', 'mask'],
};

function checkField(target, key, value) {
  const at = `${target}.${key}`;
  if (!PROFILE[target].includes(key)) throw new UserError(`unknown field "${at}". Fields: ${PROFILE[target].map((k) => `${target}.${k}`).join(', ')}`);
  if (key === 'env') {
    if (!isObject(value)) throw new UserError(`${at} must be an object like {"PORT": "3100"}. One value: vm app set ${at}.PORT 3100`);
  } else if (key === 'login') {
    const ok = Array.isArray(value) && value.every((a) => Array.isArray(a) && ['open', 'tap', 'type', 'key', 'swipe', 'wait'].includes(a[0]));
    if (!ok) throw new UserError(`${at} must be a list of actions like [["open", "/"], ["type", "#email", "admin"], ["tap", "text=Login"]]. Write it to a file and use --in <file>`);
  } else if (key === 'mask') {
    if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new UserError(`${at} must be a list of element names like ["#email"]`);
  } else if (typeof value !== 'string' || !value) {
    throw new UserError(`${at} must be text`);
  } else if (key === 'url' && !/^https?:\/\/[^/\s]+/.test(value)) {
    throw new UserError(`${at} "${value}" is not a URL like http://localhost:3000`);
  } else if (key === 'ready' && !value.startsWith('/')) {
    throw new UserError(`${at} must be a path like /health`);
  }
}

async function changeProfile(project, change) {
  ensureWork(project);
  await withLock(path.join(project.work, 'app.lock'), () => {
    const profile = readObject(project.app);
    change(profile);
    writeJson(project.app, profile, { mode: 0o600 });
  });
}

/** vm app set <dot.path> <value>. With `file` the value is the JSON in that file. */
export async function setProfile(project, dotted, text, file) {
  const [target, key, ...rest] = (dotted || '').split('.');
  if (target === 'settings' && key && !file) return setSetting(project, key, text);
  if (!Object.hasOwn(PROFILE, target)) throw new UserError(`unknown place "${dotted ?? ''}". Use ${Object.keys(PROFILE).join('.…, ')}.…, for example web.url`);
  if (!file && !text) throw new UserError(`usage: vm app set ${dotted} <value>   or   vm app set ${dotted} --in <file.json>`);
  if (!key && !file) throw new UserError(`"${target}" needs a field: ${PROFILE[target].map((k) => `${target}.${k}`).join(', ')}`);
  if (rest.length && key !== 'env') throw new UserError(`"${dotted}" is too deep: set ${target}.${key}`);
  const value = file ? readJson(path.resolve(file)) : key === 'mask' ? text.split(/\s*,\s*/) : key === 'login' ? undefined : text;

  if (!key) {
    if (!isObject(value)) throw new UserError(`${file} must hold an object with ${PROFILE[target].join(', ')}`);
    for (const [k, v] of Object.entries(value)) checkField(target, k, v);
  } else if (!rest.length) checkField(target, key, value);

  await changeProfile(project, (profile) => {
    if (!key) profile[target] = value;
    else if (rest.length) profile[target] = { ...profile[target], env: { ...profile[target]?.env, [rest.join('.')]: String(value) } };
    else profile[target] = { ...profile[target], [key]: value };
  });
  const url = target === 'web' && readObject(project.app).web.url;
  const local = !url || isLocal(new URL(url).hostname);
  return `saved ${dotted} in .videomaster/app.json` + (local ? '' : `\nwarning: ${url} is not a local address. Use local and test systems only`);
}

export async function sayWord(project, word, spoken, language) {
  if (!word || !spoken) throw new UserError('usage: vm app say <word> <how to say it> [--lang km]');
  const lang = settingValue('language', language || settings(project).language);
  await changeProfile(project, (profile) => {
    profile.words = { ...profile.words, [lang]: { ...profile.words?.[lang], [word]: spoken } };
  });
  return `${lang}: "${word}" is spoken as "${spoken}"`;
}

// ---------------------------------------------------------------- the app

/** The HTTP status of the app, or null when nothing answers. */
function probe(url, timeout = 2000) {
  return new Promise((resolve) => {
    const client = url.startsWith('https:') ? https : http;
    const req = client.get(url, { timeout, rejectUnauthorized: false, agent: false }, (res) => {
      resolve(res.statusCode);
      res.destroy();
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

async function isReady(web, timeout) {
  const status = await probe(new URL(web.ready || '', web.url).href, timeout);
  return status !== null && status < (web.ready ? 400 : 500);
}

const runFile = (project) => path.join(project.work, 'run.json');
const logFile = (project) => path.join(project.work, 'app.log');

/** Processes of the group that vm started. Empty when the pid now belongs to something else. */
function appProcesses({ pid, since } = {}) {
  if (!pid) return [];
  const rows = execFileSync('ps', ['-axo', 'pid=,pgid=,lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } })
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line))
    .filter((m) => m && Number(m[2]) === pid);
  const leader = rows.find((m) => Number(m[1]) === pid);
  return leader && since && leader[3] !== since ? [] : rows.map((m) => Number(m[1]));
}

const startedAt = (pid) => execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).trim();

function startProblem(project, web, what) {
  const log = readText(logFile(project)).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/^\s+at .*\n?/gm, '').trim();
  const other = [...log.matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d+)/g)].find((m) => m[1] !== new URL(web.url).port);
  return new UserError(
    [
      `the app did not start: ${what}`,
      ...(other ? [`its log names another address, ${other[0]}: vm app set web.url ${other[0]}`] : []),
      'last lines of .videomaster/app.log:',
      ...(log ? safeLines(log.split('\n').slice(-12), knownSecrets(project)).map((l) => `  ${l.slice(0, 200)}`) : ['  (empty)']),
    ].join('\n'),
  );
}

/**
 * Make sure the web app answers. Starts it when needed; safe to call from several processes.
 * With `version`, an app that vm started from older code is started again, because not every app reloads itself.
 */
export async function ensureApp(project, version) {
  const { web } = readObject(project.app);
  if (!web?.url) throw new UserError(['the app profile has no web.url.', ...suggestProfile(project).slice(0, 4)].join('\n'));
  const isOld = () => {
    const state = readJson(runFile(project), {});
    return Boolean(version && state.version && state.version !== version && appProcesses(state).length);
  };
  if (!isOld() && (await isReady(web))) return { url: web.url, started: false };
  if (!web.start) throw new UserError(`${web.url} does not answer. Start the app, or save how to start it: vm app set web.start <command>`);

  ensureWork(project);
  return withLock(path.join(project.work, 'run.lock'), async () => {
    const old = isOld();
    if (!old && (await isReady(web))) return { url: web.url, started: false };
    let ended = null;
    const key = hash([web.start, web.cwd, web.env, web.url]);
    const earlier = readJson(runFile(project), {});
    if (old || earlier.key !== key) await stopApp(project);
    if (earlier.key !== key || !appProcesses(earlier).length) {
      const cwd = path.resolve(project.root, web.cwd || '.');
      if (!fs.existsSync(cwd)) throw new UserError(`web.cwd "${web.cwd}" does not exist`);
      const started = version || codeVersion(project);
      const log = fs.openSync(logFile(project), 'w', 0o600);
      const child = spawn(web.start, { shell: true, detached: true, cwd, stdio: ['ignore', log, log], env: { ...process.env, BROWSER: 'none', ...web.env } });
      fs.closeSync(log);
      child.on('error', (err) => (ended = err.message));
      child.on('exit', (code, signal) => (ended = signal || code));
      child.unref();
      if (child.pid) writeJson(runFile(project), { pid: child.pid, since: startedAt(child.pid), url: web.url, key, version: started });
    }
    const address = new URL(web.ready || '', web.url).href;
    const deadline = Date.now() + START_LIMIT;
    while (Date.now() < deadline) {
      if (await isReady(web)) return { url: web.url, started: true };
      // exit code 0 can be a command that starts the app in the background, such as docker compose up -d
      if (ended) {
        await stopApp(project);
        throw startProblem(project, web, `"${web.start}" ended with ${ended}`);
      }
      await sleep(120);
    }
    await stopApp(project);
    throw startProblem(project, web, `${address} did not answer within ${START_LIMIT / 1000} s`);
  });
}

/** Stop what ensureApp started, and nothing else. */
export async function stopApp(project) {
  const state = readJson(runFile(project), null);
  if (!state) return { stopped: false };
  const running = () => appProcesses(state).length > 0;
  const was = running();
  if (was) {
    const signal = (name) => {
      try {
        process.kill(-state.pid, name);
      } catch (err) {
        if (err.code !== 'ESRCH') throw err;
      }
    };
    signal('SIGTERM');
    for (let i = 0; i < 50 && running(); i++) await sleep(100);
    if (running()) signal('SIGKILL');
  }
  fs.rmSync(runFile(project), { force: true });
  return { stopped: was, url: state.url };
}

// ---------------------------------------------------------------- tools

const onPath = (name) => (process.env.PATH || '').split(path.delimiter).some((dir) => dir && fs.existsSync(path.join(dir, name)));
const brew = (name) => (process.platform === 'darwin' ? `brew install ${name}` : `install ${name} with your package manager`);
const wanted = () => readJson(path.join(PLUGIN_ROOT, 'package.json')).dependencies;
const missingPackages = () => Object.entries(wanted()).filter(([name, version]) => readJson(packageFile(`${name}/package.json`), {}).version !== version);
const hasChrome = () => {
  const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'ms-playwright');
  return (
    ['/Applications/Google Chrome.app', path.join(os.homedir(), 'Applications/Google Chrome.app')].some((f) => fs.existsSync(f)) ||
    ['google-chrome', 'google-chrome-stable'].some(onPath) ||
    (fs.existsSync(browsers) && fs.readdirSync(browsers).some((d) => d.startsWith('chromium')))
  );
};

/** What a build cannot do without. No process is started, so status stays fast. */
function missingTools() {
  const missing = ['ffmpeg', 'ffprobe'].filter((t) => !onPath(t)).map((t) => `${t} (${brew('ffmpeg')})`);
  const packages = missingPackages();
  if (packages.length) missing.push(`${packages.length} npm packages (vm setup)`);
  if (!hasChrome()) missing.push('Chrome (vm setup)');
  return missing;
}

export async function setup(say = () => {}) {
  const started = Date.now();
  if (missingPackages().length) {
    say(`installing ${Object.keys(wanted()).join(', ')} into ${HOME_DIR}`);
    fs.mkdirSync(HOME_DIR, { recursive: true });
    fs.copyFileSync(path.join(PLUGIN_ROOT, 'package.json'), path.join(HOME_DIR, 'package.json'));
    const { code, err } = await run('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: HOME_DIR, timeout: 300_000 });
    if (code || missingPackages().length) throw new UserError(`npm install failed in ${HOME_DIR}:\n${err.trim().split('\n').slice(-6).join('\n')}`);
  } else say('packages are up to date');
  const chrome = await startChrome();
  if (!chrome.ok) {
    say('Chrome cannot start, downloading Chromium (about 150 MB)');
    const { code, err } = await run(process.execPath, [packageFile('playwright-core/cli.js'), 'install', 'chromium'], { timeout: 600_000 });
    if (code) throw new UserError(`Chromium download failed: ${err.trim().split('\n').at(-1)}. Or install Google Chrome`);
    const again = await startChrome();
    if (!again.ok) throw new UserError(again.fix);
  }
  if (!onPath('ffmpeg') || !onPath('ffprobe')) throw new UserError(`ffmpeg is missing: ${brew('ffmpeg')}, then run vm setup again`);
  return `ready (${((Date.now() - started) / 1000).toFixed(1)} s)`;
}

async function startChrome() {
  const name = 'Chrome starts';
  try {
    const browser = await launchBrowser();
    const version = browser.version();
    await browser.close();
    return { name: `${name} (${version})`, ok: true };
  } catch (err) {
    if (!(err instanceof UserError)) throw err;
    return { name, ok: false, fix: err.message.replace(/\s+/g, ' ').slice(0, 200) };
  }
}

async function checkFfmpeg() {
  if (!onPath('ffmpeg') || !onPath('ffprobe')) return { name: 'ffmpeg', ok: false, fix: brew('ffmpeg') };
  const [encoders, filters] = await Promise.all([run('ffmpeg', ['-hide_banner', '-encoders']), run('ffmpeg', ['-hide_banner', '-filters'])]);
  const lacks = [...['libx264', 'aac'].filter((n) => !encoders.out.includes(` ${n} `)), ...['alimiter', 'ebur128', 'loop', 'silenceremove'].filter((n) => !filters.out.includes(` ${n} `))];
  return { name: 'ffmpeg with libx264, aac and sound filters', ok: !lacks.length, fix: `this ffmpeg lacks ${lacks.join(', ')}: ${brew('ffmpeg')}` };
}

const voiceHost = 'speech.platform.bing.com';
const canConnect = (host) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port: 443, timeout: 4000 });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.on('connect', () => done(true)).on('timeout', () => done(false)).on('error', () => done(false));
  });

async function khmerFont() {
  const found = process.platform === 'darwin' ? fs.existsSync('/System/Library/Fonts/Khmer Sangam MN.ttf') || fs.existsSync('/System/Library/Fonts/Supplemental/Khmer MN.ttc') : (await run('fc-list', [':lang=km', 'family'])).out.trim() !== '';
  return { name: 'Khmer font', ok: found, fix: 'install Noto Sans Khmer (only for Khmer videos)' };
}

/** One line per thing, with how to get it. */
export async function doctor() {
  const packages = missingPackages().map(([name]) => name);
  const core = Promise.all([
    { name: `Node ${process.versions.node}`, ok: Number(process.versions.node.split('.')[0]) >= 22, fix: 'needs Node 22 or newer' },
    checkFfmpeg(),
    { name: `npm packages in ${HOME_DIR}`, ok: !packages.length, fix: `${packages.join(', ')} missing or old: vm setup` },
    packages.includes('playwright-core') ? { name: 'Chrome starts', ok: false, fix: 'checked after vm setup' } : startChrome(),
    canConnect(voiceHost).then((ok) => ({ name: `online voice service (${voiceHost})`, ok, fix: 'cannot be reached: English uses the Mac voice, Khmer gets captions only' })),
    khmerFont(),
    ...(process.platform === 'darwin' ? [{ name: 'Mac voice (say), the English backup', ok: onPath('say'), fix: 'say is missing' }] : []),
  ]);
  const optional = ['android', 'ios', 'mac'].map(async (target) => {
    const limit = new Promise((resolve) => setTimeout(resolve, 20_000, [{ name: target, ok: false, fix: 'the check took longer than 20 s' }]).unref());
    const check = import(`./${target}.mjs`).then((m) => m.doctor());
    const results = await Promise.race([check, limit]).catch((err) => [{ name: target, ok: false, fix: err.message.split('\n')[0] }]);
    return results.map((r) => ({ ...r, optional: true }));
  });
  const [needed, extra] = await Promise.all([core, Promise.all(optional)]);
  const line = ({ name, ok, fix, optional: opt }) => `${ok ? '✓' : opt ? '–' : '✗'} ${name}${ok || !fix ? '' : `: ${fix}`}`;
  return [...needed.map(line), '', 'Optional, only for videos that show these apps:', ...extra.flat().map(line)].join('\n');
}

// ---------------------------------------------------------------- map, videos, status

const stateFile = (project) => path.join(project.work, 'state.json');

/** The commit the map describes. Stamped the first time vm sees this version of the file. */
function mapCommit(project) {
  const written = mtime(project.map);
  const state = readJson(stateFile(project), {});
  if (state.map?.written === written) return state.map.commit;
  // The map may be older than this call: ask the reflog where HEAD was when it was written.
  const commit = git(project.root, 'rev-parse', '-q', '--verify', `HEAD@{${new Date(written).toISOString()}}`) || git(project.root, 'rev-parse', '-q', '--verify', 'HEAD');
  writeJson(stateFile(project), { ...state, map: { written, commit } });
  return commit;
}

function changedSinceMap(project) {
  const written = mtime(project.map);
  const commit = mapCommit(project);
  // Files that were already changed when the map was written are older than the map, so the map knows them.
  const newer = (file) => {
    const full = path.join(project.root, file);
    return !fs.existsSync(full) || mtime(full) > written;
  };
  if (!commit) return { files: listFiles(project.root).filter(newer) };
  const changed = git(project.root, 'diff', '--name-only', '--no-renames', '--relative', commit);
  const added = git(project.root, 'ls-files', '-o', '--exclude-standard');
  const files = `${changed ?? ''}\n${added ?? ''}`.split('\n').filter((f) => f && !IGNORED.test(f) && newer(f));
  return { commit: commit.slice(0, 7), files };
}

/** plan.json with its mistakes as text, so that Claude can fix them. */
function readPlan(project) {
  const problems = [];
  if (!fs.existsSync(project.plan)) return { plan: {}, videos: [], problems };
  const plan = readObject(project.plan);
  if (!Array.isArray(plan.videos)) problems.push('plan.json: "videos" must be a list');
  if (plan.runs !== undefined && (!Array.isArray(plan.runs) || plan.runs.some((r) => typeof r !== 'string'))) problems.push('plan.json: "runs" must be a list of texts');
  for (const [key, value] of Object.entries(plan.set || {})) {
    if (key === 'audience') continue;
    try {
      if (settingValue(key, value) !== value) problems.push(`plan.json: set.${key} must be ${JSON.stringify(settingValue(key, value))}, not ${JSON.stringify(value)}`);
    } catch (err) {
      problems.push(`plan.json: ${err.message}`);
    }
  }
  const seen = new Set();
  const videos = (Array.isArray(plan.videos) ? plan.videos : []).filter((v) => {
    try {
      project.video(v?.id);
    } catch (err) {
      problems.push(`plan.json: ${err.message}`);
      return false;
    }
    if (seen.has(v.id)) problems.push(`plan.json: two videos have the id "${v.id}"`);
    return seen.size !== seen.add(v.id).size;
  });
  return { plan, videos, problems };
}

function videoState(project, video) {
  const files = project.video(video.id);
  const report = readJson(files.report, null);
  const line = (mark, text, next) => ({ ...video, mark, text, next, done: !next });
  if (!fs.existsSync(files.storyboard)) return line('·', 'to do', `write .videomaster/${video.id}/storyboard.json, then vm lint ${video.id}`);
  let board;
  try {
    board = loadStoryboard(project, video.id);
  } catch (err) {
    return line('✗', 'storyboard has an error', err.message);
  }
  if (board.from && isUntranslated(project, video.id)) return line('·', `not translated yet (${board.language})`, `translate the texts in .videomaster/${video.id}/storyboard.json, then vm lint ${video.id}`);
  const build = `vm build ${video.id}`;
  const written = Math.max(mtime(files.storyboard), board.from ? mtime(project.video(board.from).storyboard) : 0);
  if (!report) return line('·', 'storyboard written', `vm lint ${video.id}, then ${build}`);
  if (written > mtime(files.report)) return line('·', 'storyboard changed after the last build', build);
  if (!report.ok) return line('✗', `build failed: ${cut((report.errors || []).map((e) => e.split('\n')[0]), 2, ' | ') || 'no reason in the report'}`, `fix the storyboard, then ${build}`);
  if (!fs.existsSync(files.mp4)) return line('·', 'the mp4 is gone', build);
  const stale = staleFiles(project, video.id, board);
  const warnings = report.warnings?.length ? `, ${report.warnings.length} warnings` : '';
  const changed = stale.length ? `, STALE: ${cut(stale.map((s) => `${s.file} (scene ${s.scenes.join(', ')})`), 4)}` : '';
  return { ...line(stale.length ? '!' : '✓', `built ${clock(report.seconds || 0)}${warnings}${changed}`), stale: stale.length > 0 };
}

function noticeOnce(project) {
  const file = path.join(HOME_DIR, 'noticed.json');
  const seen = readJson(file, []);
  if (seen.includes(project.root)) return false;
  writeJson(file, [...seen, project.root]);
  return true;
}

/** Everything Claude needs to start or continue, in one answer. */
export async function status(project) {
  const set = settings(project);
  const profile = readObject(project.app);
  const lines = [`project: ${project.root}`];

  const missing = missingTools();
  lines.push(`tools: ${missing.length ? `MISSING ${missing.join(' · ')}` : 'ready'}`);

  const voiceKey = set.language === 'km' ? 'voiceKm' : 'voiceEn';
  const shown = ['language', voiceKey, 'maxMinutes', 'approvePlan', ...['voiceRate', 'captions', 'theme', 'sound', 'soundVolume', 'avatar'].filter((k) => set[k] !== DEFAULTS[k])];
  lines.push(`settings: ${shown.map((k) => `${k} ${set[k]}`).join(' · ')}`);

  const { web, words } = profile;
  if (web?.url) {
    const up = await isReady(web, 700);
    const own = up && appProcesses(readJson(runFile(project), {})).length > 0;
    const start = web.start && (findSecrets(web.start, knownSecrets(project)).length ? '(hidden: looks like a secret)' : web.start);
    const parts = [web.url.replace(/\/\/[^/]*@/, '//'), start ? `start: ${start}` : 'no web.start', web.login ? `login: ${web.login.length} steps` : 'no login', ...(web.mask?.length ? [`${web.mask.length} masked`] : [])];
    lines.push(`app web: ${parts.join(' · ')} · ${up ? `running${own ? ' (started by vm)' : ''}` : 'not running (vm up)'}`);
  }
  for (const target of ['android', 'ios', 'mac']) {
    if (profile[target]) lines.push(`app ${target}: ${Object.entries(profile[target]).map(([k, v]) => `${k} ${Array.isArray(v) ? v.join(', ') : v}`).join(' · ')}`);
  }
  if (!web?.url && !['android', 'ios', 'mac'].some((t) => profile[t])) lines.push('app profile: none (needed only for videos that show the running app)', ...suggestProfile(project).map((l) => `  ${l}`));
  const wordCount = Object.values(words || {}).reduce((n, list) => n + Object.keys(list).length, 0);
  if (wordCount) lines.push(`words to pronounce: ${wordCount}`);

  const hasMap = fs.existsSync(project.map);
  if (hasMap) {
    const { commit, files } = changedSinceMap(project);
    lines.push(`map: .videomaster/map.md, ${age(mtime(project.map))} old${commit ? `, at ${commit}` : ''}, ${files.length ? `${files.length} files changed since: ${cut(files, 12)}` : 'nothing changed since'}`);
  } else lines.push('map: none');

  const { plan, videos, problems } = readPlan(project);
  const planned = new Set(videos.map((v) => v.id));
  const others = fs.existsSync(project.work) ? fs.readdirSync(project.work).filter((id) => !planned.has(id) && fs.existsSync(path.join(project.work, id, 'storyboard.json'))) : [];
  const states = [...videos, ...others.map((id) => ({ id }))].map((v) => videoState(project, v));
  lines.push(...problems);
  if (states.length) {
    lines.push(`videos: ${states.filter((s) => s.done).length} of ${states.length} built${plan.runs?.length ? ` · approved runs: ${cut(plan.runs, 6)}` : ''}`);
    const open = states.filter((s) => !s.done || s.stale);
    const list = states.length <= 15 ? states : [...open, ...states.filter((s) => s.done && !s.stale)].slice(0, 15);
    lines.push(...list.map((s) => `  ${s.mark} ${s.id}${s.title ? ` "${s.title}"` : ''}: ${s.text}`));
    if (states.length > list.length) lines.push(`  +${states.length - list.length} more`);
  } else if (!problems.length) lines.push('videos: none yet');

  const unfinished = states.find((s) => !s.done);
  const stale = states.filter((s) => s.stale);
  const next = missing.length
    ? missing.some((m) => m.includes('vm setup')) ? 'vm setup' : 'install the missing tools'
    : problems.length
      ? 'fix plan.json'
      : unfinished
        ? `${unfinished.id}: ${unfinished.next}`
        : stale.length
          ? `vm lint ${stale[0].id} names the scenes to check, then vm build ${stale[0].id}`
          : states.length
            ? 'all videos are built'
            : hasMap
              ? 'write .videomaster/plan.json'
              : 'vm facts, then write .videomaster/map.md';
  lines.push(`next: ${next}`);
  if (set[voiceKey] !== 'say' && noticeOnce(project)) lines.push('tell the user once: the voice is an online Microsoft service (Edge voices). It receives the narration text, nothing else.');
  return lines.join('\n');
}

// ---------------------------------------------------------------- second language

const textsOf = (scene) => ({
  title: scene.title,
  ...(scene.sub && { sub: scene.sub }),
  ...(scene.points && { points: scene.points }),
  say: scene.beats.map((b) => b.say),
});

function isUntranslated(project, id) {
  const { from, scenes } = readJson(project.video(id).storyboard);
  const says = (list) => JSON.stringify(list.map((s) => s.say));
  return says(scenes) === says(loadStoryboard(project, from).scenes.map(textsOf));
}

/** Write a translation skeleton that holds only the texts. Pictures and actions come from the original. */
export function translate(project, id, language) {
  if (!id || !language) throw new UserError('usage: vm lang <video> <en|km>');
  const lang = settingValue('language', language);
  if (!fs.existsSync(project.video(id).storyboard)) throw new UserError(`there is no video "${id}": .videomaster/${id}/storyboard.json is missing`);
  const from = readJson(project.video(id).storyboard).from || id;
  const board = loadStoryboard(project, from);
  if (board.language === lang) throw new UserError(`"${from}" is already in ${lang}: vm build ${from}`);
  const copy = `${from}-${lang}`;
  const { storyboard } = project.video(copy);
  const rel = path.relative(project.root, storyboard);
  if (fs.existsSync(storyboard)) throw new UserError(`${rel} exists already: edit it, or delete it to start again`);
  writeJson(storyboard, { from, language: lang, title: board.title, scenes: board.scenes.map(textsOf) });
  const says = board.scenes.reduce((n, s) => n + s.beats.length, 0);
  return `${rel}\nTranslate title, sub, points and say in this file (${board.scenes.length} scenes, ${says} say lines). Keep the number of scenes and say lines. Shots and code come from "${from}".\nThen: vm lint ${copy}, vm build ${copy}`;
}

// ---------------------------------------------------------------- facts

const TEST_FILE = /(^|\/)src\/it\/|(^|\/)(tests?|__tests__|__mocks__|specs?|e2e|cypress|fixtures|androidTest)\/|[._-](test|spec)s?\.\w+$|(^|\/)test_[^/]*\.py$|(Tests?|IT)\.(java|kt|cs|swift)$/;
const CODE_FILE = /\.([cm]?[jt]sx?|vue|svelte|php|py|rb|java|kt|go)$/;

/** One line per folder with its files. Opens the shallow and large folders first, until the lines run out. */
function treeLines(files, limit = 45) {
  const folder = (name, depth, test = false) => ({ name, depth, test, dirs: new Map(), files: [], count: 0, open: false });
  const root = folder('', 0);
  for (const file of files) {
    const parts = file.split('/');
    const name = parts.pop();
    let at = root;
    at.count++;
    for (const part of parts) {
      if (!at.dirs.has(part)) at.dirs.set(part, folder(part, at.depth + 1, at.test || TEST_FILE.test(`${part}/`)));
      at = at.dirs.get(part);
      at.count++;
    }
    at.files.push(name);
  }
  const waiting = [root];
  let used = 1;
  while (waiting.length) {
    waiting.sort((a, b) => a.test - b.test || a.depth - b.depth || b.count - a.count);
    const at = waiting.shift();
    if (used + Math.min(at.dirs.size, 25) > limit || at.depth > 6) continue;
    at.open = true;
    used += Math.min(at.dirs.size, 25);
    waiting.push(...at.dirs.values());
  }
  const lines = [];
  const names = (at, max) => (at.files.length ? `  ${cut(at.files, max)}` : '');
  const show = (start, indent) => {
    let at = start;
    let name = at.name;
    while (at.open && at.dirs.size === 1 && !at.files.length) {
      at = [...at.dirs.values()][0];
      name += `/${at.name}`;
    }
    lines.push(`${indent}${name}/${at.open || !at.dirs.size ? names(at, 8) : `  (${at.count} files)`}`);
    if (at.open) inside(at, `${indent}  `);
  };
  const inside = (at, indent) => {
    const dirs = [...at.dirs.values()];
    dirs.slice(0, 25).forEach((d) => show(d, indent));
    if (dirs.length > 25) lines.push(`${indent}+${dirs.length - 25} more folders`);
  };
  if (root.files.length) lines.push(names(root, 20));
  inside(root, '  ');
  return lines;
}

const FRAMEWORKS = {
  next: 'Next.js', nuxt: 'Nuxt', react: 'React', 'react-router': 'React Router', 'react-router-dom': 'React Router', vue: 'Vue', 'vue-router': 'Vue Router',
  svelte: 'Svelte', '@angular/core': 'Angular', astro: 'Astro', vite: 'Vite', express: 'Express', fastify: 'Fastify', koa: 'Koa', hono: 'Hono', '@nestjs/core': 'NestJS',
  electron: 'Electron', '@tauri-apps/api': 'Tauri', 'react-native': 'React Native', expo: 'Expo', typescript: 'TypeScript', tailwindcss: 'Tailwind', prisma: 'Prisma',
  '@prisma/client': 'Prisma', mongoose: 'MongoDB', typeorm: 'TypeORM', sequelize: 'Sequelize', 'drizzle-orm': 'Drizzle', pg: 'PostgreSQL', mysql2: 'MySQL',
  'better-sqlite3': 'SQLite', redis: 'Redis', ioredis: 'Redis', graphql: 'GraphQL', '@trpc/server': 'tRPC', 'socket.io': 'Socket.IO', zustand: 'Zustand',
  '@reduxjs/toolkit': 'Redux', jest: 'Jest', vitest: 'Vitest', '@playwright/test': 'Playwright', cypress: 'Cypress',
};
// [manifest, language or tool, { text in the manifest: name }]
const MANIFESTS = [
  [/(^|\/)composer\.json$/, 'PHP', { 'laravel/framework': 'Laravel', 'symfony/framework-bundle': 'Symfony', 'livewire/livewire': 'Livewire' }],
  [/(^|\/)(requirements[^/]*\.txt|pyproject\.toml|Pipfile)$/, 'Python', { django: 'Django', flask: 'Flask', fastapi: 'FastAPI', sqlalchemy: 'SQLAlchemy', celery: 'Celery', pytest: 'pytest' }],
  [/(^|\/)Gemfile$/, 'Ruby', { rails: 'Rails', sinatra: 'Sinatra', sidekiq: 'Sidekiq', rspec: 'RSpec' }],
  [/(^|\/)(pom\.xml|build\.gradle(\.kts)?)$/, 'JVM', { 'org.springframework.boot': 'Spring Boot', 'com.android.application': 'Android app', 'android.application': 'Android app', 'androidx.compose': 'Jetpack Compose', 'data-jpa': 'JPA', flyway: 'Flyway', liquibase: 'Liquibase', postgresql: 'PostgreSQL', mysql: 'MySQL', h2: 'H2', junit: 'JUnit' }],
  [/(^|\/)go\.mod$/, 'Go', { 'gin-gonic/gin': 'Gin', 'labstack/echo': 'Echo', 'go-chi/chi': 'chi', 'gorm.io': 'GORM' }],
  [/(^|\/)Cargo\.toml$/, 'Rust', { axum: 'Axum', 'actix-web': 'Actix', tauri: 'Tauri' }],
  [/(^|\/)pubspec\.yaml$/, 'Dart', { flutter: 'Flutter' }],
  [/\.csproj$/, '.NET', { 'Microsoft.NET.Sdk.Web': 'ASP.NET' }],
  [/(^|\/)Package\.swift$/, 'Swift', {}],
  [/\.xcodeproj\/project\.pbxproj$/, 'Xcode project', {}],
  [/(^|\/)(docker-)?compose\.ya?ml$/, 'Docker Compose', { postgres: 'PostgreSQL', mysql: 'MySQL', redis: 'Redis', mongo: 'MongoDB' }],
];

const shallow = (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b);

/** The package.json files and the names of everything the project is built with. */
function readStack(root, files) {
  const packages = files
    .filter((f) => /(^|\/)package\.json$/.test(f) && f.split('/').length <= 4 && !TEST_FILE.test(f))
    .sort(shallow)
    .slice(0, 30)
    .flatMap((file) => {
      try {
        const json = JSON.parse(readText(path.join(root, file)));
        return [{ dir: path.posix.dirname(file), json, deps: { ...json.dependencies, ...json.devDependencies } }];
      } catch {
        return [];
      }
    });
  const names = new Set();
  if (packages.length) names.add('Node');
  for (const { deps } of packages) {
    for (const [dep, name] of Object.entries(FRAMEWORKS)) {
      if (deps[dep]) names.add(['next', 'react', 'vue', 'express', 'react-native', 'expo', '@angular/core'].includes(dep) ? `${name} ${/0\.\d+|\d+/.exec(deps[dep])?.[0] ?? ''}`.trim() : name);
    }
  }
  for (const [pattern, language, libraries] of MANIFESTS) {
    const found = files.filter((f) => pattern.test(f)).sort(shallow).slice(0, 6);
    if (!found.length) continue;
    names.add(language);
    const text = found.map((f) => readText(path.join(root, f))).join('\n').toLowerCase();
    for (const [needle, name] of Object.entries(libraries)) if (text.includes(needle.toLowerCase())) names.add(name);
  }
  return { packages, names: [...names] };
}

const VERB = 'get|post|put|patch|delete|options|head|all|any';
const join = (...parts) => `/${parts.join('/')}`.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
const first = (text, re) => re.exec(text)?.[1] ?? '';

/**
 * Simple patterns, one per way to write a route. `file` limits the path, `needs` the content.
 * `find` gets a regex match and the file's text and returns [method, path] or null.
 */
const ROUTES = [
  // Express, Fastify, Koa, Hono
  { file: /\.[cm]?[jt]s$/, re: new RegExp(`\\b(app|server|fastify|router|route|routes|\\w+Router|\\w+Routes)\\.(${VERB}|use|route)\\(\\s*(['"\`])(\\/[^'"\`]*|\\*)\\3`, 'g'),
    find: (m) => [{ use: 'MOUNT', route: 'ROUTE' }[m[2]] ?? m[2], m[4]] },
  // plain node http
  { file: /\.[cm]?[jt]s$/, needs: /createServer|IncomingMessage|req\.method|request\.method/, re: /(?:\b(?:pathname|path|url|req\.url|request\.url)\s*===?\s*|case\s+)(['"])(\/[^'"]*)\1/g, find: (m, text) => (/location/.test(lineAt(text, m.index)) ? null : [methodNear(text, m.index), m[2]]) },
  { file: /\.[cm]?[jt]s$/, needs: /createServer|IncomingMessage|req\.method|request\.method/, re: /(?:\.match\(|=\s*|\()\/\^(\\\/(?:\\.|\[[^\]]*\]|[^/\n])+)\//g,
    find: (m, text) => [methodNear(text, m.index), m[1].replace(/\$$/, '').replace(/\\\//g, '/').replace(/\((?:\?[:<][^)]*|[^()]*)\)/g, ':id').replace(/\\(.)/g, '$1')] },
  // React Router, Vue Router, Angular
  { file: /\.([jt]sx?|vue)$/, re: /<Route\b[^>]*?\bpath=\{?(['"`])([^'"`]*)\1/g, find: (m) => ['PAGE', join(m[2])] },
  { file: /\.([jt]sx?|vue)$/, needs: /createBrowserRouter|createRouter|createHashRouter|useRoutes|RouteObject|RouteRecordRaw|VueRouter|RouterModule|from '@angular\/router'/, re: /\bpath:\s*(['"`])([^'"`]*)\1/g, find: (m) => (/\.\w+$/.test(m[2]) ? null : ['PAGE', join(m[2])]) },
  // React Navigation
  { file: /\.[jt]sx?$/, re: /<\w+\.Screen\b[^>]*?\bname=\{?(['"`])([^'"`]+)\1/g, find: (m) => ['SCREEN', m[2]] },
  // NestJS
  { file: /\.[jt]s$/, needs: /@Controller\(/, re: /@(Get|Post|Put|Patch|Delete|All)\(\s*(?:(['"`])([^'"`]*)\2)?/g, find: (m, text) => [m[1], join(lastBefore(text, m.index, /@Controller\(\s*(?:\{[^}]*?path:\s*)?['"`]([^'"`]*)/g), m[3] ?? '')] },
  // Laravel
  { file: /(^|\/)routes\/[^/]+\.php$/, re: new RegExp(`(?:Route::|->)(${VERB}|match|view|redirect|resource|apiResource|livewire|prefix)\\(\\s*(?:\\[[^\\]]*\\]\\s*,\\s*)?(['"])([^'"]*)\\2`, 'gi'), find: (m, text, file) => [m[1], join(/routes\/api\.php$/.test(file) ? 'api' : '', m[3])] },
  // Django
  { file: /(^|\/)urls\.py$/, re: /\b(?:re_)?path\(\s*r?(['"])([^'"]*)\1\s*,\s*([\w.]+(?:\(\s*['"][\w.]+['"])?)/g, find: (m) => [/^include/.test(m[3]) ? 'MOUNT' : 'VIEW', `${join(m[2])} → ${m[3].replace(/^include\(\s*/, '').replace(/['"]/g, '').replace(/\.as_view$/, '')}`] },
  { file: /\.py$/, needs: /rest_framework/, re: /\w*router\.register\(\s*r?(['"])([^'"]*)\1/g, find: (m) => ['RESOURCE', join(m[2])] },
  // Flask and FastAPI
  { file: /\.py$/, re: /^[ \t]*@(\w+)\.(route|get|post|put|patch|delete|websocket)\(\s*(['"])([^'"]*)\3([^\n]*)/gm,
    find: (m, text) => [m[2] === 'route' ? (first(m[5], /methods\s*=\s*[[(]([^\])]*)/).replace(/['"\s]/g, '') || 'GET') : m[2], join(first(text, new RegExp(`\\b${m[1]}\\s*=\\s*\\w+\\([^)]*?prefix\\s*=\\s*['"]([^'"]*)`)), m[4])] },
  // Rails
  { file: /(^|\/)config\/routes(\/[^/]+)?\.rb$/, re: /^[ \t]*(get|post|put|patch|delete|resources?|root|namespace|scope|mount)\b[ (]+(?:to:\s*)?[:'"]([^'",\s)]+)/gm, find: (m) => [m[1], m[1] === 'root' ? `/ → ${m[2]}` : join(m[2])] },
  // Spring
  { file: /\.(java|kt)$/, needs: /@(Rest)?Controller\b/, re: /@(Get|Post|Put|Patch|Delete|Request)Mapping\b(?:\(([^)]*)\))?/g,
    find: (m, text) => {
      const rest = text.slice(m.index + m[0].length);
      if (BEFORE_CLASS.test(rest)) return null;
      const onClass = [...text.matchAll(/@RequestMapping\(([^)]*)\)/g)].find((c) => BEFORE_CLASS.test(text.slice(c.index + c[0].length)));
      const prefix = first(onClass?.[1] ?? '', /"([^"]*)"/);
      return [m[1] === 'Request' ? first(m[2] ?? '', /RequestMethod\.(\w+)/) || 'ANY' : m[1], join(prefix, first(m[2] ?? '', /"([^"]*)"/))];
    } },
  // Go
  { file: /\.go$/, re: /\.(?:(GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete)|Handle(?:Func)?)\(\s*"(?:(GET|POST|PUT|PATCH|DELETE) )?(\/[^"]*)"/g, find: (m) => [m[1] ?? m[2] ?? 'ANY', m[3]] },
];

// What may stand between a class annotation and the word "class": annotations, comments, modifiers.
const BEFORE_CLASS = /^(?:\s|@(?!RequestMapping)\w+(?:\([^)]*\))?|\/\/.*|\/\*[^]*?\*\/|public|final|open|abstract)*\bclass\b/;
const lineAt = (text, index) => text.slice(text.lastIndexOf('\n', index - 1) + 1, (text.indexOf('\n', index) + 1 || text.length + 1) - 1);
function methodNear(text, index) {
  const start = text.lastIndexOf('\n', index - 1) + 1;
  const twoLines = text.slice(start).split('\n', 2);
  const method = /method\s*===?\s*['"](\w+)['"]/;
  return first(twoLines[0], method) || (/===?\s*['"]\/|case/.test(twoLines[0]) ? '' : first(twoLines[1] ?? '', method)) || 'ANY';
}
const lastBefore = (text, index, re) => [...text.slice(0, index).matchAll(re)].at(-1)?.[1] ?? '';

/** Routes that come from file names: Next.js and Expo Router. */
function fileRoute(file, text, packages) {
  const owner = packages.filter((p) => p.dir === '.' || file.startsWith(`${p.dir}/`)).at(-1);
  if (!owner) return [];
  const rel = owner.dir === '.' ? file : file.slice(owner.dir.length + 1);
  const url = (p) => join(p.split('/').filter((part) => !/^\(.*\)$|^@/.test(part) && part !== 'index').join('/'));
  if (owner.deps.next) {
    const app = /^(?:src\/)?app\/(?:(.*)\/)?(page|route)\.[jt]sx?$/.exec(rel);
    if (app?.[2] === 'page') return [['PAGE', url(app[1] ?? ''), 1]];
    if (app) return [...text.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => [m[1], url(app[1] ?? ''), lineOf(text, m.index)]);
    const pages = /^(?:src\/)?pages\/(.*)\.[jt]sx?$/.exec(rel);
    if (pages && !/(^|\/)_/.test(pages[1])) return [[pages[1].startsWith('api/') ? 'ANY' : 'PAGE', url(pages[1]), 1]];
  }
  if (owner.deps['expo-router']) {
    const screen = /^(?:src\/)?app\/(.*)\.[jt]sx?$/.exec(rel);
    if (screen && !/(^|\/)[_+]/.test(screen[1])) return [['SCREEN', url(screen[1]), 1]];
  }
  return [];
}
const lineOf = (text, index) => text.slice(0, index).split('\n').length;

/** One pass over the code: routes, ports, entities and entry points. */
function scanCode(root, files, packages) {
  const routes = new Map();
  const ports = [];
  const entities = [];
  const mains = [];
  const code = files.filter((f) => CODE_FILE.test(f) && !TEST_FILE.test(f) && !/\.(min|bundle)\.js$|\.d\.ts$/.test(f)).sort(shallow).slice(0, 6000);
  for (const file of code) {
    const full = path.join(root, file);
    const size = fs.statSync(full, { throwIfNoEntry: false })?.size ?? 0;
    if (!size || size > 400_000) continue;
    const text = readText(full);
    const found = fileRoute(file, text, packages);
    for (const rule of ROUTES) {
      if (!rule.file.test(file) || (rule.needs && !rule.needs.test(text))) continue;
      for (const m of text.matchAll(rule.re)) {
        if (/^\s*(\/\/|\*|#)/.test(lineAt(text, m.index))) continue;
        const route = rule.find(m, text, file);
        if (route) found.push([route[0].toUpperCase(), route[1] || '/', lineOf(text, m.index + m[0].search(/\S/))]);
      }
    }
    if (found.length) routes.set(file, [...new Map(found.map((r) => [r.join(' '), r])).values()].sort((a, b) => a[2] - b[2]));
    const port = /\bPORT\b[^\n\d]{0,40}?\b(\d{4,5})\b|\.listen\(\s*(\d{4,5})\b/.exec(text);
    if (port) ports.push({ file, port: port[1] ?? port[2] });
    if (/^\s*@(Entity|Table|Document)\b/m.test(text)) entities.push(file);
    if (/@SpringBootApplication|^func main\(\)|^if __name__ == ['"]__main__['"]/m.test(text)) mains.push(file);
  }
  return { routes, ports, entities, mains, skipped: files.filter((f) => CODE_FILE.test(f)).length > 6000 };
}

const ENTRY = /^(?:[^/]+\/){0,3}(?:(?:src\/)?(?:main|index|app|server|cli)\.(?:[cm]?[jt]sx?|py|go|rs|dart)|(?:public\/|src\/)?index\.(?:html|php)|manage\.py|artisan|App\.(?:[jt]sx?|vue)|lib\/main\.dart)$|MainActivity\.(?:kt|java)$|App\.swift$|AppDelegate\.(?:swift|mm?)$/;

/** How the app is probably started, from its manifests. */
function likelyApp(root, all, packages, ports) {
  const files = all.filter((f) => !TEST_FILE.test(f));
  const has = (f) => files.includes(f);
  const at = (dir, f) => (dir === '.' ? f : `${dir}/${f}`);
  const text = (f) => readText(path.join(root, f));
  const web = (start, cwd, port, from) => ({ start, cwd, url: `http://localhost:${port}`, from });
  const found = {};

  for (const { dir, json, deps } of packages) {
    if (deps.electron && !found.mac) found.mac = { electron: at(dir, json.main || 'index.js') };
    const name = ['dev', 'start', 'serve', 'start:dev', 'develop'].find((s) => json.scripts?.[s] && !/react-native|expo |electron/.test(json.scripts[s]));
    if (!name || found.web) continue;
    const script = json.scripts[name];
    const lock = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'].find((l) => has(at(dir, l)) || has(l));
    const tool = lock ? lock.split(/[-.]/)[0] : 'npm';
    const config = ['js', 'ts', 'mjs'].map((e) => at(dir, `vite.config.${e}`)).find(has);
    const defaults = { next: 3000, nuxt: 3000, 'react-scripts': 3000, astro: 4321, '@angular/core': 4200, '@vue/cli-service': 8080, vite: 5173 };
    const tooling = Object.keys(defaults).find((d) => deps[d]);
    const known =
      first(script, /(?:--port[= ]|-p |PORT=)(\d{4,5})/) ||
      (config && first(text(config), /\bport:\s*(\d{4,5})/)) ||
      (!tooling && ports.find((p) => dir === '.' || p.file.startsWith(`${dir}/`))?.port) ||
      defaults[tooling];
    found.web = web(tool === 'npm' && name !== 'start' ? `npm run ${name}` : `${tool} ${tool === 'bun' ? 'run ' : ''}${name}`, dir, known || 3000, `${at(dir, 'package.json')} "${name}": ${script}${known ? '' : '; the port is a guess'}`);
  }
  const nearest = (re) => files.filter((f) => re.test(f)).sort(shallow)[0];
  const choices = [
    [/(^|\/)artisan$/, () => ['php artisan serve', 8000]],
    [/(^|\/)manage\.py$/, () => ['python3 manage.py runserver', 8000]],
    [/(^|\/)bin\/rails$/, () => ['bin/rails server', 3000], '..'],
    [/Application\.(java|kt)$/, (source) => {
      if (!/@SpringBootApplication/.test(text(source))) return null;
      const home = source.replace(/\/?src\/main\/.*/, '') || '.';
      const file = ['pom.xml', 'build.gradle', 'build.gradle.kts'].map((f) => at(home, f)).find(has);
      if (!file) return null;
      const dir = path.posix.dirname(file);
      const properties = files.filter((f) => /resources\/application\.(properties|ya?ml)$/.test(f)).map(text).join('\n');
      const port = first(properties, /server\.port\s*[=:]\s*(?:\$\{\w+:)?(\d{4,5})/) || first(properties, /server:\s*\n(?:[ \t]+.*\n)*?[ \t]+port:\s*(?:\$\{\w+:)?(\d{4,5})/) || 8080;
      const maven = file.endsWith('pom.xml');
      const wrapper = at(dir, maven ? 'mvnw' : 'gradlew');
      return [`${has(wrapper) ? `./${path.posix.basename(wrapper)}` : maven ? 'mvn' : 'gradle'} ${maven ? 'spring-boot:run' : 'bootRun'}`, port, dir];
    }],
    [/(^|\/)(main|app)\.py$/, (file) => {
      const module = path.posix.basename(file, '.py');
      const app = first(text(file), /^(\w+)\s*=\s*(?:FastAPI|Flask)\(/m);
      return !app ? null : /FastAPI\(/.test(text(file)) ? [`uvicorn ${module}:${app}`, 8000] : [`flask --app ${module} run`, 5000];
    }],
  ];
  for (const [pattern, guess, up] of choices) {
    const file = nearest(pattern);
    if (!file || (found.web && !/artisan|manage|rails/.test(file))) continue;
    const dir = path.posix.join(path.posix.dirname(file), up ?? '.');
    const result = guess(file, dir);
    if (result) found.web = web(result[0], result[2] ?? dir, result[1], file);
  }

  const gradle = files.filter((f) => /build\.gradle(\.kts)?$/.test(f)).find((f) => /applicationId/.test(text(f)));
  if (gradle) {
    const dir = path.posix.join(path.posix.dirname(gradle), '..');
    found.android = { app: first(text(gradle), /applicationId\s*=?\s*["']([\w.]+)/), install: `${dir === '.' ? '' : `cd ${dir} && `}./gradlew installDebug` };
  }
  const xcode = nearest(/\.xcodeproj\/project\.pbxproj$/);
  const bundle = xcode && [...text(xcode).matchAll(/PRODUCT_BUNDLE_IDENTIFIER = "?([\w.-]+)"?;/g)].map((m) => m[1]).find((id) => !/tests?$/i.test(id));
  if (bundle) found[/SDKROOT = macosx/.test(text(xcode)) ? 'mac' : 'ios'] = { app: bundle };
  return found;
}

function profileCommands(found, health) {
  const { web, ...others } = found;
  return [
    ...(web
      ? [
          `likely web app (${web.from}):`,
          `  vm app set web.start ${web.start}`,
          ...(web.cwd && web.cwd !== '.' ? [`  vm app set web.cwd ${web.cwd}`] : []),
          `  vm app set web.url ${web.url}`,
          ...(health ? [`  vm app set web.ready ${health}`] : []),
        ]
      : []),
    ...Object.entries(others).map(([target, fields]) => `likely ${target} app: ${Object.entries(fields).filter(([, v]) => v).map(([k, v]) => `vm app set ${target}.${k} ${v}`).join(' · ')}`),
  ];
}

function suggestProfile(project) {
  const files = listFiles(project.root);
  const { packages } = readStack(project.root, files);
  const servers = files.filter((f) => /(^|\/)(server|app|index|main|config)\.[cm]?[jt]s$/.test(f) && !TEST_FILE.test(f)).sort(shallow).slice(0, 20);
  const { ports, routes } = scanCode(project.root, servers, packages);
  const found = likelyApp(project.root, files, packages, ports);
  return profileCommands(found, healthOf(routes, found.web?.cwd));
}

const healthOf = (routes, dir = '.') => [...routes].flatMap(([file, list]) => (dir === '.' || file.startsWith(`${dir}/`) ? list : [])).find(([method, url]) => ['GET', 'ANY'].includes(method) && /\/(health\w*|ping|status|up)$/.test(url))?.[1];

/** The whole project in one compact answer, for any stack. */
export function facts(project) {
  const { root } = project;
  const files = listFiles(root);
  if (!files.length) throw new UserError(`${root} has no files`);
  const { packages, names } = readStack(root, files);
  const { routes, ports, entities, mains, skipped } = scanCode(root, files, packages);
  const lines = [];
  const section = (title, items) => items.length && lines.push(`## ${title}`, ...items);

  const main = packages[0]?.dir === '.' ? packages[0].json : {};
  lines.push(`# ${main.name || path.basename(root)}${main.description ? `: ${main.description}` : ''}`);
  const kinds = {};
  for (const f of files) if (/\.(\w{1,6})$/.test(f)) kinds[path.extname(f).slice(1)] = (kinds[path.extname(f).slice(1)] ?? 0) + 1;
  lines.push(`stack: ${names.join(', ') || 'unknown'}`);
  lines.push(`files: ${files.length} (${cut(Object.entries(kinds).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`), 8)})`);
  const readme = files.filter((f) => /(^|\/)readme(\.\w+)?$/i.test(f)).sort(shallow)[0];
  if (readme) {
    const words = readText(path.join(root, readme)).split('\n').filter((l) => /^\s*[A-Za-zÀ-￿*_]/.test(l) && !/^\s*<|\]\(https?:\/\/img/.test(l)).join(' ');
    lines.push(`${readme}: ${words.slice(0, 300)}${words.length > 300 ? '…' : ''}`);
  }

  section('Files', treeLines(files));

  const scripts = packages
    .filter((p) => Object.keys(p.json.scripts ?? {}).length)
    .slice(0, 8)
    .map(({ dir, json }) => `  ${dir === '.' ? '' : `${dir}: `}${cut(Object.entries(json.scripts).map(([k, v]) => `${k} = ${v.length > 70 ? `${v.slice(0, 70)}…` : v}`), dir === '.' ? 14 : 6, ' · ')}`);
  const make = files.includes('Makefile') ? [...readText(path.join(root, 'Makefile')).matchAll(/^([a-z][\w-]*):(?!=)/gim)].map((m) => m[1]) : [];
  section('Scripts', [...scripts, ...(make.length ? [`  make: ${cut(make, 20)}`] : [])]);

  const declared = packages.flatMap(({ dir, json }) => [json.main, ...(typeof json.bin === 'string' ? [json.bin] : Object.values(json.bin ?? {}))].filter((f) => typeof f === 'string').map((f) => path.posix.join(dir, f)));
  const entries = [...new Set([...declared.filter((f) => files.includes(f)), ...mains, ...files.filter((f) => ENTRY.test(f) && !TEST_FILE.test(f)).sort(shallow)])];
  if (entries.length) section('Entry points', [`  ${cut(entries, 12)}`]);

  const all = [...routes].map(([file, list]) => `  ${file}: ${cut(list.map(([method, url, line]) => `${method} ${url} (${line})`), 12, ' · ')}`);
  const total = [...routes.values()].reduce((n, list) => n + list.length, 0);
  if (total) section(`Routes and screens: ${total} (line number)`, [...all.slice(0, 35), ...(all.length > 35 ? [`  +${all.length - 35} more files with routes`] : [])]);

  const data = [...new Set([...files.filter((f) => /(^|\/)(models?|entit(y|ies)|schemas?)\/[^/]+\.\w+$|schema\.(prisma|rb|sql|graphql)$|(^|\/)models\.py$/i.test(f) && !TEST_FILE.test(f)), ...entities])];
  const migrations = files.filter((f) => /(^|\/)migrations?\//.test(f)).length;
  if (data.length || migrations) section('Data', [`  ${[cut(data, 12), migrations && `${migrations} migrations`].filter(Boolean).join(' · ')}`]);

  const tests = files.filter((f) => TEST_FILE.test(f));
  if (tests.length) section('Tests', [`  ${tests.length} files: ${cut([...new Set(tests.map((f) => path.posix.dirname(f)))], 8)}`]);

  const changes = new Map();
  for (const file of (git(root, 'log', '-n', '500', '--no-merges', '--no-renames', '--name-only', '--relative', '--format=') ?? '').split('\n')) {
    if (file) changes.set(file, (changes.get(file) ?? 0) + 1);
  }
  const known = new Set(files);
  const top = [...changes].filter(([f, n]) => n > 1 && known.has(f) && !/lock|package\.json$|\.(md|png|jpe?g|svg)$|^\./i.test(f)).sort((a, b) => b[1] - a[1]).slice(0, 10);
  if (top.length) section('Most changed (commits, of the last 500)', [`  ${top.map(([f, n]) => `${f} ${n}`).join(' · ')}`]);

  const found = likelyApp(root, files, packages, ports);
  section('App profile', profileCommands(found, healthOf(routes, found.web?.cwd)).map((l) => `  ${l}`));
  if (skipped) lines.push('note: only the first 6000 code files were searched for routes');
  return lines.join('\n');
}
