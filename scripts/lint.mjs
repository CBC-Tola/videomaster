import fs from 'node:fs';
import path from 'node:path';
import { BEAT_SECONDS, CODE_ROWS, UserError, clock, isLocal, isObject, listFiles, loadStoryboard, parseRange, projectFile, readJson, readObject, settings, staleFiles } from './lib.mjs';
import { estimateSeconds, speakable, wordsFor } from './voice.mjs';

const FOCUS_LINES = 12;

const BOARD_FIELDS = ['title', 'language', 'from', 'scenes'];
const SCENES = {
  title: { fields: ['sub'], beat: [] },
  bullets: { fields: ['points'], beat: [] },
  tree: { fields: ['paths'], beat: ['focus'] },
  code: { fields: ['file', 'lines'], beat: ['focus'] },
  diagram: { fields: ['mermaid'], beat: ['focus'] },
  screen: { fields: ['target'], beat: ['do', 'mark', 'shot'] },
  terminal: { fields: ['run'], beat: ['focus'] },
  api: { fields: ['request', 'body'], beat: ['focus'] },
};
const TARGETS = ['web', 'android', 'ios', 'mac'];
const ACTIONS = {
  open: '["open", where]',
  tap: '["tap", element]',
  type: '["type", element, text]',
  key: '["key", name]',
  swipe: '["swipe", "up" | "down" | "left" | "right"]',
  wait: '["wait", element or milliseconds]',
};
const OTHER_WORDS = { click: 'tap', press: 'tap', touch: 'tap', fill: 'type', input: 'type', enter: 'type', write: 'type', goto: 'open', navigate: 'open', visit: 'open', launch: 'open', scroll: 'swipe', sleep: 'wait', pause: 'wait', hit: 'key' };

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const squash = (v) => String(v).trim().replace(/\s+/g, ' ');
const list = (items, max = 20) => items.slice(0, max).join(', ') + (items.length > max ? `, … (${items.length} in all)` : '');

// ---------------------------------------------------------------- approval

const approvedRuns = (project) => {
  const { runs = [] } = readObject(project.plan);
  if (!Array.isArray(runs)) throw new UserError('plan.json: "runs" must be a list of strings');
  return runs.map(asRun);
};

/** A new line starts a new command, so it must not count as a space. */
const asRun = (run) => String(run).trim().replace(/[ \t]+/g, ' ');

/** The entry of plan.json "runs" that a web app on another computer needs, or null. */
export const remoteRun = (url) => (isLocal(new URL(url).hostname) ? null : `web ${new URL(url).origin}`);

/** Refuse a command, write or app that the user did not approve in the plan. */
export function assertApproved(project, run) {
  if (!approvedRuns(project).includes(asRun(run))) throw new UserError(`not approved: "${asRun(run)}" is not in plan.json runs`);
}

// ---------------------------------------------------------------- secrets

const TOKENS = [
  [/-----BEGIN (?:[A-Z]+ ){0,3}PRIVATE KEY/, 'a private key'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, 'an AWS access key'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{30,})/, 'a GitHub token'],
  [/\bglpat-[\w-]{20,}/, 'a GitLab token'],
  [/\bxox[abeprs]-[\w-]{10,}/, 'a Slack token'],
  [/\b(?:[sr]k_(?:live|test)_|whsec_)[A-Za-z0-9]{10,}/, 'a Stripe key'],
  [/\bsk-(?=[\w-]*\d)[A-Za-z0-9][\w-]{20,}/, 'an AI service key'],
  [/\bAIza[\w-]{35}/, 'a Google API key'],
  [/\bya29\.[\w-]{20,}/, 'a Google access token'],
  [/\bnpm_[A-Za-z0-9]{36}/, 'an npm token'],
  [/\bhf_[A-Za-z0-9]{30,}/, 'a Hugging Face token'],
  [/\bSG\.[\w-]{16,}\.[\w-]{16,}/, 'a SendGrid key'],
  [/\b\d{8,10}:AA[\w-]{32,}/, 'a Telegram bot token'],
  [/\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]+/, 'a JWT'],
  [/\bBearer\s+(?=[\w.~+/-]*\d)[\w.~+/-]{16,}/i, 'a bearer token'],
  [/\b(?:Set-)?Cookie["']?\s*[:=]\s*["']?[\w.-]+=(?=[\w%.+/-]*\d)[\w%.+/-]{16,}/i, 'a session cookie'],
  [/\bAuthorization["']?\s*[:=]\s*["'`]?Basic\s+[A-Za-z0-9+/]{8,}/i, 'a login in an Authorization header'],
];
const PLACEHOLDER = /example|placeholder|redacted|change.?me|your[-_ ]|x{4,}|\*{3}|•{3}|\.{3}|(.)\1{7,}/i;

const PASS = 'pass(?:word|wd|phrase|code)|pwd|secret(?:[_-]?key)?(?:[_-]?base)?';
const NAME = `(?:${PASS}|(?<![a-z])pass(?![a-z])|(?:api|app|access|private|auth|encryption|signing|master)[_-]?key|(?<!page[_-]?|cursor[_-]?)token|credentials?)\\d?`;
const QUOTED = `(["'\`])((?:\\\\.|(?!\\2).){3,200}?)\\2`;
const ASSIGNMENTS = [
  // password: 'x' · PASSWORD = process.env.PASSWORD || 'x' · password === 'x' · getenv("SECRET", "x")
  { quoted: true, re: new RegExp(`(${NAME})["'\`\\]]*(?:\\s*:\\s*\\w+(?=\\s*=))?\\s*(?:=>|:=|[=!]==?|=|:|\\|\\||\\?\\?)\\s*(?:[\\w.$]{1,80}\\s*(?:\\|\\||\\?\\?)\\s*|[\\w.$]{0,40}env[\\w.$]{0,40}\\(\\s*["'][^"']{1,80}["']\\s*,\\s*)?${QUOTED}`, 'gi') },
  { quoted: true, re: new RegExp(`env[\\w.$]{0,40}\\(\\s*["'][^"']{0,60}?(${NAME})["']\\s*,\\s*${QUOTED}`, 'gi') },
  { env: true, re: /(?<![\w-])([A-Z][A-Z0-9_]{1,60})=()([^\s"'`$();]+)/g },
  { re: new RegExp(`(${NAME})(?:["']?:\\s+|=)()([^\\s"'\`,;(){}\\[\\]<>|&]+)(?=\\s|$)(?!\\s*[,;)}\\]])`, 'gi') },
  { re: new RegExp(`[?&][\\w-]{0,40}(${NAME})=()([^&\\s"'\`#]+)`, 'gi') },
  { flag: true, re: new RegExp(`--[\\w-]{0,40}(${NAME})(?:=|\\s+)["']?()([^\\s"'\`]+)`, 'gi') },
  { prose: true, re: new RegExp(`(${NAME})\\s*(?:is|គឺ)\\s*["'“]?()([\\w!@#$%^&*-]+)`, 'gi') },
];
const PLAIN_WORDS = /^(?:string|text|varchar|number|boolean|required|optional|hidden|none|null|undefined|true|false|invalid|missing|expired|wrong|bearer|basic|digest|jwt|csrf|invisible|visible|local|include|omit|same-origin|on|off)$/i;
const FIELD_NAME = new RegExp(`^(?:(?:new|old|current|confirm|repeat|forgot|reset|change|user|client|api|app|x|id|access|auth|refresh|db|login|csrf|bearer)[-_]?)*(?:${PASS}|pass|key|token|credentials?)$`, 'i');
const ALGORITHM = /^(?:sha|md|base|utf|aes|rs|hs|es|ps|ed|oauth|argon|pbkdf)[-_]?\d[\w-]*$/i;
const VARIABLE = /^(?:[A-Za-z_$][\w$]*(?:\.[\w$]+)+|[A-Za-z_$]+[0-9]{1,2})$/;

function isSecretValue(name, value, kind) {
  if (PLACEHOLDER.test(value) || PLAIN_WORDS.test(value) || FIELD_NAME.test(value) || ALGORITHM.test(value)) return false;
  // Human text, templates, selectors, paths, names of environment variables, translation keys.
  if (/\s|^[<{$%[:#./]|\$\{|^\w+:\/\/|^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$|^[a-z]+(?:\.[a-zA-Z]+)+$/.test(value)) return false;
  const mixed = value.length >= 6 && /\d/.test(value) && /[a-z]/i.test(value);
  const isPass = new RegExp(`(?:${PASS})\\d?$`, 'i').test(name);
  if (kind.quoted || kind.env || kind.flag) return value.length >= 3 && (isPass || mixed || value.length >= 20);
  return (kind.prose || !VARIABLE.test(value)) && (mixed || (isPass && /^\d{3,}$/.test(value)));
}

function secretsIn(line) {
  const found = [];
  for (const [re, what] of TOKENS) {
    const m = re.exec(line);
    if (m && !PLACEHOLDER.test(m[0])) found.push(what);
  }
  for (const { re, ...kind } of ASSIGNMENTS) {
    for (const m of line.matchAll(re)) {
      if (kind.env && !new RegExp(`${NAME}$`, 'i').test(m[1])) continue;
      if (!isSecretValue(m[1], m[3], kind)) continue;
      const before = /[\w$.-]*$/.exec(line.slice(Math.max(0, m.index - 40), m.index))[0];
      found.push(`the value of ${(before + m[0].slice(m[0].indexOf(m[1]), m[0].indexOf(m[1]) + m[1].length)).replace(/^[-.$]+/, '')}`);
    }
  }
  const url = /\b[a-z][a-z0-9+.-]{1,20}:\/\/([^\s:/@"'`]{1,80}):([^\s@/"'`]{3,100})@/i.exec(line);
  if (url && url[1] !== url[2] && !/^[<{$%*[]|\$\{/.test(url[2]) && !PLACEHOLDER.test(url[2]) && !FIELD_NAME.test(url[2])) found.push('a password in a URL');
  const input = /<input\b(?=[^>]*\btype=["']?password)[^>]*\bvalue=["']([^"'{$]{3,})["']/i.exec(line);
  if (input) found.push('the value of a password field');
  if (/\bcurl\b.*\s(?:-u|--user)[\s=]+["']?[^\s:"'$]+:[^\s"'$]+/.test(line)) found.push('a password in a curl command');
  return [...new Set(found)];
}

/** The passwords in the app profile that do not look like normal words. */
export function knownSecrets(project) {
  const { login = [], env = {} } = readObject(project.app).web || {};
  const values = [
    ...login.filter(([verb, element]) => verb === 'type' && /pass|pwd|secret/i.test(element)).map((action) => action[2]),
    ...Object.entries(env).filter(([key]) => new RegExp(`${NAME}$`, 'i').test(key)).map(([, value]) => value),
  ];
  return values.map(String).filter((value) => value.length >= 5 && /\d/.test(value) && /[a-z]/i.test(value));
}

const holds = (line, value) => ` ${line} `.split(value).some((before, i, parts) => i + 1 < parts.length && /\W$/.test(before) && /^\W/.test(parts[i + 1]));

/** Reasons why a text must not be shown or spoken. Never contains the secret itself. */
export function findSecrets(text, known = []) {
  const lines = String(text ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n');
  const reasons = (line) => (known.some((value) => holds(line, value)) ? ['a password of the app profile'] : secretsIn(line));
  return lines.flatMap((line, i) => reasons(line).map((what) => (lines.length > 1 ? `line ${i + 1}: ${what}` : what)));
}

export const safeLines = (lines, known) => lines.map((line) => (findSecrets(line, known).length ? '(hidden: looks like a secret)' : line));

const SAFE_ENV = /\.(?:example|sample|template|dist)$/i;
const secretFile = (file) => {
  const name = path.basename(file);
  return (/^\.env(?:\.|$)/i.test(name) && !SAFE_ENV.test(name)) || /\.(?:pem|key|p12|pfx|jks|keystore)$|^id_(?:rsa|dsa|ecdsa|ed25519)$|^\.(?:npmrc|netrc|pgpass)$/i.test(name);
};
const printsEnv = (command) =>
  /(?:^|[;&|]\s*)(?:printenv|env)\s*(?:$|[;&|])/.test(command) ||
  (/\b(?:cat|less|more|head|tail|bat|grep|rg|awk|sed|nl|strings)\b/.test(command) && command.split(/[\s"'<>|;&]+/).some((word) => word && secretFile(word)));

// ---------------------------------------------------------------- nearest names

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

function nearest(name, names) {
  const want = String(name).toLowerCase();
  let best = null;
  for (const n of names) {
    const d = distance(want, n.toLowerCase());
    if (d < want.length && d <= Math.ceil(want.length / 3) && (!best || d < best.d)) best = { n, d };
  }
  return best?.n;
}

const unknownFields = (object, allowed) =>
  Object.keys(object)
    .filter((k) => !allowed.includes(k))
    .map((k) => `unknown field "${k}". ${nearest(k, allowed) ? `Did you mean "${nearest(k, allowed)}"?` : `Allowed: ${allowed.join(', ')}`}`);

// ---------------------------------------------------------------- mermaid

const DIAGRAMS = /^(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram|erDiagram|journey|gantt|pie|mindmap|timeline|gitGraph|quadrantChart|architecture|block|C4\w+|requirementDiagram|sankey|xychart|kanban|packet|radar|treemap)/;

const mermaidBody = (text) => text.replace(/^\s*---\n[\s\S]*?\n---\n/, '').replace(/%%.*/g, '').trim();

/** The node ids of a flowchart, or null for another kind of diagram. */
function nodeIds(text) {
  const body = mermaidBody(text);
  if (!/^(?:flowchart|graph)\b/.test(body)) return null;
  let code = body.replace(/^(?:flowchart|graph)(?:-elk)?[ \t]*(?:TB|TD|BT|RL|LR)?/, '').replace(/"[^"]*"/g, '').replace(/@\{[^}]*\}/g, '');
  for (let before; before !== code; ) {
    before = code;
    code = code.replace(/\([^()\n]*\)|\[[^[\]\n]*\]|\{[^{}\n]*\}/g, '');
  }
  const ids = new Set();
  for (const line of code.split(/[\n;]/)) {
    const group = /^\s*subgraph\s+(\S+)\s*$/.exec(line);
    if (group) ids.add(group[1]);
    if (/^\s*(?:subgraph|end|direction|classDef|class|style|linkStyle|click|accTitle:?|accDescr:?)(?:\s|$)/.test(line)) continue;
    line
      .replace(/([\w-])>[^\]]*\]/g, '$1')
      .replace(/\|[^|]*\|/g, ' ')
      .replace(/:::[\w-]+/g, '')
      .replace(/(?<![-=.])(?:--|==|-\.)\s+.*?(?:--+[>xo]?|==+[>xo]?|\.+-[>xo]?)/g, ' & ')
      .split(/(?:<|\s[xo])?(?:-\.+-[>xo]?|-{2,}[>xo]?|={2,}[>xo]?|~{3,})|&|\s+/)
      .filter((id) => /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_./-]*$/u.test(id))
      .forEach((id) => ids.add(id));
  }
  return [...ids];
}

// ---------------------------------------------------------------- text

const ABBREVIATIONS = /\b(?:e\.g|i\.e|etc|vs|Mr|Mrs|Ms|Dr|No)\./g;
const countSentences = (text) =>
  text.replace(ABBREVIATIONS, '').split(/[។៕]+|[.!?…]+["'”’)]*(?=\s+["'“‘(]?[\p{Lu}\p{Lo}\p{N}]|\s*$)/u).filter((s) => /[\p{L}\p{N}]/u.test(s)).length;

const graphemes = (text) => [...new Intl.Segmenter('km').segment(text)].length;
const tooWordy = (text) => (/\p{Script=Khmer}/u.test(text) ? graphemes(text) > 60 : squash(text).split(' ').length > 10);

// ---------------------------------------------------------------- scenes

function lintAction(action, target) {
  if (!Array.isArray(action)) return `an action is a list like ${ACTIONS.tap}, not ${JSON.stringify(action)}`;
  const [word, ...args] = action;
  if (!Object.hasOwn(ACTIONS, word)) {
    const meant = (Object.hasOwn(OTHER_WORDS, word) && OTHER_WORDS[word]) || nearest(word, Object.keys(ACTIONS));
    return `unknown action "${word}". ${meant ? `Use ${ACTIONS[meant]}` : `Actions: ${Object.keys(ACTIONS).join(', ')}`}`;
  }
  const wrong = `${JSON.stringify(word === 'type' ? [word, args[0], '…'] : action)} is not right: write ${ACTIONS[word]}`;
  if (word === 'open' && !args.length && target !== 'web') return null;
  if (args.length !== (word === 'type' ? 2 : 1)) return wrong;
  const [first, text] = args;
  if (word === 'wait' && typeof first === 'number') return first > 0 && first <= 30_000 ? null : `wait ${first} ms: use 1 to 30000, or wait for an element`;
  if (!isText(first)) return wrong;
  if (word === 'type' && typeof text !== 'string' && typeof text !== 'number') return wrong;
  if (word === 'open' && target === 'web' && URL.canParse(first) && !/^https?:/i.test(first)) return `"${first}" is not a page of the app: write a path like ["open", "/orders"]`;
  if (word === 'swipe' && !['up', 'down', 'left', 'right'].includes(first)) return wrong;
  if (word === 'wait' && /^\d+$/.test(first)) return `write ["wait", ${first}] without quotes for milliseconds`;
  return ['tap', 'type', 'wait'].includes(word) ? lintElement(first, target) : null;
}

const lintElement = (name, target) =>
  target !== 'web' && !/^(?:text|id|label)=./.test(name) ? `element "${name}" on ${target} must be text=…, id=… or label=…` : null;

/** False when every picture of a screen scene was saved by vm walk: then no app is needed. */
const isLive = (scene) => scene.beats.some((beat) => beat.shot === undefined);

/** A screen that vm walk saved. "mark" is the name of an element that was on it, or [x, y, width, height]. */
export function walkShot(project, target, { shot: rel, mark }) {
  const image = path.resolve(project.work, String(rel));
  if (!image.startsWith(path.join(project.work, 'walk') + path.sep) || !fs.existsSync(image)) throw new UserError(`shot "${rel}" does not exist: run vm walk ${target}`);
  const { width, height, boxes = {}, url, title } = readJson(image.replace(/\.png$/, '.json'));
  let box = null;
  if (Array.isArray(mark)) {
    if (mark.length !== 4 || mark.some((n) => !Number.isFinite(n))) throw new UserError('"mark" must be [x, y, width, height]');
    const [x, y, w, h] = mark;
    box = { x, y, w, h };
    if (x < 0 || y < 0 || x + w > width || y + h > height) throw new UserError(`mark [${mark}] is outside the picture (${width}x${height})`);
  } else if (mark) {
    box = boxes[mark];
    if (!box) throw new UserError(`"${mark}" has no saved place in ${rel}. Use one of: ${Object.keys(boxes).slice(0, 12).join(', ')}, or [x, y, width, height]`);
  }
  return { kind: 'screen', target, image, width, height, mark: box, ...(url && { url }), ...(title && { title }) };
}

/** The entries of plan.json "runs" that a scene needs. */
function neededRun(scene, profile) {
  if (scene.type === 'terminal' && isText(scene.run)) return scene.run;
  if (scene.type === 'api') {
    const { method, pathname } = parseRequest(scene.request, profile) || {};
    return method && !['GET', 'HEAD'].includes(method) ? `${method} ${pathname}` : null;
  }
  if (scene.type === 'screen' && scene.target !== 'web' && isLive(scene)) {
    const app = profile[scene.target]?.electron || profile[scene.target]?.app;
    return app ? `${scene.target} ${app}` : null;
  }
  return null;
}

function parseRequest(request, profile) {
  const m = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ((?:https?:\/)?\/\S*)$/.exec(isText(request) ? squash(request) : '');
  const base = profile.web?.url || 'http://localhost';
  if (!m || !URL.canParse(m[2], base)) return null;
  const url = new URL(m[2], base);
  // The path as it was written: URL would escape characters that plan.json holds as they are.
  const pathname = m[2].replace(/^https?:\/\/[^/?#]*/, '').replace(/[?#].*/, '') || '/';
  return { method: m[1], pathname, sameOrigin: url.origin === new URL(base).origin };
}

/** What is wrong with a path of the project, or null. */
function lintPath(ctx, rel) {
  if (!isText(rel)) return 'a path must be text';
  let full;
  try {
    full = projectFile(ctx.project, rel);
  } catch (err) {
    return err.message;
  }
  if (!fs.existsSync(full)) {
    ctx.files ??= listFiles(ctx.project.root);
    const base = path.basename(rel).toLowerCase();
    const folders = [...new Set(ctx.files.map((f) => path.dirname(f)))].filter((d) => d !== '.');
    const names = [...ctx.files, ...folders];
    const same = names.filter((f) => path.basename(f).toLowerCase() === base);
    const hint = same.length ? list(same, 3) : nearest(rel, names) || names.find((f) => path.basename(f) === nearest(base, names.map((n) => path.basename(n))));
    return `"${rel}" does not exist${hint ? `. Nearest: ${hint}` : ' in the project'}`;
  }
  // macOS finds lib/Pricing.js for lib/pricing.js, the video would show the wrong name.
  const real = path.relative(fs.realpathSync.native(ctx.project.root), fs.realpathSync.native(full));
  const want = path.normalize(rel).replace(/\/$/, '');
  return real !== want && real.toLowerCase() === want.toLowerCase() ? `"${rel}" is written "${real}" on disk` : null;
}

const CHECKS = {
  title(scene, { warn }) {
    if (scene.sub !== undefined && !isText(scene.sub)) warn('"sub" is empty');
    else if (scene.sub && graphemes(scene.sub) > 90) warn(`"sub" has ${graphemes(scene.sub)} characters, keep it under 90`);
  },

  bullets(scene, { error, warn }) {
    const { points, beats } = scene;
    if (!Array.isArray(points) || !points.length) return error('"points" must be a list of 1 to 5 short texts');
    if (points.length > 5) error(`${points.length} points, the limit is 5: split the scene or drop some`);
    points.forEach((point, i) => {
      if (!isText(point)) error(`point ${i + 1} is empty`);
      else if (tooWordy(point)) warn(`point ${i + 1} is long (${squash(point).split(' ').length} words, aim for 8)`);
    });
    if (beats.length > points.length + 1) warn(`${beats.length} beats for ${points.length} points: the last beats show nothing new`);
  },

  tree(scene, ctx) {
    const { paths } = scene;
    if (!Array.isArray(paths) || !paths.length) return ctx.error('"paths" must be a list of files and folders');
    for (const p of paths) {
      const problem = lintPath(ctx, p);
      if (problem) ctx.error(problem);
    }
    const clean = (p) => path.normalize(String(p)).replace(/\/$/, '');
    const shown = new Set();
    for (let p of paths.map(clean)) for (; p !== '.' && p !== '/'; p = path.dirname(p)) shown.add(p);
    scene.beats.forEach((beat, b) => {
      if (beat.focus !== undefined && !shown.has(clean(beat.focus))) ctx.error(`focus "${beat.focus}" is not in "paths". Use one of: ${list([...shown])}`, b);
    });
  },

  code(scene, ctx) {
    if (!isText(scene.file)) return ctx.error('"file" is missing: name a file of the project, like "lib/pricing.js"');
    const { file } = scene;
    if (secretFile(file)) return ctx.error(`${file} holds secrets and must never be shown`);
    const problem = lintPath(ctx, file);
    if (problem) return ctx.error(problem);
    const full = projectFile(ctx.project, file);
    if (full.startsWith(ctx.project.work + path.sep)) return ctx.error(`${file} is a work file of videomaster, not part of the project`);
    if (fs.statSync(full).isDirectory()) return ctx.error(`"${file}" is a folder: name one file in it, or use a tree scene`);
    const text = fs.readFileSync(full, 'utf8');
    if (text.includes('\0')) return ctx.error(`"${file}" is not a text file`);
    const lines = text.replace(/\r?\n$/, '').split('\n');
    const range = scene.lines === undefined ? [1, lines.length] : parseRange(scene.lines);
    if (!range) return ctx.error(`lines ${JSON.stringify(scene.lines)} is not a range: write "10-40", first line first`);
    if (range[1] > lines.length) return ctx.error(`lines ${scene.lines} is outside ${file}, which has ${lines.length} lines`);
    for (const reason of findSecrets(lines.slice(range[0] - 1, range[1]).join('\n'), ctx.known)) {
      const [, n = 1, what] = /^(?:line (\d+): )?(.*)$/.exec(reason);
      ctx.error(`${file} line ${range[0] + Number(n) - 1} shows ${what}: leave that line out`);
    }
    const shown = range[0] === range[1] ? `line ${range[0]}` : `lines ${range[0]}-${range[1]}`;
    let seen = false;
    scene.beats.forEach((beat, b) => {
      const focus = lintLineFocus(ctx, beat, b);
      if (focus && (focus[0] < range[0] || focus[1] > range[1])) ctx.error(`focus ${beat.focus} is outside the shown ${shown}`, b);
      if (beat.focus !== undefined) seen = true;
      else if (!seen && range[1] - range[0] >= CODE_ROWS) ctx.warn(`no focus, and ${shown} is more than the ${CODE_ROWS} that fit: only the top is seen`, b);
    });
  },

  diagram(scene, { error, warn }) {
    const { mermaid } = scene;
    if (!isText(mermaid)) return error('"mermaid" is missing: write the diagram, like "flowchart LR\\n a[Form] --> b[API]"');
    if (!mermaid.trim().includes('\n') && mermaid.includes('\\n')) return error('"mermaid" holds \\\\n as text: write \\n once for a new line in JSON');
    if (!DIAGRAMS.test(mermaidBody(mermaid))) return error(`"mermaid" must start with a diagram type like "flowchart LR", not "${squash(mermaidBody(mermaid)).slice(0, 30)}"`);
    const ids = nodeIds(mermaid);
    if (ids && !ids.length) return error('"mermaid" has no nodes');
    if (ids?.length > 12) warn(`${ids.length} nodes in one diagram are hard to read: aim for 8`);
    scene.beats.forEach(({ focus }, b) => {
      if (focus === undefined) return;
      if (ids ? !ids.includes(focus) : !isText(focus) || !mermaid.includes(focus)) {
        const meant = ids && nearest(focus, ids);
        error(`focus "${focus}" is not a node of the diagram. ${meant ? `Did you mean "${meant}"? ` : ''}${ids ? `Nodes: ${list(ids)}` : 'Use a name from the mermaid text'}`, b);
      }
    });
  },

  screen(scene, { project, profile, error, warn }) {
    const { target } = scene;
    if (!TARGETS.includes(target)) return error(`target ${target === undefined ? 'is missing' : `"${target}" is unknown`}. Use one of: ${TARGETS.join(', ')}`);
    const app = profile[target];
    if (isLive(scene) && (target === 'web' ? !app?.url : !(app?.app || app?.electron))) {
      error(`the app profile has no ${target} app: run vm app set ${target === 'web' ? 'web.url <url>' : `${target}.app <id>`}`);
    }
    scene.beats.forEach((beat, b) => {
      if (beat.shot !== undefined) {
        if (beat.do !== undefined) error('"shot" is a saved picture, so "do" has no effect: remove one of them', b);
        try {
          walkShot(project, target, beat);
        } catch (err) {
          error(err.message, b);
        }
        return;
      }
      if (beat.mark !== undefined) {
        const problem = isText(beat.mark) ? lintElement(beat.mark, target) : '"mark" must be one element, like "text=Save"';
        if (problem) error(problem, b);
      }
      if (beat.do === undefined) return;
      if (!Array.isArray(beat.do)) return error(`"do" must be a list of actions: [${ACTIONS.tap}]`, b);
      if (typeof beat.do[0] === 'string') return error(`"do" is a list of actions, so one action needs two brackets: [${JSON.stringify(beat.do[0] === 'type' ? ['type', beat.do[1], '…'] : beat.do)}]`, b);
      for (const action of beat.do) {
        const problem = lintAction(action, target);
        if (problem) error(problem, b);
        else if (target === 'web' && action[0] === 'open' && /^https?:/.test(action[1]) && app?.url && URL.canParse(action[1]) && new URL(action[1]).origin !== new URL(app.url).origin) {
          warn(`opens ${new URL(action[1]).origin}, which is not the app (${app.url})`, b);
        }
      }
    });
  },

  terminal(scene, ctx) {
    if (!isText(scene.run)) return ctx.error('"run" is missing: the command to show, like "npm test"');
    if (printsEnv(scene.run)) ctx.error(`"${squash(scene.run)}" prints secrets or the environment and must never be shown`);
    scene.beats.forEach((beat, b) => lintLineFocus(ctx, beat, b));
  },

  api(scene, { profile, error }) {
    if (!profile.web?.url) error('the app profile has no web app: run vm app set web.url <url>');
    const request = parseRequest(scene.request, profile);
    if (!request) return error(`request ${scene.request === undefined ? 'is missing' : `"${scene.request}" is not right`}: write a method and a path, like "GET /api/orders"`);
    if (!request.sameOrigin) error(`"${scene.request}" goes to another server: only ${profile.web?.url || 'the app'} is allowed`);
    if (scene.body !== undefined && ['GET', 'HEAD'].includes(request.method)) error(`a ${request.method} request has no "body"`);
    scene.beats.forEach(({ focus }, b) => {
      if (focus !== undefined && !isText(focus)) error(`focus ${JSON.stringify(focus)} must be a field of the response, like "total"`, b);
    });
  },
};

function lintLineFocus(ctx, beat, b) {
  if (beat.focus === undefined) return null;
  const focus = parseRange(beat.focus);
  if (!focus) ctx.error(`focus ${JSON.stringify(beat.focus)} is not one line or one range: write "14" or "14-19"`, b);
  else if (focus[1] - focus[0] >= FOCUS_LINES) ctx.error(`focus ${beat.focus} is ${focus[1] - focus[0] + 1} lines, the limit is ${FOCUS_LINES}: split it into two beats`, b);
  return focus;
}

// ---------------------------------------------------------------- the whole video

function load(project, id) {
  const { storyboard: file } = project.video(id);
  if (!fs.existsSync(file)) {
    const videos = fs.existsSync(project.work) ? fs.readdirSync(project.work).filter((d) => fs.existsSync(path.join(project.work, d, 'storyboard.json'))) : [];
    throw new UserError(`no storyboard for "${id}". ${videos.length ? `Videos: ${list(videos)}` : `Write ${file}`}`);
  }
  const raw = readJson(file);
  const base = raw?.from ? readJson(project.video(raw.from).storyboard) : null;
  for (const [board, name] of [[raw, id], ...(base ? [[base, raw.from]] : [])]) {
    const where = name === id ? '' : `original video "${name}": `;
    if (!isObject(board)) throw new UserError(`${where}the storyboard must be an object with "title" and "scenes"`);
    if (!Array.isArray(board.scenes)) throw new UserError(`${where}"scenes" must be a list`);
    if (!board.scenes.length) throw new UserError(`${where}"scenes" is empty`);
    board.scenes.forEach((scene, s) => {
      if (!isObject(scene)) throw new UserError(`${where}scene ${s + 1} must be an object with "type", "title" and "say"`);
      if (scene.beats !== undefined && (!Array.isArray(scene.beats) || !scene.beats.length)) throw new UserError(`${where}scene ${s + 1}: "beats" must be a list with at least one beat`);
      scene.beats?.forEach((beat, b) => {
        if (!isObject(beat)) throw new UserError(`${where}scene ${s + 1} beat ${b + 1} must be an object with "say"`);
      });
    });
  }
  return { raw, base, board: loadStoryboard(project, id) };
}

/** Check a storyboard before any slow work. */
export function lintVideo(project, id) {
  const errors = [];
  const warnings = [];
  let loaded, profile, set, runs, plan, known;
  try {
    loaded = load(project, id);
    profile = readObject(project.app);
    plan = readObject(project.plan);
    runs = approvedRuns(project);
    known = knownSecrets(project);
    set = settings(project);
  } catch (err) {
    if (!(err instanceof UserError)) throw err;
    return { errors: [err.message], warnings, seconds: 0, scenes: 0, beats: 0 };
  }
  const { raw, base, board } = loaded;
  const { language } = board;
  const secrets = (where, value, name) => {
    const text = Array.isArray(value) ? value.flat().join('\n') : isObject(value) ? JSON.stringify(value, null, 2) : value;
    // What is typed into a password field is never seen.
    for (const reason of findSecrets(text, name === 'do' ? [] : known)) errors.push(`${where}: "${name}" shows ${reason.replace(/^line \d+: /, '')}`);
  };

  errors.push(...unknownFields(raw, BOARD_FIELDS));
  if (base) {
    raw.scenes.forEach((text, s) => {
      errors.push(...unknownFields(text, ['title', 'sub', 'points', 'say']).map((problem) => `scene ${s + 1}: ${problem} (a translation)`));
      const count = base.scenes[s].points?.length;
      if (text.points && text.points.length !== count) errors.push(`scene ${s + 1}: ${text.points.length} points, the original has ${count ?? 'none'}`);
    });
  }
  if (!isText(raw.title)) errors.push('the video has no "title"');
  else secrets('video', raw.title, 'title');
  if (!['en', 'km'].includes(language)) errors.push(`language "${language}" is unknown: use "en" or "km"`);
  if (profile.web?.url && !URL.canParse(profile.web.url)) {
    errors.push(`app profile: web.url "${profile.web.url}" is not a URL like http://localhost:3000`);
    profile = { ...profile, web: {} };
  } else if (profile.web?.url && board.scenes.some((s) => s.type === 'api' || s.target === 'web') && remoteRun(profile.web.url)) {
    const run = remoteRun(profile.web.url);
    if (!runs.includes(run)) errors.push(`web.url is not a local address. Never build against production. For a test system, the user must approve "${run}" in plan.json runs`);
  }

  const ctx = { project, profile, known };
  const refused = new Set();
  let seconds = 0;
  let beats = 0;

  board.scenes.forEach((scene, s) => {
    const where = (b) => `scene ${s + 1}${b === undefined ? '' : ` beat ${b + 1}`}`;
    ctx.error = (text, b) => errors.push(`${where(b)}: ${text}`);
    ctx.warn = (text, b) => warnings.push(`${where(b)}: ${text}`);

    const kind = Object.hasOwn(SCENES, scene.type) && SCENES[scene.type];
    if (!kind) {
      const meant = scene.type && nearest(scene.type, Object.keys(SCENES));
      ctx.error(`${scene.type === undefined ? 'no "type"' : `unknown type "${scene.type}"`}. ${meant ? `Did you mean "${meant}"?` : `Types: ${Object.keys(SCENES).join(', ')}`}`);
    }
    if (!isText(scene.title)) ctx.error('no "title": it becomes the chapter name');
    else if (graphemes(scene.title) > 60) ctx.warn(`title has ${graphemes(scene.title)} characters, keep it under 60`);

    if (kind) {
      const perBeat = ['say', 'speak', ...kind.beat];
      for (const key of Object.keys(scene)) {
        if (perBeat.includes(key)) ctx.error(`"${key}" next to "beats" is ignored: move it into a beat`);
      }
      const rest = Object.fromEntries(Object.entries(scene).filter(([k]) => !perBeat.includes(k)));
      for (const problem of unknownFields(rest, ['type', 'title', 'beats', ...kind.fields])) ctx.error(problem);
      scene.beats.forEach((beat, b) => unknownFields(beat, perBeat).forEach((problem) => ctx.error(`${problem} (a beat of a ${scene.type} scene)`, b)));
      CHECKS[scene.type](scene, ctx);

      const run = neededRun(scene, profile);
      if (run && !runs.includes(asRun(run)) && !refused.has(asRun(run))) {
        refused.add(asRun(run));
        const near = nearest(asRun(run), runs);
        ctx.error(`not approved: "${asRun(run)}" is not in plan.json runs${near ? `. Nearest: "${near}"` : ''}`);
      }
      for (const key of ['title', ...kind.fields]) if (scene[key] !== undefined) secrets(where(), scene[key], key);
    }

    scene.beats.forEach((beat, b) => {
      beats++;
      if (!isText(beat.say)) return ctx.error('no "say": every beat needs narration', b);
      if (beat.speak !== undefined && !isText(beat.speak)) return ctx.error('"speak" is empty: remove it or write what the voice should say', b);
      const sentences = countSentences(beat.say);
      if (sentences > 2) ctx.error(`"say" has ${sentences} sentences, the limit is 2: split it into two beats`, b);
      if (language === 'km' && !/\p{Script=Khmer}/u.test(beat.say)) ctx.error('"say" is not in Khmer, but the language is "km"', b);
      else if (language === 'en' && /\p{Script=Khmer}/u.test(beat.say)) ctx.error('"say" is in Khmer, but the language is "en"', b);
      for (const key of ['say', 'speak', 'do']) if (beat[key] !== undefined) secrets(where(b), beat[key], key);

      const length = estimateSeconds(speakable(beat.speak ?? beat.say, language, wordsFor(profile, set, language)), language) / (Number(set.voiceRate) || 1);
      seconds += length;
      if (length > BEAT_SECONDS) ctx.warn(`${Math.round(length)} s on one picture, the limit is ${BEAT_SECONDS}: split it`, b);
    });
  });

  const minutes = (plan.videos || []).find?.((v) => v?.id === id)?.minutes;
  if (seconds > set.maxMinutes * 60) warnings.push(`expected length ${clock(seconds)} is over the limit of ${set.maxMinutes} minutes`);
  else if (minutes > 0 && Math.abs(seconds / (minutes * 60) - 1) > 0.2) warnings.push(`expected length ${clock(seconds)}, the plan says ${clock(minutes * 60)}`);

  for (const { file, scenes } of staleFiles(project, id, board)) {
    warnings.push(`${file} changed since the last build: check scene${scenes.length > 1 ? 's' : ''} ${scenes.join(', ')}`);
  }

  return { errors, warnings, seconds: Math.round(seconds), scenes: board.scenes.length, beats };
}
