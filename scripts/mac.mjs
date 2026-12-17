import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME_DIR, UserError, hash, projectFile, run } from './lib.mjs';

const SOURCE = fileURLToPath(new URL('./mac.swift', import.meta.url));
const FIELDS = ['AXTextField', 'AXTextArea', 'AXComboBox', 'AXSearchField'];
const CONTROLS = [...FIELDS, 'AXButton', 'AXCheckBox', 'AXRadioButton', 'AXPopUpButton', 'AXMenuButton', 'AXMenuItem', 'AXLink', 'AXSlider', 'AXDisclosureTriangle', 'AXSwitch', 'AXTab'];
const ROLES = { AXStaticText: 'text', AXTextArea: 'textfield', AXSearchField: 'textfield' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let compiled;
const helper = () => (compiled ??= compile().catch((err) => {
  compiled = undefined;
  throw err;
}));

async function compile() {
  const dir = path.join(HOME_DIR, 'bin');
  const bin = path.join(dir, `mac-${hash(fs.readFileSync(SOURCE))}`);
  if (fs.existsSync(bin)) return bin;
  // Without the tools, calling swiftc opens an install window.
  if ((await run('xcode-select', ['-p'])).code !== 0) throw new UserError('Mac apps need the Swift compiler: run xcode-select --install');
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${bin}.${process.pid}.tmp`;
  const result = await run('swiftc', ['-O', SOURCE, '-o', tmp], { timeout: 180_000 });
  if (result.code !== 0) throw new UserError(`cannot compile mac.swift: ${result.err.split('\n').find((l) => l.includes('error')) || result.err.slice(0, 200)}`);
  fs.renameSync(tmp, bin);
  return bin;
}

async function mac(args, { input, timeout = 40_000 } = {}) {
  const result = await run(await helper(), args.map(String), { input, timeout });
  if (result.code !== 0) throw new UserError(result.err.trim() || `mac ${args[0]} failed${result.timedOut ? ': no answer' : ''}`);
  return result.out ? JSON.parse(result.out) : null;
}

const allow = (pane, app) =>
  `open System Settings > Privacy & Security > ${pane}, turn on ${app || 'your terminal app'}, then quit and reopen it`;
const SCREEN = 'Screen & System Audio Recording';

const plain = (s) => s.replace(/[\u200e\u200f\u2066-\u2069]/g, '').replace(/…/g, '...').replace(/\s+/g, ' ').trim();

/** Best match for `text=`, `id=` or `label=`. Part of a text matches only plain text, so "Save" never presses "Don't Save". */
function matches(elements, name, prefer = CONTROLS) {
  const [, kind, raw] = /^(text|id|label)=(.*)$/s.exec(name) || [null, 'text', name];
  const want = plain(raw);
  const found = [];
  for (const el of elements) {
    let score = -1;
    if (kind === 'id') score = el.id === raw ? 0 : -1;
    else {
      const texts = [...el.names, ...(kind === 'text' ? [el.value] : [])].map(plain);
      if (texts.includes(want)) score = 0;
      else if (texts.some((t) => t.toLowerCase() === want.toLowerCase())) score = 2;
      else if (want && !CONTROLS.includes(el.role) && texts.some((t) => t.toLowerCase().includes(want.toLowerCase()))) score = 4;
    }
    if (score >= 0) found.push({ el, score: score + (prefer.includes(el.role) ? 0 : 1) });
  }
  return found.sort((a, b) => a.score - b.score).map((f) => f.el);
}

const nameOf = (el) => (el.names[0] ? `text=${plain(el.names[0]).slice(0, 80)}` : el.id ? `id=${el.id}` : null);

function notFound(name, elements) {
  const names = [...new Set(elements.filter((el) => CONTROLS.includes(el.role)).map((el) => plain(el.names[0] || el.id)).filter(Boolean))];
  return new UserError(`"${name}" not found. On screen: ${names.slice(0, 12).join(', ') || 'no named controls'}`);
}

export async function openDriver(project, profile) {
  const conf = profile?.mac ?? profile;
  if (!conf?.app) throw new UserError('no Mac app in the app profile: run vm app set mac.app "<app name>"');
  const rights = await mac(['permissions']);
  if (!rights.accessibility) throw new UserError(`macOS blocks reading app windows: ${allow('Accessibility', rights.app)}`);

  // A path in the profile means the build of this project, not the installed app.
  const id = /\.app\/?$/.test(conf.app) ? path.resolve(project.root, conf.app) : conf.app;
  const app = await mac(['open', id]);
  const masks = conf.mask || [];
  let scale = 2;
  let lastRead;

  const tree = async () => {
    try {
      return await mac(['tree', app.pid]);
    } catch (err) {
      if (err.message === 'no-window') throw new UserError(`${app.name} has no open window`);
      throw err;
    }
  };

  async function until(ms, attempt) {
    const end = Date.now() + ms;
    for (;;) {
      try {
        return await attempt();
      } catch (err) {
        if (!(err instanceof UserError) || Date.now() > end) throw err;
        await sleep(100);
      }
    }
  }

  const locate = async (name, prefer) => {
    const { elements } = await tree();
    const [el] = matches(elements, name, prefer);
    if (!el) throw notFound(name, elements);
    return el;
  };

  // Tries again while the element is missing, disabled or moving.
  const use = (name, command, prefer, options) =>
    until(4000, async () => {
      const el = await locate(name, prefer);
      try {
        await mac([command, app.pid, el.path, el.names[0] || ''], options);
      } catch (err) {
        if (err.message === 'changed') throw new UserError(`"${name}" keeps moving`);
        if (['disabled', 'another window covers it', 'cannot type there'].includes(err.message)) throw new UserError(`"${name}": ${err.message}`);
        throw err;
      }
    });

  async function settle() {
    let before;
    for (let i = 0; i < 20; i++) {
      const now = JSON.stringify(await tree());
      if (now === before) return;
      before = now;
      await sleep(120);
    }
  }

  const driver = {
    async act([verb, a, b]) {
      if (verb === 'open') {
        const where = !a || a === conf.app ? [] : [/^[a-z][a-z0-9+.-]*:/i.test(a) ? a : projectFile(project, a)];
        await mac(['open', id, ...where]);
        await until(10_000, tree);
      } else if (verb === 'tap') await use(a, 'press');
      else if (verb === 'type') await use(a, 'type', FIELDS, { input: String(b ?? '') });
      else if (verb === 'key') await mac(['key', app.pid, a]);
      else if (verb === 'swipe') await mac(['swipe', app.pid, a]);
      else if (verb === 'wait') await (/^\d+$/.test(a) ? sleep(Number(a)) : until(10_000, () => locate(a)));
      else throw new UserError(`unknown action "${verb}": use open, tap, type, key, swipe or wait`);
      await settle();
    },

    async shot(file) {
      // Checked first, because screencapture itself would make macOS ask.
      const { screen, app: terminal } = await mac(['permissions']);
      if (!screen) throw new UserError(`macOS blocks pictures of app windows: ${allow(SCREEN, terminal)}`);
      const view = await tree();
      const tmp = `${file}.${process.pid}.tmp.png`;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        const result = await run('screencapture', [`-l${view.id}`, '-o', '-x', tmp], { timeout: 15_000 });
        if (result.code !== 0 || !fs.existsSync(tmp)) throw new UserError(`cannot take a picture of ${app.name}: ${result.err.trim() || 'no picture'}`);
        const header = fs.readFileSync(tmp).subarray(16, 24);
        const size = { width: header.readUInt32BE(0), height: header.readUInt32BE(4) };
        scale = size.width / view.box.w;
        const hidden = masks.flatMap((name) => matches(view.elements, name)).map((el) => pixels(el, view)).filter(Boolean).map((b) => `${b.x},${b.y},${b.w},${b.h}`);
        if (hidden.length) await mac(['cover', tmp, ...hidden]);
        fs.renameSync(tmp, file);
        return size;
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    },

    /** `last`: on the screen of the last text(), because the user may be on another one by now. */
    async box(name, last) {
      const view = last ? lastRead : await tree();
      const [el] = matches(view.elements, name);
      return el ? pixels(el, view) : null;
    },

    async text() {
      const view = await tree();
      lastRead = view;
      const masked = new Set(masks.flatMap((name) => matches(view.elements, name)));
      const lines = [`window "${view.title}"`];
      for (const el of view.elements) {
        const name = nameOf(el);
        const control = CONTROLS.includes(el.role);
        if (!name || (!control && !['AXStaticText', 'AXHeading', 'AXImage'].includes(el.role))) continue;
        if (masked.has(el) && !control) continue;
        const role = ROLES[el.role] || el.role.replace(/^AX/, '').toLowerCase();
        const value = el.secure || masked.has(el) ? '(hidden)' : control && el.value ? JSON.stringify(plain(el.value).slice(0, 120)) : '';
        lines.push(`${role} ${name}${el.id && !name.startsWith('id=') ? `  id=${el.id}` : ''}${value && ` = ${value}`}${el.enabled ? '' : ' (disabled)'}`);
      }
      return lines;
    },

    settle,

    async close() {
      if (app.started) await mac(['quit', app.pid]);
    },
  };

  function pixels(el, view) {
    const left = Math.max(el.box.x, view.box.x);
    const top = Math.max(el.box.y, view.box.y);
    const right = Math.min(el.box.x + el.box.w, view.box.x + view.box.w);
    const bottom = Math.min(el.box.y + el.box.h, view.box.y + view.box.h);
    if (right <= left || bottom <= top) return null;
    return {
      x: Math.round((left - view.box.x) * scale),
      y: Math.round((top - view.box.y) * scale),
      w: Math.round((right - left) * scale),
      h: Math.round((bottom - top) * scale),
    };
  }

  try {
    await until(15_000, tree);
    await settle();
  } catch (err) {
    await driver.close();
    throw err;
  }
  return driver;
}

export async function doctor() {
  try {
    const { screen, accessibility, app } = await mac(['permissions']);
    return [
      { name: 'Mac apps: read and press controls', ok: accessibility, ...(!accessibility && { fix: allow('Accessibility', app) }) },
      { name: 'Mac apps: pictures of windows', ok: screen, ...(!screen && { fix: allow(SCREEN, app) }) },
    ];
  } catch (err) {
    return [{ name: 'Mac apps: helper', ok: false, fix: err.message }];
  }
}
