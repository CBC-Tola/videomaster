import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UserError, ensureWork, readJson, run, writeFile, writeJson } from './lib.mjs';

const SDK = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(os.homedir(), 'Library/Android/sdk');
const tool = (rel) => (fs.existsSync(path.join(SDK, rel)) ? path.join(SDK, rel) : path.basename(rel));
const ADB = tool('platform-tools/adb');
const EMULATOR = tool('emulator/emulator');
const CLI = path.join(SDK, 'cmdline-tools/latest/bin/android');

const KEYS = { backspace: 'DEL', delete: 'FORWARD_DEL', esc: 'ESCAPE', arrowup: 'DPAD_UP', arrowdown: 'DPAD_DOWN', arrowleft: 'DPAD_LEFT', arrowright: 'DPAD_RIGHT', up: 'DPAD_UP', down: 'DPAD_DOWN', left: 'DPAD_LEFT', right: 'DPAD_RIGHT', recents: 'APP_SWITCH' };
const PLAIN_KEYS = ['enter', 'tab', 'space', 'escape', 'back', 'home', 'menu', 'search', 'page_up', 'page_down', 'move_home', 'move_end'];
const SWIPES = { up: [0.5, 0.7, 0.5, 0.3], down: [0.5, 0.3, 0.5, 0.7], left: [0.8, 0.5, 0.2, 0.5], right: [0.2, 0.5, 0.8, 0.5] };

// Holds a clean status bar and no animations. The phone itself puts everything back
// when stdin closes, so this also happens when vm is killed. The old values are in a file on
// the phone, so two sessions at the same time do not save each other's values.
const SESSION = `
saved=/data/local/tmp/videomaster.saved
keys="window_animation_scale transition_animation_scale animator_duration_scale sysui_demo_allowed"
demo() { am broadcast -a com.android.systemui.demo -e command "$@" >/dev/null 2>&1; }
trap '' HUP INT TERM PIPE
[ -f $saved ] || for k in $keys; do echo "$k $(settings get global $k)"; done >$saved
for k in $keys; do settings put global $k 0; done
settings put global sysui_demo_allowed 1
demo enter
demo clock -e hhmm 0900
demo battery -e level 100 -e plugged false
demo network -e wifi show -e level 4 -e fully true -e mobile hide
demo notifications -e visible false
echo ready
cat >/dev/null
[ -f $saved ] || exit
demo exit
while read k v; do if [ "$v" = null ]; then settings delete global $k; else settings put global $k "$v"; fi </dev/null; done <$saved
rm -f $saved`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const plain = (s) => (s || '').replace(/…/g, '...').replace(/[‐‑]/g, '-').replace(/’/g, "'").replace(/\s+/g, ' ').trim();

// ---- device

async function devices() {
  const result = await run(ADB, ['devices'], { timeout: 20_000 });
  if (result.code !== 0) throw new UserError('adb does not work: install "Android SDK Platform-Tools" in Android Studio > SDK Manager');
  return [...result.out.matchAll(/^(\S+)\t(\S+)/gm)].map(([, serial, state]) => ({ serial, state }));
}

async function avds() {
  const result = await run(EMULATOR, ['-list-avds'], { timeout: 20_000 });
  return result.code === 0 ? result.out.split('\n').filter((l) => /^[\w.-]+$/.test(l)) : [];
}

async function runningAvd(avd) {
  const emulators = (await devices()).filter((d) => d.serial.startsWith('emulator-'));
  const names = await Promise.all(emulators.map((d) => run(ADB, ['-s', d.serial, 'emu', 'avd', 'name'], { timeout: 5000 })));
  return emulators[names.findIndex((r) => r.out.split(/\r?\n/)[0] === avd)]?.serial;
}

const stateFile = (project) => path.join(project.work, 'emulator.json');

async function bootAvd(project, avd) {
  let serial = await runningAvd(avd);
  let child;
  let log;
  if (!serial) {
    const known = await avds();
    if (!known.includes(avd)) throw new UserError(`no emulator "${avd}". Available: ${known.join(', ') || 'none, create one in Android Studio > Device Manager'}`);
    ensureWork(project);
    log = path.join(project.work, 'emulator.log');
    const out = fs.openSync(log, 'w');
    child = spawn(EMULATOR, ['-avd', avd, '-no-window', '-no-audio', '-no-boot-anim'], { detached: true, stdio: ['ignore', out, out] });
    fs.closeSync(out);
    child.on('error', () => {});
    child.unref();
    writeJson(stateFile(project), { avd, pid: child.pid });
  }
  const end = Date.now() + 180_000;
  for (;;) {
    serial ||= await runningAvd(avd);
    if (serial) {
      const ready = await run(ADB, ['-s', serial, 'shell', 'getprop sys.boot_completed; pm path android'], { timeout: 10_000 });
      if (/^1\s+package:/.test(ready.out)) break;
    }
    const ended = child && (child.pid === undefined || child.exitCode !== null || child.signalCode !== null);
    // Another vm may have started the same emulator a moment earlier. Then this one ends and that one is used.
    if ((ended && !serial) || Date.now() > end) {
      const why = log && fs.readFileSync(log, 'utf8').split('\n').filter((l) => /FATAL|ERROR|PANIC/.test(l)).pop();
      throw new UserError(`emulator "${avd}" ${ended ? 'did not start' : 'was not ready after 180 s'}${why ? `: ${why.replace(/^.*?\|\s*/, '')}` : ''}`);
    }
    await sleep(500);
  }
  if (child && child.exitCode === null) writeJson(stateFile(project), { avd, pid: child.pid });
  return serial;
}

async function pickDevice(project, { serial, avd }) {
  if (serial) {
    const list = await devices();
    const found = list.find((d) => d.serial === serial);
    if (found?.state === 'device') return serial;
    if (found?.state === 'unauthorized') throw new UserError(`${serial}: allow USB debugging on the phone`);
    // An emulator's serial is only its port, so it can change with every start.
    if (!avd || !serial.startsWith('emulator-')) throw new UserError(`Android device ${serial} is ${found?.state || 'not connected'}. Connected: ${list.map((d) => d.serial).join(', ') || 'none'}`);
  }
  if (avd) return bootAvd(project, avd);
  throw new UserError(`no Android device in the app profile: run vm app set android.avd <name>. Emulators: ${(await avds()).join(', ') || 'none'}. For a phone: vm app set android.serial <serial>`);
}

/** Shut down the emulator, only when openDriver started it. */
export async function stop(project) {
  const started = readJson(stateFile(project), null);
  if (!started) return false;
  fs.rmSync(stateFile(project), { force: true });
  try {
    process.kill(started.pid, 0);
  } catch {
    return false;
  }
  const serial = await runningAvd(started.avd);
  if (!serial) return false;
  await run(ADB, ['-s', serial, 'emu', 'kill'], { timeout: 20_000 });
  return true;
}

// ---- the screen as elements

const box = (bounds) => {
  const [x, y, right, bottom] = bounds.match(/-?\d+/g).map(Number);
  return { x, y, w: right - x, h: bottom - y };
};

// The CLI does not tell which elements are disabled.
function fromCli(json) {
  const node = (n) => {
    const can = n.interactions || [];
    const state = n.state || [];
    return {
      cls: n.class || '', id: n['resource-id'] || '', text: n.text, desc: n['content-desc'], hint: n.hint, box: box(n.bounds),
      clickable: can.includes('CLICKABLE'), editable: can.includes('EDITABLE'), checkable: can.includes('CHECKABLE'), secure: can.includes('PASSWORD'),
      focused: state.includes('FOCUSED'), checked: state.includes('CHECKED'), selected: state.includes('SELECTED'), children: (n.children || []).map(node),
    };
  };
  return JSON.parse(json)
    .filter((w) => !['SYSTEM', 'INPUT_METHOD'].includes(w.type))
    .sort((a, b) => b.layer - a.layer)
    .map((w) => ({ title: w['window-title'], box: box(w.bounds), children: (w.content || []).map(node) }));
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) => (name ? ENTITIES[name] ?? all : String.fromCodePoint(hex ? parseInt(hex, 16) : Number(dec))));

function fromXml(xml) {
  const root = { children: [] };
  const stack = [root];
  for (const [tag, attributes] of xml.matchAll(/<node\b([^>]*)>|<\/node>/g)) {
    if (tag === '</node>') {
      stack.pop();
      continue;
    }
    const a = Object.fromEntries([...attributes.matchAll(/([\w-]+)=(?:"([^"]*)"|'([^']*)')/g)].map(([, k, v, single]) => [k, decode(v ?? single)]));
    const is = (k) => a[k] === 'true';
    const el = {
      cls: a.class || '', id: a['resource-id'] || '', text: a.text === a.hint ? '' : a.text, desc: a['content-desc'], hint: a.hint, box: box(a.bounds),
      clickable: is('clickable'), editable: /EditText|AutoComplete/.test(a.class), checkable: is('checkable'), secure: is('password'),
      focused: is('focused'), checked: is('checked'), selected: is('selected'), disabled: a.enabled === 'false', children: [],
    };
    stack.at(-1).children.push(el);
    if (!tag.endsWith('/>')) stack.push(el);
  }
  return root.children.map((w) => ({ title: '', box: w.box, children: [w] }));
}

/** One list, top window first. A row without a name of its own is called by the first text inside it. */
function flatten(windows) {
  const list = [];
  const textsIn = (el) => el.children.flatMap((c) => (c.clickable ? [] : [plain(c.text || c.desc), ...textsIn(c)])).filter(Boolean);
  const switchIn = (el) => (el.checkable ? el : el.children.filter((c) => !c.clickable).map(switchIn).find(Boolean));
  const add = (el, window, row) => {
    el.window = window;
    el.control = el.clickable || el.editable || (el.checkable && !row);
    const inside = el.control && el.box.h < window.box.h / 4 ? textsIn(el) : [];
    el.names = [...new Set([el.editable ? '' : el.text, el.editable ? '' : inside[0], el.desc, el.hint, el.editable ? inside[0] : ''].map(plain).filter(Boolean))];
    el.details = inside.filter((t) => !el.names.includes(t));
    el.toggle = el.control && switchIn(el);
    el.inRow = Boolean(row) && !el.control;
    list.push(el);
    for (const child of el.children) add(child, window, inside.length ? el : row);
  };
  for (const window of windows) for (const el of window.children) add(el, window);
  return list.filter((el) => el.box.w > 0 && el.box.h > 0);
}

const shortId = (el) => el.id.replace(/^.*:id\//, '');

/** Best match first. Part of a text matches only plain text, so "Save" never presses "Don't Save". */
function matches(elements, name, prefer = 'control') {
  const [, kind, raw] = /^(text|id|label)=(.*)$/s.exec(name) || [null, 'text', String(name)];
  const want = plain(raw);
  const score = (el) => {
    if (kind === 'id') return el.id === raw || shortId(el) === raw ? 0 : -1;
    // The CLI gives the hint of an empty field as its text.
    const texts = kind === 'label' ? [plain(el.desc), plain(el.hint), ...(el.editable ? [...el.names, plain(el.text)] : [])] : [...el.names, plain(el.text)];
    if (!want) return -1;
    if (texts.includes(want)) return 0;
    const lower = want.toLowerCase();
    if (texts.some((t) => t.toLowerCase() === lower)) return 2;
    return !el.control && !el.inRow && texts.some((t) => t.toLowerCase().includes(lower)) ? 4 : -1;
  };
  return elements
    .map((el) => ({ el, score: score(el) }))
    .filter((m) => m.score >= 0)
    .map((m) => ({ el: m.el, score: m.score + (m.el[prefer] ? 0 : 1) }))
    .sort((a, b) => a.score - b.score)
    .map((m) => m.el);
}

function notFound(name, elements) {
  const names = [...new Set(elements.filter((el) => el.control).map((el) => el.names[0] || shortId(el)).filter(Boolean))];
  return new UserError(`"${name}" not found. On screen: ${names.slice(0, 12).join(', ') || 'no named controls'}`);
}

function roleOf(el) {
  if (el.editable) return 'textfield';
  const cls = el.toggle?.cls || '';
  if (/CheckBox|CheckedTextView/.test(cls)) return 'checkbox';
  if (/RadioButton/.test(cls)) return 'radio';
  if (el.toggle) return 'switch';
  if (el.control) return 'button';
  return /Image/.test(el.cls) ? 'image' : 'text';
}

function describe(elements, masked) {
  const lines = [];
  const ids = elements.map(shortId);
  let window;
  for (const el of elements) {
    if (el.window !== window) {
      window = el.window;
      lines.push(`window "${plain(window.title)}"`);
    }
    const id = shortId(el);
    const uniqueId = id && ids.indexOf(id) === ids.lastIndexOf(id) ? `id=${id}` : '';
    const name = el.names[0] ? `${el.names[0] === plain(el.desc) || el.editable ? 'label' : 'text'}=${el.names[0].slice(0, 100)}` : el.control && uniqueId;
    if (!name || el.inRow) continue;
    if (masked.has(el) && !el.control) continue;
    const value = el.secure || masked.has(el) ? ' = (hidden)' : el.editable ? ` = ${JSON.stringify(plain(el.text).slice(0, 120))}` : '';
    const notes = [...(masked.has(el) ? [] : el.details.slice(0, 4)), el.toggle && (el.toggle.checked ? 'on' : 'off'), el.selected && 'selected', el.disabled && 'disabled'].filter(Boolean);
    lines.push(`${roleOf(el)} ${name}${uniqueId && uniqueId !== name ? `  ${uniqueId}` : ''}${value}${notes.length ? ` (${notes.join(', ')})` : ''}`);
  }
  return lines;
}

// ---- driver

export async function openDriver(project, profile) {
  const conf = profile?.android ?? profile;
  if (!conf?.app) throw new UserError('no Android app in the app profile: run vm app set android.app <application id>');
  const app = conf.app;
  const masks = conf.mask || [];
  const serial = await pickDevice(project, conf);
  let useCli = fs.existsSync(CLI);
  let cached;
  let lastRead;

  async function sh(script, timeout = 30_000) {
    const result = await run(ADB, ['-s', serial, 'shell', script], { timeout });
    if (result.timedOut) throw new UserError(`${serial} does not answer`);
    if (/^(adb: |error: )/m.test(result.err)) throw new UserError(`${serial}: ${result.err.trim().split('\n')[0]}`);
    return result.out + result.err;
  }

  const cli = (args) => run(CLI, ['--no-metrics', ...args], { timeout: 30_000 });

  async function readScreen() {
    for (let i = 0; useCli && i < 2; i++) {
      const result = await cli(['layout', '--no-idle', `--device=${serial}`]);
      try {
        return flatten(fromCli(result.out.slice(result.out.indexOf('['))));
      } catch {
        useCli = i === 0;
      }
    }
    // uiautomator is killed while the helper app of the Android CLI is running.
    await sh('am force-stop com.android.cli.interact.instrumentation');
    for (let i = 0; i < 3; i++) {
      const xml = await sh('f=/data/local/tmp/videomaster.xml; uiautomator dump $f >/dev/null 2>&1 && cat $f; rm -f $f');
      if (xml.includes('</hierarchy>')) return flatten(fromXml(xml));
    }
    throw new UserError(`cannot read the screen of ${serial}`);
  }

  const frame = async () => (await sh('screencap | cksum')).trim();

  // Reading the elements is the slow part, so it is done once per picture.
  async function view() {
    const now = await frame();
    if (cached?.frame !== now) cached = { frame: now, elements: readScreen() };
    const mine = cached;
    try {
      return await mine.elements;
    } catch (err) {
      if (cached === mine) cached = undefined;
      throw err;
    }
  }

  /**
   * Wait for the first change after `before` (about 1 s at most), then until the picture stays the same (4 s at most).
   * A picture that comes back after one other is only a blinking cursor.
   */
  const settle = (before) =>
    sh(`n() { screencap | cksum; }
p=${quote(before || '')}; i=0; SECONDS=0
while [ -n "$p" ] && [ $i -lt 10 ] && [ $SECONDS -lt 2 ] && [ "$(n)" = "$p" ]; do i=$((i+1)); sleep 0.05; done
p=; q=; SECONDS=0
while [ $SECONDS -lt 4 ]; do c=$(n); [ "$c" = "$p" ] || [ "$c" = "$q" ] && break; q=$p; p=$c; sleep 0.1; done`);

  const hideKeyboard = async () => {
    const shown = await sh('dumpsys input_method | grep -E "mInputShown=true|mImeWindowVis=[^0]"');
    if (!/mInputShown=true/.test(shown) || !/mImeWindowVis/.test(shown)) return;
    await sh('input keyevent BACK');
    await settle();
  };

  async function until(ms, attempt) {
    const end = Date.now() + ms;
    for (;;) {
      try {
        return await attempt();
      } catch (err) {
        if (!(err instanceof UserError) || Date.now() > end) throw err;
        cached = undefined;
        await sleep(100);
      }
    }
  }

  const locate = async (name, prefer) => {
    const elements = await view();
    const [el] = matches(elements, name, prefer);
    if (!el) throw notFound(name, elements);
    return el;
  };

  const tap = (name, prefer) =>
    until(4000, async () => {
      const el = await locate(name, prefer);
      if (el.disabled) throw new UserError(`"${name}" is disabled`);
      await sh(`input tap ${Math.round(el.box.x + el.box.w / 2)} ${Math.round(el.box.y + el.box.h / 2)}`);
      return cached.frame;
    });

  async function type(name, text) {
    const before = await tap(name, 'editable');
    if (useCli) {
      const args = ['input', 'text', `--device=${serial}`, '--match=first', '--wait=2000', '--', text, 'clz=EditText,focused=true'];
      if ((await cli(args)).code === 0) return before;
    }
    cached = undefined;
    if (!(await view()).some((el) => el.editable && el.focused)) throw new UserError(`"${name}": cannot type there`);
    if (/[^\x20-\x7e]/.test(text)) throw new UserError(`"${name}": only plain English letters can be typed without the Android CLI`);
    // Ctrl+A, then delete: typing replaces what is in the field.
    await sh(`input keycombination 113 29; input keyevent DEL; ${text ? `input text ${quote(text.replace(/ /g, '%s'))}` : ''}`);
    return before;
  }

  async function launch(id, fresh) {
    const component = (await sh(`cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${quote(id)} | tail -1`)).trim();
    if (!component.includes('/')) throw new UserError(`"${id}" is not installed on ${serial} or has no start screen`);
    await start(`${fresh ? '-S --activity-clear-task ' : ''}-a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${quote(component)}`, id);
  }

  async function start(args, what) {
    const out = await sh(`am start -W ${args}`, 60_000);
    const error = /^(?:Error|Exception|java\.).*$/m.exec(out);
    if (error) throw new UserError(/unable to resolve/.test(out) ? `no screen of ${app} opens "${what}"` : `cannot open "${what}": ${error[0].slice(0, 200)}`);
  }

  async function install() {
    if (!conf.install) throw new UserError(`${app} is not installed on ${serial}: run vm app set android.install "<command that builds and installs it>"`);
    const result = await run('sh', ['-c', conf.install], { cwd: project.root, env: { ANDROID_SERIAL: serial }, timeout: 900_000 });
    if (result.code === 0 && (await sh(`pm path ${quote(app)}`)).includes('package:')) return;
    ensureWork(project);
    const log = path.join(project.work, 'android-install.log');
    writeFile(log, result.out + result.err);
    const last = (result.err.trim() || result.out.trim()).split('\n').slice(-5).join('\n');
    throw new UserError(`${result.code === 0 ? `the install command worked, but ${app} is still missing` : `android.install failed (${result.timedOut ? 'no end after 15 minutes' : `code ${result.code}`})`}, log: ${log}\n${last}`);
  }

  function startSession() {
    const child = spawn(ADB, ['-s', serial, 'shell', SESSION], { stdio: ['pipe', 'pipe', 'ignore'] });
    const ended = new Promise((resolve) => {
      child.on('close', resolve);
      child.on('error', resolve);
    });
    child.stdin.on('error', () => {});
    const ready = new Promise((resolve) => {
      child.stdout.on('data', (d) => String(d).includes('ready') && resolve());
      ended.then(resolve);
    });
    return {
      ready,
      async end() {
        await ready;
        child.stdin.end();
        const timer = setTimeout(() => child.kill(), 10_000);
        await ended;
        clearTimeout(timer);
      },
    };
  }

  const session = startSession();

  const driver = {
    async act([verb, a, b]) {
      if (verb === 'wait') {
        await (/^\d+$/.test(a) ? sleep(Number(a)) : until(10_000, () => locate(a)));
        return settle();
      }
      let before;
      if (verb === 'tap') before = await tap(a);
      else if (verb === 'type') before = await type(a, String(b ?? ''));
      else before = await frame();
      if (verb === 'open') {
        if (!a || /^[a-z]\w*(\.\w+)+$/i.test(a)) await launch(a || app, true);
        else if (/^[a-z][a-z0-9+.-]*:/i.test(a)) await start(`-a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d ${quote(a)} -p ${quote(app)}`, a);
        else throw new UserError(`cannot open "${a}": use a deep link such as myapp://orders, or nothing for the first screen`);
      } else if (verb === 'key') {
        const key = String(a).toLowerCase();
        const code = /^keycode_\w+$/.test(key) ? key.slice(8) : KEYS[key] || (PLAIN_KEYS.includes(key) && key);
        if (!code) throw new UserError(`unknown key "${a}": use ${[...PLAIN_KEYS.slice(0, 6), 'backspace', 'up', 'down', 'left', 'right'].join(', ')} or an Android KEYCODE_ name`);
        await sh(`input keyevent KEYCODE_${code.toUpperCase()}`);
      } else if (verb === 'swipe') {
        const way = SWIPES[a];
        if (!way) throw new UserError(`unknown direction "${a}": use up, down, left or right`);
        const size = (await sh('screencap | head -c 8 | od -An -tu4')).trim().split(/\s+/);
        await sh(`input swipe ${way.map((f, i) => Math.round(f * size[i % 2])).join(' ')} 500`);
      } else if (!['tap', 'type'].includes(verb)) throw new UserError(`unknown action "${verb}": use open, tap, type, key, swipe or wait`);
      cached = undefined;
      await settle(before);
      if (verb === 'tap' || verb === 'type') await hideKeyboard();
    },

    async shot(file) {
      await session.ready;
      const reading = view();
      // The elements are needed right after the picture, for box() or the next action.
      reading.catch(() => {});
      const hidden = masks.length ? await reading.then((elements) => masks.flatMap((name) => matches(elements, name))) : [];
      const { out } = await run(ADB, ['-s', serial, 'exec-out', 'screencap -p'], { encoding: 'buffer', timeout: 20_000 });
      if (out.subarray(1, 4).toString() !== 'PNG') throw new UserError(`cannot take a picture of ${serial}`);
      if (!hidden.length) writeFile(file, out);
      else {
        const cover = hidden.map(({ box: r }) => `drawbox=x=${r.x}:y=${r.y}:w=${r.w}:h=${r.h}:color=0x808080:t=fill`).join(',');
        const covered = await run('ffmpeg', ['-v', 'error', '-f', 'png_pipe', '-i', '-', '-vf', cover, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-'], { input: out, encoding: 'buffer' });
        if (covered.code !== 0 || !covered.out.length) throw new UserError(`cannot cover the masked fields: ${covered.err.trim().split('\n')[0]}`);
        writeFile(file, covered.out);
      }
      return { width: out.readUInt32BE(16), height: out.readUInt32BE(20) };
    },

    /** `last`: on the screen of the last text(), because the user may be on another one by now. */
    async box(name, last) {
      const [el] = matches(last ? lastRead : await view(), name);
      return el ? { ...el.box } : null;
    },

    async text() {
      const elements = await view();
      lastRead = elements;
      return describe(elements, new Set(masks.flatMap((name) => matches(elements, name))));
    },

    settle: () => settle(),
    close: () => session.end(),
  };

  try {
    const state = await sh(`input keyevent WAKEUP; wm dismiss-keyguard; pm path ${quote(app)}; dumpsys activity activities | grep -m1 topResumedActivity; dumpsys window | grep -m1 isKeyguardShowing`);
    if (/isKeyguardShowing=true/.test(state)) {
      await sleep(500);
      if (/=true/.test(await sh('dumpsys window | grep -m1 isKeyguardShowing'))) throw new UserError(`unlock the screen of ${serial}`);
    }
    const missing = !state.includes('package:');
    if (missing) await install();
    if (missing || !state.includes(` ${app}/`)) await launch(app, false);
    await session.ready;
    await settle();
  } catch (err) {
    await driver.close();
    throw err;
  }
  return driver;
}

export async function doctor() {
  const [connected, emulators] = await Promise.all([devices().catch(() => null), avds()]);
  const item = (name, ok, fix) => ({ name, ok, ...(!ok && { fix }) });
  return [
    item('Android: adb', Boolean(connected), 'install "Android SDK Platform-Tools" in Android Studio > SDK Manager'),
    item('Android: emulator or phone', Boolean(connected?.length || emulators.length), 'create an emulator in Android Studio > Device Manager'),
    item('Android: CLI (optional: faster, types Khmer)', fs.existsSync(CLI), 'install "Android SDK Command-line Tools (latest)" in Android Studio > SDK Manager'),
  ];
}
