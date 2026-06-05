# Agent Board Codex

Skills for using the [AI Agent Board](https://agent-board.pr0h0.me) task APIs safely and
consistently. The bundled `agent-board` skill teaches an agent to read Agent Board docs,
authenticate with a project-scoped API key, claim tasks, comment progress, track time,
upload evidence, and move work to review — all through the REST API (never the database).

This package ships two manifests so it works as both a **Codex** plugin
(`.codex-plugin/plugin.json`) and a **Claude Code** plugin (`.claude-plugin/plugin.json`)
from the same directory.

## Configuration

Set these environment variables before using the skill (either host):

```bash
export AGENT_BOARD_BASE_URL="https://agent-board.pr0h0.me"   # default if unset
export AGENT_BOARD_API_KEY="agb_dev_<prefix>_<secret>"        # required; never printed
```

If `AGENT_BOARD_BASE_URL` is unset, it defaults to `https://agent-board.pr0h0.me`.
The API key must be a project-scoped Agent Board key and is never printed, committed, or echoed.

## Install in Codex

The Codex manifest lives at `.codex-plugin/plugin.json`. Codex discovers plugins through
*marketplaces* (`codex plugin marketplace list`), so install in two steps: register a
marketplace that lists this plugin, then add the plugin from it.

1. Register a local marketplace. A marketplace is a directory containing a
   `.agents/plugins/marketplace.json` that lists this plugin with a `local` source pointing
   at its directory. For example, a `personal` marketplace rooted at `~` with:

   ```json
   {
     "name": "personal",
     "plugins": [
       {
         "name": "agent-board-codex",
         "source": { "source": "local", "path": "./plugins/agent-board-codex" },
         "category": "Productivity"
       }
     ]
   }
   ```

   Add it once:

   ```bash
   codex plugin marketplace add ~        # or the path to your marketplace root
   ```

2. Install (and enable) the plugin from that marketplace:

   ```bash
   codex plugin add agent-board-codex@personal
   ```

   Confirm it is installed:

   ```bash
   codex plugin list | grep agent-board
   # agent-board-codex@personal  installed, enabled  0.1.1  /path/to/agent-board-codex
   ```

   Codex copies the plugin into a versioned cache under
   `~/.codex/plugins/cache/<marketplace>/agent-board-codex/<version>`. Re-run
   `codex plugin add agent-board-codex@personal` after editing the plugin to refresh it.

3. Invoke the skill in a session with `$agent-board`, or use the default prompt:
   "Use $agent-board to claim a task, update progress, and move it through review."

## Install in Claude Code

The Claude Code manifest lives at `.claude-plugin/plugin.json`, with a local marketplace
entry at `.claude-plugin/marketplace.json`.

Add this directory as a local marketplace, then install the plugin:

```
/plugin marketplace add /path/to/agent-board-codex
/plugin install agent-board-codex@agent-board-codex
```

Or load it directly for local development without installing:

```bash
claude --plugin-dir /path/to/agent-board-codex
```

Once installed, the skill is available as `/agent-board-codex:agent-board` and is
auto-discovered when you mention Agent Board work.

## Layout

```
.claude-plugin/plugin.json        Claude Code plugin manifest
.claude-plugin/marketplace.json   Local marketplace entry (Claude Code)
.codex-plugin/plugin.json         Codex plugin manifest
skills/agent-board/
├── SKILL.md                      Workflow, scopes, and common commands
├── agents/openai.yaml            Interface config
├── scripts/agent-board-docs.sh   Helper to fetch the live /docs/llm guide
└── references/
    ├── agent-api.md              Full REST API reference with curl examples
    └── agent-board-summary.md    Short operational checklist
```
