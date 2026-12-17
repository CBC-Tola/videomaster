import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { UserError, codeVersion, ensureWork, git, hash, readJson, readObject, run, sleep, used, writeJson } from './lib.mjs';
import { assertApproved, findSecrets, knownSecrets, remoteRun, safeLines, walkShot } from './lint.mjs';

const OUTPUT_LINES = 1000;
const COMMAND_MS = 120_000;
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const HISTORY_MS = 30 * 60_000;
const messageOf = (err) => (err instanceof UserError ? err.message : String(err.message || err).split('\n')[0]);

const appId = (target, profile) => profile[target]?.electron || profile[target]?.app;

function assertAllowedServer(project, { web } = readObject(project.app)) {
  const run = web?.url && remoteRun(web.url);
  if (run) assertApproved(project, run);
}

async function openTarget(project, target, options = {}) {
  const profile = readObject(project.app);
  if (!['web', 'android', 'ios', 'mac'].includes(target)) throw new UserError(`unknown target "${target}": use web, android, ios or mac`);
  if (target === 'web') assertAllowedServer(project, profile);
  const electron = target === 'mac' && Boolean(profile.mac?.electron);
  const { openDriver } = await import(target === 'web' || electron ? './web.mjs' : `./${target}.mjs`);
  return openDriver(project, profile, { allow: (run) => assertApproved(project, run), electron, ...options });
}

// ---------------------------------------------------------------- terminal and api

function checkOutput(project, text, what) {
  const [reason] = findSecrets(text, knownSecrets(project));
  if (reason) throw new UserError(`${what} shows ${reason.replace(/^line (\d+): (.*)$/, '$2 in line $1')}, so it was not saved`);
}

/** Keeps colours, drops cursor movement and progress lines that were overwritten. */
const cleanOutput = (text) =>
  text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[A-Za-ln-z]/g, '')
    .replace(/\r+\n/g, '\n')
    .split('\n')
    .map((line) => line.split('\r').filter(Boolean).at(-1)?.replace(/\t/g, '    ').trimEnd() ?? '')
    .join('\n')
    .replace(/^\n+|\s+$/g, '')
    .split('\n')
    .slice(0, OUTPUT_LINES);

export async function runTerminal(project, command, { timeout = COMMAND_MS } = {}) {
  assertApproved(project, command);
  return new Promise((resolve, reject) => {
    const { NO_COLOR: _, ...env } = process.env;
    // Its own process group, so that a command that never ends is stopped with everything it started.
    const child = spawn('/bin/bash', ['-c', `exec 2>&1\n${command}`], {
      cwd: project.root,
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...env, FORCE_COLOR: '1', CLICOLOR_FORCE: '1', TERM: 'xterm-256color', COLUMNS: '100', PAGER: 'cat', GIT_PAGER: 'cat' },
    });
    const out = [];
    const stop = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Nothing of it runs any more.
      }
    };
    const quit = () => process.exit(1);
    process.on('exit', stop);
    for (const name of SIGNALS) process.on(name, quit);
    const timer = setTimeout(() => {
      stop();
      reject(new UserError(`"${command}" did not finish in ${timeout / 1000} s: use a command that ends by itself`));
    }, timeout);
    child.stdout.on('data', (d) => out.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      stop();
      process.off('exit', stop);
      for (const name of SIGNALS) process.off(name, quit);
      const lines = cleanOutput(Buffer.concat(out).toString('utf8'));
      try {
        if (code === 127) {
          const missing = /(\S+): (?:command not found|No such file)/.exec(lines.at(-1))?.[1];
          throw new UserError(`"${command}" does not run: ${missing && command.includes(missing) ? missing : 'a program that it needs'} was not found`);
        }
        checkOutput(project, lines.join('\n'), `the output of "${command}"`);
        resolve({ kind: 'terminal', command, lines, code });
      } catch (err) {
        reject(err);
      }
    });
  });
}

export async function callApi(project, { request, body }) {
  const { ensureApp } = await import('./project.mjs');
  const [, method, where] = /^\s*([A-Z]+)\s+(\S+)\s*$/.exec(request) || [];
  if (!method) throw new UserError(`"${request}" is not a request like "GET /api/orders"`);
  assertAllowedServer(project);
  const { url: base } = await ensureApp(project);
  const url = new URL(where, base);
  if (url.origin !== new URL(base).origin) throw new UserError(`"${request}" goes to another server: only ${base} is allowed`);
  if (!['GET', 'HEAD'].includes(method)) assertApproved(project, `${method} ${where.replace(/^https?:\/\/[^/]+/, '').replace(/[?#].*/, '')}`);

  const sent = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body, null, 2);
  const send = async (headers = {}) => {
    const start = performance.now();
    let response;
    try {
      response = await fetch(url, {
        method,
        body: sent ?? undefined,
        redirect: 'manual',
        headers: { accept: 'application/json', ...(sent !== null && { 'content-type': 'application/json' }), ...headers },
        signal: AbortSignal.timeout(30_000),
      });
      return { response, text: await response.text(), ms: Math.round(performance.now() - start) };
    } catch (err) {
      throw new UserError(`${request}: ${err.name === 'TimeoutError' ? 'no answer in 30 s' : err.cause?.message || err.message}`);
    }
  };

  let result = await send();
  const { status } = result.response;
  // Many apps answer a missing login with a redirect to the login page. A write may have worked, so it is not sent again.
  const refused = [401, 403].includes(status) || (status >= 301 && status <= 308 && ['GET', 'HEAD'].includes(method));
  if (refused && readObject(project.app).web?.login) {
    const driver = await openTarget(project, 'web');
    try {
      const cookie = await driver.cookies();
      if (cookie) result = await send({ cookie });
    } finally {
      await driver.close();
    }
  }
  const { response, text, ms } = result;
  let pretty = text;
  try {
    pretty = JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    // Not JSON: shown as it is.
  }
  checkOutput(project, `${sent || ''}\n${pretty}`, `the answer of ${request}`);
  return { kind: 'api', method, path: where.replace(/^https?:\/\/[^/]+/, ''), status: response.status, ms, request: sent, lines: pretty.replace(/\r/g, '').trimEnd().split('\n').slice(0, OUTPUT_LINES) };
}

function checkFocus(shot, focus) {
  if (focus === undefined || shot.kind === 'screen') return;
  if (shot.kind === 'terminal') {
    const last = Number(String(focus).split('-').at(-1));
    if (last > shot.lines.length) throw new UserError(`focus ${focus} is outside the output, which has ${shot.lines.length} lines`);
    return;
  }
  const field = String(focus).split('.').at(-1).replace(/\[\d*\]$/, '');
  const fields = [...new Set(shot.lines.flatMap((line) => /^\s*"([^"]+)":/.exec(line)?.[1] ?? []))];
  if (fields.length && !fields.includes(field)) throw new UserError(`focus "${focus}" is not in the answer (${shot.status}). Fields: ${fields.slice(0, 12).join(', ')}`);
}

// ---------------------------------------------------------------- board

const placeOf = (step) => `scene ${step.s + 1} beat ${step.b + 1}`;

async function missingMark(driver, mark) {
  const names = (await driver.text()).flatMap((line) => /\b(?:text|label|id)=(.+?)(?:  |$)/.exec(line)?.[1] ?? []);
  return new UserError(`"${mark}" not found. On screen: ${[...new Set(names)].slice(0, 12).join(', ') || 'nothing with a name'}`);
}

/** The reason why nobody may see a picture of this screen. */
function secretOn(lines, project) {
  const known = knownSecrets(project);
  return lines.flatMap((line) => findSecrets(line, known))[0];
}

/** Takes the steps of one app in order, in one session. */
async function captureScreens(project, target, steps, fail) {
  const driver = await openTarget(project, target);
  try {
    let broken = null;
    for (const step of steps) {
      // After a failed action the app is in the wrong place until something opens a page again.
      if (broken && step.beat.do?.[0]?.[0] !== 'open') {
        broken.skipped.push(placeOf(step));
        continue;
      }
      broken = null;
      try {
        for (const action of step.beat.do || []) await driver.act(action);
      } catch (err) {
        broken = { skipped: [] };
        fail(step, err, broken.skipped);
        continue;
      }
      try {
        const { mark } = step.beat;
        if (mark) await driver.reveal?.(mark);
        // Without a helper app an iOS screen can be shown but not read.
        const lines = await driver.text().catch((err) => {
          if (err instanceof UserError) return [];
          throw err;
        });
        const secret = secretOn(lines, project);
        if (secret) throw new UserError(`the screen shows ${secret}, so it was not saved: add the element to ${target}.mask in the app profile`);
        const image = `${step.file}.png`;
        const size = await driver.shot(image);
        const box = mark ? await driver.box(mark) : null;
        if (mark && !box) throw await missingMark(driver, mark);
        step.save({ kind: 'screen', target, image, ...size, mark: box, ...(await driver.info?.()) });
      } catch (err) {
        fail(step, err);
      }
    }
  } finally {
    await driver.close();
  }
}

async function captureOutput(project, steps, fail) {
  const done = new Map();
  for (const step of steps) {
    const { scene, s } = step;
    if (!done.has(s)) {
      const result = scene.type === 'terminal' ? runTerminal(project, scene.run) : callApi(project, scene);
      done.set(s, result);
      await result.catch((err) => fail(step, err));
    }
    const shot = await done.get(s).catch(() => null);
    if (!shot) continue;
    try {
      checkFocus(shot, step.beat.focus);
      step.save(shot);
    } catch (err) {
      fail(step, err);
    }
  }
}

/** Shots for every screen, terminal and api beat. `ran` lists the targets that were not taken from the cache. */
export async function captureBoard(project, board) {
  ensureWork(project);
  const shots = new Map();
  const problems = [];
  const groups = new Map();
  const problem = (step, err, skipped = []) => problems.push({ step, text: messageOf(err), skipped });

  board.scenes.forEach((scene, s) => {
    if (!['screen', 'terminal', 'api'].includes(scene.type)) return;
    const target = scene.type === 'screen' ? scene.target : scene.type;
    scene.beats.forEach((beat, b) => {
      const step = { scene, beat, s, b, key: `${s}.${b}` };
      if (scene.type === 'screen' && beat.shot) {
        try {
          shots.set(step.key, walkShot(project, target, beat));
        } catch (err) {
          problem(step, err);
        }
        return;
      }
      if (!groups.has(target)) groups.set(target, []);
      groups.get(target).push(step);
    });
  });

  const profile = readObject(project.app);
  const version = groups.size && codeVersion(project);
  const ran = [];
  let app;
  const currentApp = () =>
    (app ??= import('./project.mjs').then(({ ensureApp }) => {
      assertAllowedServer(project, profile);
      return ensureApp(project, version);
    }));

  await Promise.all(
    [...groups].map(async ([target, steps]) => {
      const { login, mask, env, start, url, ...rest } = profile[target === 'api' ? 'web' : target] || {};
      let chain = hash([4, target, version, target === 'terminal' ? git(project.root, 'rev-parse', 'HEAD') : { login, mask, env, start, url, ...rest }]);
      for (const step of steps) {
        const { scene, beat } = step;
        chain = hash([chain, scene.type === 'screen' ? beat.do || [] : step.b ? 0 : [scene.run, scene.request, scene.body]]);
        step.file = path.join(project.cache, `shot-${hash([chain, beat.mark ?? null])}`);
        step.save = (shot) => {
          writeJson(`${step.file}.json`, shot);
          shots.set(step.key, shot);
        };
      }
      const cached = steps.map(({ file }) => (used(`${file}.json`) ? readJson(`${file}.json`) : null));
      if (cached.every((shot) => shot && (!shot.image || used(shot.image)))) {
        steps.forEach((step, i) => {
          try {
            checkFocus(cached[i], step.beat.focus);
            shots.set(step.key, cached[i]);
          } catch (err) {
            problem(step, err);
          }
        });
        return;
      }
      ran.push(target);
      try {
        const callsApp = () => profile.web?.url && steps.some(({ scene }) => scene.run?.includes(new URL(profile.web.url).host));
        if (['web', 'api'].includes(target) || callsApp()) await currentApp();
        if (['terminal', 'api'].includes(target)) return await captureOutput(project, steps, problem);
        if (target !== 'web') assertApproved(project, `${target} ${appId(target, profile)}`);
        await captureScreens(project, target, steps, problem);
      } catch (err) {
        problem(steps[0], err);
      }
    }),
  );

  problems.sort((a, b) => a.step.s - b.step.s || a.step.b - b.step.b);
  // An app that does not start stops several targets for the same reason.
  const errors = [...Map.groupBy(problems, (p) => p.text)].map(([text, same]) => {
    const skipped = same.flatMap((p) => p.skipped);
    return `${same.map((p) => placeOf(p.step)).join(', ')}: ${text}${skipped.length ? ` (so ${skipped.join(', ')} ${skipped.length > 1 ? 'were' : 'was'} skipped)` : ''}`;
  });
  return { shots, errors, ran };
}

// ---------------------------------------------------------------- look, screens, walk

/** Words of the command line -> one action. */
function toAction([verb, ...words], target) {
  if (!verb) return null;
  if (verb === 'open' && !words.length && target !== 'web') return [verb];
  if (!words.length) throw new UserError(`"${verb}" needs more: for example  tap "text=Save"  or  open /orders`);
  if (verb === 'type') {
    if (words.length < 2) throw new UserError('type needs an element and a text: type "#qty" 12');
    return [verb, words[0], words.slice(1).join(' ')];
  }
  return [verb, words.join(' ')];
}

const safeUrl = (url) => url.replace(/([?&#][^=&#]*(?:pass|pwd|secret|token|key|code|session|auth)[^=&#]*=)[^&#]*/gi, '$1…');
const heading = ({ url, title } = {}) => (url ? `page ${safeUrl(url)}  "${title}"` : '');

/** Does one action and returns the screen as text. Web remembers the actions, so the next look continues there. */
export async function look(project, target, words = []) {
  if (target === 'terminal') {
    const { lines } = await runTerminal(project, words.join(' '));
    return lines.map((line, i) => `${i + 1}  ${line.replace(/\x1b\[[0-9;]*m/g, '')}`).slice(0, 100).join('\n');
  }
  const action = toAction(words, target);
  // Writes of a web app are watched one by one, those of other apps cannot be seen.
  const app = appId(target, readObject(project.app));
  if (target !== 'web' && app && ['tap', 'type', 'key'].includes(action?.[0])) assertApproved(project, `${target} ${app}`);
  const history = path.join(project.cache, 'look-web.json');
  let before = [];
  if (target === 'web' && action?.[0] !== 'open') {
    const saved = readJson(history, {});
    if (saved.profile === hash(readObject(project.app)) && Date.now() - saved.at < HISTORY_MS) before = saved.actions;
  }
  const driver = await openTarget(project, target);
  try {
    for (const step of before) await driver.act(step);
    let problem;
    if (action) {
      await driver.act(action).catch((err) => {
        if (!(err instanceof UserError)) throw err;
        problem = err;
      });
    }
    if (target === 'web' && !problem) {
      ensureWork(project);
      // A write must not be sent again by the next look, so that one only opens the same page.
      const actions = driver.wrote() ? [['open', (await driver.info()).url]] : action ? [...before, action] : before;
      writeJson(history, { profile: hash(readObject(project.app)), at: Date.now(), actions }, { mode: 0o600 });
    }
    if (problem && !/^not approved/.test(problem.message)) throw problem;
    return [problem?.message, heading(await driver.info?.()), ...safeLines(await driver.text(), knownSecrets(project))].filter(Boolean).join('\n');
  } finally {
    await driver.close();
  }
}

const RISKY = /\b(delete|remove|destroy|erase|wipe|clear|reset|log ?-?out|sign ?-?out|log ?off|cancel|pay|buy|purchase|checkout|order now|submit|send|publish|deploy|unsubscribe|deactivate|disable|archive|revoke|export|download|import|upload|save|create|impersonate|switch account)\b/i;
const FILE = /\.(?!html?$|php$|aspx?$|jsp$)[a-z0-9]{2,5}$/i;
const MAX_PAGES = 20;

/** /orders/12 and /orders/13 are one kind of page. */
const kindOf = (url) => url.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}|\b[0-9a-f]{24}\b|\d+/gi, ':id').replace(/\?.*$/, '');

export async function screens(project) {
  ensureWork(project);
  const driver = await openTarget(project, 'web');
  const folder = path.join(project.cache, 'screens');
  fs.rmSync(folder, { recursive: true, force: true });
  const pages = [];
  const notes = [];
  const seenKinds = new Set();
  const seenTexts = new Set();
  const queue = [];
  const queued = new Set();
  let here;

  async function visit(how) {
    const info = await driver.info();
    const seen = await driver.text();
    const secret = secretOn(seen, project);
    const lines = safeLines(seen, knownSecrets(project));
    seenKinds.add(kindOf(info.url));
    const text = lines.map((l) => l.replace(/ = .*$/, '').replace(/ \(current\)/, '')).join('\n');
    if (seenTexts.has(text)) return;
    seenTexts.add(text);
    const file = path.join(folder, `${pages.length + 1}.png`);
    if (secret) notes.push(`no picture of ${how}: it shows ${secret}`);
    else await driver.shot(file);
    pages.push({ ...info, url: safeUrl(info.url), how, lines, file: !secret && file });
    const { links, buttons } = await driver.links();
    for (const link of links) {
      const kind = kindOf(link.url);
      const pathname = link.url.replace(/[?#].*$/, '');
      if (queued.has(kind) || RISKY.test(link.name) || RISKY.test(pathname.replace(/[/_-]/g, ' ')) || FILE.test(pathname) || /\/api\//.test(pathname)) continue;
      queued.add(kind);
      queue.push({ open: link.url, kind });
    }
    for (const name of buttons) {
      if (queued.has(`button ${name}`) || RISKY.test(name)) continue;
      queued.add(`button ${name}`);
      // Menus first: they are the main screens.
      queue.unshift({ tap: name, from: info.url });
    }
  }

  try {
    await visit('start');
    while (queue.length && pages.length < MAX_PAGES) {
      const next = queue.shift();
      if (next.open && seenKinds.has(next.kind)) continue;
      const label = next.open || `tap "text=${next.tap}"`;
      try {
        if (next.open) await driver.act(['open', next.open]);
        else {
          here = (await driver.info()).url;
          if (here !== next.from) await driver.act(['open', next.from]);
          await driver.act(['tap', `text=${next.tap}`]);
        }
      } catch (err) {
        if (!(err instanceof UserError)) throw err;
        notes.push(`${label}: ${err.message.split('. On screen')[0]}`);
        continue;
      }
      await visit(label);
    }
  } finally {
    await driver.close();
  }
  if (queue.length) notes.push(`stopped after ${MAX_PAGES} pages. Not visited: ${queue.slice(0, 10).map((q) => q.open || q.tap).join(', ')}`);

  const sheet = path.join(project.work, 'screens.jpg');
  const { contactSheet } = await import('./render.mjs');
  await contactSheet(project, pages.filter((p) => p.file).map((p) => ({ file: p.file, label: p.how === 'start' ? p.url : p.how })), sheet);

  const menu = new Set();
  const blocks = pages.map((page, i) => {
    const fresh = page.lines.filter((line) => !menu.has(line.replace(/ \(current\)/, '')));
    page.lines.forEach((line) => menu.add(line.replace(/ \(current\)/, '')));
    const same = page.lines.length - fresh.length;
    return [`## ${i + 1}. ${page.url}  "${page.title}"  (${page.how})`, ...fresh, ...(same ? [`(+ ${same} lines as on the pages before)`] : [])].join('\n');
  });
  return [...blocks, ...(notes.length ? [['## Notes', ...notes].join('\n')] : []), `All pages in one picture: ${sheet}`].join('\n\n');
}

/** Places of the named elements, so that a storyboard can mark them in a saved shot. */
const nextShot = (folder) => 1 + Math.max(0, ...fs.readdirSync(folder).map((f) => Number.parseInt(f, 10) || 0));

/** Keep a screenshot that Claude took in the user's Chrome. Marks are in page pixels, so the size of the page is saved, not of the file. */
export async function keepShot(project, file, size, address) {
  const [, width, height] = (/^(\d+)x(\d+)$/.exec(size || '') || []).map(Number);
  if (!width || !height) throw new UserError('give the size of the page, for example 1728x881');
  if (!URL.canParse(address || '')) throw new UserError('give the address of the page, for example https://example.com/orders');
  const { origin, pathname } = new URL(address);
  const needed = remoteRun(address);
  if (needed) assertApproved(project, needed);
  ensureWork(project);
  const folder = path.join(project.work, 'walk');
  fs.mkdirSync(folder, { recursive: true });
  const { out } = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file]);
  const [w, h] = out.trim().split(',').map(Number);
  if (!w || !h) throw new UserError(`cannot read the picture ${file}`);
  if (Math.abs(w / h / (width / height) - 1) > 0.03) throw new UserError(`the picture is ${w}x${h}, which is not the shape of a ${size} page: take the whole page again, without zoom`);
  if (w < 1000) throw new UserError(`the picture is only ${w} pixels wide: take it again without "scale"`);
  const rel = `walk/${nextShot(folder)}.png`;
  const image = path.join(project.work, rel);
  const { code, err } = await run('ffmpeg', ['-loglevel', 'error', '-y', '-i', file, image]);
  if (code) throw new UserError(`cannot save the picture: ${err.trim()}`);
  writeJson(image.replace(/\.png$/, '.json'), { target: 'web', width, height, url: origin + pathname });
  return `${rel}  ${size}  ${origin}${pathname}`;
}

async function boxesOf(driver, lines) {
  const namesIn = (line) => [
    /\b((?:text|label|id)=.+?)(?=  | = | \(|$)/.exec(line)?.[1],
    /  ([#[a-z]\S.*?)(?= = | \(|$)/.exec(line)?.[1],
    ...(/^text (?!\w+=)/.test(line) ? line.slice(5).split(/ \| |  /).map((t) => `text=${t}`) : []),
  ];
  const names = [...new Set(lines.flatMap(namesIn).filter(Boolean))];
  const boxes = {};
  const end = Date.now() + 4000;
  for (const name of names) {
    if (Date.now() > end) break;
    const box = await driver.box(name, true).catch(() => null);
    if (box) boxes[name] = box;
  }
  return boxes;
}

/** Typing into a field is not a new screen. */
const textHash = (lines) => hash(lines.map((line) => line.replace(/ = .*$/, '')));

/** The user clicks through the app. Every new screen is saved and printed. */
export async function walk(project, target, { idle = 120_000, print = console.log, signal } = {}) {
  ensureWork(project);
  const folder = path.join(project.work, 'walk');
  fs.mkdirSync(folder, { recursive: true });
  let n = nextShot(folder) - 1;
  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  signal?.addEventListener('abort', stop, { once: true });

  const saved = [];
  const driver = await openTarget(project, target, { visible: true, allow: undefined });
  try {
    print(`Use the app now. Every new screen is saved: stay on it until its "## walk/…" line appears. Ends with Ctrl-C${target === 'web' ? ', when the window is closed' : ''} or after ${Math.round(idle / 1000)} s without a change.`);
    const known = new Set();
    let last;
    let changed = Date.now();
    while (!stopped && Date.now() - changed < idle) {
      let lines;
      try {
        lines = await driver.text();
      } catch (err) {
        if (driver.closed?.()) break;
        await sleep(300);
        // Between two screens there may be nothing to read.
        if (Date.now() - changed < idle) continue;
        throw err;
      }
      const now = textHash(lines);
      if (now !== last) {
        last = now;
        changed = Date.now();
        await sleep(target === 'web' ? 250 : 50);
        continue;
      }
      if (!known.has(now)) {
        known.add(now);
        const secret = secretOn(lines, project);
        if (secret) {
          print(`\nThis screen shows ${secret}, so it is not saved: add the element to ${target}.mask in the app profile`);
          continue;
        }
        const rel = `walk/${n + 1}.png`;
        const file = path.join(project.work, rel);
        const size = await driver.shot(file);
        const info = (await driver.info?.()) || {};
        const boxes = await boxesOf(driver, lines);
        // The user may have gone on before the picture was taken.
        const after = await driver.text().catch(() => null);
        if (!after || textHash(after) !== now) {
          known.delete(now);
          fs.rmSync(file, { force: true });
          continue;
        }
        n++;
        writeJson(file.replace(/\.png$/, '.json'), { target, ...size, ...info, boxes });
        saved.push(rel);
        print([`\n## ${rel}  ${size.width}x${size.height}`, heading(info), ...lines].filter(Boolean).join('\n'));
        changed = Date.now();
      }
      await sleep(300);
    }
  } catch (err) {
    if (!driver.closed?.()) throw err;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await driver.close().catch(() => {});
  }
  print(`\n${saved.length} screens saved${saved.length ? `: ${saved[0]} to ${saved.at(-1)}` : ''}`);
  return saved;
}
