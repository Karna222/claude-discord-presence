# claude-discord-presence

Shows what Claude Code is doing on your Discord profile.

```
Playing
Claude Code
Opus 5.6 xHigh · 22.9M tok · 35% ctx
my-project · Running a command
0:02:41
```

One Node file, no dependencies. It connects only to the Discord app on your own computer.

## Requirements

- Node 20.11 or newer
- The Discord **desktop** app, open and signed in (the browser version can't show this)
- A recent Claude Code. Older versions, such as 2.1.2, don't report effort or context size, so the card leaves those out.

Tested on macOS. The Linux and Windows socket paths are in the code but haven't been tried.

## Set up

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications). Discord rejects "Claude Code" as an application name, so call it something else. The card sends its own display name.
2. Under **Rich Presence → Art Assets**, upload a picture named `claude`. You can also set `largeImage` in the config to an image URL.
3. Copy the **Application ID** from General Information and run:

   ```bash
   node presence.mjs install <application-id>
   ```

4. In Discord, turn on activity sharing under **User Settings → Activity Privacy**.
5. Send a prompt in Claude Code. If a session that was already open doesn't show up, restart it.

`install` copies the script to `~/.claude/discord-presence/` and adds hooks to `~/.claude/settings.json`, keeping your other settings. Run it again after changing `presence.mjs`; the application ID is remembered.

## Commands

| Command | What it does |
| --- | --- |
| `install [application-id]` | Install or update |
| `status` | Show the connection, the current card and recent log lines |
| `preview <transcript.jsonl> [context-window]` | Print the card for a saved session, without Discord |
| `uninstall` | Remove the hooks and the `discord-presence` folder |

## Settings

Edit `~/.claude/discord-presence/config.json`. Most changes apply within a few seconds; a new `clientId` needs `install` to be run again.

| Key | Default | Meaning |
| --- | --- | --- |
| `clientId` | | Your Discord application ID |
| `displayName` | `"Claude Code"` | Name shown on the card. `""` uses the application's own name |
| `largeImage` | `"claude"` | Art asset name or image URL |
| `showProject` | `true` | Show the project folder's name |
| `projectNames` | `{}` | Rename projects: `{ "folder": "Name to show" }` |
| `hiddenProjects` | `[]` | Folder names that never appear on Discord |
| `idleMinutes` | `10` | How long an idle card stays up |

## How it works

```
Claude Code hooks ──> sessions/<id>.json ──┐
                                           ├──> daemon ──> Discord's local socket
session transcript (tokens, model) ────────┘
```

- Each hook records one event and starts the background process if it isn't running. That process quits when there has been nothing to show for two minutes, so there's no login item.
- **Tokens** are the session's total, including cached tokens and subagents. Each reply is counted once.
- **Context %** is the last request's input divided by the model's full context window. If Claude Code doesn't report the window size, the figure is left out.
- **The timer** counts from your latest prompt, or from reopening the session.
- With several sessions open, the card shows one that's working, or else the most recent.
- Updates are at least 4 seconds apart to stay inside Discord's rate limit.

## Privacy

Anyone who can see your Discord activity sees the model, effort, token count, context %, project folder name and a general activity such as "Editing files". Commands, file names, searches and prompts are never sent.

## Tests

```bash
node --test
```

The end-to-end test runs the real hooks and background process against a fake Discord socket in a temporary folder.

## License

[MIT](LICENSE)

---

Not affiliated with Anthropic or Discord.
