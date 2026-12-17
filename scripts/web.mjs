import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UserError, launchBrowser, load, projectFile, run, sleep, writeFile } from './lib.mjs';

const VIEW = { width: 1600, height: 900 };
const ROLES = ['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio', 'switch', 'option', 'menuitemcheckbox', 'menuitemradio', 'treeitem'];
const KEYS = { enter: 'Enter', return: 'Enter', esc: 'Escape', escape: 'Escape', tab: 'Tab', space: 'Space', backspace: 'Backspace', delete: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown' };
const BACKGROUND = ['eventsource', 'websocket', 'ping', 'media'];
const FREE = ['GET', 'HEAD', 'OPTIONS'];
const firstLine = (err) => err.message.split('\n')[0].replace(/^\w+(?:\.\w+)*: /, '');

// ---------------------------------------------------------------- functions that run inside the page

/** Resolves when fonts and visible images are loaded and the page stopped changing for a moment. */
async function pageQuiet() {
  await document.fonts.ready;
  const shown = [...document.images].filter((img) => !img.complete && img.getBoundingClientRect().top < innerHeight);
  await Promise.race([Promise.all(shown.map((img) => img.decode().catch(() => {}))), new Promise((r) => setTimeout(r, 3000))]);
  await new Promise((resolve) => {
    let timer = setTimeout(resolve, 60);
    const cap = setTimeout(resolve, 600);
    new MutationObserver((_, observer) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        clearTimeout(cap);
        observer.disconnect();
        resolve();
      }, 60);
    }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  for (const a of document.getAnimations()) {
    if (Number.isFinite(a.effect?.getComputedTiming().endTime)) a.finish();
  }
}

/** The visible page as a list of { role, name, css, value, flags, control }. */
function scanPage({ masked, typed }) {
  const items = [];
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const hidden = new Set(masked);
  const CONTROL = 'a[href],button,input,select,textarea,summary,[contenteditable=""],[contenteditable=true],[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=option],[role=combobox],[role=textbox]';
  const SECRET = /passw|passcode|secret|token|cvv|cvc|card-?num|one-time-code/i;

  const textOf = (el) => {
    const copy = el.cloneNode(true);
    copy.querySelectorAll('input,select,textarea,script,style').forEach((x) => x.remove());
    return clean(copy.textContent);
  };
  /** The text of an element, without the masked elements in it. */
  const read = (el) =>
    [...hidden].reduce((text, m) => {
      const secret = el.contains(m) && clean(m.innerText);
      return secret ? text.split(secret).join('(hidden)') : text;
    }, clean(el.innerText));
  const nameOf = (el, field) =>
    clean(el.getAttribute('aria-label')) ||
    clean((el.getAttribute('aria-labelledby') || '').split(' ').map((id) => id && document.getElementById(id)?.textContent).join(' ')) ||
    (el.labels?.length ? textOf(el.labels[0]) : '') ||
    (field ? clean(el.placeholder) : read(el) || clean(/^(submit|button|reset)$/.test(el.type) ? el.value : '') || clean(el.querySelector('img[alt]')?.alt)) ||
    clean(el.title);

  const only = (root, css) => root.querySelectorAll(css).length === 1;
  const q = (v) => `"${v.replace(/["\\]/g, '\\$&')}"`;
  // Generated ids change on every load.
  const idOf = (el) => (/^[a-z][\w-]*$/i.test(el.id) && !/\d{3,}$|^(radix|headlessui|mui|react-aria)-/i.test(el.id) ? el.id : '');
  const cssOf = (el) => {
    const root = el.getRootNode();
    if (idOf(el) && only(root, `#${el.id}`)) return `#${el.id}`;
    const tag = el.localName;
    const own = ['data-testid', 'data-id', 'name', 'href'].filter((a) => el.getAttribute(a)).map((a) => `${tag}[${a}=${q(el.getAttribute(a))}]`);
    const unique = own.find((css) => only(root, css));
    if (unique) return unique;
    const area = el.parentElement?.closest('[id]');
    const inside = area && idOf(area) && only(root, `#${area.id}`) && own.find((css) => only(area, css));
    if (inside) return `#${area.id} ${inside}`;
    const parent = el.parentElement;
    if (!parent || parent === document.body) return tag;
    const siblings = [...parent.children].filter((x) => x.localName === tag);
    return `${cssOf(parent)} > ${siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(el) + 1})` : tag}`;
  };

  const isHidden = (el) => [...hidden].some((m) => m.contains(el));
  const add = (el, role, name, more = {}) => items.push({ role, name: cut(name, 140), css: more.control || idOf(el) ? cssOf(el) : '', flags: [], ...more });

  function control(el) {
    const type = el.localName === 'input' ? el.type : el.localName;
    if (type === 'hidden') return;
    const toggle = ['checkbox', 'radio'].includes(type) || ['checkbox', 'radio', 'switch'].includes(el.getAttribute('role'));
    const field = !toggle && (['select', 'textarea'].includes(type) || (el.localName === 'input' && !['submit', 'button', 'reset', 'image'].includes(type)) || el.isContentEditable);
    const flags = [];
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') flags.push('disabled');
    if (el.checked || el.getAttribute('aria-checked') === 'true') flags.push('checked');
    if (el.getAttribute('aria-selected') === 'true' || (el.getAttribute('aria-current') || 'false') !== 'false') flags.push('current');
    let value;
    if (field) {
      const raw = type === 'select' ? clean(el.selectedOptions[0]?.text) : el.isContentEditable ? clean(el.innerText) : el.value;
      const secret = type === 'password' || typed.includes(raw) || SECRET.test(`${el.id} ${el.name} ${el.autocomplete}`) || isHidden(el);
      value = raw && (secret ? '(hidden)' : cut(clean(raw), 80));
      if (type === 'select') flags.push(`options: ${cut([...el.options].slice(0, 12).map((o) => clean(o.text)).join(', '), 200)}`);
    }
    const role = el.getAttribute('role') || (type === 'a' ? 'link' : type === 'select' ? 'select' : field ? 'field' : toggle ? type : 'button');
    add(el, role, isHidden(el) && !field ? '(hidden)' : nameOf(el, field), { control: true, field, value, flags });
  }

  function some(children, limit, what) {
    children.slice(0, limit).forEach(visit);
    if (children.length > limit) items.push({ role: `… ${children.length - limit} more ${what}`, name: '', css: '', flags: [] });
  }

  function visit(el) {
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'svg'].includes(el.nodeName) || el.getAttribute('aria-hidden') === 'true') return;
    const contents = getComputedStyle(el).display === 'contents';
    if (!contents && !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return;
    if (el.matches(CONTROL)) return control(el);
    if (isHidden(el)) return add(el, 'text', '(hidden)');
    if (el.nodeName === 'IMG') return el.alt ? add(el, 'image', clean(el.alt)) : undefined;
    const inner = el.querySelector(CONTROL);
    if (/^H[1-6]$/.test(el.nodeName) || el.getAttribute('role') === 'heading') {
      add(el, 'heading', read(el));
      return inner ? el.querySelectorAll(CONTROL).forEach(visit) : undefined;
    }
    if (el.nodeName === 'TBODY') return some([...el.rows], 5, 'rows');
    if (/^[UO]L$/.test(el.nodeName) && !el.closest('nav,header,aside')) return some([...el.children], 12, 'items');
    if (el.nodeName === 'TR') {
      add(el, 'row', clean([...el.cells].map(read).join(' | ')), { control: !!el.closest('tbody'), row: true });
      return inner ? el.querySelectorAll(CONTROL).forEach(visit) : undefined;
    }
    const children = [...(el.shadowRoot || el).children];
    const direct = clean([...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join(' '));
    if (direct && !inner) return add(el, 'text', read(el));
    const box = el.getBoundingClientRect();
    if (idOf(el) && children.length && box.width * box.height < 0.9 * innerWidth * innerHeight) add(el, el.localName === 'form' ? 'form' : 'area', '');
    if (direct && !el.matches('label')) add(el, 'text', direct);
    children.forEach(visit);
  }

  if (document.body) visit(document.body);
  return items;
}

/** A plain text block is as wide as the page: the place of its words inside it, or null. */
function textBox(el) {
  const style = getComputedStyle(el);
  if (el.children.length || !el.textContent.trim() || style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.borderStyle !== 'none') return null;
  const range = document.createRange();
  range.selectNodeContents(el);
  const [outer, words] = [el.getBoundingClientRect(), range.getBoundingClientRect()];
  return { x: words.x - outer.x - 4, y: words.y - outer.y, width: words.width + 8, height: words.height };
}

/** Same-origin links and the buttons that switch pages inside a menu. */
function scanLinks() {
  const shown = (el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  const name = (el) => (el.getAttribute('aria-label') || el.innerText || '').replace(/\s+/g, ' ').trim();
  const buttons = 'nav button,nav [role=button],[role=navigation] button,[role=tablist] button,[role=tab],aside nav li[onclick]';
  return {
    links: [...document.querySelectorAll('a[href]')]
      .filter((a) => shown(a) && a.origin === location.origin && !a.hasAttribute('download'))
      .map((a) => ({ url: a.pathname + a.search + (/^#!?\//.test(a.hash) ? a.hash : ''), name: name(a) })),
    buttons: [...new Set([...document.querySelectorAll(buttons)])]
      .filter((b) => shown(b) && !b.disabled && b.type !== 'submit' && !b.closest('form'))
      .map(name)
      .filter(Boolean),
  };
}

// ---------------------------------------------------------------- finding elements

const parse = (name) => {
  const [, kind, raw] = /^(text|id|label)=(.*)$/s.exec(String(name)) || [null, 'css', String(name)];
  return { kind, value: kind === 'css' ? raw : raw.trim().replace(/^(["'])(.*)\1$/s, '$2') };
};
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');

/** Locators from the best kind of match to the weakest. `loose` ones count only when they match once. */
function candidates(frame, name, forTyping) {
  const { kind, value } = parse(name);
  if (kind === 'css') return [{ at: frame.locator(value) }];
  if (kind === 'id') return [{ at: frame.locator(`[id=${JSON.stringify(value)}], [data-testid=${JSON.stringify(value)}]`) }];
  const field = (v, exact) => frame.getByLabel(v, { exact }).or(frame.getByPlaceholder(v, { exact }));
  const clickable = (v, exact) => ROLES.map((role) => frame.getByRole(role, { name: v, exact })).reduce((a, b) => a.or(b));
  const anyCase = new RegExp(`^\\s*${escape(value)}\\s*$`, 'i');
  const typing = [{ at: field(value, true) }, { at: field(anyCase) }, { at: field(value, false), loose: true }];
  if (kind === 'label') return [typing[0], { at: frame.getByTitle(value, { exact: true }).or(frame.getByAltText(value, { exact: true })) }, ...typing.slice(1)];
  const text = [
    { at: clickable(value, true) },
    { at: frame.getByText(value, { exact: true }) },
    typing[0],
    { at: clickable(anyCase) },
    { at: frame.getByText(anyCase) },
    { at: clickable(value, false), loose: true },
    { at: frame.getByText(value), loose: true },
  ];
  return forTyping ? [...typing, ...text] : text;
}

/** Index of the first element that is enabled and not covered, e.g. the one in an open dialog. */
const bestOf = (els) =>
  Math.max(0, els.findIndex((el) => {
    const r = el.getBoundingClientRect();
    const hit = el.getRootNode().elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return !el.disabled && hit && el.contains(hit);
  }));

// ---------------------------------------------------------------- driver

function makeDriver(context, first, { base, masks = [], allow, manual, close, name = 'the app' }) {
  let page = first;
  const pending = new Map();
  const typed = new Set();
  const refused = [];
  let guarded = false;
  let wrote = false;

  context.on('request', (r) => BACKGROUND.includes(r.resourceType()) || pending.set(r, Date.now()));
  context.on('requestfinished', (r) => pending.delete(r));
  context.on('requestfailed', (r) => pending.delete(r));
  const watch = (p) => {
    page = p;
    // Writes are checked by the plan, so a question like "Delete?" may be answered with yes. In walk mode the user answers.
    p.on('dialog', (d) => (manual ? undefined : d.accept().catch(() => {})));
    p.on('close', () => {
      page = context.pages().at(-1) || page;
    });
  };
  watch(first);
  context.on('page', watch);

  // A long poll must not hold the picture back.
  const busy = () => [...pending.values()].some((since) => Date.now() - since < 5000);

  async function settle() {
    const end = Date.now() + 8000;
    while (Date.now() < end) {
      if (busy()) {
        await sleep(20);
        continue;
      }
      try {
        await page.evaluate(pageQuiet);
        if (!busy()) return;
      } catch (err) {
        if (page.isClosed()) throw new UserError(`${name} closed its window`);
        // The page is loading a new document.
        if (!/context was destroyed|navigat|detached|Cannot find context/i.test(err.message)) throw err;
        await sleep(30);
      }
    }
  }

  const maskedIn = (frame) => masks.flatMap((m) => candidates(frame, m).filter((c) => !c.loose).map((c) => c.at));

  const scan = async () => {
    const all = [];
    for (const frame of page.frames()) {
      try {
        const masked = [];
        for (const at of maskedIn(frame)) masked.push(...(await at.elementHandles()));
        all.push(...(await frame.evaluate(scanPage, { masked, typed: [...typed] })));
      } catch (err) {
        if (frame === page.mainFrame()) throw err;
      }
    }
    return all;
  };

  async function notFound(wanted) {
    const names = [...new Set((await scan()).filter((i) => i.control && !i.row).map((i) => i.name || i.css))];
    if (names.includes(wanted)) return new UserError(`"${wanted}" is a text, not a CSS selector: write "text=${wanted}"`);
    return new UserError(`"${wanted}" not found. On screen: ${names.slice(0, 12).map((n) => n.slice(0, 40)).join(', ') || 'no buttons, links or fields'}`);
  }

  async function lookup(wanted, forTyping) {
    for (const frame of page.frames()) {
      for (const { at, loose } of candidates(frame, wanted, forTyping)) {
        const shown = at.filter({ visible: true });
        let n;
        try {
          n = await shown.count();
        } catch (err) {
          if (/selector|Unexpected token/i.test(err.message)) throw new UserError(`"${wanted}" is not a valid CSS selector. For a text write "text=${wanted}"`);
          if (/destroyed|detached|navigat/i.test(err.message)) break;
          throw err;
        }
        if (n === 1) return shown.first();
        if (n > 1 && !loose) return shown.nth(await shown.evaluateAll(bestOf));
      }
    }
    return null;
  }

  async function find(wanted, ms, forTyping) {
    const end = Date.now() + ms;
    for (;;) {
      const found = await lookup(wanted, forTyping);
      if (found) return found;
      if (Date.now() > end) throw await notFound(wanted);
      await sleep(80);
    }
  }

  async function use(wanted, fn) {
    try {
      await fn();
    } catch (err) {
      if (err instanceof UserError) throw err;
      const cover = /(<[^>]+>).*intercepts pointer events/.exec(err.message);
      const why = cover ? `${cover[1].slice(0, 80)} covers it` : /element is not enabled/.test(err.message) ? 'it is disabled' : /not editable|not an <input>/.test(err.message) ? 'it is not a field' : /not stable/.test(err.message) ? 'it keeps moving' : firstLine(err);
      throw new UserError(`"${wanted}" cannot be used: ${why}`);
    }
  }

  const actions = {
    async open(where) {
      const url = base ? new URL(where, base).href : where;
      if (base && !/^https?:/.test(url)) throw new UserError(`"${where}" is not a page of the app`);
      let response;
      try {
        response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      } catch (err) {
        if (/ERR_ABORTED|Download is starting/.test(err.message)) throw new UserError(`"${where}" is a download, not a page`);
        throw new UserError(`cannot open ${url}: ${/ERR_CONNECTION/.test(err.message) ? 'the app does not answer' : firstLine(err)}`);
      }
      if (response && response.status() >= 400) throw new UserError(`cannot open "${where}": the app answered ${response.status()}`);
    },
    async tap(el) {
      const at = await find(el, 4000);
      await use(el, () => at.click({ timeout: 4000 }));
    },
    async type(el, text = '') {
      const at = await find(el, 4000, true);
      await use(el, async () => {
        const [tag, type] = await at.evaluate((e) => [e.localName, e.type]);
        if (tag === 'select') {
          const options = await at.evaluate((e) => [...e.options].map((o) => [o.text.trim(), o.value]));
          const index = options.findIndex((o) => o.includes(String(text)));
          if (index < 0) throw new UserError(`"${el}" has no option "${text}". Options: ${options.slice(0, 12).map((o) => o[0]).join(', ')}`);
          return at.selectOption({ index }, { timeout: 4000 });
        }
        if (type === 'password') typed.add(String(text));
        return at.fill(String(text), { timeout: 4000 });
      });
    },
    async key(key) {
      if (/^back$/i.test(key)) return page.goBack();
      const combo = key.split(/\+(?=.)/).map((k) => KEYS[k.toLowerCase()] || ({ cmd: 'Meta', command: 'Meta', ctrl: 'Control' })[k.toLowerCase()] || k).join('+');
      await page.keyboard.press(combo).catch(() => {
        throw new UserError(`unknown key "${key}": use a name like Enter, Escape, Tab or ArrowDown`);
      });
    },
    async swipe(direction) {
      const { w, h } = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
      const [x, y] = { up: [0, 0.7], down: [0, -0.7], left: [0.7, 0], right: [-0.7, 0] }[direction] || [];
      if (x === undefined) throw new UserError(`cannot swipe "${direction}": use up, down, left or right`);
      await page.mouse.move(w / 2, h / 2);
      await page.mouse.wheel(x * w, y * h);
    },
    wait: (what) => (/^\d+$/.test(what) ? sleep(Number(what)) : find(what, 10_000)),
  };

  return {
    async act([verb, ...args]) {
      if (!Object.hasOwn(actions, verb)) throw new UserError(`unknown action "${verb}": use ${Object.keys(actions).join(', ')}`);
      refused.length = 0;
      try {
        await actions[verb](...args);
        await settle();
      } catch (err) {
        // A refused request is the reason why the next thing did not appear.
        if (!refused.length) throw err;
      }
      if (refused.length) throw refused[0];
    },

    async shot(file) {
      const mask = page.frames().flatMap(maskedIn);
      const png = await page.screenshot({ animations: 'disabled', mask, maskColor: '#8b93a1' });
      writeFile(file, png);
      return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    },

    async reveal(wanted) {
      const at = await find(wanted, 2000);
      await at.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
      await settle();
    },

    async box(wanted) {
      const at = await lookup(wanted);
      const box = await at?.boundingBox();
      if (!box) return null;
      const tight = await at.evaluate(textBox);
      if (tight) Object.assign(box, { x: box.x + tight.x, y: box.y + tight.y, width: tight.width, height: tight.height });
      const view = await page.evaluate(() => ({ w: innerWidth, h: innerHeight, scale: devicePixelRatio }));
      const x = Math.max(0, box.x);
      const y = Math.max(0, box.y);
      const w = Math.min(view.w, box.x + box.width) - x;
      const h = Math.min(view.h, box.y + box.height) - y;
      if (w < 1 || h < 1) return null;
      return Object.fromEntries(Object.entries({ x, y, w, h }).map(([k, v]) => [k, Math.round(v * view.scale)]));
    },

    async text() {
      const items = await scan();
      const times = {};
      for (const i of items) if (i.name) times[i.name] = (times[i.name] || 0) + 1;
      const lines = [];
      let texts = null;
      for (const { role, name: label, css, value, flags, control, field, row } of items) {
        // Plain texts next to each other share a line: "text Subtotal | $31.50".
        if (role === 'text' && !css) {
          if (texts !== null && lines[texts].length + label.length < 160) lines[texts] += ` | ${label}`;
          else texts = lines.push(`text ${label}`) - 1;
          continue;
        }
        texts = null;
        const unique = label && !label.endsWith('…') && times[label] === 1;
        const shown = row ? label : !label ? '' : control || (unique && role !== 'text') ? `${field ? 'label' : 'text'}=${label}` : label;
        const at = css.startsWith('#') || !unique || row ? css : '';
        lines.push([role, shown, at && ` ${at}`, value && `= ${value}`, flags.length && `(${flags.join('; ')})`].filter(Boolean).join(' '));
      }
      return lines.length > 120 ? [...lines.slice(0, 120), `… ${lines.length - 120} more lines`] : lines;
    },

    async info() {
      const url = new URL(page.url());
      return { url: url.pathname + url.search + url.hash, title: await page.title() };
    },
    links: () => page.evaluate(scanLinks),
    cookies: async () => (await context.cookies(base)).map((c) => `${c.name}=${c.value}`).join('; '),
    closed: () => page.isClosed(),
    wrote: () => wrote,
    settle,
    close,

    async guard() {
      if (guarded || !allow) return;
      guarded = true;
      await context.route('**/*', (route) => {
        const request = route.request();
        if (FREE.includes(request.method())) return route.continue();
        try {
          const { origin, pathname } = new URL(request.url());
          allow(`${request.method()} ${origin === new URL(base).origin ? '' : origin}${pathname}`);
          wrote = true;
          return route.continue();
        } catch (err) {
          // Nothing on the page depends on a beacon.
          if (request.resourceType() !== 'ping') refused.push(err);
          // After an empty answer to a form the browser stays on the page, instead of an error page.
          return request.isNavigationRequest() ? route.fulfill({ status: 204 }) : route.abort('blockedbyclient');
        }
      });
    },
  };
}

async function openWeb(project, conf, { allow, visible }) {
  const { ensureApp } = await import('./project.mjs');
  const opening = launchBrowser({ headless: !visible, handleSIGINT: false });
  const [app, browser] = await Promise.allSettled([ensureApp(project), opening]);
  if (browser.status === 'rejected') throw browser.reason;
  const close = () => browser.value.close();
  try {
    if (app.status === 'rejected') throw app.reason;
    const { url } = app.value;
    const context = await browser.value.newContext({
      viewport: visible ? { width: 1280, height: 720 } : VIEW,
      deviceScaleFactor: 2,
      reducedMotion: 'reduce',
      // A service worker could send requests that the check below never sees.
      serviceWorkers: 'block',
    });
    const driver = makeDriver(context, await context.newPage(), { base: url, masks: conf.mask, allow, manual: visible, close });
    const login = conf.login || [];
    if (login[0]?.[0] !== 'open') await driver.act(['open', url]);
    for (const [i, action] of login.entries()) {
      try {
        await driver.act(action);
      } catch (err) {
        if (err instanceof UserError) throw new UserError(`login step ${i + 1}: ${err.message}`);
        throw err;
      }
    }
    await driver.guard();
    return driver;
  } catch (err) {
    await close();
    throw err;
  }
}

async function electronCommand(project, file) {
  const full = path.resolve(project.root, file);
  if (!fs.existsSync(full)) throw new UserError(`mac.electron "${file}" does not exist`);
  if (/\.app\/?$/.test(full)) {
    const name = await run('plutil', ['-extract', 'CFBundleExecutable', 'raw', path.join(full, 'Contents/Info.plist')]);
    if (name.code !== 0) throw new UserError(`"${file}" is not a Mac app`);
    return { executablePath: path.join(full, 'Contents/MacOS', name.out.trim()), args: [] };
  }
  if (!fs.statSync(full).isDirectory() && !/\.([cm]?[jt]s|json)$/.test(full)) return { executablePath: full, args: [] };
  // Read the path by hand: require('electron') downloads the program when it is missing.
  try {
    const dir = path.dirname(createRequire(path.join(project.root, 'package.json')).resolve('electron/package.json'));
    const executablePath = path.join(dir, 'dist', fs.readFileSync(path.join(dir, 'path.txt'), 'utf8').trim());
    fs.accessSync(executablePath);
    return { executablePath, args: [/\.json$/.test(full) ? path.dirname(full) : full] };
  } catch {
    throw new UserError('Electron is not installed in this project: run npm install there');
  }
}

async function openElectron(project, conf) {
  const { _electron } = load('playwright-core');
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
  let app;
  let ended;
  try {
    const command = await electronCommand(project, conf.electron);
    // When the program ends at once, playwright also rejects a promise that nobody can catch.
    const early = new Promise((_, reject) => process.on('unhandledRejection', (ended = reject)));
    app = await Promise.race([_electron.launch({ ...command, cwd: project.root, env, timeout: 30_000 }), early]);
    const driver = makeDriver(app.context(), await app.firstWindow({ timeout: 20_000 }), { masks: conf.mask, close: () => app.close(), name: conf.electron });
    const { act } = driver;
    driver.act = ([verb, ...args]) => {
      if (verb === 'open' && !/^\w[\w+.-]*:/.test(args[0])) throw new UserError(`["open", "${args[0]}"] needs a full URL in an Electron app: tap through the app instead`);
      if (verb === 'open' && /^file:/i.test(args[0])) projectFile(project, fileURLToPath(args[0]));
      return act([verb, ...args]);
    };
    await driver.settle();
    return driver;
  } catch (err) {
    await app?.close();
    if (err instanceof UserError) throw err;
    throw new UserError(`cannot start ${conf.electron}: ${firstLine(err)}`);
  } finally {
    if (ended) process.off('unhandledRejection', ended);
  }
}

/**
 * options: allow(run) throws for a write that is not approved · visible opens a window · electron drives profile.mac.electron
 */
export async function openDriver(project, profile, options = {}) {
  if (options.electron) return openElectron(project, profile.mac);
  if (!profile?.web?.url) throw new UserError('no web app in the app profile: run vm app set web.url <url>');
  return openWeb(project, profile.web, options);
}
