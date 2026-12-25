# stuf-mcp

MCP server for [stuf](https://stufapp.net) — manage your tasks with AI.

## Setup

Add to your Claude Code config (`.claude/settings.local.json` or via CLI):

```bash
claude mcp add stuf -s project -- npx stuf-mcp
```

Or manually in settings:

```json
{
  "mcpServers": {
    "stuf": {
      "command": "npx",
      "args": ["stuf-mcp"]
    }
  }
}
```

## Pairing

On first use, call the `pair` tool. It opens a QR scanner in your browser:

1. Open stuf on your phone → Settings → Add Device
2. Scan the QR code in the browser
3. Call `pair_complete` to finish

Credentials are saved in `~/.config/stuf-mcp/config.json` (override the directory with `STUF_CONFIG_DIR`) — you only need to pair once.

### With a prepaid token

No browser or existing device is needed:

1. Call `redeem` with the token. The agent becomes the first device in a new, empty space.
2. Call `invite` and give the result to the owner, who pastes it in the app under Settings → Sync → Join via Invite.

To renew, call `redeem` with a new token: its period is added to the space the agent already has.

Joining **replaces** the tasks already stored in that app. The invitation contains the encryption key, so send it privately. The key exists only on paired devices: back up the config file or connect the owner's app.

### Manual configuration

You can also configure via environment variables (skips pairing):

```json
{
  "mcpServers": {
    "stuf": {
      "command": "npx",
      "args": ["stuf-mcp"],
      "env": {
        "STUF_SERVER_URL": "https://your-sync-server",
        "STUF_DEVICE_TOKEN": "your-device-token",
        "STUF_ENCRYPTION_KEY": "your-base64-encryption-key"
      }
    }
  }
}
```

## Tools

| Tool | Description |
|---|---|
| `pair` | Start QR pairing flow |
| `pair_complete` | Complete pairing after scanning |
| `redeem` | Open a new space with a prepaid token, or extend the one you have |
| `invite` | Create an invitation for the owner's app |
| `list_tasks` | List tasks (filter by status, tag, project) |
| `add_task` | Add a task with notes, checklist, tags |
| `update_task` | Update task name, notes, checklist, tags |
| `complete_task` | Mark a task as done |
| `delete_task` | Delete a task |
| `check_item` | Toggle a checklist item |
| `snooze_task` | Snooze a task until a date |
| `unsnooze_task` | Remove snooze |
| `set_reminder` | Set a push notification reminder |
| `clear_reminder` | Remove a reminder |
| `reorder_tasks` | Move a task to a new position |
| `move_to_project` | Move task to/from a project |
| `add_project` / `delete_project` | Manage projects |
| `add_tag` / `delete_tag` | Manage tags |
| `list_projects` / `list_tags` | List projects and tags |
| `upcoming` | Show snoozed tasks |

## Tests

Needs a disposable PostgreSQL database, and dependencies installed in `../sync`:

```bash
TEST_DATABASE_URL=postgresql://... npm test
```

## License

AGPL-3.0
