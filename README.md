# usage-band

A Claude Code mod that shows a usage band above the prompt.

![usage-band preview](docs/preview.svg)

*An illustration with sample numbers, in the default light and dark colors.*

From left to right:

- **5h / 7d**: percent of your 5-hour and 7-day limits used, and when each resets. The bar turns yellow at 70% and red at 90%.
- **ctx**: how full the context window is, measured against the size Claude Code compacts the chat at (your `autoCompactWindow`, say) where that is smaller than the model's own
- **$**: session cost at API list price (not what a subscription bills), then what the last turn added
- **↑ / ↓**: input and output tokens for the session, subagents included

**Hover.** In the desktop app, point at a part for the rest: when a limit resets, how many tokens are in context, what was read from cache.

**Color.** Limits are green, then amber and red as they fill. Context is purple, and cost takes the theme's accent.

**One row.** As the window narrows, the band leaves out the tokens, then the last turn, the times and the bars. Only a tiny window gets a second row.

**Resets.** Beside each limit is the time it resets, such as `5:20pm`. Point at it in the desktop app for how long that is, and for when you'd run out at your pace if that comes first; the alerts at 80% and 95% say that too.

**Alerts.** You get one notification across all your sessions at 80% and at 95% of a limit, and one when it resets after that.

**Colors.** They all come from your theme, so the band matches a theme mod if you use one, and Claude Code's own colors if you don't.

| Command | What it does |
|---|---|
| `/usage-band` | Print the readings in full |
| `/usage-band hide`, `/usage-band show` | Toggle the band |
| `/usage-band alerts off`, `/usage-band alerts on` | Stop the alerts, or bring them back |

## Install

Tested on Claude Code **2.1.358**; use that or newer (check with `claude --version`, update with `claude update`) and Node.js on your PATH (used to total tokens from the session transcript).

```bash
claude plugin marketplace add MoonZhe/usage-band
claude plugin install usage-band@usage-band
```

Start a new session (or restart the desktop app) and the band appears above the prompt.

## Update

```bash
claude plugin marketplace update usage-band
claude plugin update usage-band@usage-band
```

## Uninstall

```bash
claude plugin uninstall usage-band@usage-band
```

## Notes

- Rate limits only arrive with API responses, so each session writes its latest reading to `~/.claude/usage-band/limits.json` and every session shows the newest one. An idle or resumed session stays current that way.
- Nothing leaves your machine: the mod only reads your own session data and that local file.

## Development

```bash
claude plugin validate plugins/usage-band
claude plugin test plugins/usage-band
```

## Credits

Inspired by an idea from the Claude Code community. Built with Claude Code.

## License

[MIT](LICENSE)
