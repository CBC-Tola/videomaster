import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CODE_ROWS, PLUGIN_ROOT, UserError, launchBrowser, load, packageFile, parseRange, pool, writeFile } from './lib.mjs';

const TEMPLATE = pathToFileURL(path.join(PLUGIN_ROOT, 'templates/scenes.html')).href;
const PAGES = 4;
const OUTPUT_ROWS = 18;
const FONTS = '-apple-system, "Helvetica Neue", "Khmer Sangam MN", "Khmer MN", "Noto Sans Khmer", sans-serif';

// ---------------------------------------------------------------- text

const escape = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const KHMER = /\p{Script=Khmer}/u;
const words = new Intl.Segmenter('km', { granularity: 'word' });

/** Chrome may cut a Khmer word at a line end, so every word is kept whole and a line can only break between them. */
function wholeWords(list) {
  const units = [];
  for (const word of list) {
    if (!units.length || /\s$/.test(units.at(-1)) || (/[\p{L}\p{N}]/u.test(word) && !word.startsWith('ៗ'))) units.push(word);
    else units[units.length - 1] += word;
  }
  return units.map((unit) => `<span class="w">${escape(unit.trimEnd())}</span>${/\s$/.test(unit) ? ' ' : ''}`).join('<wbr>');
}

const prose = (text) => (KHMER.test(text) ? wholeWords([...words.segment(text)].map((s) => s.segment)) : escape(text));

/** A point like "Prices: lib/pricing.js" shows the file name as code. */
const withCode = (text) =>
  text.split(/((?:[\w@.-]+\/)+[\w.-]*\w|\b[\w-]+\.(?:[cm]?[jt]sx?|json|vue|py|go|rb|php|java|kt|swift|dart|rs|cs|sql|ya?ml|html|s?css|sh|md)\b)/).map((part, i) => (i % 2 ? `<code>${escape(part)}</code>` : prose(part))).join('');

function captionHtml(caption) {
  if (!caption.some((w) => KHMER.test(w))) return escape(caption.some((w) => /\s/.test(w)) ? caption.join('') : caption.join(' '));
  return wholeWords(caption);
}

const partLabel = ({ n, of }, language) => (language === 'km' ? `<span class="w">ភាគទី ${n}</span> <span class="w">នៃ ${of}</span>` : `Part ${n} of ${of}`);

// ---------------------------------------------------------------- rows

const widthOf = (text) => [...text.replace(/\t/g, '    ')].length;

/** Cut highlighted HTML into lines, closing and reopening the spans that cross a line end. */
function splitHtml(html) {
  const open = [];
  return html.split('\n').map((line) => {
    const start = open.join('');
    for (const [tag] of line.matchAll(/<span[^>]*>|<\/span>/g)) {
      if (tag === '</span>') open.pop();
      else open.push(tag);
    }
    return start + line + '</span>'.repeat(open.length);
  });
}

/** Choose the rows to show: all, or as many as fit with the focus in the middle. */
function panelOf(lines, { focus, room, texts, what = '' }) {
  const first = focus && lines.length > room ? Math.max(0, Math.min(lines.length - room, Math.floor((focus[0] + focus[1]) / 2 - room / 2))) : 0;
  const start = focus ? Math.min(first, focus[0]) : 0;
  const rows = lines.slice(start, start + room).map((row, i) => ({ ...row, line: row.line ?? start + i + 1, on: Boolean(focus && start + i >= focus[0] && start + i <= focus[1]) }));
  return { rows, what, lit: rows.some((r) => r.on), above: start > 0, below: start + room < lines.length, longest: Math.max(20, ...texts.map(widthOf)) };
}

const highlighted = new Map();

function highlight(code, language) {
  const key = `${language}\n${code}`;
  if (!highlighted.has(key)) {
    const hljs = load('highlight.js');
    const html = hljs.getLanguage(language) ? hljs.highlight(code, { language, ignoreIllegals: true }).value : escape(code);
    highlighted.set(key, splitHtml(html));
  }
  return highlighted.get(key);
}

const OTHER_NAMES = { vue: 'xml', svelte: 'xml', astro: 'xml', prisma: 'graphql', tf: 'ini', zsh: 'bash', mts: 'typescript', cts: 'typescript', jsonc: 'json', makefile: 'makefile', dockerfile: 'dockerfile' };
const languageOf = (file) => {
  const name = path.basename(file).toLowerCase();
  const kind = name.includes('.') ? name.split('.').pop() : name;
  return OTHER_NAMES[kind] || kind;
};

function codeView({ file, lines, code, focus }, warnings) {
  const texts = code.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const [from, to] = lines ? parseRange(lines) : [1, texts.length];
  const shown = texts.slice(from - 1, to);
  const indent = Math.min(...shown.filter((t) => t.trim()).map((t) => /^[ \t]*/.exec(t)[0].length));
  const cut = Number.isFinite(indent) ? indent : 0;
  // Leading blanks are never inside a highlight span that starts later on the line, except in comments and templates.
  const strip = (html) => {
    const lead = /^(?:<span[^>]*>)*/.exec(html)[0];
    return lead + html.slice(lead.length).replace(new RegExp(`^[ \\t]{0,${cut}}`), '');
  };
  const range = focus === undefined ? null : parseRange(focus);
  const light = range && [range[0] - from, range[1] - from];
  const outside = light && (light[0] < 0 || light[1] >= shown.length);
  if (outside) warnings.push('focus is outside the picture');
  if (!light && shown.length > CODE_ROWS) warnings.push(`code does not fit (${shown.length} lines, room for ${CODE_ROWS})`);
  const html = highlight(texts.join('\n'), languageOf(file));
  const rows = shown.map((_, i) => ({ html: strip(html[from - 1 + i]), n: from + i, line: from + i }));
  return { file: escape(file), panel: panelOf(rows, { focus: outside ? null : light, room: CODE_ROWS, texts: shown.map((t) => t.slice(cut)) }) };
}

// ---------------------------------------------------------------- tree

const ICONS = {
  folder: '<svg viewBox="0 0 24 24"><path d="M2.5 5.5h6.5l2.5 3h10v11h-19z"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M5 2.5h9l5 5v14H5zM14 2.5v5h5"/></svg>',
};

function treeView({ paths, focus }, project, warnings) {
  const clean = (p) => path.normalize(p).replace(/\/$/, '');
  const root = new Map();
  for (const p of paths.map(clean)) {
    let level = root;
    for (const name of p.split('/')) {
      if (!level.has(name)) level.set(name, new Map());
      level = level.get(name);
    }
  }
  const target = focus && clean(focus);
  const rows = [];
  const walk = (level, depth, parent) => {
    for (const [name, children] of level) {
      const full = parent ? `${parent}/${name}` : name;
      const folder = children.size > 0 || fs.statSync(path.join(project.root, full), { throwIfNoEntry: false })?.isDirectory();
      rows.push({ full, text: ' '.repeat(depth * 3 + 3) + name, near: Boolean(target?.startsWith(`${full}/`)), lead: '<span class="in"></span>'.repeat(depth) + ICONS[folder ? 'folder' : 'file'], html: escape(name) + (folder ? '/' : '') });
      walk(children, depth + 1, full);
    }
  };
  walk(root, 0, '');
  const at = rows.findIndex((r) => r.full === target);
  if (target && at < 0) warnings.push(`focus "${focus}" is not in the tree`);
  if (at < 0 && rows.length > OUTPUT_ROWS) warnings.push(`tree does not fit (${rows.length} rows, room for ${OUTPUT_ROWS})`);
  return { panel: panelOf(rows, { focus: at < 0 ? null : [at, at], room: OUTPUT_ROWS, texts: rows.map((r) => r.text) }) };
}

// ---------------------------------------------------------------- terminal

const CUBE = [0, 95, 135, 175, 215, 255];
const color256 = (n) => {
  if (n < 16) return `var(--c${n % 8})`;
  if (n > 231) return `rgb(${Array(3).fill(8 + (n - 232) * 10)})`;
  return `rgb(${[CUBE[Math.floor((n - 16) / 36)], CUBE[Math.floor((n - 16) / 6) % 6], CUBE[(n - 16) % 6]]})`;
};

/** One entry per line: { html, text }. The colour state goes on over line ends. */
function ansiLines(lines) {
  let style = {};
  const apply = (codes) => {
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) style = {};
      else if (c === 1) style = { ...style, 'font-weight': 700 };
      else if (c === 2) style = { ...style, opacity: 0.65 };
      else if (c === 3) style = { ...style, 'font-style': 'italic' };
      else if (c === 4) style = { ...style, 'text-decoration': 'underline' };
      else if (c === 22) style = { ...style, 'font-weight': 400, opacity: 1 };
      else if (c === 23) style = { ...style, 'font-style': 'normal' };
      else if (c === 24) style = { ...style, 'text-decoration': 'none' };
      else if (c === 39) style = { ...style, color: 'inherit' };
      else if (c === 49) style = { ...style, background: 'none' };
      else if (c === 38 || c === 48) {
        const value = codes[i + 1] === 5 ? color256(codes[i + 2] ?? 0) : `rgb(${codes.slice(i + 2, i + 5)})`;
        i += codes[i + 1] === 5 ? 2 : 4;
        style = { ...style, [c === 38 ? 'color' : 'background']: value };
      } else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) style = { ...style, color: `var(--c${c % 10})` };
      else if ((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) style = { ...style, background: `color-mix(in srgb, var(--c${c % 10}) 30%, transparent)` };
    }
  };
  return lines.map((raw) => {
    const line = raw
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
      .replace(/\x1b\[[0-9;?]*[A-Za-ln-z]|\x1b[^[]/g, '')
      .replace(/\r+$/, '')
      .replace(/^[^]*\r/, '');
    let html = '';
    let text = '';
    line.split(/\x1b\[([0-9;]*)m/).forEach((part, i) => {
      if (i % 2) return apply((part || '0').split(';').map(Number));
      const plain = part.replace(/[\x00-\x08\x0b-\x1f]/g, '');
      if (!plain) return;
      text += plain;
      const css = Object.entries(style).map(([k, v]) => `${k}:${v}`).join(';');
      html += css ? `<span style="${css}">${escape(plain)}</span>` : escape(plain);
    });
    return { html, text };
  });
}

const exitLabel = (code) => (code ? `<span class="bad">exit ${code}</span>` : '');

function terminalView({ shot, focus }, warnings) {
  const lines = ansiLines(shot.lines);
  if (!lines.some((l) => l.text.trim())) warnings.push('picture is empty: the command printed nothing');
  let range = focus === undefined ? null : parseRange(focus).map((n) => n - 1);
  if (range && range[0] >= lines.length) {
    warnings.push(`focus is outside the picture: the output has ${lines.length} lines`);
    range = null;
  }
  if (!range && lines.length > OUTPUT_ROWS) warnings.push(`output does not fit (${lines.length} lines, room for ${OUTPUT_ROWS})`);
  const panel = panelOf(lines, { focus: range && [range[0], Math.min(range[1], lines.length - 1)], room: OUTPUT_ROWS, texts: lines.map((l) => l.text) });
  return { command: escape(shot.command), status: exitLabel(shot.code), panel };
}

// ---------------------------------------------------------------- api

/** Every value of a pretty-printed JSON text with its path and lines. Works on a text that was cut off. */
function jsonFields(lines) {
  const fields = [];
  const stack = [];
  let key = null;
  let keyLine = 0;
  const begin = (line) => {
    const top = stack.at(-1);
    const name = !top ? null : top.array ? String(top.count++) : key;
    const field = { path: [...(top?.path || []), ...(name === null ? [] : [name])], from: top && !top.array ? keyLine : line, to: line };
    if (name !== null) fields.push(field);
    return field;
  };
  lines.forEach((text, line) => {
    for (const { 0: token, index } of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]|[^\s{}[\],:"]+/g)) {
      if (token === '{' || token === '[') stack.push({ ...begin(line), array: token === '[', count: 0, field: fields.at(-1) });
      else if (token === '}' || token === ']') {
        const done = stack.pop();
        if (done?.path.length) done.field.to = line;
      } else if (token[0] === '"' && stack.length && !stack.at(-1).array && /^\s*:/.test(text.slice(index + token.length))) {
        key = token.slice(1, -1);
        keyLine = line;
      } else begin(line);
    }
  });
  for (const open of stack) if (open.path.length) open.field.to = lines.length - 1;
  return fields;
}

function findField(fields, focus) {
  const want = focus.replace(/^\$\.?/, '').replace(/\[(\w+)\]/g, '.$1').replace(/^\./, '').split('.');
  const ends = (p) => want.every((name, i) => p[p.length - want.length + i] === name);
  const named = (p) => p.filter((name) => !/^\d+$/.test(name));
  const shortest = (list) => list.sort((a, b) => a.path.length - b.path.length)[0];
  return fields.find((f) => f.path.join('.') === want.join('.')) || shortest(fields.filter((f) => ends(f.path))) || shortest(fields.filter((f) => ends(named(f.path))));
}

function bodyView(lines, focus, what) {
  const json = /^\s*[[{]/.test(lines[0] || '');
  const html = json ? highlight(lines.join('\n'), 'json') : lines.map(escape);
  return panelOf(html.map((h) => ({ html: h })), { focus, room: OUTPUT_ROWS, texts: lines, what });
}

function apiView({ shot, focus }, warnings) {
  const { method, path: route, status, ms, request, lines } = shot;
  let range = null;
  if (focus !== undefined) {
    const fields = jsonFields(lines);
    const field = findField(fields, String(focus));
    if (field) range = [field.from, field.to];
    else warnings.push(`focus "${focus}" is not in the response. Fields: ${[...new Set(fields.map((f) => f.path.join('.')))].slice(0, 12).join(', ') || 'none'}`);
  }
  if (!lines.some((l) => l.trim())) warnings.push('picture is empty: the response has no body');
  if (!range && lines.length > OUTPUT_ROWS) warnings.push(`response does not fit (${lines.length} lines, room for ${OUTPUT_ROWS})`);
  return {
    method: escape(method),
    path: escape(route),
    status: `<span class="${status < 400 ? 'good' : 'bad'}">${status}</span>${ms === undefined ? '' : `<span>${Math.round(ms)} ms</span>`}`,
    request: request ? bodyView(pretty(request).split('\n'), null, 'request ') : null,
    panel: bodyView(lines, range, ''),
  };
}

function pretty(text) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

// ---------------------------------------------------------------- pictures

/** Everything that needs Node (files, highlighting, text rules). The page only lays it out. */
function viewOf(project, data, warnings) {
  const { type, language, theme, part, scene, caption, shot } = data;
  const view = { type, language, theme, part, scene, avatar: data.avatar, title: prose(data.title || ''), partLabel: part && partLabel(part, language), caption: caption?.length ? captionHtml(caption) : null };
  if (type === 'title') return { ...view, sub: data.sub && prose(data.sub) };
  if (type === 'bullets') return { ...view, points: data.points.map(withCode), shown: data.shown ?? data.points.length };
  if (type === 'tree') return { ...view, ...treeView(data, project, warnings) };
  if (type === 'code') return { ...view, ...codeView(data, warnings) };
  if (type === 'terminal') return { ...view, ...terminalView(data, warnings) };
  if (type === 'api') return { ...view, ...apiView(data, warnings) };
  if (type === 'diagram') return { ...view, mermaid: data.mermaid, focus: data.focus };
  if (type === 'screen') return { ...view, wide: data.wide, shot: { ...shot, src: pathToFileURL(shot.image).href }, portrait: shot.height > shot.width };
  throw new UserError(`scene ${scene.n}: unknown type "${type}"`);
}

const openBrowser = () => launchBrowser({ args: ['--allow-file-access-from-files', '--force-color-profile=srgb', '--hide-scrollbars'] });

async function openPage(context) {
  const page = await context.newPage();
  await page.goto(TEMPLATE);
  return page;
}

const reason = (err) => err.message.replace(/^page\.evaluate: (?:\w*Error: )?/, '').split('\n')[0];

export async function renderJobs(project, jobs) {
  if (!jobs.length) return [];
  const browser = await openBrowser();
  try {
    const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
    let drawing;
    const diagrams = new Map();
    const diagramOf = (text, n) => {
      if (!diagrams.has(text)) {
        diagrams.set(text, (async () => {
          drawing ??= openPage(context).then(async (page) => {
            await page.addScriptTag({ path: packageFile('mermaid/dist/mermaid.min.js') });
            return page;
          });
          const page = await drawing;
          return page.evaluate(([t, f]) => diagram(t, f), [text, FONTS]).catch((err) => {
            throw new UserError(`scene ${n}: mermaid cannot read the diagram. ${reason(err)}`);
          });
        })());
        diagrams.get(text).catch(() => {});
      }
      return diagrams.get(text);
    };
    for (const { data } of jobs) if (data.type === 'diagram') diagramOf(data.mermaid, data.scene.n);

    const free = [];
    return await pool(jobs, PAGES, async ({ out, data }) => {
      const warnings = [];
      const view = viewOf(project, data, warnings);
      if (view.type === 'diagram') Object.assign(view, await diagramOf(data.mermaid, data.scene.n));
      const worker = free.pop() || (await openPage(context).then(async (page) => ({ page, cdp: await context.newCDPSession(page) })));
      const more = await worker.page.evaluate((v) => draw(v), view).catch((err) => {
        throw new UserError(`scene ${data.scene.n}: ${reason(err)}`);
      });
      // Twice as fast as page.screenshot(), because it skips the slow PNG compression.
      const { data: png } = await worker.cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
      free.push(worker);
      writeFile(out, Buffer.from(png, 'base64'));
      return { warnings: [...warnings, ...more] };
    });
  } finally {
    await browser.close();
  }
}

/** Where the narrator sits: beside the captions, under everything else. */
export const AVATAR = { size: 168, x: 1688, y: 896 };

/** The narrator's pictures as raw RGBA: six squares of AVATAR.size, three mouths with open eyes and three with closed eyes. */
export async function avatarFrames(who, theme) {
  const browser = await openBrowser();
  try {
    const page = await openPage(await browser.newContext());
    return Buffer.from(await page.evaluate(([w, light, size]) => avatarFrames(w, light, size), [who, theme === 'light', AVATAR.size]), 'base64');
  } finally {
    await browser.close();
  }
}

/** One JPEG with a small picture per beat, for a single look at the whole video. `narrator` is { who, theme } when the video has one. */
export async function contactSheet(project, pictures, out, narrator) {
  const browser = await openBrowser();
  try {
    const page = await openPage(await browser.newContext({ viewport: { width: 1600, height: 900 } }));
    const columns = Math.max(3, Math.min(6, Math.ceil(Math.sqrt(pictures.length))));
    const face = narrator && { ...AVATAR, who: narrator.who, light: narrator.theme === 'light' };
    const height = await page.evaluate(([p, c, n]) => sheet(p, c, n), [pictures.map((p) => ({ src: pathToFileURL(p.file).href, label: escape(p.label) })), columns, face]);
    await page.setViewportSize({ width: 1600, height });
    writeFile(out, await page.screenshot({ type: 'jpeg', quality: 80 }));
  } finally {
    await browser.close();
  }
}
