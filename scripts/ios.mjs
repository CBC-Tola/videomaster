import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { UserError, ensureWork, hash, readJson, run, writeJson } from './lib.mjs';

const GET_AXE = 'brew install cameroncooke/axe/axe';
const NO_AXE = `taps, typing and reading the iOS screen need AXe: ${GET_AXE}`;
const FIELDS = ['TextField', 'TextArea', 'SearchField', 'ComboBox'];
const CONTROLS = [...FIELDS, 'Button', 'CheckBox', 'RadioButton', 'Switch', 'Link', 'Slider', 'PopUpButton', 'MenuButton', 'MenuItem', 'Tab', 'Stepper'];
const SHOWN = [...CONTROLS, 'StaticText', 'Heading', 'Image'];
const ROLES = { StaticText: 'text', TextArea: 'textfield', SearchField: 'textfield' };
const KEYS = { enter: 40, return: 40, escape: 41, backspace: 42, delete: 42, tab: 43, space: 44, arrowright: 79, arrowleft: 80, arrowdown: 81, arrowup: 82 };
const CMD = 227;
const STATUS_BAR = 50;
const NAME_LENGTH = 80;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function simctl(args, options) {
  const result = await run('xcrun', ['simctl', ...args], options);
  if (result.code === 0) return result.out;
  const lines = result.err.split('\n').map((l) => l.trim()).filter(Boolean);
  throw new UserError(`simctl ${args[0]} failed: ${result.timedOut ? 'no answer' : lines.filter((l) => !/^(An error was|Underlying error)/.test(l))[0] || lines[0] || `code ${result.code}`}`);
}

function findAxe() {
  if (process.env.VIDEOMASTER_AXE) return process.env.VIDEOMASTER_AXE;
  const dirs = [...(process.env.PATH || '').split(':'), '/opt/homebrew/bin', '/usr/local/bin'];
  return dirs.filter(Boolean).map((dir) => path.join(dir, 'axe')).find((file) => fs.existsSync(file));
}

/** One open `axe serve`: a command takes 20-200 ms instead of a process start each time. */
async function startAxe(bin, udid) {
  const child = spawn(bin, ['serve', '--udid', udid], { stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = [];
  let errors = '';
  let dead;
  const stop = (why) => {
    dead ??= new UserError(`AXe stopped: ${errors.trim().split('\n').pop() || why}`);
    for (const { reject } of waiting.splice(0)) reject(dead);
  };
  child.stderr.on('data', (d) => (errors = (errors + d).slice(-2000)));
  child.stdin.on('error', () => {});
  child.on('error', (err) => stop(err.message));
  child.on('close', (code) => stop(`code ${code}`));
  const answer = () =>
    new Promise((resolve, reject) => {
      if (dead) return reject(dead);
      const timer = setTimeout(() => {
        stop('no answer');
        child.kill();
      }, 30_000);
      const end = (fn) => (value) => {
        clearTimeout(timer);
        fn(value);
      };
      waiting.push({ resolve: end(resolve), reject: end(reject) });
    });
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const reply = JSON.parse(line);
      waiting.shift()?.resolve(reply);
    } catch {
      stop(`${bin} is not the AXe for simulators`);
      child.kill();
    }
  });
  const call = async (...args) => {
    const reply = answer();
    child.stdin.write(`${args.map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(' ')}\n`);
    const { didError, error, data } = await reply;
    if (didError) throw new UserError(`AXe ${args[0]}: ${error?.message || 'failed'}`);
    return data?.result;
  };
  await answer();
  return { call, close: () => child.stdin.end() };
}

async function findDevice(name) {
  const { devices } = JSON.parse(await simctl(['list', 'devices', 'available', '-j']));
  const version = (runtime) => Number(runtime.match(/iOS-(\d+)-(\d+)/)?.slice(1).map((n) => n.padStart(2, '0')).join('') || 0);
  const all = Object.entries(devices)
    .filter(([runtime]) => /\.iOS-/.test(runtime))
    .flatMap(([runtime, list]) => list.map((d) => ({ ...d, version: version(runtime), booted: d.state === 'Booted' })))
    .sort((a, b) => b.booted - a.booted || b.version - a.version);
  const device = name ? all.find((d) => d.udid === name || d.name === name) : all.find((d) => d.booted) || all.find((d) => /^iPhone/.test(d.name));
  if (device) return device;
  const names = [...new Set(all.map((d) => d.name))].slice(0, 12).join(', ');
  throw new UserError(name ? `no simulator named "${name}". There are: ${names}` : 'no iOS simulator: add one in Xcode > Settings > Components');
}

const stateFile = (project) => path.join(project.work, 'ios.json');

/** Shut down the simulator, only when openDriver started it. */
export async function stop(project) {
  const started = readJson(stateFile(project), null);
  if (!started) return false;
  fs.rmSync(stateFile(project), { force: true });
  return (await run('xcrun', ['simctl', 'shutdown', started.udid])).code === 0;
}

const plain = (s) =>
  String(s ?? '').replace(/[​-‏⁦-⁩]/g, '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/…/g, '...').replace(/\s+/g, ' ').trim();

const toElement = (node, parent) => ({
  type: node.type,
  label: plain(node.AXLabel),
  value: plain(node.AXValue),
  id: node.AXUniqueId || '',
  secure: /secure/i.test(node.role_description || '') || /^[•●]+$/.test(plain(node.AXValue)),
  enabled: node.enabled !== false,
  box: { x: node.frame.x, y: node.frame.y, w: node.frame.width, h: node.frame.height },
  parent,
});

const nameOf = (el) => {
  const text = el.label || (FIELDS.includes(el.type) ? el.value : ''); // an empty field has its placeholder as value
  return text ? `text=${text.slice(0, NAME_LENGTH)}` : el.id ? `id=${el.id}` : null;
};

/** 0 is best, -1 is no match. Part of a text matches only plain text, so "Save" never taps "Don't Save". */
function rank(el, name, prefer) {
  const [, kind, raw] = /^(text|id|label)=(.*)$/s.exec(name) || [null, 'text', String(name)];
  const want = plain(raw);
  const lower = want.toLowerCase();
  const texts = kind === 'text' ? [el.label, el.value] : [el.label];
  const score = () => {
    if (kind === 'id') return el.id === raw ? 0 : -1;
    if (!want || (prefer === FIELDS && !FIELDS.includes(el.type))) return -1;
    if (texts.includes(want)) return 0;
    if (texts.some((t) => t.toLowerCase() === lower)) return 2;
    // A list row reads as "Title, details, more details".
    if (el.label.toLowerCase().startsWith(`${lower}, `) || (want.length >= NAME_LENGTH - 1 && el.label.startsWith(want))) return 4;
    return !CONTROLS.includes(el.type) && texts.some((t) => t.toLowerCase().includes(lower)) ? 6 : -1;
  };
  const found = score();
  return found < 0 ? -1 : found + (prefer.includes(el.type) ? 0 : 1);
}

/** Best match first. */
const matches = (elements, name, prefer = CONTROLS) =>
  elements
    .map((el) => ({ el, score: rank(el, name, prefer) }))
    .filter((m) => m.score >= 0)
    .sort((x, y) => x.score - y.score)
    .map((m) => m.el);

const middle = ({ x, y, w, h }) => ({ x: x + w / 2, y: y + h / 2 });

function clip(box, area) {
  const x = Math.max(box.x, area.x);
  const y = Math.max(box.y, area.y);
  const w = Math.min(box.x + box.w, area.x + area.w) - x;
  const h = Math.min(box.y + box.h, area.y + area.h) - y;
  return w > 1 && h > 1 ? { x, y, w, h } : null;
}

const pngSize = (file) => {
  const header = fs.readFileSync(file).subarray(16, 24);
  return { width: header.readUInt32BE(0), height: header.readUInt32BE(4) };
};

export async function openDriver(project, profile) {
  const conf = profile?.ios ?? profile ?? {};
  if (!conf.app) throw new UserError('no iOS app in the app profile: run vm app set ios.app <bundle id>');
  const masks = conf.mask || [];
  const bin = findAxe();
  const { udid, booted } = await findDevice(conf.device);
  if (!booted) {
    await simctl(['bootstatus', udid, '-b'], { timeout: 240_000 });
    ensureWork(project);
    writeJson(stateFile(project), { udid });
  }
  const axe = bin ? await startAxe(bin, udid) : null;
  let cleanBar;
  let lastText;

  const call = (...args) => {
    if (!axe) throw new UserError(NO_AXE);
    return axe.call(...args);
  };

  /**
   * A web page inside an app is an empty scroll area in the tree, but AXe answers for a point: it gives the nearest element.
   * Where two points of a column give different elements, the space between them is read too.
   */
  async function webElements(area, wanted) {
    const found = new Map();
    const top = Math.max(area.y + 12, STATUS_BAR);
    const bottom = area.y + area.h - 8;
    let done = false;
    const at = async (x, y) => {
      for (const [key, { box }] of found) if (x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h) return key;
      const [node] = [].concat((await call('describe-ui', '--point', `${Math.round(x)},${Math.round(y)}`).catch(() => null)) || []); // no answer where nothing is
      if (!node?.frame || !SHOWN.includes(node.type)) return '';
      const el = toElement(node);
      const key = JSON.stringify([el.type, el.label, el.box]);
      if (clip(el.box, area) && el.box.y + el.box.h > STATUS_BAR) {
        found.set(key, el);
        done ||= Boolean(wanted?.(el));
      }
      return key;
    };
    const between = async (x, y1, key1, y2, key2) => {
      if (done || key1 === key2 || y2 - y1 < 16) return;
      const y = (y1 + y2) / 2;
      const key = await at(x, y);
      await between(x, y1, key1, y, key);
      await between(x, y, key, y2, key2);
    };
    for (let column = 0; column < 4 && !done && (found.size || !column); column++) {
      const x = area.x + (area.w * (column + 0.5)) / 4;
      let before = [top, await at(x, top)];
      for (let y = top + 105; before[0] < bottom && !done; y += 105) {
        const here = [Math.min(y, bottom), await at(x, Math.min(y, bottom))];
        await between(x, ...before, ...here);
        before = here;
      }
    }
    return [...found.values()].sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  }

  /** What is on the screen, in points. With `wanted`, reading a web page stops at that element. */
  async function look(wanted) {
    const [root] = [].concat(await call('describe-ui', '--minimal-keys'));
    const area = { x: 0, y: 0, w: root.frame.width, h: root.frame.height };
    const elements = [];
    const pages = [];
    const seen = new Set();
    const visit = (node, parent) => {
      const el = toElement(node, parent);
      if (/^UIKeyboard/.test(el.id) || el.id === 'SystemInputAssistantView') {
        if (el.box.y > 0) area.h = Math.min(area.h, el.box.y);
        return;
      }
      if ((el.id === 'WebView' || node.type === 'ScrollArea') && !pages.some((p) => inside(el, p.el))) pages.push({ el, at: elements.length });
      const named = SHOWN.includes(el.type) && nameOf(el) && (el.label || el.type !== 'Image') && !/( scroll bar, \d+ pages?|^chevron)$/.test(el.label);
      // Tables list every row twice, and a row holds a button with the same name.
      const key = [el.type, nameOf(el), Math.round(el.box.y + el.box.h / 2)].join();
      if (named && el.box.y + el.box.h > STATUS_BAR && !seen.has(key)) elements.push(el);
      seen.add(key);
      // A settings row and its switch are two elements, and only the switch reacts.
      if (['CheckBox', 'Switch'].includes(el.type) && !el.label && parent?.type === el.type) parent.target = el.box;
      for (const kid of node.children || []) visit(kid, el);
    };
    visit(root);
    for (const { el, at } of pages.reverse()) {
      const visible = clip(el.box, area);
      if (visible && !elements.some((e) => e !== el && inside(e, el))) {
        const page = (await webElements(visible, wanted)).filter((p) => !elements.some((e) => e.label === p.label && e.type === p.type && Math.abs(e.box.y - p.box.y) < 4));
        elements.splice(at, 0, ...page);
      }
    }
    return { area, elements };
  }

  const inside = (el, ancestor) => {
    for (let p = el.parent; p; p = p.parent) if (p === ancestor) return true;
    return false;
  };

  const visibleOf = ({ area, elements }) => elements.filter((el) => clip(el.box, area));

  function notFound(name, view) {
    const names = [...new Set(visibleOf(view).filter((el) => CONTROLS.includes(el.type)).map((el) => nameOf(el)?.replace(/^(text|id)=/, '')).filter(Boolean))];
    return new UserError(`"${name}" not found. On screen: ${names.slice(0, 12).join(', ') || 'no named controls'}`);
  }

  async function until(ms, attempt) {
    const end = Date.now() + ms;
    for (;;) {
      try {
        return await attempt();
      } catch (err) {
        if (!axe || !(err instanceof UserError) || Date.now() > end) throw err;
        await sleep(150);
      }
    }
  }

  const locate = async (name) => {
    const view = await look((el) => rank(el, name, CONTROLS) === 0);
    const [el] = matches(visibleOf(view), name);
    if (!el) throw notFound(name, view);
  };

  async function swipe(direction) {
    const { width: w, height: h } = (await call('displays')).activeScreen;
    const [dx, dy] = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[direction] || [];
    if (dx === undefined) throw new UserError(`unknown direction "${direction}": use up, down, left or right`);
    const point = (sign) => [Math.round(w / 2 + sign * dx * w * 0.3), Math.round(h / 2 + sign * dy * h * 0.22)];
    const [from, to] = [point(-1), point(1)];
    await call('swipe', '--start-x', from[0], '--start-y', from[1], '--end-x', to[0], '--end-y', to[1], '--duration', 0.3);
  }

  /** Finds an element, and scrolls until its middle is on the screen. */
  async function reveal(name, prefer) {
    let seen;
    const ready = until(6000, async () => {
      const view = await look((el) => rank(el, name, prefer || CONTROLS) === 0);
      const { area } = view;
      const [el] = [...matches(visibleOf(view), name, prefer), ...matches(view.elements, name, prefer)];
      if (!el && prefer === FIELDS && matches(view.elements, name).length) throw new UserError(`"${name}": cannot type there`);
      if (!el) throw notFound(name, view);
      const { x, y } = middle(el.target || el.box);
      if (clip(el.box, area)) seen = { el, view };
      const way = y > area.h - 12 ? 'up' : y < 0 ? 'down' : x > area.w ? 'left' : x < 0 ? 'right' : null;
      if (!way) return { el, view };
      await swipe(way);
      await settle();
      throw new UserError(`"${name}" is outside the screen`);
    });
    return ready.catch((err) => {
      if (seen) return seen;
      throw err;
    });
  }

  async function tap(name, prefer) {
    const { el, view } = await reveal(name, prefer);
    if (!el.enabled) throw new UserError(`"${name}": disabled`);
    const { x, y } = middle(clip(el.target || el.box, view.area) || clip(el.box, view.area));
    await call('tap', '-x', Math.round(x), '-y', Math.round(y));
    return el;
  }

  async function type(name, text) {
    const { secure, value } = await tap(name, FIELDS);
    await settle();
    // Select all, so the new text replaces the old. In an empty field this opens a menu that covers what is below.
    if (value) await call('key-combo', '--modifiers', CMD, '--key', 4);
    if (!text) await call('key', KEYS.backspace);
    else if (/^[\x20-\x7e]+$/.test(text) && (secure || !/[a-z]/i.test(text))) await call('type', '--', text);
    else {
      // iOS corrects words typed with keys ("admin" becomes "Admin"), and there are no keys for Khmer.
      await simctl(['pbcopy', udid], { input: text });
      await call('key-combo', '--modifiers', CMD, '--key', 25);
    }
  }

  async function press(name) {
    const key = String(name).toLowerCase();
    if (key === 'home') await call('button', 'home');
    else if (key === 'back') {
      const { elements } = await look(() => true);
      if (elements.some((el) => el.id === 'BackButton' && el.enabled)) await tap('id=BackButton');
      else await call('gesture', 'swipe-from-left-edge');
    }
    else if (KEYS[key]) await call('key', KEYS[key]);
    else throw new UserError(`unknown key "${name}": use Enter, Escape, Tab, Space, Backspace, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Back or Home`);
  }

  const pidOf = async (app) => Number((await simctl(['spawn', udid, 'launchctl', 'list'])).match(new RegExp(`^(\\d+)\\s.*UIKitApplication:${app.replace(/\./g, '\\.')}\\[`, 'm'))?.[1] || 0);

  const inFront = async (app) => {
    const [[root], pid] = await Promise.all([call('describe-ui').then((r) => [].concat(r)), pidOf(app)]);
    // A question from iOS belongs to another process and stays on top of every app.
    return (root.pid === pid && root.children?.length > 0) || /"type":"(Sheet|Alert)"/.test(JSON.stringify(root));
  };

  async function open(where) {
    let app = conf.app;
    if (!where || /^[\w-]+(\.[\w-]+)+$/.test(where)) {
      app = where || conf.app;
      await simctl(['launch', '--terminate-running-process', udid, app]).catch(() => {
        throw new UserError(`cannot open "${app}": it is not on the simulator or does not start`);
      });
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(where)) {
      const scheme = where.split(':')[0];
      // Without this iOS asks "Open in <app>?" for every new scheme.
      if (/^https?$/i.test(scheme)) app = 'com.apple.mobilesafari';
      else {
        await simctl(['spawn', udid, 'defaults', 'write', 'com.apple.launchservices.schemeapproval', `com.apple.CoreSimulator.CoreSimulatorBridge-->${scheme}`, conf.app]);
      }
      await simctl(['openurl', udid, where]).catch(() => {
        throw new UserError(`no app on the simulator opens "${where}"`);
      });
    } else throw new UserError(`cannot open "${where}" on iOS: use a link such as myapp://orders, or an app id`);
    if (!axe) return sleep(1500);
    // The previous app stays on the screen for a moment. A link may also open another app, so this is no error.
    await until(5000, async () => {
      if (!(await inFront(app))) throw new UserError('not in front yet');
    }).catch(() => {});
  }

  const photo = (file) => (axe ? axe.call('screenshot', '--output', file) : simctl(['io', udid, 'screenshot', file]));

  /** Still when the picture did not change for 250 ms. A blinking cursor rests longer than that. */
  async function settle() {
    const file = path.join(project.cache, `ios-${process.pid}-${Math.random().toString(36).slice(2)}.png`);
    fs.mkdirSync(project.cache, { recursive: true });
    try {
      let before;
      let since = Date.now();
      for (const end = since + 6000; Date.now() < end; await sleep(60)) {
        await photo(file);
        const now = hash(fs.readFileSync(file));
        if (now !== before) since = Date.now();
        else if (Date.now() - since >= 250) return;
        before = now;
      }
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  async function cleanStatusBar() {
    const set = async () => {
      await simctl(['status_bar', udid, 'override', '--time', '9:41', '--dataNetwork', 'wifi', '--wifiMode', 'active', '--wifiBars', '3', '--cellularMode', 'active', '--cellularBars', '4', '--operatorName', '', '--batteryState', 'discharging', '--batteryLevel', '100']);
      return /^Time: 9:41\s*$/m.test(await simctl(['status_bar', udid, 'list']));
    };
    if (await set()) return;
    // In some locales the clock becomes "9:41 in the morning". Only the helper that writes the clock gets en_US, not the simulator.
    await simctl(['spawn', udid, 'defaults', 'write', 'com.apple.CoreSimulator.CoreSimulatorBridge', 'AppleLocale', 'en_US']);
    await simctl(['spawn', udid, 'launchctl', 'stop', 'com.apple.CoreSimulator.bridge']);
    await until(8000, async () => {
      if (!(await set())) throw new UserError('the clock of the simulator cannot be set');
    }).catch(() => {});
  }

  const driver = {
    async act([verb, a, b]) {
      lastText = null;
      if (verb === 'open') await open(a);
      else if (verb === 'tap') await tap(a);
      else if (verb === 'type') await type(a, String(b ?? ''));
      else if (verb === 'key') await press(a);
      else if (verb === 'swipe') await swipe(a);
      else if (verb === 'wait') await (/^\d+$/.test(a) ? sleep(Number(a)) : until(10_000, () => locate(a)));
      else throw new UserError(`unknown action "${verb}": use open, tap, type, key, swipe or wait`);
      await settle();
    },

    async shot(file) {
      if (!cleanBar) {
        cleanBar = cleanStatusBar();
        await cleanBar;
        await settle();
      }
      const tmp = `${file}.${process.pid}.tmp.png`;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        const hidden = masks.length ? await look() : null;
        await photo(tmp);
        const { rotation } = axe ? (await call('displays')).activeScreen : {};
        // The simulator always saves the picture as if the device stands upright.
        if (rotation) await run('sips', ['-r', String(rotation), tmp]);
        const size = pngSize(tmp);
        const boxes = hidden ? masks.flatMap((name) => matches(visibleOf(hidden), name)).map((el) => pixels(clip(el.box, hidden.area), size.width / hidden.area.w)) : [];
        if (boxes.length) await cover(tmp, boxes);
        fs.renameSync(tmp, file);
        return size;
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    },

    reveal,

    /** `last`: on the screen of the last text(), because the user may be on another one by now. */
    async box(name, last) {
      const view = last || Date.now() - lastText?.at < 1500 ? lastText.view : await look((el) => rank(el, name, CONTROLS) === 0);
      const [el] = matches(visibleOf(view), name);
      return el ? pixels(clip(el.box, view.area), (await call('displays')).activeScreen.scale) : null;
    },

    async text() {
      const view = await look();
      lastText = { view, at: Date.now() };
      const elements = visibleOf(view);
      const masked = new Map(masks.flatMap((name) => matches(elements, name).map((el) => [el, name])));
      const lines = [];
      for (const el of elements) {
        const control = CONTROLS.includes(el.type);
        const name = nameOf(el);
        if (!control) {
          if (masked.has(el)) continue;
          // The texts inside a button are already in its name.
          let p = el.parent;
          while (p && !(CONTROLS.includes(p.type) && p.label.includes(el.label))) p = p.parent;
          if (p) continue;
        }
        const role = ROLES[el.type] || el.type.toLowerCase();
        const secret = el.secure || masked.has(el);
        const shown = masked.has(el) && !el.label ? masked.get(el) : name;
        const value = control && el.value && `text=${el.value}` !== shown ? (secret ? '(hidden)' : JSON.stringify(el.value.slice(0, 120))) : '';
        lines.push(`${role} ${shown}${el.id && !shown.startsWith('id=') ? `  id=${el.id}` : ''}${value && ` = ${value}`}${el.enabled ? '' : ' (disabled)'}`);
      }
      return lines;
    },

    settle,

    async close() {
      axe?.close();
      if (cleanBar) await simctl(['status_bar', udid, 'clear']).catch(() => {});
    },
  };

  try {
    // simctl can still name the folder of an app that is gone.
    const container = await run('xcrun', ['simctl', 'get_app_container', udid, conf.app]);
    if (container.code !== 0 || !fs.existsSync(container.out.trim())) {
      if (!conf.install) throw new UserError(`${conf.app} is not on the simulator: install it, or run vm app set ios.install "<build and install command>"`);
      const result = await run('/bin/sh', ['-c', conf.install], { cwd: project.root, timeout: 900_000, env: { UDID: udid } });
      if (result.code !== 0) throw new UserError(`ios.install failed: ${`${result.out}\n${result.err}`.trim().split('\n').slice(-3).join(' ')}`);
    }
    // A running app keeps its screen, so one look can continue where the last one stopped.
    if (!(await pidOf(conf.app))) await driver.act(['open']);
    else if (!axe || !(await inFront(conf.app))) {
      await simctl(['launch', udid, conf.app]);
      await settle();
    }
  } catch (err) {
    await driver.close();
    throw err;
  }
  return driver;
}

const pixels = (box, scale) => Object.fromEntries(Object.entries(box).map(([k, v]) => [k, Math.round(v * scale)]));

async function cover(file, boxes) {
  const out = `${file}.cover.png`;
  const filter = boxes.map(({ x, y, w, h }) => `drawbox=${x}:${y}:${w}:${h}:color=gray:t=fill`).join(',');
  const result = await run('ffmpeg', ['-v', 'error', '-y', '-i', file, '-vf', filter, '-frames:v', '1', out]);
  if (result.code !== 0) {
    fs.rmSync(out, { force: true });
    throw new UserError(`cannot hide the masked elements: ${result.err.trim().split('\n')[0]}`);
  }
  fs.renameSync(out, file);
}

export async function doctor() {
  // Asked first, because xcrun without the tools opens an install window.
  const tools = (await run('xcode-select', ['-p'])).code === 0;
  const [device, axe] = await Promise.all([tools ? findDevice().catch((err) => err) : null, findAxe()]);
  const simulator = tools && !(device instanceof Error);
  return [
    { name: 'iOS Simulator', ok: simulator, ...(!simulator && { fix: tools ? device.message : 'install Xcode from the App Store' }) },
    { name: 'iOS: AXe for taps and screen text', ok: Boolean(axe), ...(!axe && { fix: GET_AXE }) },
  ];
}
