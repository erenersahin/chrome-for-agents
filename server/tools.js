// Tool schemas shown to agents. Handlers live in extension/tools.js under the same names.

const tabId = {
  type: 'integer',
  description:
    'Tab to act on (id from tabs_list). Defaults to the tab agents used last, else the active tab. Pass it explicitly when several agents share the browser.',
};
const ref = { type: 'string', description: 'Element ref from read_page, e.g. "e12".' };
const x = { type: 'number', description: 'X position in pixels, as seen in a screenshot.' };
const y = { type: 'number', description: 'Y position in pixels, as seen in a screenshot.' };

const tool = (name, description, properties = {}, required = []) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required },
});

export const TOOLS = [
  tool('tabs_list', "List every open tab in the user's Chrome profile with its id, title and URL."),
  tool(
    'tab_create',
    'Open a new tab (placed in an "Agents" tab group) and make it the current tab. Waits for the page to load. Background tabs work fully: clicks, typing and screenshots all work without bringing the tab to the front, and the tab stays muted until the user looks at it.',
    {
      url: { type: 'string', description: 'URL to open. Omit for a blank tab.' },
      active: { type: 'boolean', description: 'Bring the new tab to the front. Default false (opens in the background, which is usually what you want).' },
    },
  ),
  tool('tab_close', 'Close a tab.', { tabId: { ...tabId, description: 'Id of the tab to close.' } }, ['tabId']),
  tool(
    'tab_activate',
    'Bring a tab and its window to the front, e.g. to show the user something. Not needed for clicking or typing, which work in background tabs.',
    { tabId },
  ),
  tool(
    'navigate',
    'Go to a URL in a tab, or move through its history. Waits for the page to load (up to 30s).',
    { tabId, url: { type: 'string', description: 'A URL, or "back", "forward" or "reload".' } },
    ['url'],
  ),
  tool(
    'screenshot',
    'Capture what the tab currently shows. Pixel positions in the image can be used directly as x/y for click, hover and scroll.',
    { tabId },
  ),
  tool(
    'read_page',
    'Outline of the page with a ref for every element you can interact with (links, buttons, fields). Use the refs with click, type, fill, hover and scroll. Refs stay valid until the page changes. Cheaper and more precise than a screenshot.',
    {
      tabId,
      filter: {
        type: 'string',
        enum: ['interactive', 'all'],
        description: '"interactive" (default) lists controls and headings; "all" also includes visible text and images.',
      },
      maxChars: { type: 'integer', description: 'Output limit. Default 40000.' },
    },
  ),
  tool('get_page_text', 'The visible text of the page, for reading articles and other content.', {
    tabId,
    maxChars: { type: 'integer', description: 'Output limit. Default 50000.' },
  }),
  tool(
    'click',
    'Click an element by ref (preferred) or at x/y from a screenshot. Moves the mouse there and clicks like a person, and fails if the page did not receive the click.',
    {
      tabId,
      ref,
      x,
      y,
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Default "left".' },
      double: { type: 'boolean', description: 'Double-click. Default false.' },
    },
  ),
  tool('hover', 'Move the mouse over an element by ref or x/y, e.g. to open a hover menu or tooltip.', { tabId, ref, x, y }),
  tool(
    'type',
    'Type text into the focused element, or into the element given by ref (it is clicked first and the text is added at the end). Types key by key like a person, about ten characters a second. Line breaks are inserted without pressing Enter. Works with rich editors as well as plain inputs.',
    {
      tabId,
      text: { type: 'string', description: 'Text to type.' },
      ref,
      clear: { type: 'boolean', description: 'Replace what is already in the field. Default false.' },
      submit: { type: 'boolean', description: 'Press Enter afterwards. Default false.' },
      paste: { type: 'boolean', description: 'Insert all the text at once instead of key by key. Use for long text (hundreds of characters). Default false.' },
    },
    ['text'],
  ),
  tool(
    'press_key',
    'Press a key or shortcut in the tab, e.g. "Enter", "Tab", "Escape", "ArrowDown", "Backspace", "cmd+a", "ctrl+shift+k".',
    {
      tabId,
      key: { type: 'string', description: 'Key name, optionally with modifiers joined by "+" (alt, ctrl, cmd, shift).' },
      repeat: { type: 'integer', description: 'Number of presses. Default 1.' },
    },
    ['key'],
  ),
  tool(
    'scroll',
    'Scroll the page, or the scrollable area under ref or x/y, with mouse-wheel steps like a person. With only a ref, scrolls that element into view.',
    {
      tabId,
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Default "down".' },
      amount: { type: 'integer', description: 'Distance in pixels. Default 600.' },
      ref,
      x,
      y,
    },
  ),
  tool(
    'fill',
    'Set a form field directly: text for inputs and textareas, option text or value for selects, true/false for checkboxes and radios. Faster than click + type for ordinary forms, but it sets the value by script rather than real input, so prefer click + type on sites that check for bots.',
    {
      tabId,
      ref,
      value: { type: ['string', 'boolean', 'number'], description: 'Value to set.' },
    },
    ['ref', 'value'],
  ),
  tool(
    'evaluate',
    'Run JavaScript in the page and return the result of the last expression (JSON-serialised). Top-level await is allowed.',
    { tabId, code: { type: 'string', description: 'JavaScript source.' } },
    ['code'],
  ),
  tool(
    'console_messages',
    "Console output and uncaught errors from the tab. Capture begins the first time agents control a tab, so reload to see a page's startup logs.",
    { tabId, clear: { type: 'boolean', description: 'Empty the buffer after reading. Default false.' } },
  ),
  tool('wait', 'Pause, e.g. while a page finishes updating.', {
    seconds: { type: 'number', description: 'Seconds to wait, up to 30. Default 1.' },
  }),
];

export const INSTRUCTIONS = [
  "These tools drive the user's real Chrome profile, including the sites they are logged in to.",
  'Typical flow: tabs_list or tab_create, then navigate, then read_page to get element refs, then click / type / fill, then read_page or screenshot to check the result.',
  'Prefer refs from read_page over x/y coordinates. Open your own tab with tab_create rather than taking over a tab the user is working in, unless asked to use it.',
  'Your tabs work in the background; do not bring them to the front unless the user should see something.',
].join(' ');
