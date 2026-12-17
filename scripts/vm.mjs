#!/usr/bin/env node
import os from 'node:os';
import { UserError, clock, findProject } from './lib.mjs';

const HELP = `videomaster - explainer videos about this project, in English or Khmer

Ask Claude
  /videomaster:make tour                        a short series about the whole project
  /videomaster:make how an order is created     one video about one feature
  /videomaster:make the login flow, in Khmer, 3 minutes, don't ask me
  /videomaster:make explain http://localhost:3000/orders in khmer using piseth voice, light
  /videomaster:make status | resume | rebuild <video> | doctor

Add any of these words to your request, in any order
  language    english (default) | khmer
  voice       khmer: sreymom (default) | piseth | brian | emma     english: andrew (default) | brian | emma | ava
              brian and emma also read english words well in a khmer video
  theme       dark (default) | light
  length      2 minutes
  speed       slower | faster
  captions    no captions
  sound       sound soft (default) | sound pop | sound keys | no sound effects
              sound volume low (default) | medium | high
  avatar      with avatar | no avatar (default). A girl or a boy who talks, chosen by the voice
  plan        don't ask me (starts without showing the plan)

Without Claude (vm = node ${import.meta.filename})
  vm status                        tools, settings, app, map, videos and the next step
  vm setup                         install what is missing (one time)
  vm doctor                        check every tool, with how to get it
  vm facts                         the project in one answer: folders, stack, routes, scripts
  vm set <setting> <value>         change a setting of this project; vm set lists them
  vm app set <place> <value>       app profile, for example: vm app set web.url http://localhost:3000
  vm app set <place> --in <file>   the same, with JSON from a file (web.login, web.env)
  vm app say <word> <spoken>       how to pronounce a word (--lang km for Khmer)
  vm up | down                     start the app, stop it
  vm look <target> [action]        do one action, show the screen as text. Targets: web, android, ios, mac
  vm look terminal <command>       the output of an approved command, with line numbers
  vm screens                       every page of the web app as text
  vm walk <target>                 you use the app, vm saves each new screen
  vm shot <file> <WxH> <address>   keep a screenshot from Chrome for a video
  vm lint <video>                  check a storyboard
  vm build <video>                 make the video. Only changed parts are made again
  vm lang <video> <en|km>          start a translation of a video

Files are in .videomaster/. Change a sentence in <video>/storyboard.json, then run vm build <video>.`;

/** Take "--name value" out of the arguments. */
function option(args, name) {
  const at = args.indexOf(`--${name}`);
  if (at < 0) return undefined;
  const [, value] = args.splice(at, 2);
  if (!value) throw new UserError(`--${name} needs a value`);
  return value;
}

const need = (value, usage) => {
  if (!value) throw new UserError(`usage: vm ${usage}`);
  return value;
};
const state = () => import('./project.mjs');
const capture = () => import('./capture.mjs');

const COMMANDS = {
  status: async (project) => (await state()).status(project),
  setup: async () => (await state()).setup((line) => console.log(line)),
  doctor: async () => (await state()).doctor(),
  facts: async (project) => (await state()).facts(project),
  set: async (project, [key, ...value]) => (await state()).setSetting(project, key, value.join(' ')),
  async app(project, args) {
    const { setProfile, sayWord } = await state();
    const [verb, ...rest] = args;
    if (verb === 'set') {
      const file = option(rest, 'in');
      return setProfile(project, rest[0], rest.slice(1).join(' '), file);
    }
    if (verb === 'say') {
      const language = option(rest, 'lang');
      return sayWord(project, rest[0], rest.slice(1).join(' '), language);
    }
    throw new UserError('usage: vm app set <place> <value>   or   vm app say <word> <how to say it>');
  },
  async up(project) {
    const { url, started } = await (await state()).ensureApp(project);
    return `${url} ${started ? 'started. Log: .videomaster/app.log' : 'was already running'}`;
  },
  async down(project) {
    const [app, emulator, simulator] = await Promise.all([
      (await state()).stopApp(project),
      import('./android.mjs').then((m) => m.stop(project)),
      import('./ios.mjs').then((m) => m.stop(project)),
    ]);
    return [app.stopped && `stopped ${app.url}`, emulator && 'stopped the emulator', simulator && 'stopped the simulator'].filter(Boolean).join('\n') || 'nothing to stop: vm did not start anything that is still running';
  },
  look: async (project, [target, ...words]) => (await capture()).look(project, need(target, 'look <web|android|ios|mac|terminal> [action]'), words),
  screens: async (project) => (await capture()).screens(project),
  walk: async (project, [target]) => (await capture()).walk(project, need(target, 'walk <web|android|ios|mac>')),
  shot: async (project, [file, size, url]) => (await capture()).keepShot(project, need(file, 'shot <file> <width>x<height> <address>'), size, url),
  async lint(project, [id]) {
    const { errors, warnings, seconds, scenes, beats } = (await import('./lint.mjs')).lintVideo(project, need(id, 'lint <video>'));
    if (errors.length) process.exitCode = 1;
    return [
      ...errors.map((e) => `error: ${e}`),
      ...warnings.map((w) => `warning: ${w}`),
      `${errors.length ? `${errors.length} errors` : 'ok'}: ${scenes} scenes, ${beats} beats, about ${clock(seconds)}`,
    ].join('\n');
  },
  async build(project, [id]) {
    const { ok } = await (await import('./build.mjs')).buildVideo(project, need(id, 'build <video>'));
    if (!ok) process.exitCode = 1;
  },
  lang: async (project, [id, language]) => (await state()).translate(project, id, language),
};

const [command = 'help', ...args] = process.argv.slice(2);

if (command === 'hook') {
  await state().then((m) => m.saveOptions()).catch(() => {});
} else if (['help', '--help', '-h'].includes(command)) {
  console.log(HELP);
} else {
  try {
    if (!Object.hasOwn(COMMANDS, command)) throw new UserError(`unknown command "${command}". Commands: ${Object.keys(COMMANDS).join(', ')}`);
    const project = findProject();
    if (project.root === os.homedir() && !['setup', 'doctor'].includes(command)) throw new UserError('this is your home folder: run vm inside a project');
    const text = await COMMANDS[command](project, args);
    if (typeof text === 'string') console.log(text);
  } catch (err) {
    console.error(err instanceof UserError ? err.message : err.stack);
    process.exitCode = 1;
  }
}
