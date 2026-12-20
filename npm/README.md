# @grigdesk/dsh

The `dsh` command runs [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
as shipped by [GrigDesk](https://app.grigdesk.com) for DeepSeek, GLM and Qwen.

```bash
npm i -g @grigdesk/dsh

dsh                     # choose DeepSeek, GLM or Qwen
dsh chat -p deepseek    # DeepSeek chat in the current directory
dsh chat -p glm         # GLM (Z.ai) chat
dsh chat -p qwen        # Qwen chat in DSH
```

The package itself is tiny. `postinstall` downloads the standalone binary for your platform from the
[GitHub release](https://github.com/EvilDevRu/grigdesk-dsh/releases) of the same version, verifies its
SHA-256 against `manifest.json`, and keeps every version side by side:

```
~/.local/share/grigdesk-dsh/versions/v1.2.3/deepseek   # binary
~/.local/share/grigdesk-dsh/current -> versions/v1.2.3
~/.deepseek/                                          # terminal chat sessions and settings
```

Supported platforms: Linux x64, Linux ARM64, macOS on Apple Silicon.
The `dsh` command is npm's own `bin` link; the package creates no extra links and does not
touch your `PATH`. If npm's global `bin` directory is outside your `PATH`, add it yourself.
Upgrading removes user-owned links to this package's retired launchers in the npm prefix,
`~/.local/bin` and the old command directory if explicitly configured. Other commands are preserved.

The chat checks npm's `latest` version in the background and links to the matching release in the header.
Use `npm i -g @grigdesk/dsh@latest` to upgrade, or `dsh chat --no-update-check` to skip the check.
`dsh chat --glm-mode=coding-plan` and `dsh chat --qwen-service=token-plan` open GLM and Qwen respectively.

## API keys

```bash
dsh login              # pick a provider, paste the key (hidden input) → ~/.deepseek/credentials.json (0600)
dsh login --status
dsh logout qwen
```

For direct sign-in, use `dsh login deepseek`, `dsh login glm`, or `dsh login qwen`.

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
| `GRIGDESK_DEEPSEEK_DATA_HOME` | Absolute, non-root directory (default `~/.local/share/grigdesk-dsh`) |

GrigDesk installs this same npm package for DeepSeek, GLM and Qwen. During managed installation
it passes a private `GRIGDESK_DSH_STAGE` directory to npm. The hook prepares a candidate there
without changing `current`. GrigDesk checks the candidate and passes the directory and
`GRIGDESK_DSH_APPROVED_SHA256` to `dsh install --json`. The launcher verifies the copy and
switches `current`. Both variables are reserved for this operation. Leave them unset in your shell.

On success, `dsh install --json` writes one JSON object
to stdout. Log messages also go to stderr. On failure it exits with code 1
and leaves stdout empty. `dsh status --json` returns the same fields without contacting the network.
The package metadata declares `grigdeskDshProtocol: 2` for this contract; protocol 1 also
reported terminal commands and is no longer accepted.

| Field | Meaning |
| :--- | :--- |
| `version` | npm package version |
| `binary` | Absolute path `<dataHome>/current/deepseek`, or `null` when no active ELF is available |
| `dataHome` | Absolute data directory of the installed ELF versions |
| `installedVersions` | Installed release tags such as `v1.2.3` |
| `warnings` | Always empty; kept for the contract shape |

To remove the downloaded binaries, then remove the npm package:

```bash
dsh remove
npm uninstall -g @grigdesk/dsh
```

Only `dsh remove` and `dsh remove --json` delete files. Use `dsh remove --help` for usage.
The command only removes versions with a complete package receipt. It restores moved files
if another version or the active link cannot be removed.
`dsh remove --json` writes one `{ "warnings": [] }` object on success. If ELF cleanup fails,
the command exits with code 1, leaves stdout empty and keeps the versions for retry.

npm 7 and later do not call uninstall hooks. Terminal account settings and chats are kept.
MIT — see the repository license.
