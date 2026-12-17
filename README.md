# videomaster

**Ask a question about your code. Get a short video that explains it.**

videomaster is a plugin for [Claude Code](https://claude.com/claude-code). Claude reads your project and makes a video of one to five minutes, with a voice and captions, in English or Khmer. It shows your real code and your real app.

![A video made with videomaster](docs/preview.gif)

## Install

You need a Mac. Open Terminal and paste this one line:

```sh
curl -fsSL https://raw.githubusercontent.com/CBC-Tola/videomaster/main/install.sh | bash
```

It installs videomaster and everything it needs (Homebrew, Node, ffmpeg, Google Chrome and Claude Code), and skips what you already have. Run the same line again later to update.

<details>
<summary>You already have Claude Code, Node 22, ffmpeg and Chrome?</summary>

Then these two lines inside Claude Code are enough. Open a new session afterwards.

```text
/plugin marketplace add CBC-Tola/videomaster
/plugin install videomaster@videomaster
```

</details>

## Make a video

Open your project in Terminal, type `claude`, and ask:

```text
/videomaster:make how login works
```

Claude shows you a plan first. Say yes, and a few minutes later the video is ready.

You can also ask for:

| You want | Type |
|---|---|
| A tour of the whole project, in a few short videos | `/videomaster:make tour` |
| A website explained | `/videomaster:make how to use https://example.com` |
| Khmer, and other wishes | `/videomaster:make how login works, in khmer, with avatar, 2 minutes` |

## Your choices

Say nothing and you get the default. To change something, add the word to your request:

| | Default | You can also type |
|---|---|---|
| **Language** | English | `khmer` |
| **English voice** | Andrew | `brian`, `emma`, `ava` |
| **Khmer voice** | Sreymom | `piseth`, `brian`, `emma` |
| **Colors** | Dark | `light` |
| **Length** | At most 5 minutes | `2 minutes` |
| **Cartoon narrator** | Off | `with avatar` |
| **Sound effects** | Soft | `sound pop`, `sound keys`, `no sound effects` |
| **Captions** | On | `no captions` |
| **Plan** | Shown first | `don't ask me` |

To change a choice for all your videos, open `/plugin` in Claude Code and choose videomaster.

## Good to know

- **The voice is an online service.** The text of the narration is sent to Microsoft. Your code and your pictures are not. The service is free but not official, so it can be down for a while.
- **You see what will run.** The plan lists every command that the video needs, and only those are run.
- **Websites** open in your own Chrome, with your login. This needs the Claude in Chrome extension.
- **Something does not work?** Type `/videomaster:make doctor`. It tells you what is missing.

## License

[MIT](LICENSE)
