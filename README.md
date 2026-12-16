<p align="center">
  <img src="extension/icons/icon128.png" width="96" height="96" alt="Chrome for Agents icon">
</p>

<h1 align="center">Chrome for Agents</h1>

<p align="center">
  <b>Unblocked Chrome for your AI agents.</b><br>
  Your agents drive the Chrome you already use: your profile, your logins, your IP address.
</p>

---

Most browser tools hand an agent a brand-new, empty browser. It is not signed in to anything, and many sites treat it as a bot.

Chrome for Agents does the opposite. A small extension lets any agent on your computer use the Chrome profile you already have open.

- **Already signed in.** If you can open a site, so can your agent. No login walls, no cookie exports.
- **Seen as a normal browser.** Sites get the same cookies, IP address and browser they get when you visit by hand.
- **Moves like a person.** The mouse travels to its target and buttons are held for a moment. Text is typed key by key, and the wheel scrolls in small steps.
- **Stays out of your way.** Agents work in background tabs. Clicks, typing and screenshots all work there, so the tab you are using never changes.
- **Works with any agent.** Claude Code, Codex, Cursor, or anything else that speaks MCP. There is also a plain CLI and an HTTP endpoint.
- **Local and free.** The bridge runs on your machine. No account, no cloud browser, no API key.
- **Two-minute setup.** Load one folder into Chrome and run one command.

## What "unblocked" means

Agents usually get stuck on the web for two reasons:

1. **They are not signed in.** A fresh browser has no cookies, so the agent hits a login page, and then two-factor authentication.
2. **They look like a bot.** Headless and automation browsers, especially on data-centre IP addresses, are routinely given CAPTCHAs or block pages.

Chrome for Agents removes both. The agent works in a tab of your own Chrome, so a site sees the browser it always sees from you.

It is not a stealth tool and it does not solve CAPTCHAs. See [Limits](#limits).

## Quick start

You need Chrome 116 or newer and Node.js 20 or newer.

**1. Get the code**

```sh
git clone https://github.com/erenersahin/chrome-for-agents.git
cd chrome-for-agents
npm install
```

**2. Add the extension to Chrome**

1. Open `chrome://extensions` in the profile you want agents to use.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the `extension` folder.

**3. Connect your agent**

Claude Code:

```sh
claude mcp add --scope user chrome-agents -- node "$(pwd)/server/index.js"
```

Any other MCP client (Cursor, Codex and so on): add this to its MCP settings, with the real path on your machine.

```json
{
  "mcpServers": {
    "chrome-agents": {
      "command": "node",
      "args": ["/absolute/path/to/chrome-for-agents/server/index.js"]
    }
  }
}
```

That is all. Start your agent and the extension badge turns **ON**.

## Try it

Ask your agent for things like:

- "Open Hacker News and list the top five stories with links."
- "Check my GitHub notifications and tell me which ones need a reply."
- "Go to the pricing page of example.com and take a screenshot."
- "Fill in the contact form on this page with my details, but don't submit it."

Agents open their own tabs in the background, in an orange **Agents** tab group, so you can see what they are doing. They keep working there while you use other tabs. Their tabs stay muted until you switch to one.

Chrome shows a "started debugging this browser" bar on tabs an agent controls. That is expected: it is how clicks, typing and screenshots are sent.

## What agents can do

| Tool | What it does |
| --- | --- |
| `tabs_list`, `tab_create`, `tab_close`, `tab_activate` | See and manage tabs. |
| `navigate` | Open a URL, or go back, forward or reload. Waits for the page to load. |
| `read_page` | An outline of the page with a short ref (like `e12`) for every link, button and field. |
| `get_page_text` | The visible text of the page. |
| `screenshot` | A picture of the tab. Positions in the picture work as click coordinates. |
| `click`, `hover`, `scroll` | Real mouse input, by ref or by position, moved and timed like a person's. |
| `type`, `press_key` | Real keyboard input, key by key, including shortcuts such as `cmd+a`. `paste: true` inserts long text at once. |
| `fill` | Set a text field, dropdown, checkbox or radio button directly (by script, so faster but less human). |
| `evaluate` | Run JavaScript in the page and get the result. |
| `console_messages` | Console output and uncaught errors from the page. |
| `wait` | Pause while a page updates. |

## How it compares

| | **Chrome for Agents** | Automation browsers<br>(Playwright, Puppeteer, Selenium) | Cloud browsers | Assistant-specific extensions |
| --- | --- | --- | --- | --- |
| Which browser | Your everyday Chrome profile | A separate browser, usually with an empty profile | A remote browser in a data centre | Your Chrome |
| Logins | Already signed in | Sign in again or import cookies | Sign in again or upload cookies | Already signed in |
| How sites see it | Your normal browser and IP | Often detected as automation | Data-centre IP, often challenged | Your normal browser and IP |
| Which agents can use it | Any MCP client, plus CLI and HTTP | Any, through their own integrations | Any, through an API | Usually one vendor's assistant |
| Where it runs | Your machine | Your machine | Someone else's servers | Your machine |
| Cost | Free | Free | Usually paid | Varies |
| Open source | Yes (MIT) | Yes | Varies | Varies |

These are generalisations, and some of those tools can attach to an existing browser with extra setup.

If you want a clean, isolated browser (testing, CI, large-scale scraping), use one of them. Chrome for Agents is for the tasks where the agent needs to be *you*.

## How it works

```
Agent (Claude Code, Codex, Cursor, a script)
   │  MCP over stdio, or HTTP with a token
   ▼
Bridge: server/index.js on 127.0.0.1:9223
   │  WebSocket
   ▼
Extension in your Chrome profile  ──►  your tabs
```

- The **bridge** is a small Node program your agent starts. It offers the tools over MCP.
- The **extension** keeps a connection open to the bridge and carries out each tool call.
- It reads pages with `chrome.scripting`, and sends input and takes screenshots with `chrome.debugger`, the same protocol Chrome DevTools uses.
- Chrome normally ignores input to background tabs. The extension turns on focus emulation for the tabs it controls, so they act as if they were in front. Your tab never changes.
- After each click or key press, the extension checks that the page received it. If Chrome dropped it, the agent gets an error instead of a false success.

## Use it without MCP

From a terminal or a script:

```sh
node server/index.js call tab_create '{"url":"example.com"}'
node server/index.js call read_page
node server/index.js call screenshot          # saves a JPEG and prints its path
node server/index.js status                   # is the bridge up, is the extension connected
node server/index.js serve                    # keep the bridge running between calls
```

Over HTTP, while a bridge is running:

```sh
curl -s localhost:9223/call \
  -H "Authorization: Bearer $(cat ~/.chrome-for-agents/token)" \
  -d '{"tool":"tabs_list","args":{}}'
```

## Several agents at once

The first bridge process owns the port and holds the extension's connection. Later ones relay through it, and one of them takes over if it exits. You do not need to manage any of this.

Agents that share the browser should pass `tabId` explicitly, because the "current tab" default is shared between them.

## Security

An agent using this acts with your logins, so treat it like handing someone your unlocked browser.

- The bridge listens on `127.0.0.1` only. Nothing is reachable from the network.
- The WebSocket accepts only this extension's ID, so a web page cannot pose as your browser.
- The HTTP endpoint needs the token in `~/.chrome-for-agents/token` and refuses requests that come from web pages.
- The switch in the extension popup cuts agent access immediately.
- Any program running as you on your machine can read that token. That is the trust boundary.
- Web pages can contain text written to mislead an agent. Only connect agents you trust, and watch what they do on sites that matter.

## Limits

- **Not a stealth tool.** A site that looks closely can still find signs of an agent:
  - the "started debugging" bar makes the page a little shorter;
  - in a background tab, the window's position and size look odd (`outerHeight` equals `innerHeight`);
  - input is human-like, but it does not come from a person.
- **Speed.** Typing runs at about ten characters a second, and each click takes about half a second. For long text, use `type` with `paste: true`.
- **Minimized windows.** Chrome does not deliver input to tabs in a minimized window. Agents get a clear error; restore the window and they carry on.
- **CAPTCHAs.** The agent stops at a CAPTCHA. Solve it in the tab and the agent can carry on.
- **Site terms.** Many sites restrict automation. The agent acts as your account, so any rate limit or ban lands on you.
- **Protected pages.** `chrome://` pages and the Chrome Web Store cannot be read or controlled.
- **Iframes.** Element refs cover the main page only. Inside an iframe, use `screenshot` and click by position.
- **Dialogs.** A JavaScript `alert` or `confirm` blocks its tab until you dismiss it.
- **Two profiles.** With the extension in two profiles at once, agents use whichever connected most recently.
- **Platforms.** Built and tested on macOS with Chrome. Windows, Linux and other Chromium browsers should work but are untested.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `CFA_PORT` (environment variable) | `9223` | Port the bridge uses. Set the same port in the extension popup. |
| `CFA_EXTENSION_ID` (environment variable) | this extension's ID | Extension IDs allowed to connect, comma-separated. Only needed if you repackage the extension. |

## Development

```
extension/   the Chrome extension (background.js, tools.js, popup)
server/      the bridge: MCP server, CLI and HTTP endpoint
test/        end-to-end test
```

**Add a tool**

1. Add a handler to `TOOLS` in `extension/tools.js`. It returns `{ text }`, `{ data }` and/or `{ image }`.
2. Add its schema to `server/tools.js` under the same name.
3. Reload the extension in `chrome://extensions` and restart your agent.

**Run the tests**

```sh
npx playwright install chromium   # once, for a throwaway test browser
npm test
```

The test drives every tool against a local page in a temporary browser profile. The agent works in a background tab while a "user" tab stays in front. It checks that input arrives and looks human. The test uses its own copy of the extension on its own port (`CFA_TEST_PORT`, default 9323), so it never touches your real browser, even while your agents are running. It needs Node.js 22 or newer.

Issues and pull requests are welcome.

## License

[MIT](LICENSE)
