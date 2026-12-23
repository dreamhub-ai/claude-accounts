# Changelog

All notable changes to this project are in this file.
The format follows Keep a Changelog.

## 2.0.8 - 2026-12-23

### Added
- The band shows each account on its own line with the room left in each limit, for example `● Work  Session 38% left · Weekly 59% left`. With one line only it puts the accounts side by side, and on a narrow screen it shows the bars, as before.

## 2.0.7 - 2026-12-21

### Fixed
- Switching works when the Claude Code login holds many MCP connector logins. Before, the switch stopped with "That is too long" because the login no longer fit on one `security` input line. Now the mod writes that one item, and the undo copy of it, with the value in a program argument, as Claude Code itself does. SECURITY.md describes the exception.
- A switch that fails and is undone no longer reports "could not be fully restored" when the Claude Code login holds non-ASCII text. The keychain keeps that text escaped, so the check now compares the login itself, and a restored item that is not valid JSON still counts as not restored.
- Undoing a switch, or finishing one that was cut short, restores a pretty-printed Claude Code login as valid JSON. Before, its line breaks were written as `\u000a` outside any string, and the restored item could not be read.

## 2.0.6 - 2026-12-17

### Added
- Manual checks report how many accounts returned a reading.
- Account cards warn when usage and reset times match across two consecutive readings.
- The account menu lets you replace a working limit key without removing the account.

### Fixed
- **Check now** and `/accounts refresh` work in any session, including during a background check. Only the session that holds the lease runs automatic switches.
- A slow batch preserves newer readings and results from keys replaced during the check.

## 2.0.5 - 2026-11-29

### Added
- Demo mode for recordings: set `CLAUDE_ACCOUNTS_DEMO` to a folder of mock data (made by `demo/seed.sh`). The mod then reads that folder only. It does not use the keychain, the network or your real accounts.

## 2.0.4 - 2026-11-26

### Fixed
- A pasted sign-in code now reaches the sign-in step with a separate Enter key. Before, the code and Enter arrived together and the sign-in step did not finish.
- When the limit key does not finish, the last lines of the sign-in screen are kept in a private file, with keys and codes removed, to help find the cause.

## 2.0.3 - 2026-11-26

### Added
- Limit key on a computer with no screen: open the link on another computer, then paste the code that the page shows into the new **Code** box in the pane. The code goes to the sign-in step through a private pipe and is not logged.

## 2.0.2 - 2026-11-26

### Fixed
- The keychain check now does a test save. Before, a lookup could succeed while every save failed, so the mod chose the keychain and saving stopped with a keychain message, also in a normal terminal window.

## 2.0.1 - 2026-11-26

### Fixed
- Saving an account no longer stops with a keychain message when Claude Code cannot open the keychain, for example in the agents view. The mod now keeps saved logins in a private file there.
- The mod records its choice once, at the first save, so every Claude Code window sees the same saved accounts.
- A switch writes the Claude credentials file when the keychain is not reachable, so it works without the keychain.
- No message asks you to open a terminal or run a command. The debug log now holds the exit code and message of a refused keychain call (never a secret).

### Added
- Settings > Advanced shows where saved logins are kept.

## 2.0.0 - 2026-11-26

### Changed
- The mod no longer uses Python. All logic runs inside the mod with programs that macOS and Linux already have. The `helper` folder is gone.
- New Overview: one card per account with room-left bars for the 5-hour and week limits, a "Room across all accounts" summary, and one band row above the prompt with small bars.
- Every action is a button. The mod never asks you to type a command or open a terminal.

### Added
- One-click **Add account**: Claude opens its own sign-in, the mod saves the new login, gets the limit key, and shows the new card. A failed step shows one plain line and **Try again**.
- Auto-switch now happens by itself and shows a notice with a real **Undo** in the pane and above the prompt.
- A "..." menu on each card for Rename, Move and Remove.

### Fixed
- The limit-key step is ended with a real kill, so Cancel and the time limit stop `claude setup-token` even while it waits for the browser.
- The add-account flow waits for the new login to reach Claude's stores, and **Try again** continues from the saved login instead of starting a second sign-in.
- A symlinked `~/.claude.json` is written through and keeps its mode; it is no longer replaced by a world-readable file.
- Switch locks left by a killed Claude Code clear in about 40 seconds. Network checks end after 15 seconds. System messages in other languages no longer break lock and file checks on Linux.
- The pane shows the error and a **Check again** button when the first list fails.
- Secret files are flushed to disk before they replace the old file.

### Security
- Secrets now pass through the memory of the Claude Code process. They go to system programs on standard input only. They are never in program arguments, never logged and never stored in the mod state or store.

## 1.0.0 - 2026-11-25

### Added
- A band above the prompt that shows the 5-hour and weekly limits of each saved account. Click the band to open the pane.
- A pane (`/accounts`) with an Accounts section and a Settings section. Every normal task works with clicks.
- Account cards with limit bars, reset times, burn rate, token expiry and state chips.
- Account actions: Switch, Rename, Leave out of auto-switch, Move up, Move down and Remove.
- Add an account from the pane: Save this account, and the sign-in for the limit key in the browser. No terminal is needed.
- Settings: auto-switch, switch thresholds, check interval, minimum gap between switches, switch notes, band on or off, and Advanced options.
- Auto-switch to the account with the most room. A leader session checks the limits for all sessions.
- Crash-safe switch: a journal records each switch, and any failure or crash undoes it.
- Linux support with a private file store for saved logins.
- Optional file backup of saved logins on macOS for background sessions.
- Diagnostics line that you can copy for a bug report.

### Fixed
- The limit-key step is ended with a real kill, so Cancel and the time limit stop `claude setup-token` even while it waits for the browser.
- The add-account flow waits for the new login to reach Claude's stores, and **Try again** continues from the saved login instead of starting a second sign-in.
- A symlinked `~/.claude.json` is written through and keeps its mode; it is no longer replaced by a world-readable file.
- Switch locks left by a killed Claude Code clear in about 40 seconds. Network checks end after 15 seconds. System messages in other languages no longer break lock and file checks on Linux.
- The pane shows the error and a **Check again** button when the first list fails.
- Secret files are flushed to disk before they replace the old file.

### Security
- The limit key from the in-pane sign-in is stored only when the API proves which organization it belongs to and it matches the saved account. The API names the organization, not the seat: two seats of one team cannot be told apart, so check which claude.ai account the browser uses.
- Saved logins and limit keys can be read by any program that runs as you. The README and the pane say so, and show the deny rule for Claude's Read tool.

### Known issues
- If the browser cannot reach the local sign-in page (SSH or a headless machine), the in-pane sign-in waits up to 10 minutes before it offers the terminal command.
- Sessions of the Claude desktop app may not follow a switch.
