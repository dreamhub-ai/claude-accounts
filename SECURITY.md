# Security Policy

## Supported versions

| Version | Supported |
|---------|-----------|
| 2.0.x   | Yes       |

## How to report a problem

Use GitHub private vulnerability reporting.
Open the Security tab of this repository.
Choose "Report a vulnerability".

If the Security tab has no "Report a vulnerability" button, the maintainer has not turned the feature on yet. Then open a public issue that says only "security contact request". Do not put details in it. The maintainer will give you a private way to send them.

Do not open a public issue with details of a security problem.

## What is in scope

- Exposure of a token or a login.
- A switch that loses a saved login.
- Path attacks and symlink attacks.

## What to expect

You get a first response within 7 days.

## How secrets are handled

- Claude Accounts runs inside the Claude Code process. Logins and limit keys pass through the memory of that process while the mod saves or switches them. Claude Code already holds them there.
- Every system call and file read of the mod goes through the Claude Code mod API. Another mod that is installed with hooks on `process.run`, `process.spawn` or `fs.read` can see what these calls carry: the logins, and the limit key on the sign-in screen. Install only mods you trust next to this one. Only the network call hides its credential headers.
- Secrets go to system programs (`/usr/bin/security` and the file tools) on standard input. One exception, the same one Claude Code makes: `security` reads at most about 4 KB per line on standard input, and the Claude Code login item can be larger when it holds MCP connector logins. Then the mod writes that item, and the undo copy of it that a switch keeps, with the value in a program argument (as hex). Other programs that run as you can see it for the moment that one `security` call runs. Every other secret is never in a program argument.
- A secret is never logged. A secret is never stored in the mod state or the mod store. Those hold only non-secret data such as names, times and percentages.
- The saved logins are in the keychain (macOS) or in a private folder (Linux). Any program that runs as you can read them. See the README.
- On macOS, a Claude Code session that cannot open the keychain (for example the agents view) keeps the saved logins in files: `~/Library/Application Support/claude-accounts/vault`. The folder is 0700 and each file is 0600. This is the same protection as the `~/.claude/.credentials.json` file of Claude Code. The mod records this choice in `store-kind.json` at the first save, and all sessions then use it.
