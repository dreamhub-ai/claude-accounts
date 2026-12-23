# Claude Accounts

Dreamhub maintains this fork of [Claude Accounts by Sahar Carmel](https://github.com/SaharCarmel/claude-accounts). It keeps the original plugin ID and uses the same local account store. Enable only one copy at a time.

Claude Accounts is a mod for Claude Code. It shows how much room is left in the 5-hour limit and the weekly limit of each saved Claude account. It switches the Claude login of this machine to the account with the most room. You do everything with clicks.

![Claude Accounts: room-left bars for each account, an automatic switch when one is almost full, and Undo](docs/demo.gif)

The recording uses mock accounts. To record it again, run `demo/record.sh`.

> **Disclaimer.** This project is unofficial. It is not affiliated with or endorsed by Anthropic.
> Read Anthropic's terms (the Consumer Terms and the Usage Policy) before you use several accounts to get around usage limits.
> You are responsible for how you use this tool.

## Requirements

- Claude Code 2.1.332 or newer, with mods (plugin function hooks) turned on. Mods are an early-access feature. Turn them on with the environment variable `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1`. To set it for every session, put it in the `env` block of `~/.claude/settings.json`, then restart Claude Code.
- macOS or Linux. Windows is not supported.
- No other software. The mod uses only programs that macOS and Linux already have. It needs no Python.

## What it looks like

The band above the prompt. Each account has its own line with the room left in each limit. Session is the 5-hour limit, as in `/usage`. Click the band to open the pane.

```text
● Work      Session 62% left · Weekly 15% left · click for details
○ Personal  Session 98% left · Weekly 85% left
```

With room for one line only, the band puts the accounts side by side. On a narrow screen each account then has two small bars instead: 5-hour and week. A full bar means much room.

```text
● Work ▰▰▰▰▱▱ ▰▱▱▱▱▱ · ○ Personal ▰▰▰▰▰▰ ▰▰▰▰▰▱ · click for details
```

The Overview in the pane:

```text
[ ● Overview ] [ ○ Settings ]
Work is almost full. Switched to Personal.      [ Undo: back to Work ] [ × ]

Room across all accounts
5-hour  ████████████████░░░░  1.6 of 2 accounts free
Week    █████████████░░░░░░░  1.3 of 2 accounts free

╭ ● In use ─────────────────╮ ╭ Personal ─────────────────────╮
│ Work                  │ │ 5-hour ████████ 95% left   │
│ 5-hour ██░░░░░░ 8% left   │ │ Week   ███████░ 80% left   │
│ Week   █████░░░ 62% left  │ │ [ Switch to this ] [ … ]   │
╰───────────────────────────╯ ╰────────────────────────────╯
┌ - - - - - - - - - - - - - ┐
  + Add account  Sign in and you're done
```

A full bar means a lot of room left. The bar is green when there is plenty, amber when it is getting low and red when it is nearly empty.

## Install

In Claude Code, type:

```
/plugin install account-switcher --marketplace dreamhub-ai/claude-accounts
```

Answer `y` to add the marketplace. Then pick a scope. The plugin is called `account-switcher`; the repository is called `claude-accounts`.

You can also use the shell:

```
claude plugin install account-switcher --marketplace dreamhub-ai/claude-accounts
```

In the desktop app, use + > Plugins > Add marketplace.

To check that it loaded, start a new session and type `/accounts`. If the command exists, the mod is on. If it does not, the environment variable above is not set for that session.

## First run

1. Click the band, or type `/accounts`.
2. Press **Save this account**. This saves the account that you are signed in to now.
3. To add the next account, press **Add account**. Claude opens its own sign-in. Sign in as the other account. Claude Accounts sees the new login, saves it, and then opens your browser one time to get the limit key. The limit key is a one-year key that lets Claude Accounts read your limits. Use the same claude.ai account in the browser. Claude Accounts checks the organization. Two accounts in the same organization can pass this check, so verify the email shown in the browser.

   On a computer with no screen or browser, press **Copy link** and open the link on another computer. If the page shows a code, paste the code in the **Code** box in the pane and press Enter.
4. The new account appears as a card.

If a step fails, the pane shows one line that says what happened and a **Try again** button.

## Check limits and replace a key

Choose **Check now** in Overview or run `/accounts refresh` from any session. The completion message shows how many accounts returned a reading. An account at its limit can still return a valid reading.

If two accounts report the same nonzero usage pattern and reset times for both windows twice in a row, their cards show a warning. This can happen by coincidence. The warning does not change auto-switching.

To correct a key, open **…** on the account card and choose **Replace limit key**. Verify the email in the browser before approving. Use a separate browser profile if necessary. Your existing key stays in place until verification succeeds. A card with no key shows **Get limit key**.

## Auto-switch and Undo

When the active account reaches its switch point (default 90% of the 5-hour limit or 95% of the week limit), Claude Accounts switches to the account with the most room. It does this by itself. Then it shows a notice in the pane and above the prompt, for example "Work is almost full. Switched to Personal." Press **Undo** to go back for real. The notice stays until you press Undo or the close button, or until the next switch.

## Settings

| Setting | Default | Range |
|---------|---------|-------|
| Auto-switch | On | On or off |
| Switch at 5-hour use | 90% | 50-99 |
| Switch at weekly use | 95% | 50-99 |
| Check limits every | 5 min | 1, 5, 10, 15 or 30 min |
| Minimum gap between switches | 10 min | 5, 10, 15, 30 or 60 min |
| Note when switching | On | On or off |
| Band above the prompt | On | On or off |
| Advanced: File backup of saved logins | Off | On or off |
| Advanced: diagnostics | - | Copy a status line |
| Advanced: reset to defaults | - | Button |

All sessions share the settings.

## How switching works

- One session runs background checks and auto-switches. In any session, **Check now** or `/accounts refresh` checks all saved accounts and reports how many returned a reading.
- The room of an account is the smaller room of its two windows.
- When two accounts have the same room, the account higher in the list wins.
- An account that you leave out of auto-switch is never picked.
- Running sessions follow the switch within about 30 seconds.

## Why nothing is lost

- A switch swaps only the Claude sign-in pieces and the account entry.
- MCP connector logins, plugin secrets and other entries in the same keychain item or file stay.
- Each saved login keeps its newest copy and one backup.
- A journal records every switch. Any failure or crash undoes the switch.

## Security model

**Where secrets live**

- macOS: login keychain items under the service `claude-accounts`.
- Linux: `~/.local/share/claude-accounts/vault`. The folder is 0700 and each file is 0600. The path is fixed; Claude Accounts does not read `XDG_DATA_HOME`.
- macOS, when a session cannot open the keychain (for example the agents view): the same folder as the file backup below, with the logins and limit keys. Claude Accounts chooses this once, at the first save, and records it in `~/Library/Application Support/claude-accounts/store-kind.json`. All sessions then use it. The files are 0600, the same protection as Claude Code's own `~/.claude/.credentials.json`.
- macOS, optional file backup: `~/Library/Application Support/claude-accounts/vault`.

These places are outside `~/.claude`, which every Claude session reads freely. That does not make them safe from your own programs. **Any program that runs as you can read the saved logins and limit keys in both stores, an agent with shell access included.** On macOS, `security find-generic-password -s claude-accounts -w` prints a saved item without a prompt. On Linux, `cat` reads the vault files. Only Claude's own Read tool can be blocked, with a deny rule in your Claude Code permissions. Claude Accounts shows the exact rule (Settings > Advanced) and, on Linux, right after you save the first account. The Linux vault holds the refresh-token login, its backup and the one-year limit key of every account. The macOS file backup, when you turn it on, holds the logins only.

If that is not acceptable on your machine, do not use this mod.

**What the mod sees**

The mod runs inside the Claude Code process. A login or a limit key passes through the memory of that process while the mod saves or switches it. The mod sends secrets to the system programs on standard input only. It never puts a secret in a program argument. It never logs a secret. It never stores a secret in the mod state or the mod store. The pane and the band show no secret.

**What leaves the machine**

- HTTPS calls to `api.anthropic.com` to read your limits. Each check sends one tiny message (one token, to the claude-haiku-4-5 model) per account. It counts toward that account's usage.
- The browser sign-in at claude.ai.

There is no telemetry.

## Limits

- Sessions of the Claude desktop app may not follow a switch.
- A login that Claude stored as a sealed overflow item cannot be saved or switched.
- A custom `CLAUDE_CONFIG_DIR` is not supported.
- On macOS, a background session needs one terminal session to finish a switch. The file backup removes this need.
- An organization that blocks long-lived keys shows no limits. Switching still works.
- The one-click sign-in on Linux uses `script -qc`. It is not tested on a real Linux machine.

## Uninstall

1. Remove each account in the pane. This deletes its saved login and its key. Do this first: after you uninstall, the pane is gone.
2. Type `/plugin uninstall account-switcher`.
3. Delete the folder:
   - macOS: `~/Library/Application Support/claude-accounts`
   - Linux: `~/.local/share/claude-accounts`
4. macOS only, if you skipped step 1 or a crash left items behind: open Keychain Access, search for `claude-accounts` and delete every item with that service name (items named `_undo:...` are leftovers of a crash).

## Troubleshooting

Open Settings > Advanced > Diagnostics and press **Copy**. Add the text to your bug report. The text holds no secrets. It names the session by its id; remove that before you share it if you prefer.

## License

MIT. See `LICENSE`.
