# @grigdesk/dsh

Terminal commands for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) as shipped by
[GrigDesk](https://app.grigdesk.com): one pinned runtime for DeepSeek, GLM and Qwen.

```bash
npm i -g @grigdesk/dsh

dsh               # choose DeepSeek, GLM or Qwen
deepseek          # DeepSeek chat in the current directory
glm               # GLM (Z.ai) chat
qwen              # Qwen chat in DSH
```

The package itself is tiny. `postinstall` downloads the standalone binary for your platform from the
[GitHub release](https://github.com/EvilDevRu/grigdesk-dsh/releases) of the same version, verifies its
SHA-256 against `manifest.json`, and keeps every version side by side:

```
~/.local/share/grigdesk-dsh/versions/v1.2.3/deepseek   # binary
~/.local/share/grigdesk-dsh/current -> versions/v1.2.3
~/.local/bin/dsh, deepseek, glm, qwen                  # terminal commands
~/.deepseek/                                          # terminal chat sessions and settings
```

Supported platforms: Linux x64, Linux ARM64, macOS on Apple Silicon.
If `~/.local/bin` is outside your `PATH`, the installer can add `qwen` next to npm's global `dsh`.
If `qwen` is a user-owned npm link to `@qwen-code/qwen-code` under your home directory,
the installer saves that link as `qwen-code` in the same directory. Run `qwen-code` for the
original CLI. The `qwen` launcher falls back to Qwen Code after npm removes DSH.
If updating Qwen Code restores its `qwen` link, run `dsh install` again. It reuses the saved
link when both commands point to the same npm entry. If either name belongs to another
program, use `dsh chat -p qwen`.

The chat checks npm's `latest` version in the background and links to the matching release in the header.
Use `npm i -g @grigdesk/dsh@latest` to upgrade, or `deepseek chat --no-update-check` to skip the check.
Existing invocations such as `deepseek chat --glm-mode=coding-plan` and
`deepseek chat --qwen-service=token-plan` open GLM and Qwen respectively.

## API keys

```bash
dsh login        # pick a provider, paste the key (hidden input) → ~/.deepseek/credentials.json (0600)
dsh login --status
dsh logout qwen
```

For direct sign-in, use `deepseek login`, `glm login`, or `qwen login`.

Keys are resolved in this order: the terminal environment (`DEEPSEEK_API_KEY`, `ZAI_API_KEY` or
`ZAI_CODING_API_KEY` for GLM API / Coding Plan, `QWEN_API_KEY`) → `~/.deepseek/credentials.json` →
the `.env` file of an installed GrigDesk. DSH reuses the saved service and region when using GrigDesk's
Qwen API key (`DASHSCOPE_API_KEY`). A Qwen Code sign-in belongs to Qwen Code. For a separate API key,
use `dsh login qwen` and choose the corresponding service when opening the chat.

## Without network at install time

```bash
npm i -g --ignore-scripts @grigdesk/dsh
dsh install      # downloads later; repeat any time
```

## Options

| Variable | Purpose |
| :--- | :--- |
| `GRIGDESK_DEEPSEEK_DOWNLOAD_BASE` | Mirror of release assets (HTTPS, or HTTP on loopback for testing) |
| `GRIGDESK_DEEPSEEK_DATA_HOME` | Where versions live (default `~/.local/share/grigdesk-dsh`) |
| `GRIGDESK_DEEPSEEK_BIN_DIR` | Where command links are created (default `~/.local/bin`) |

GrigDesk manages its own Harness installation. To select the npm binary explicitly,
set `GRIGDESK_DEEPSEEK_BIN` to the absolute path of `current/deepseek`.
MIT — see the repository license.
