# Contributing

## Run the tests

Run the mod tests:

```
claude plugin test .
```

The tests use a fake machine (`tests/fake-host.ts`). They never touch a real keychain, a real login or the network.

Run the typecheck:

```
npx -p typescript@5 tsc -p .
```

Claude Code must write `.claude-plugin/types` first. Mods are an early-access feature: set `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1`, then load the folder once with `--plugin-dir`. Claude Code then writes the types. Without the variable, `/accounts` does not exist and no types are written. The plugin name `account-switcher` must match the `plugin` id used for the shared state in `hooks/helper.ts`.

Run the plugin checks:

```
claude plugin validate .
```

## Record the demo

Demo mode shows mock accounts. It does not touch your real accounts, your keychain or the network.

1. Make the mock data: `D=$(demo/seed.sh)`. The command prints the folder name.
2. Make an empty folder and go into it: `mkdir -p /tmp/demo-cwd && cd /tmp/demo-cwd`.
3. Start Claude Code with only this mod: `CLAUDE_ACCOUNTS_DEMO=$D CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 claude --setting-sources project,local --plugin-dir <path to this repository>`. The option `--setting-sources` keeps your other plugins and your status line off the screen.
4. Start the recording. Type `/accounts`. The pane shows three accounts. Work is in use.
5. In a second terminal, run `demo/bump.sh $D`. Work goes to 95% of its 5-hour limit.
6. Wait up to 20 seconds. In demo mode the mod checks every 10 seconds. It switches to Personal by itself and shows the notice with the Undo button.
7. Click Undo to go back to Work. To record again, run `demo/seed.sh` for a new folder.

The screen does not say "demo". The mod writes one line to the debug log when demo mode starts. In demo mode the Add account button starts nothing real.

## Code layout

- `hooks/core/` holds the logic (keychain, files, locks, switch, probe). It runs over a `Host` interface. The real `Host` is `hooks/core/host.ts`. The tests use `tests/fake-host.ts`.
- `hooks/*.tsx` holds the pane and the band.

## Rules

- Never run the tests against real logins. A test that needs a keychain uses a throwaway keychain in a temp folder and passes it to every `security` call.
- Never run `claude setup-token` or `/login` in a test. Use the fake host.
- Never put a secret in a program argument, a log line, `$.store` or `$.state`. The one exception is in `hooks/core/keychain.ts`: a Claude Code login item over the `security -i` line limit, and its undo copy, are written in argv. Do not use `argvOverLimit` for anything else.
- Run `.github/scripts/privacy-check.sh` before you open a pull request.

To make `docs/demo.gif` again, run `demo/record.sh`. It needs tmux, asciinema and agg. It uses mock accounts and private tmux servers only.
