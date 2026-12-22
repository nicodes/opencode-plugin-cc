# OpenCode agents for Claude Code

Use your [OpenCode](https://opencode.ai) agents as Claude Code subagents. They run on whichever models you give them in OpenCode, and appear in Claude Code's own agent list.

- Watch each action as it happens.
- Message an agent while it works, or let Claude do it, to change what it does next.
- Send a follow-up after it finishes. It remembers the conversation.
- Stop it like any other subagent.

## Install

You need [OpenCode 2](https://opencode.ai/docs/), signed in with `opencode auth login`, and Claude Code 2.1.354 or later.

```sh
claude plugin install opencode --marketplace nicodes/opencode-plugin-cc
```

Start a new Claude Code session, then ask for an agent by name:

> Use opencode:build to add tests for the parser.

## Choose agents and models

The plugin has no settings. Every visible agent in OpenCode becomes `opencode:<name>`, with the model, prompt and permissions you gave it there. To add one, create `~/.config/opencode/agents/gpt.md`, or put it in a project's `.opencode/agents/`:

```markdown
---
description: Writes and fixes code
mode: all
model: openai/gpt-6.2-sol
---
You are a careful engineer. Test what you change.
```

New agents appear in the next Claude Code session.

### Choose a model for a task

Put `model: provider/model` on the first line of the task to use a different model. Add `#effort` after the model ID to choose an effort level that model supports. Run `opencode models` to list the models.

Leave the line out to use the agent's usual model. A follow-up keeps the selected model and effort unless you give it a new `model:` line.

## Good to know

- OpenCode's permissions apply, not Claude Code's. Anything OpenCode would ask about is refused, because nobody is there to answer.
- Claude Code may show the agent's model as Haiku. That is only a label: OpenCode's model does the work. Claude Code can still use a Claude model for small extras, such as naming what the agent is doing.
- Token counts for these agents are not accurate. See `opencode stats` for real usage.
- The plugin is a [mod](https://code.claude.com/docs/en/plugins/mods/overview.md), so it runs inside Claude Code and depends on interfaces that can change between versions.

## Develop

```sh
claude --plugin-dir .      # try it
claude plugin validate .
claude plugin test .
```
