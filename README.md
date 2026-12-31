<p align="center">
  <a href="https://dsh.grigdesk.com/">
    <picture>
      <source media="(max-width: 640px)" srcset="docs/images/readme/hero-mobile.svg">
      <img src="docs/images/readme/hero.svg" width="1280" alt="DeepSeek Harness for GrigDesk">
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://github.com/EvilDevRu/grigdesk-dsh/releases">
    <img align="center" src="https://img.shields.io/github/v/release/EvilDevRu/grigdesk-dsh?label=version&amp;color=30363d" alt="Latest stable release">
  </a>
  <a href="https://github.com/EvilDevRu/grigdesk-dsh/actions/workflows/dsh.yml">
    <img align="center" src="https://github.com/EvilDevRu/grigdesk-dsh/actions/workflows/dsh.yml/badge.svg" alt="Build and checks">
  </a>
  <a href="LICENSE">
    <img align="center" src="https://img.shields.io/badge/license-MIT-30363d" alt="MIT license">
  </a>
</p>

<p align="center">
  <strong><a href="#install">Install</a></strong> &nbsp; / &nbsp;
  <a href="https://github.com/EvilDevRu/grigdesk-dsh/releases">Releases</a> &nbsp; / &nbsp;
  <a href="#documentation">Docs</a> &nbsp; / &nbsp;
  <a href="https://dsh.grigdesk.com/">DSH website</a>
</p>

<p align="center">
  One executable for DeepSeek, GLM (Z.ai), and Qwen in the terminal.<br>
  It bundles <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a>,
  a pinned Node.js runtime, and the ACP and web integrations for GrigDesk.
</p>

## Install

### Terminal via npm

Install with Node.js 18.18 or later once the npm package and its matching GitHub release are published.
For an unpublished build, see [Build from source](docs/development.md#быстрый-старт).

```bash
npm i -g @grigdesk/dsh
```

The installer downloads the standalone binary for your platform and verifies its SHA-256 against `manifest.json`.
The npm installer supports Linux x64, Linux ARM64, and macOS on Apple Silicon.
By default, it keeps binaries under `~/.local/share/grigdesk-dsh/`.
Run `dsh` to choose a provider, or pass `-p deepseek`, `-p glm` or `-p qwen` to open that chat directly.
The `dsh` command is npm's own `bin` link; if npm's global `bin` directory
is outside your `PATH`, add it yourself.
If npm skipped the install script, run `dsh install` to fetch the binary.
Upgrades remove old DSH links to this package's retired launchers. Other commands are left in place.
See the [npm package documentation](npm/README.md) for mirrors and custom install paths.

### In GrigDesk

In GrigDesk, open **Settings → AI providers → Providers → DeepSeek, GLM or Qwen → Overview**.
Select **Install** to install a compatible release using `npm i -g @grigdesk/dsh@<version>`.
All three providers share the package with the terminal. GrigDesk uses the ELF path returned
by the package through `current/deepseek`, adds npm's `bin` directory to PATH and shows the
terminal check result in the maintenance dialog.
During an update, GrigDesk checks the staged binary before switching the active version.
If a check fails, subsequent turns continue to use the previous binary.
For manual cleanup, run `dsh remove` before `npm uninstall -g @grigdesk/dsh`.
Use `dsh remove --help` to see the syntax without deleting files.

### Download the binary

Once a stable release is published, download desktop binaries from
[GitHub Releases](https://github.com/EvilDevRu/grigdesk-dsh/releases).

| Platform | Download |
| :--- | :--- |
| Linux x64 | [`dsh-linux-x64`](https://github.com/EvilDevRu/grigdesk-dsh/releases/latest/download/dsh-linux-x64) |
| Linux ARM64 | [`dsh-linux-arm64`](https://github.com/EvilDevRu/grigdesk-dsh/releases/latest/download/dsh-linux-arm64) |
| macOS on Apple Silicon | [`dsh-darwin-arm64`](https://github.com/EvilDevRu/grigdesk-dsh/releases/latest/download/dsh-darwin-arm64) |
| Windows x64 | [`dsh-win32-x64.exe`](https://github.com/EvilDevRu/grigdesk-dsh/releases/latest/download/dsh-win32-x64.exe) |
| Windows ARM64 | [`dsh-win32-arm64.exe`](https://github.com/EvilDevRu/grigdesk-dsh/releases/latest/download/dsh-win32-arm64.exe) |
| Android ARM64 (`arm64-v8a`) | [`dsh-android-arm64-v8a`](#android-bundles) |
| Android x86_64 | [`dsh-android-x86_64`](#android-bundles) |

<details>
<summary><strong>Verify a manual download</strong></summary>

Download the matching `.sha256` file into the same directory. For Linux x64, run:

```bash
sha256sum -c dsh-linux-x64.sha256 &&
  chmod +x dsh-linux-x64 &&
  ./dsh-linux-x64 --verify --json
```

For Linux ARM64, use `dsh-linux-arm64` in the commands above. On macOS, use
`shasum -a 256 -c dsh-darwin-arm64.sha256` for the checksum and
`dsh-darwin-arm64` for the executable.

On Windows, compare the output of `Get-FileHash .\dsh-win32-x64.exe -Algorithm SHA256`
with the `.sha256` file, then run `.\dsh-win32-x64.exe --verify --json`.
For Windows ARM64, use `dsh-win32-arm64.exe` in both commands.

</details>

### Android bundles

Open the workflow run for the `v*` tag you need and download the bundle for your architecture
from **Artifacts**. Each bundle contains the `.so` libraries for APK packaging and a `SHA256SUMS` file.
[GitHub Actions runs](https://github.com/EvilDevRu/grigdesk-dsh/actions/workflows/dsh.yml) ·
[APK packaging guide (Russian)](docs/development.md#комплекты-android)

<a name="терминальный-чат"></a>

## Terminal chat

Use `dsh login` to choose a provider and add its API key, or set the environment variable for your connection.
Run `dsh login deepseek`, `dsh login glm`, or `dsh login qwen` to sign in directly.
Run `dsh` from your project directory; `-p` picks the provider, for example `dsh chat -p glm`.
For a manual download, use the binary path, for example `./dsh-linux-x64 login` to set up the key
and `./dsh-linux-x64 chat` to open a chat. Use the arrow keys or left-click to select a connection
and access mode. `dsh chat --glm-mode coding-plan` opens GLM, and
`dsh chat --qwen-service token-plan` opens Qwen. Both flags also accept `--option=value`.
When DSH reuses GrigDesk's Qwen API key, it also uses the saved API service and region.
For Qwen, `dsh login --status` shows where the API key came from. A Qwen Code sign-in belongs to that CLI.
GLM supports `dsh chat -p glm --mode ask`. Each `edit`, `write` or `bash` call needs its own
approval, including repeated commands. The other modes are `workspace-write` (Auto) and `read-only`.
Use `/mode` between turns to open a new session with a different access mode. Each mode has
its own session history. `--add-dir` is available with Ask and Auto. `--schedule` requires GLM Auto.

DSH starts without a model prompt. Each provider remembers its last model and reasoning effort.
On first use or if that model disappears, DSH selects the first model in the catalog.
It prefers `medium`, falls back to the middle of the enabled levels and skips effort if unavailable.
`--resume` and `--last` keep the session's own settings. Explicit `-m` and `--effort` take priority.
For Qwen, `-m` keeps the other models from `/models` available. Set `QWEN_MODELS` to a comma-separated
list for services without model discovery.

Between turns, type `/` to see commands for the current provider. Type to filter, move with
`↑` and `↓`, use `Enter` or a click to select, `Tab` to complete and `Esc` to dismiss.

| Command | Action |
|---|---|
| `/provider` or `/executor` | Switch to DeepSeek, GLM or Qwen in a new chat. |
| `/model` | Switch models in this chat, then optionally choose reasoning effort. |
| `/effort` | Change reasoning effort for the current model. |
| `/image file [:: question]` | Send a PNG, JPEG or WebP up to 10 MiB to a Qwen model with image input. |
| `/mode` or `/permissions` | Choose the access mode. Changing it starts a new session. |
| `/skills` or `$` | Search skills and insert `/name` into the draft. Press `Enter` again to send. |
| `/status` | Show the provider, model, effort, folder, permissions and session ID. |
| `/clear` and `/resume` | Start a fresh session or return to an earlier one. |
| `/update` | Show version and update information. Installation remains manual. |

For example, type `/provider glm`, then `/model glm-5.3` and `/effort low`. A provider switch keeps
your previous conversation private. Switch back to its provider and access mode and use `/resume`
to continue it. If the new connection fails, you can keep working in the original chat.

Type `$` after a space to insert a skill within a prompt. The terminal uses the current
Harness session's skills, including `.agents/skills/<name>/SKILL.md` and
`.dsh/skills/<name>/SKILL.md` in the project and `~/.agents/skills/<name>/SKILL.md`
for the user. Skills marked `user-invocable: false` stay out of the menu.

The input stays available while a turn is running. The activity line shows the current phase,
elapsed time and active tool. The footer shows the model, reasoning effort, folder, access mode
and current task. Live background commands appear above the input.

| Key | Action |
|---|---|
| `Enter` during a turn | Queue a message. The next one runs after the current turn succeeds. |
| `↑` in an empty input | Edit the latest pending message, or recall history if the queue is empty. |
| `Esc` in the input or `Ctrl+C` | Cancel the turn. Cancellation or an error pauses the queue. |
| `Shift+←` or `F4` | Answer a question without losing your draft. Pick an option or type a reply. |
| `Space` in a multiple-choice question | Toggle a choice. Press `Enter` to submit the selection. |
| `Tab` then `Enter` | Expand a group, change, reasoning or tool result. `Esc` returns to the input. |
| `PgUp` and `PgDn` or wheel | Scroll through the transcript or a long request. |
| `Alt+Enter` | Insert a newline. Paste also preserves line breaks. |

Your prompts appear on a shaded band. Replies support Markdown tables, quotes and fenced code.
A blank line separates reply text from reasoning and tool results. When a reply contains
several reasoning blocks, each appears in its original position. Click a block or use
`Tab` and `Enter` to expand it.
Consecutive successful tool calls collapse into a summary. Click to inspect them individually.
Failed calls and proposed file changes stay visible. A permission request shows the command
or file contents. Use the arrow keys to select **Allow once** and confirm with `Enter`.
The initial selection is **Reject**. `Esc` rejects the action. The draft returns after the decision.
Set `NO_COLOR=1` to remove colors and text styling.
Sessions and chat settings are stored in `~/.deepseek/cli/` by default.
[Chat setup (Russian)](docs/development.md#терминальный-чат)

| DeepSeek | DSH |
|---|---|
| [V4.1 Flash](https://api-docs.deepseek.com/news/news261214/) | `dsh chat -p deepseek -m deepseek-flash` |
| V4 Pro | `dsh chat -p deepseek -m deepseek-v4-pro` |

### Images and video

On official Qwen routes, DSH fills in missing limits and vision capabilities for known models.
Qwen4 Max and Qwen4 35B-A3B support `off`, `low`, `high` and `xhigh`. Switching reasoning off
caps the answer at 131,072 tokens. Service limits and the available context can lower this further.
DSH keeps dedicated image, video and speech generators out of the chat model selector.

In a writable terminal chat, ask the agent to create an image or video in plain language.
Each request needs a separate confirmation before files or prompts go to the generation API.
Review the model, size, duration, prompt and references. DSH saves results in the working directory.

| Account | Available operations |
|---|---|
| QwenCloud Token Plan or direct regional QwenCloud / DashScope API | Generate and edit images with Qwen-Image-3.5 or 3.0 Pro. Generate or extend video with HappyWan. HappyWan Prime requires API access. |
| Z.ai API | Generate images with GLM-Image or 5/10 second videos with CogVideoX-3. |

Models and quotas depend on the account and region. Other endpoints, including Coding Plan,
receive no media tools. DSH never switches to a separate billing route.
Qwen edits can use a mask as a visual reference. The model may also change pixels outside the mask.
Extending a clip may return only the new segment. Cancelling stops local processing.
A job the service has already accepted may still be billed. Check its status before trying again.

## Updates and compatibility

The terminal checks `@grigdesk/dsh@latest` in the background. When a newer stable release
has a binary for your platform, a welcome card shows both versions, the npm command and
a link to the GitHub release. During a conversation or in a small terminal, the link stays
in the header. Checks use a 20-hour cache. Use `dsh chat --no-update-check` to skip a check
for a session. To upgrade an npm installation, run `npm i -g @grigdesk/dsh@latest`.

GrigDesk uses the npm version and checks its release manifest for platform, architecture,
minimum server version, and host contract.
When a newer compatible release is available, choose **Update to …** in the provider card.

Stable releases require GLM admission for the bundled runtime. Each release includes
`manifest.json` and a SHA-256 checksum for each binary.

Pushes to `main` and pull requests run type and import checks. Pushing a `v*` tag
runs the full tests and builds the release binaries for Linux, macOS, and Windows.
The Apple Silicon binary is built and verified on a native macOS 26 runner.
Windows builds require Go to compile a small process identity helper. The binary
includes this helper and uses Win32 to check the cache lock owner before extraction.
The installed program needs neither Go nor PowerShell for this check.
On Windows a chat can wait up to three minutes for a concurrent model scan to
finish checking the same cached package. If Windows temporarily blocks the last
directory rename, DSH retries it for up to 7.5 seconds while holding the cache lock.
GitHub Release waits for both the tests and the desktop builds to pass.
The same workflow run builds the [Android bundles](#android-bundles).

In GLM, `subagent` and `subagent_fork` wait for a result by default. Set `run_in_background: true`
to let the subagent run in the background. When spawning an agent, you can choose its model
and reasoning effort from the GLM catalog. A fork inherits its parent's model route.
In GrigDesk, Harness announces the child session after it accepts the delegated prompt.
If the launch is rejected, the parent receives the tool failure and can finish its reply.

For GLM chats in GrigDesk, `glmAskBeforeChanges` indicates support for **Ask**.
GrigDesk sets `askBeforeChanges` for the turn. Harness waits for one approval per
`write`, `edit` or `bash` call, including repeated commands. File reads and searches
stay available. Subagents leave changes to the main agent. In **Auto**, the sandbox
handles ordinary writes and commands. Both modes require approval to expand access
or use a project MCP tool. Terminal sessions keep their own permission settings.

For GrigDesk-managed GLM schedules, the ELF advertises `glmManagedSchedule`.
GrigDesk opens the target session under current permissions and authorizes each
occurrence through its private Harness connection. The terminal flag
`dsh chat -p glm --mode workspace-write --schedule` uses the native timer
in the open terminal session.

For Qwen reviews in GrigDesk chats, the ELF advertises `qwenWorkflow`. Foreground `workflow`
is allowed automatically in auto and read-only modes and requires approval in default mode.
Its live children get read-only workspace tools.
The parent turn owns their execution and cancellation.

The GrigDesk chat tool policy classifies tools by effect. Session-internal tools — reads and
search, planning, `ask_user_question`, `present`, agent-tree listings, own background jobs and
MCP resource listings and resource reads — never ask in any mode. In auto, `bash`, `write` and
`edit` are decided by the native sandbox across every granted root; a question remains for
protected or unverifiable file paths and for explicit `sandbox_permissions` escalation. Every
other tool asks in default and auto and is denied in read-only.

## Documentation

Run `bin/grigdesk-dsh-ctl` without arguments to open the maintenance menu. Hover over an item
or select it with the arrow keys or mouse wheel to see its description below the list.
Open the selected item with a left click or Enter. Build and check commands show progress for each step.

| Topic | Where to look |
| :--- | :--- |
| GrigDesk setup and chats | [DeepSeek and GLM in GrigDesk][grigdesk-guide] |
| Build from source, use the terminal menu, test, and publish | [Development and releases (Russian)](docs/development.md) |
| Compatibility requirements for GrigDesk | [Host contract](contracts/grigdesk-host-contract.json) |
| GLM admission for this build | [Admission records](compatibility/glm.json) |
| Upstream source and pinned revision | [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [Upstream lock](vendor/deepseek-harness/upstream.lock.json) |

[grigdesk-guide]: https://github.com/EvilDevRu/grigdesk/blob/main/docs/grigdesk/guide/en/deepseek.md

## Contributing

Open a [GitHub issue](https://github.com/EvilDevRu/grigdesk-dsh/issues) to report a packaging or compatibility problem.
Include the release tag, platform, and output of `--runtime-info --json`. See the
[development guide](docs/development.md) for the checks to run before submitting a change.

## License

[MIT](LICENSE) © Dmitry Yurchenko. The release bundles the license notices for DeepSeek Harness, Node.js, and dependencies.
