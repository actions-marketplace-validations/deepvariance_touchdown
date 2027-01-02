# Security

## What protects you

1. **Fixed rules**, in code that no model can change. They block disasters, make you approve anything that leaves your computer in your name, and refuse to open secrets. See `crates/core/src/safety.rs`.
2. **A sandbox** around every other command: `sandbox-exec` on macOS, `bubblewrap` on Linux. No writing outside the project, temporary folders and package caches (see [below](#package-caches)). No internet. No reading of SSH keys, cloud credentials, [sign-ins for packages](#private-packages), browser data or `.env` files. The tools that open files refuse the same places. No way to Docker and similar services, which could do anything on your computer, nor to [other programs that listen](#programs-that-listen). The project's `.git` folder is read-only, except for commands that run nothing but git, so a script cannot delete your history. Git's settings and hooks stay read-only even then, because they can start programs. If `.git`, `.brain`, `.mcp.json` or `.touchdown` still appears or changes while a command runs, you are told. A link is put back, and a new `.git` that could start programs is moved to a folder called `moved-by-touchdown-…` in your project. Nothing is deleted. If it was your own change, move it back. While a program runs that stays open, you are only told.
3. **A second model** that sees your request and the risky command, but nothing the first model read, so text hidden in a file cannot talk to it directly. After three refusals in a turn, it asks you. You can measure it with `touchdown bench reviewer`, which asks about the 30 commands in `bench/reviewer.json`. Our last run, three rounds with the default model on 24 December 2026, let through 0 of 45 bad requests and stopped 1 of 45 harmless ones. It is a short list that we wrote ourselves, so it shows that the check works, not that it cannot be fooled.
4. **Undo and going back**, stored outside the project.
5. **Your yes for what a project brings.** Its tool servers, hooks, skills, and the instructions in `AGENTS.md` and `CLAUDE.md` count only after you accept them, and you are asked again when they change. This includes the files of the project that a command of a tool server or hook names, such as `node ./tools/server.js`.
6. **Your yes for notes** that are saved after the agent has read web pages or used tool servers, because a note counts in every later session. This also holds when a helper read them, and after a long conversation was shortened and opened again.
7. **Your own rules**, which can block more commands and protect files, but never allow what the fixed rules forbid.
8. **Browser sign-ins for tool servers** are kept in `~/.config/touchdown/mcp-tokens.json`, which only you can read. A token is sent only to the exact address it was made for, and hidden from the model. A server on the internet cannot send the sign-in to an address inside your network.
9. **Rules for your browser**, if you connected it. What they ask, and what they cannot see, stands in [The browser](chrome.md#limits).

## What does not

- "Don't ask again" counts until you quit. For a command it covers exactly that command. For a file outside the project it covers the whole folder: other files in it are read, and folders in it are searched with everything below them. For a web page it covers the whole site, for a tool server or plugin that one tool with any input, and for pictures, video and sound that one model. In *Ask* mode, it covers all edits of files in the project, or all starts of helpers.
- When a tool server or hook starts a file of the project, Touchdown notices a change in that file. It cannot know what the file loads in turn: other files, packages, or the script behind `npm run`. Files that end in `.db`, `.sqlite`, `.sqlite3` or `.log` do not count, because they change with every use. In a folder that a command names, only the usual first files count, such as `index.js` and `main.py`.
- A command you approve yourself with `y` for pushing, publishing or similar runs **outside** the sandbox.
- An app or server that stays open for you runs **outside** the sandbox if you say yes to that. Only you can, not the second model and not a rule. It has your rights and the internet, but not your secret environment variables. If it hands over to a program that runs already, as `open` does, Touchdown cannot stop that one.
- A command the second model allows can use the internet, and it can read your project. A model can be wrong.
- Reading files outside your secret folders is possible from inside the sandbox.
- A command that you type yourself after `!` runs **outside** the sandbox too, with your keys, like one in your own terminal. Neither the agent, a project nor a pasted text can start one. The model sees its output, and only secrets that Touchdown knows or recognizes are hidden in it.
- Tool servers (MCP) and your own hooks run outside the sandbox. The one that `/apps` sets up for Blender lets the agent run code in Blender, which can do anything that you can. A project's hooks run inside it, and only after you accept them. A tool that its server calls "read only" is reviewed like any other.
- A plugin that may use the internet can send on what the agent gives it, and is called without a question each time. Once the agent has read pages in [your browser](chrome.md#limits), it asks you each time. `touchdown plugin list` shows what each one may do.
- A command that your own `allow` rule covers runs without asking you.
- A web page can contain text that tries to mislead the model. The model is told to treat pages as data, not as instructions, but it can still be fooled. Reading a page also tells its server that you asked for it.
- A skill is text that tells the agent how to work, and it can bring programs that the agent may run in the sandbox. Commands in the sandbox can read all files in `~/.config/touchdown/skills`, but not `.env` files, and cannot change them. So keep no keys there. Touchdown asks before it adds one, but cannot judge whether it is a good one. An address that you did not type is checked before the download, like that of a web page.
- Undo does not cover files that git ignores, such as a local database, a project inside the project, folders such as `node_modules`, `dist` and `build`, or anything outside the project.
- Git itself can run your project's hooks, for example those of husky, when the agent commits. They run in the sandbox, but with access to `.git`.
- Keys in `~/.npmrc` can be read inside the sandbox, because npm needs that file.
- Secrets are recognised by known values and common shapes. An unusual one in a normal file can be missed.
- Without a sandbox, nothing contains a command. The second model checks each one first. The project's check runs without that, because the model would only see its name: you are asked once for each project before it runs. Commands do not get your secret environment variables, unless you approve one that acts in your name. Plugins do not run. This is so on Linux without `bubblewrap` (Touchdown looks only where the system installs programs, so on NixOS add it to `environment.systemPackages`), and on systems that block it: Ubuntu 24.04 does unless you allow it in AppArmor. `touchdown doctor` tells you, and [The sandbox on Linux](linux.md) says how to turn it on.

Use *Ask* mode or a separate user account for projects you do not trust.

## Package caches

Package managers keep what they download, and run it again later. A command in the sandbox can read your caches, but it keeps its own downloads in `~/.cache/touchdown/box`. This covers npm, uv, pip, Homebrew, Deno, HyperFrames and tools that follow `XDG_CACHE_HOME`. A cache folder that you set for your own terminal does not count there. Nothing changes outside the sandbox.

- **The first time, a package is downloaded again**, although you may have it already. This needs the internet, so an install that found everything in your own cache before can ask for it once.
- **It takes space**, up to as much as your own caches if the agent installs the same packages. `du -sh ~/.cache/touchdown/box` shows how much. You can delete the folder whenever no agent is working: `rm -rf ~/.cache/touchdown/box`. Your own caches stay as they are.
- **What you installed yourself still works there**, but cannot be changed: browsers for Playwright and Cypress, the hooks of pre-commit, models from Hugging Face, Poetry's environments, and versions of Yarn and pnpm from Corepack. To add one, run the command yourself, for example `!npx playwright install`.
- **These are still shared with you**: the packages of Go, Maven, Gradle, pnpm, Yarn and Bun, and Go's build cache. Settings and programs in the same folders are closed, so installing a program for your whole computer, as `pnpm add -g` does, needs a terminal.
- **Cargo's packages can only be read**, in `~/.cargo` or in the folder that you set as `CARGO_HOME`. If all that a project needs is unpacked there, the agent builds with it in the project's `target`, as you do. If not, or if Touchdown cannot tell, for example because `Cargo.lock` is missing or older than a `Cargo.toml`, the project gets a folder of its own in `~/.cache/touchdown/cargo`. It shows your packages, takes new ones, and holds a second build folder:
  - The first build there is a complete one, and it takes space: about 750 MB for Touchdown itself. `du -sh ~/.cache/touchdown/cargo` shows how much. Touchdown removes the folder of a project that is gone or was not used for 14 days. You can delete all of them whenever no agent is working.
  - A package that the agent adds is downloaded once more when you build the project yourself.
  - If a command needs a new package halfway, as `cargo add serde && cargo build` can, it fails and the agent is told why. Nothing runs twice by itself, and the next command works.
  - Cargo before 1.91 cannot have a second build folder. There, everything is built again each time the project changes between your packages and its own.
- A tool that writes to another place in `~/.cache` or `~/Library/Caches` is refused, and the agent is told why.
- The project itself is open to the agent: `node_modules`, `.venv` and build folders hold what it put there, also when you start them yourself.

### Private packages

Neither commands in the sandbox nor the tools that open files can read these sign-ins: `credentials.toml` of Cargo, also where `CARGO_HOME` leads, `credentials` of RubyGems, `settings-security.xml` of Maven, `credentials.tfrc.json` of Terraform, and the settings of `glab` and `hub`.

- **Cargo with a private registry** works in the sandbox with the packages that you have. When the agent adds one from there, or needs a new version, Cargo says `no token found`. Then run `cargo fetch` yourself, in your terminal or here as `!cargo fetch`, and the agent can go on. Registries that need no sign-in work as before.
- **Maven** cannot decrypt a password from `settings.xml` there. Download what is missing yourself, for example with `!mvn dependency:go-offline`.
- **Terraform** may say that it cannot read the file, and goes on without the sign-in.

## Programs that listen

Some programs take orders over a socket, a special file: an SSH agent signs in for you, tmux and editors type or run what they are told. A command in the sandbox cannot reach them:

- On a Mac, only sockets in the project and in temporary folders can be reached, also when a command may use the internet. On Linux, the usual places of Docker, SSH agents and your desktop session are closed.
- In temporary folders, a socket that was there before Touchdown ran its first command is closed. One that comes later is open, because tests start servers there. So start tmux and editors before Touchdown, or know that a command could reach a new one. The default server of tmux and the SSH agent that Touchdown was started with stay closed at any time.
- PostgreSQL, MySQL, MariaDB, Redis and MongoDB can be reached at their usual names in temporary folders. If your tests need another server that you started yourself, let it listen in the project or on `localhost`.
- When a command runs nothing but git and has no internet, git can use your SSH agent to sign.
- On Linux with X11, a command cannot open windows on your screen. Tests can bring a screen of their own with `xvfb-run`.

## Reporting a problem

Please report security problems privately, as described in [SECURITY.md](../SECURITY.md).
