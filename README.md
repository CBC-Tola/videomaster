# videomaster

Makes a narrated video that explains a code project. Ask for one feature or a tour of the whole project, in English or Khmer. The video shows the real code, the running app, API calls, terminal output and diagrams, with a voice and captions.

Claude only writes a small text file, the storyboard. A script does the rest: it starts the app, takes the screenshots, draws the pictures, records the voice and joins the MP4.

## Install

```text
/plugin marketplace add CBC-Tola/videomaster
/plugin install videomaster@videomaster
```

Or, for one session only, from a copy of this repo: `claude --plugin-dir path/to/videomaster`.

Needs a Mac with Node 22 or newer, ffmpeg and Google Chrome (`brew install node ffmpeg`). The first run installs four npm packages into `~/.claude/videomaster`.

## Use

Open Claude Code in the project you want to explain.

```text
/videomaster:make how an order's invoice total is calculated
/videomaster:make how login works, in Khmer, 3 minutes, for testers
/videomaster:make tour
/videomaster:make status
/videomaster:make resume
/videomaster:make rebuild login
/videomaster:make doctor
```

Claude reads the code, then shows a plan: the videos, their length, and every command or write the videos need. You approve it once. Nothing outside that list is run.

## What you get

Everything is in `.videomaster/` in your project. Git ignores that folder.

| File | What it is |
|---|---|
| `<video>/<video>.mp4` and `.srt` | The video, with chapters, and its captions |
| `<video>/storyboard.json` | The script of the video. You can edit it by hand |
| `<video>/sheet.jpg` | One small picture of every step |
| `app.json` | How to start your app, the test login, words to pronounce |
| `map.md` | What Claude learned about the project. The next video uses it |

To change a sentence, edit `storyboard.json` and run `/videomaster:make rebuild <video>`. Only the changed parts are made again.

## Settings

For all projects: `/plugin` → videomaster → Configure options. For one video, use plain words: "in Khmer", "piseth voice", "light", "sound pop", "with avatar", "2 minutes", "don't ask me". `/videomaster:make help` lists them all.

| Setting | Default | |
|---|---|---|
| `language` | `en` | `en` or `km` |
| `voiceEn` | `en-US-AndrewNeural` | Any English Edge voice, or `say` for the offline Mac voice |
| `voiceKm` | `Sreymom` | Or `Piseth`. For Khmer with many English words: `Brian` or `Emma` |
| `voiceRate` | `0.9` | Speed of the voice. 1 is the voice's own speed |
| `captions` | on | Captions in the picture |
| `theme` | `dark` | Or `light` |
| `maxMinutes` | `5` | Longest length of one video |
| `approvePlan` | `ask` | `auto` starts without asking |
| `sound` | `soft` | Light sounds when the picture changes. Or `pop`, `keys`, or `none` for no sound effects |
| `soundVolume` | `low` | Or `medium`, `high`. The sounds always stay under the voice |
| `avatar` | off | A cartoon girl or boy in the corner who talks with the voice. A man's voice gets the boy, a woman's voice the girl |

## The voice is online

The voices come from Microsoft's online Edge service. **The narration text is sent to Microsoft.** Your code and screenshots are not sent there. Do not put secrets or personal data in the narration.

The service is free but not official, and it can be down. Then the Mac's own voice reads English, and Khmer videos get captions only. Rebuild later to add the voice.

## How it works

1. **Understand.** Claude reads the code and writes `map.md`.
2. **Plan.** You approve the videos and what they may run.
3. **Storyboard.** Claude writes one JSON file. Code scenes point to a file and lines, so the video always shows the real code.
4. **Build.** One command: check, screenshots and voice, pictures, MP4.
5. **Fix.** Claude reads the report and looks at `sheet.jpg`. It fixes problems in two rounds at most.

## Web, mobile and desktop

Give the address of a website, or say it is open in your browser, and Claude uses your Chrome by itself: it opens the page with your login, clicks through it and takes the pictures. This needs the Claude in Chrome extension.

Web apps, APIs and terminal commands need no extra setup. Android needs `adb`, the iOS Simulator needs Xcode and the small tool AXe, and Mac apps need macOS permissions for your terminal app. `/videomaster:make doctor` says what is missing and how to fix it.

Use local and test systems only, never production. An app on another computer needs an approved `web https://…` entry in the plan.

## Troubleshooting

- **Something is missing:** run `/videomaster:make doctor`.
- **The app does not start:** read `.videomaster/app.log`. Check the start command and the URL in `.videomaster/app.json`.
- **`"text=Save" not found. On screen: …`:** the button has another name. Write `text=` and a name from that list in the storyboard.
- **`not approved: …`:** the video needs a command or write that is not in the plan. Tell Claude to add it, then approve it.
- **The voice says a word wrong:** tell Claude how it sounds, for example "say SQL as sequel".
- **There is no voice:** the online service was down. Rebuild the video.
- **The pictures show the old app:** you started the app yourself and it does not reload changes. Restart it, delete `.videomaster/cache` and rebuild.
- **The code changed after the build:** `/videomaster:make status` lists the old videos.

## Work on the plugin

Start Claude Code with your copy, and run `/reload-plugins` after a change. Check it with `claude plugin validate path/to/videomaster`.

## License

[MIT](LICENSE)
