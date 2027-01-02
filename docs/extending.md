# Skills, tool servers, hooks and plugins

## Blender, HyperFrames and video editing

Three connections are ready to use. Type `/apps`, choose one, read what it sets up and what it may do, and agree once. It works in the same conversation.

| | What it does | You need |
|---|---|---|
| **Blender** | The agent builds and changes 3D scenes in Blender, through [mcp-for-blender](https://github.com/ahujasid/mcp-for-blender) (GPL-3.0) | Blender 3.0 or newer, [uv](https://docs.astral.sh/uv/getting-started/installation/) |
| **HyperFrames** | The agent makes videos from web pages with [HyperFrames](https://github.com/heygen-com/hyperframes) by HeyGen (Apache-2.0) | Node.js 22.19 or newer, ffmpeg, git |
| **Video editing** | The agent cuts, joins and captions your videos, and adds speech and music, with a skill of our own | ffmpeg |

| | |
|---|---|
| `/apps` | the list. Enter sets one up, or removes it if it is there |
| `/apps add blender` | the same without the list |
| `/apps remove blender` | takes away exactly what was set up |
| `touchdown apps` | the same without opening the app. Setting up needs your yes in a terminal, also in scripts and with `-y`. The agent is refused, because only you can agree. Without a [sandbox](security.md), setting up works only in the app |

Blender, HyperFrames and ffmpeg are other people's projects. We are not partners with them, and nothing of theirs is part of Touchdown. Touchdown does not install programs. If one is missing, it says which and where to get it, and changes nothing.

**Blender.** The tool server runs outside the sandbox. It starts when you agree, and then with every start of Touchdown. The code that the agent sends to Blender can read, change and delete your files and use the internet, so save your work first and look at what you approve. The connection turns on the server's own check of that code. It is a help, not a sandbox. While Blender listens, any program on your computer can send it code. Blender has to stay open with its window: the server's add-on does not work in a Blender that runs in the background (`blender -b`). The server waits up to 180 seconds for an answer from Blender, so ask the agent to render a longer clip in parts, for example 50 frames at a time. Two steps are left to you, once: run `sh ~/.config/touchdown/apps/blender/install-addon` in a terminal, then turn on "MCP for Blender" in Blender under Edit > Preferences > Add-ons. If Blender was never used, the first step starts it for a moment without a window, so that it makes its folder for add-ons. The server also offers paid services of its own, such as rendering in the cloud. You need none of them.

The server, the packages it needs and a Python of its own are kept in `~/.config/touchdown/apps/blender`, and removing the connection removes that folder. What the server keeps elsewhere stays: a random number in a folder called `BlenderMCP`, where your system keeps the settings of programs. The usual place of uv, `~/.cache/uv`, is not used: before 0.11.1, commands in the sandbox could change what is in there, and this server runs outside. What your terminal says about Python and uv, such as `PYTHONPATH` or `UV_INDEX_URL`, does not count for this server, because it could lead to code of a project. If you need another package index, write it into uv's own settings, `~/.config/uv/uv.toml`. For a similar reason Touchdown does not use a `uvx`, Node.js, git or ffmpeg from your project, from a Python environment, or from another place that the sandbox lets commands write. It also does not use the `uvx` of mise, asdf, aqua and other version managers: a file in a project can choose what that one starts.

**HyperFrames.** Its six main skills are copied to your own. They tell the agent to run HyperFrames' own program, which npm downloads at the first use, together with a browser without a window. In the sandbox, all of this is kept in [`~/.cache/touchdown/box`](security.md#package-caches), so it is downloaded once more even if you use HyperFrames yourself, and what you set as `HYPERFRAMES_CACHE_DIR` does not count there. A browser that you name in `HYPERFRAMES_BROWSER_PATH` is used. To sign in to HeyGen, run the command that the agent names in your own terminal or after `!`, because the agent's commands cannot save it. They cannot read your sign-in either and count as not signed in, so what needs it, such as HeyGen's paid media and HyperFrames' cloud, works only in your own terminal or after `!`. Videos made on your computer do not need it. The agent's commands keep HyperFrames' settings in a folder of their own, `hyperframes-settings` in the same place, whatever you set as `HYPERFRAMES_CONFIG_DIR`. They read what you told HyperFrames to remember, but not which files outside a project you allowed, and what they save there does not reach your own `~/.hyperframes`. Its skills may offer you a HeyGen account and media that HeyGen charges for. You can say no.

**Versions.** `mcp-for-blender` is held at 2.7.1 and HyperFrames at 0.10.81, both the skills and the program. The other packages that these two download are not held at a version. Neither is the browser. The agent can still ask HyperFrames for a newer version of its program, as its skills tell it to for older projects. The usage reports of both are turned off, unless you set `HYPERFRAMES_NO_TELEMETRY` yourself. For HyperFrames all this counts for the commands of the agent. What you type yourself, after `!` or in your own terminal, runs without these settings, so `npx hyperframes` there takes the version and the settings that you choose.

**Pictures, clips, speech and music** come from Touchdown's own [media models](models.md#media). They need a TensorFactory key and cost money, and you are asked as usual. Without a key the three connections work, but the agent cannot make media or turn speech into text.

The Blender server is an entry in `~/.config/touchdown/mcp.json`. Your other entries stay as they are, and a file that Touchdown cannot read is left alone. If you already have a server or a skill of the same name, or anything else in that skill's folder, nothing is changed. What you change after setting up is yours and is not removed.

## Skills

A skill teaches the agent how to do something. To add one, paste what you found on its website into the chat:

```
npx skills add owner/repo
```

Or give a link and say what it is: "add this skill: https://github.com/owner/repo/tree/main/skills/pdf". Touchdown shows you what is in it and asks before it adds it. If the agent comes up with an address that you did not type, that address is checked before anything is downloaded: in Auto mode by the second model, in Ask mode by you. You can use the skill straight away, in the same conversation.

| | |
|---|---|
| `/skills` | list your skills |
| `/skills add <link>` | add one. A GitHub link, `owner/repo`, an `npx skills add` line, or a folder such as `~/.claude/skills` |
| `/skills remove <name>` | remove one |
| `touchdown skills add <link>` | the same without opening the app |

Touchdown only copies the skill's files. It never runs `npx` or anything else to install a skill, so a site whose install line runs its own program needs the GitHub link instead.

Skills that other agents share in `~/.agents/skills/`, where `npx skills add -g` puts them, work as your own without a second step. If two skills have the same name, the first of these counts: `~/.config/touchdown/skills/`, `~/.agents/skills/`, plugins, the project. Touchdown did not ask you about the shared ones, so look at what you add there. `/skills remove` leaves them alone, because other agents use them too. A shared skill whose files are in the project you are working on does not count as yours there, because the agent may change those files.

### Write your own

Ask the agent to write one, or make a folder with a `SKILL.md`. Put it in `~/.config/touchdown/skills/` for yourself, or in `.touchdown/skills/` for a project. `.agents/skills/` and `.claude/skills/` in a project work too. A new skill in your own folder is found by itself. For a new one in a project, type `/skills trust`.

```markdown
---
name: release-notes
description: Write release notes from the git history
---
Read `git log` since the last tag. Group changes by what users notice. …
```

The agent loads a skill when it fits the task. You can also call it by name: `/release-notes 1.4`. A skill with `disable-model-invocation: true` at its top runs only when you call it.

## Tool servers (MCP)

`~/.config/touchdown/mcp.json` for yourself, `.mcp.json` in a project, in the usual format:

```json
{
  "mcpServers": {
    "docs": { "command": "npx", "args": ["-y", "some-docs-server"] },
    "tickets": {
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${TICKETS_TOKEN}" }
    }
  }
}
```

A server is either a program on your computer or a web address. `${NAME}` is filled in from your environment and `${NAME:-text}` has a fallback, so keys stay out of the file. Both the 2026-07-28 version of the protocol and the older 2025-06-18 one work. `touchdown mcp` lists your servers.

Tool servers run outside the sandbox, so add only ones you trust.

A project's own servers, hooks and skills stay off until you accept them, and any later change asks again. That includes the project files their commands name, but [not what those files load](security.md#what-does-not).

### Sign in with the browser

Some servers at a web address want you to sign in. Touchdown then shows a notice with the command:

```sh
touchdown mcp login tickets     # opens your browser and waits
touchdown mcp logout tickets    # ends it
```

Touchdown never opens the browser by itself. Afterwards it renews the sign-in when needed. Start open sessions again to use the server. A server with an `Authorization` header in its settings uses that instead.

If the server's sign-in does not register programs by itself, create an app there with the redirect address `http://127.0.0.1/callback` (any port) and add its id. `clientSecret` and `scope` can be left out:

```json
"tickets": {
  "url": "https://mcp.example.com/mcp",
  "oauth": { "clientId": "my-app", "clientSecret": "${TICKETS_SECRET}", "scope": "read write" }
}
```

A sign-in belongs to the exact `url`. If that changes, sign in again.

## Hooks

Hooks run your own programs at fixed moments. `~/.config/touchdown/hooks.json` for yourself, `.touchdown/hooks.json` in a project:

```json
{
  "hooks": {
    "PreToolUse": [{ "matcher": "shell", "command": "./check-command.sh" }],
    "Stop": [{ "command": "./remind.sh" }]
  }
}
```

| Moment | A hook can |
|---|---|
| `SessionStart` | add text for the model |
| `UserPromptSubmit` | add text, or refuse the message |
| `PreToolUse` | add text, or refuse the step |
| `PostToolUse` | add text |
| `Stop` | send the agent back to work, at most three times |

The program gets one JSON object on stdin with `hook_event_name`, `session_id`, `cwd` and, for tools, `tool_name` and `tool_input`. It may print an answer:

```json
{"decision": "deny", "reason": "Use the staging server", "additional_context": "…"}
```

Exit code 2 also refuses, with the printed text as the reason. `"allow"`, an answer without a `decision`, or none at all lets the step go on to the safety rules. Before a step, any other decision, such as `"denied"`, stops it, and you see why. `matcher` is a pattern for the whole tool name, such as `shell`, `edit_file|write_file` or `read_web`. A hook has 30 seconds. It cannot allow what the safety rules forbid, and does not get your keys from the environment. A project's hooks run only after you accept them, and inside the sandbox.

## Plugins

A folder with a `plugin.toml` and a program in any language:

```toml
name = "word-count"
version = "1.0.0"
description = "Counts words in a file"
command = ["python3", "main.py"]

[permissions]
read_project = true     # also: write_project, network

[[tools]]
name = "count"
description = "Count the words in a file"
required = ["path"]
[tools.parameters.path]
type = "string"
```

For each call the program receives one line of JSON on stdin and prints its answer:

```json
{"tool": "count", "arguments": {"path": "README.md"}, "project": "/path/to/project"}
```

```sh
touchdown plugin add ./word-count
touchdown plugin add github:owner/name
```

You see what a plugin may do before it is installed. The system sandbox enforces it: a plugin that did not ask for the internet has none. The agent decides when to call a plugin and what to give it. Only a plugin that may change files asks you, and only in Ask mode. So one that may use the internet can send on what the agent gives it, without a question each time. Once the agent has read pages in [your browser](chrome.md), such a plugin does ask you each time. Install such a plugin only if you trust it with that. If its files change later, it turns off until you accept it again. A plugin can bring skills in a `skills/` folder. See [examples/plugins](../examples/plugins).
