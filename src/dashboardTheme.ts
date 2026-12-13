/**
 * Visual theme for the Agent Inspector webviews (dashboard panel and Trust Layer sidebar).
 *
 * Style: terminal-like and quiet. One monospace family, 1px hairlines, square corners,
 * no shadows or gradients, an inverted selected state, and text glyphs instead of icons.
 * Colour is used for meaning only:
 *   - one brand accent (signal red) for page furniture only: logo frame, selected tab,
 *     corner marks, section markers and focus. It never marks state, so it cannot be
 *     mistaken for the critical status, which always comes with its word;
 *   - status colours (good / warning / serious / critical) for state, always next to a
 *     text label, never on their own. Text itself stays in the text inks.
 *
 * Themes follow VS Code: dark by default, with separately chosen light and high-contrast
 * values (VS Code puts vscode-light / vscode-dark / vscode-high-contrast[-light] on <body>).
 */

export const THEME_TOKENS_CSS = `
    :root {
      color-scheme: dark;
      --mono: var(--vscode-editor-font-family, ui-monospace), ui-monospace, "Cascadia Mono", "SF Mono", Consolas, monospace;
      --sans: var(--vscode-font-family, system-ui), system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      --bg: #0f0f0e;
      --panel: #161615;
      --panel-2: #1c1c1a;
      --line: #2e2d2a;
      --line-strong: #4a4844;
      --text: #ecebe7;
      --soft: #cfccc5;
      --muted: #bdb8b0;
      --faint: #a39e96;
      --accent: #ff4d4d;
      --accent-dim: rgba(255, 77, 77, 0.14);
      --grid: rgba(255, 255, 255, 0.022);
      --sel: #e9e6e1;
      --sel-fg: #0f0f0e;
      --track: #282826;
      --hover: rgba(255, 255, 255, 0.04);
      --good: #0aac23;
      --warning: #fbb315;
      --serious: #f18a59;
      --critical: #dc3c3d;
      --backdrop: rgba(0, 0, 0, 0.62);
    }

    body.vscode-light {
      color-scheme: light;
      --bg: #fbfaf8;
      --panel: #ffffff;
      --panel-2: #f4f2ee;
      --line: #e4e0da;
      --line-strong: #c4beb5;
      --text: #1d1c1a;
      --soft: #3b3936;
      --muted: #45413c;
      --faint: #58534d;
      --accent: #c4161c;
      --accent-dim: rgba(196, 22, 28, 0.08);
      --grid: rgba(0, 0, 0, 0.035);
      --sel: #1d1c1a;
      --sel-fg: #fbfaf8;
      --track: #ebe8e3;
      --hover: rgba(0, 0, 0, 0.035);
      --backdrop: rgba(20, 18, 16, 0.38);
    }

    /* The dashboard's own Light/Dark switch (data-theme on <html>) wins over VS Code's class. */
    html[data-theme="light"] body {
      color-scheme: light;
      --bg: #fbfaf8;
      --panel: #ffffff;
      --panel-2: #f4f2ee;
      --line: #e4e0da;
      --line-strong: #c4beb5;
      --text: #1d1c1a;
      --soft: #3b3936;
      --muted: #45413c;
      --faint: #58534d;
      --accent: #c4161c;
      --accent-dim: rgba(196, 22, 28, 0.08);
      --grid: rgba(0, 0, 0, 0.035);
      --sel: #1d1c1a;
      --sel-fg: #fbfaf8;
      --track: #ebe8e3;
      --hover: rgba(0, 0, 0, 0.035);
      --backdrop: rgba(20, 18, 16, 0.38);
    }

    html[data-theme="dark"] body {
      color-scheme: dark;
      --bg: #0f0f0e;
      --panel: #161615;
      --panel-2: #1c1c1a;
      --line: #2e2d2a;
      --line-strong: #4a4844;
      --text: #ecebe7;
      --soft: #cfccc5;
      --muted: #bdb8b0;
      --faint: #a39e96;
      --accent: #ff4d4d;
      --accent-dim: rgba(255, 77, 77, 0.14);
      --grid: rgba(255, 255, 255, 0.022);
      --sel: #e9e6e1;
      --sel-fg: #0f0f0e;
      --track: #282826;
      --hover: rgba(255, 255, 255, 0.04);
      --backdrop: rgba(0, 0, 0, 0.62);
    }

    body.vscode-high-contrast {
      --bg: #000000;
      --panel: #000000;
      --panel-2: #000000;
      --line: var(--vscode-contrastBorder, #6fc3df);
      --line-strong: var(--vscode-contrastBorder, #6fc3df);
      --text: #ffffff;
      --soft: #ffffff;
      --muted: #ffffff;
      --faint: #d6d6d6;
      --accent: var(--vscode-focusBorder, #f38518);
      --accent-dim: transparent;
      --grid: transparent;
      --track: #000000;
    }

    body.vscode-high-contrast-light {
      color-scheme: light;
      --bg: #ffffff;
      --panel: #ffffff;
      --panel-2: #ffffff;
      --line: var(--vscode-contrastBorder, #0f4a85);
      --line-strong: var(--vscode-contrastBorder, #0f4a85);
      --text: #000000;
      --soft: #000000;
      --muted: #000000;
      --faint: #333333;
      --accent: var(--vscode-focusBorder, #006bbd);
      --accent-dim: transparent;
      --grid: transparent;
      --sel: #000000;
      --sel-fg: #ffffff;
      --track: #ffffff;
    }
`;

const BASE_CSS = `
    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 13px;
      line-height: 1.55;
      font-variant-numeric: tabular-nums;
      -webkit-font-smoothing: antialiased;
    }

    button {
      appearance: none;
      flex: 0 0 auto;
      border: 1px solid var(--line-strong);
      border-radius: 0;
      background: transparent;
      color: var(--soft);
      cursor: pointer;
      font: inherit;
      font-size: 13px;
      min-height: 28px;
      padding: 0 10px;
      white-space: nowrap;
    }

    button:hover:not(:disabled) {
      border-color: var(--text);
      color: var(--text);
      background: var(--hover);
    }

    button.primary {
      background: var(--sel);
      border-color: var(--sel);
      color: var(--sel-fg);
    }

    button.primary:hover:not(:disabled) {
      background: var(--text);
      color: var(--sel-fg);
    }

    button:disabled {
      opacity: 0.45;
      cursor: default;
    }

    :focus-visible {
      outline: 1px solid var(--accent);
      outline-offset: 1px;
    }

    ::-webkit-scrollbar {
      width: 8px;
      height: 8px;
    }

    ::-webkit-scrollbar-thumb {
      background: var(--line-strong);
    }

    ::-webkit-scrollbar-track {
      background: transparent;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
    }

    th,
    td {
      padding: 7px 10px;
      border-top: 1px solid var(--line);
      text-align: left;
      font-size: 13px;
      vertical-align: top;
      overflow-wrap: anywhere;
      word-break: break-word;
    }

    th {
      color: var(--faint);
      font-size: 11.5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
`;

export const DASHBOARD_CSS = `${THEME_TOKENS_CSS}${BASE_CSS}
    main {
      max-width: 1320px;
      margin: 0 auto;
      padding: 14px 20px 28px;
    }

    body {
      background-color: var(--bg);
      background-image:
        linear-gradient(var(--grid) 1px, transparent 1px),
        linear-gradient(90deg, var(--grid) 1px, transparent 1px);
      background-size: 28px 28px;
    }

    /* ---------- posture line ---------- */

    .statusline {
      display: flex;
      flex-wrap: wrap;
      gap: 2px 18px;
      padding: 6px 0 8px;
      border-bottom: 1px solid var(--line);
      color: var(--soft);
      font-size: 12px;
    }

    .sl-item {
      white-space: nowrap;
    }

    .sl-key {
      color: var(--faint);
      margin-right: 2px;
    }

    .sl-key::after {
      content: ":";
    }

    .sl-live,
    .sl-idle {
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
    }

    .sl-live::before,
    .sl-ok::before,
    .sl-warn::before,
    .sl-bad::before,
    .sl-idle::before {
      content: "\\25CF\\00a0";
    }

    .sl-live::before { color: var(--accent); }
    .sl-idle::before { color: var(--faint); }
    .sl-ok::before { color: var(--good); }
    .sl-warn::before { color: var(--warning); }
    .sl-bad::before { color: var(--critical); }

    .sl-time {
      margin-left: auto;
      color: var(--faint);
    }

    /* ---------- header ---------- */

    header {
      display: flex;
      justify-content: space-between;
      gap: 16px;
      align-items: center;
      padding: 14px 0;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }

    .brand-mark {
      width: 38px;
      height: 38px;
      flex: 0 0 auto;
      display: grid;
      place-items: center;
      border: 1px solid var(--accent);
      background: var(--accent-dim);
    }

    .brand-mark img {
      width: 24px;
      height: 24px;
      display: block;
    }

    .brand-copy {
      min-width: 0;
    }

    .brand-kicker {
      color: var(--accent);
      font-size: 11.5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.14em;
      white-space: nowrap;
    }

    h1 {
      margin: 1px 0 0;
      font-size: 20px;
      font-weight: 700;
      letter-spacing: -0.01em;
      text-transform: uppercase;
    }

    .subtle {
      color: var(--muted);
      font-size: 12.5px;
      line-height: 1.45;
    }

    .notice {
      margin: 0 0 12px;
      padding: 7px 10px;
      border: 1px solid var(--line);
      border-left: 3px solid var(--warning);
      background: var(--panel);
      color: var(--soft);
      font-size: 12.5px;
    }

    .notice::before {
      content: "! ";
      color: var(--warning);
      font-weight: 700;
    }

    .actions {
      display: flex;
      flex-wrap: nowrap;
      justify-content: flex-end;
      gap: 6px;
      max-width: 100%;
      overflow-x: auto;
      overflow-y: hidden;
      padding-bottom: 2px;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      height: 19px;
      padding: 0 6px;
      border: 1px solid var(--line);
      color: var(--muted);
      font-size: 11.5px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      white-space: nowrap;
    }

    /* ---------- headline numbers ---------- */

    .kpis {
      display: grid;
      grid-template-columns: minmax(0, 2.2fr) minmax(0, 1fr) minmax(0, 1fr);
      gap: 1px;
      margin: 0 0 16px;
      background: var(--line);
      border: 1px solid var(--line);
    }

    .kpi {
      background: var(--panel);
      padding: 11px 16px 13px;
      min-width: 0;
      cursor: help;
    }

    .kpi-label {
      color: var(--faint);
      font-size: 11.5px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
    }

    .kpi-value {
      margin-top: 4px;
      font-size: 26px;
      font-weight: 700;
      line-height: 1.1;
      letter-spacing: -0.02em;
      overflow-wrap: anywhere;
    }

    .kpi-of {
      color: var(--faint);
      font-size: 15px;
      font-weight: 400;
      margin-left: 2px;
    }

    .kpi-row {
      display: flex;
      align-items: center;
      gap: 16px;
    }

    .kpi-meter {
      flex: 1 1 auto;
      min-width: 0;
      padding-top: 6px;
    }

    /* summary tiles (Trust Layer tab) share the headline-number look */
    .summary {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 1px;
      background: var(--line);
      border: 1px solid var(--line);
    }

    .metric {
      background: var(--panel);
      padding: 10px 14px 12px;
      min-width: 0;
    }

    .metric-label {
      color: var(--faint);
      font-size: 11.5px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
    }

    .metric-value {
      margin-top: 4px;
      font-size: 20px;
      font-weight: 700;
      line-height: 1.15;
      overflow-wrap: anywhere;
    }

    /* ---------- tabs ---------- */

    .tabs {
      display: flex;
      flex-wrap: nowrap;
      gap: 4px;
      margin: 0 0 14px;
      border-bottom: 1px solid var(--line);
      overflow-x: auto;
      overflow-y: hidden;
    }

    .tab-button,
    .tab-button:hover:not(:disabled) {
      border: 0;
      border-bottom: 2px solid transparent;
      background: transparent;
      min-height: 32px;
      padding: 0 12px;
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.08em;
      font-size: 12px;
    }

    .tab-button:hover:not(:disabled) {
      color: var(--text);
    }

    .tab-button[aria-selected="true"],
    .tab-button[aria-selected="true"]:hover {
      color: var(--text);
      border-bottom-color: var(--accent);
      background: transparent;
    }

    .tab-panel {
      display: none;
    }

    .tab-panel.active {
      display: block;
    }

    .section-label {
      margin: 18px 0 8px;
      color: var(--faint);
      font-size: 11.5px;
      text-transform: uppercase;
      letter-spacing: 0.1em;
    }

    .section-label::before {
      content: "// ";
      color: var(--accent);
    }

    .section-count {
      color: var(--soft);
    }

    .section-note {
      margin-left: 6px;
      text-transform: none;
      letter-spacing: 0;
    }

    .standby {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
      gap: 6px;
      align-items: start;
    }

    .standby-agent {
      border: 1px solid var(--line);
      background: var(--panel);
    }

    .standby-agent > summary {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 7px 10px;
      cursor: pointer;
      list-style: none;
    }

    .standby-agent > summary::-webkit-details-marker {
      display: none;
    }

    .standby-agent > summary:hover {
      background: var(--hover);
    }

    .standby-name {
      color: var(--soft);
      font-weight: 600;
    }

    .standby-body {
      border-top: 1px solid var(--line);
    }

    .standby-body > .explain {
      border-top: 0;
    }

    .standby-window {
      margin-left: auto;
      color: var(--faint);
      font-size: 12px;
    }

    /* ---------- agent cards ---------- */

    .agents {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(380px, 1fr));
      gap: 12px;
      align-items: start;
    }

    .agent {
      position: relative;
      background: var(--panel);
      border: 1px solid var(--line);
      overflow: hidden;
      display: flex;
      flex-direction: column;
      min-width: 0;
    }

    .agent.is-idle {
      opacity: 0.82;
    }

    /* HUD corner marks */
    .agent::before,
    .agent::after {
      content: "";
      position: absolute;
      width: 9px;
      height: 9px;
      pointer-events: none;
      z-index: 2;
    }

    .agent::before {
      top: -1px;
      left: -1px;
      border-top: 2px solid var(--accent);
      border-left: 2px solid var(--accent);
    }

    .agent::after {
      bottom: -1px;
      right: -1px;
      border-bottom: 2px solid var(--line-strong);
      border-right: 2px solid var(--line-strong);
    }

    .agent.is-idle::before {
      border-color: var(--line-strong);
    }

    .agent-head {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 10px;
      padding: 10px 12px;
      border-bottom: 1px solid var(--line);
      flex: 0 0 auto;
      min-width: 0;
    }

    .agent-body {
      min-height: 0;
    }

    .agent-title {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 3px;
    }

    .agent-name {
      font-size: 14px;
      font-weight: 700;
      margin-right: 2px;
      overflow-wrap: anywhere;
    }

    .badge.state-active::before {
      content: "\\25CF\\00a0";
      color: var(--good);
    }

    .badge.state-idle::before {
      content: "\\25CB\\00a0";
      color: var(--faint);
    }

    .badge.state-estimated::before {
      content: "\\25CC\\00a0";
      color: var(--muted);
    }

    .usage {
      text-align: right;
      min-width: 96px;
    }

    .usage strong {
      display: block;
      font-size: 24px;
      line-height: 1.1;
      letter-spacing: -0.02em;
    }

    .usage .subtle {
      white-space: nowrap;
    }

    /* context meter: one bar, status colour + status word, numbers in the caption */

    .meter {
      padding: 10px 12px 12px;
    }

    .meter-head {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 8px;
      margin-bottom: 6px;
      font-size: 12px;
      color: var(--muted);
    }

    .meter-label {
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--faint);
      font-size: 11.5px;
    }

    .status-word {
      color: var(--text);
      font-size: 11.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      white-space: nowrap;
    }

    .status-word::before {
      content: "\\25A0\\00a0";
      color: var(--good);
    }

    .status-word.warn::before {
      color: var(--warning);
    }

    .status-word.hot::before {
      color: var(--critical);
    }

    .status-word.none {
      color: var(--faint);
    }

    .status-word.none::before {
      content: "";
    }

    .stat-group-empty {
      padding: 4px 12px 9px;
      color: var(--faint);
      font-size: 12.5px;
    }

    .bar-wrap {
      position: relative;
    }

    .bar-wrap::before,
    .bar-wrap::after {
      /* threshold ticks at 65% (high) and 85% (critical) */
      content: "";
      position: absolute;
      top: -3px;
      bottom: -3px;
      width: 1px;
      background: var(--faint);
      opacity: 0.7;
    }

    .bar-wrap::before {
      left: 65%;
    }

    .bar-wrap::after {
      left: 85%;
    }

    .bar {
      height: 9px;
      background: var(--track);
      overflow: hidden;
      /* segmented, like a signal meter */
      -webkit-mask-image: repeating-linear-gradient(90deg, #000 0 5px, transparent 5px 7px);
      mask-image: repeating-linear-gradient(90deg, #000 0 5px, transparent 5px 7px);
    }

    .bar-fill {
      height: 100%;
      width: var(--value);
      min-width: 2px;
      background: var(--good);
    }

    .bar-fill.warn {
      background: var(--warning);
    }

    .bar-fill.hot {
      background: var(--critical);
    }

    .meter-caption {
      display: flex;
      flex-wrap: wrap;
      gap: 4px 14px;
      margin-top: 6px;
      color: var(--muted);
      font-size: 12px;
    }

    .meter-caption b {
      color: var(--text);
      font-weight: 600;
    }

    /* grouped numbers */

    .stat-group {
      border-top: 1px solid var(--line);
    }

    .stat-group-label {
      padding: 7px 12px 0;
      color: var(--faint);
      font-size: 11.5px;
    }

    .stat-group-label {
      text-transform: uppercase;
      letter-spacing: 0.08em;
    }

    .stat-group-label::before {
      content: "// ";
      color: var(--accent);
    }

    .token-strip {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(92px, 1fr));
      gap: 0;
    }

    .stat-group .token-strip {
      border-top: 0;
    }

    .token-cell {
      padding: 6px 12px 9px;
      min-width: 0;
    }

    .token-label {
      color: var(--faint);
      font-size: 11.5px;
      margin-bottom: 2px;
    }

    .token-value {
      font-size: 14px;
      font-weight: 700;
      color: var(--text);
      overflow-wrap: anywhere;
    }

    .token-value .na,
    .na {
      color: var(--faint);
      font-weight: 400;
    }

    .token-value.clock {
      display: grid;
      gap: 2px;
      line-height: 1.2;
    }

    .token-value.clock small {
      font-family: var(--sans);
      color: var(--muted);
      font-size: 11.5px;
      font-weight: 400;
    }

    /* ---------- collapsible modules ---------- */

    .explain {
      padding: 8px 12px;
      border-top: 1px solid var(--line);
      color: var(--soft);
      font-size: 13px;
      line-height: 1.45;
      overflow-wrap: anywhere;
    }

    .module {
      border-top: 1px solid var(--line);
    }

    /* card modules as a compact row of toggles; an open one takes the full width */
    .agent-modules {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      padding: 8px 12px 10px;
      border-top: 1px solid var(--line);
    }

    .agent-modules > .module {
      border: 1px solid var(--line);
      min-width: 0;
    }

    .agent-modules > .module > summary {
      min-height: 24px;
      padding: 2px 8px;
      font-size: 12px;
    }

    .agent-modules > .module[open] {
      flex: 1 1 100%;
      border-color: var(--line-strong);
    }

    .agent-modules > .module[open] > summary {
      color: var(--text);
    }

    .module > summary {
      display: flex;
      align-items: center;
      gap: 8px;
      min-height: 27px;
      padding: 4px 12px;
      cursor: pointer;
      color: var(--muted);
      font-size: 12.5px;
      font-weight: 500;
      list-style: none;
      overflow-wrap: anywhere;
    }

    .module > summary::-webkit-details-marker {
      display: none;
    }

    .module > summary::before {
      content: "\\25B8";
      color: var(--faint);
      flex: 0 0 auto;
    }

    .module[open] > summary::before {
      content: "\\25BE";
      color: var(--accent);
    }

    .module > summary:hover {
      background: var(--hover);
      color: var(--text);
    }

    .local-verdict {
      border: 1px solid var(--line);
      margin: 0 0 14px;
      background: var(--panel);
    }

    .local-verdict > summary {
      border-top: 0;
    }

    .local-verdict-summary {
      margin-left: auto;
      color: var(--muted);
      font-size: 12px;
      font-weight: 400;
      overflow-wrap: anywhere;
    }

    .local-verdict-content {
      padding: 12px;
      border-top: 1px solid var(--line);
    }

    .module-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 10px;
    }

    .module-head h2 {
      margin: 0 0 4px;
      font-size: 13px;
    }

    .module-head h2::before {
      content: "## ";
      color: var(--faint);
    }

    .local-verdict-body,
    .llm-summary {
      color: var(--soft);
      font-size: 13px;
      line-height: 1.55;
    }

    .llm-summary {
      padding: 8px 12px 12px;
    }

    .local-verdict-body h3,
    .llm-summary h3 {
      margin: 12px 0 4px;
      font-size: 13px;
      color: var(--text);
    }

    .local-verdict-body h3::before,
    .llm-summary h3::before {
      content: "### ";
      color: var(--faint);
    }

    .local-verdict-body p,
    .llm-summary p {
      margin: 6px 0;
    }

    /* ---------- lists, pills, rows ---------- */

    .privacy-panel {
      display: grid;
      gap: 12px;
    }

    .privacy-grid,
    .model-list,
    .message-list {
      display: grid;
      gap: 6px;
      padding: 8px 12px 10px;
      border-top: 1px solid var(--line);
    }

    .model-list {
      overflow-x: auto;
      overscroll-behavior-x: contain;
    }

    .privacy-grid {
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
    }

    .pill {
      border: 1px solid var(--line);
      padding: 7px 9px;
      background: var(--panel);
      min-width: 0;
    }

    .pill-label {
      color: var(--faint);
      font-size: 11.5px;
      margin-bottom: 3px;
    }

    .pill-value {
      color: var(--soft);
      font-size: 13px;
      overflow-wrap: anywhere;
      min-width: 0;
    }

    .message-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 45%);
      gap: 10px;
      align-items: center;
      border: 1px solid var(--line);
      padding: 7px 9px;
      min-width: 0;
    }

    .model-row {
      display: grid;
      grid-template-columns: minmax(170px, 1.45fr) repeat(5, minmax(96px, 0.85fr));
      gap: 8px;
      align-items: center;
      border: 1px solid var(--line);
      padding: 7px 9px;
      min-width: 760px;
    }

    .model-card {
      display: grid;
      gap: 6px;
      min-width: 760px;
    }

    .model-card .model-row {
      min-width: 0;
    }

    .model-messages,
    .access-grid {
      display: grid;
      gap: 5px;
      padding-left: 10px;
      border-left: 1px solid var(--line-strong);
    }

    .access-grid {
      grid-template-columns: minmax(180px, 0.85fr) minmax(0, 1.15fr);
      gap: 6px;
    }

    .access-list {
      display: grid;
      gap: 4px;
      max-height: 150px;
      overflow: auto;
    }

    .access-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 8px;
      align-items: center;
      border: 1px solid var(--line);
      padding: 5px 7px;
      min-width: 0;
    }

    .access-row.visible {
      border-left: 2px solid var(--accent);
    }

    .message-row.clickable,
    .access-row.clickable {
      cursor: pointer;
    }

    .message-row.clickable:hover,
    .access-row.clickable:hover {
      border-color: var(--line-strong);
      background: var(--hover);
    }

    .privacy-agent {
      border: 1px solid var(--line);
      background: var(--panel);
      overflow: hidden;
    }

    .privacy-head {
      display: flex;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 12px;
      border-bottom: 1px solid var(--line);
    }

    /* risk: a status-coloured left edge plus the tag's text label; text stays in text inks */

    .risk-safe {
      border-left: 3px solid var(--good);
    }

    .risk-sensitive {
      border-left: 3px solid var(--warning);
    }

    .risk-danger {
      border-left: 3px solid var(--critical);
      background: color-mix(in srgb, var(--critical), transparent 92%);
    }

    .risk-tag {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      min-height: 18px;
      padding: 0 5px;
      margin-right: 6px;
      border: 1px solid var(--line-strong);
      color: var(--text);
      font-size: 11.5px;
      font-weight: 600;
      text-transform: lowercase;
    }

    .risk-tag::before {
      content: "\\25A0";
    }

    .risk-tag.danger::before {
      color: var(--critical);
    }

    .risk-tag.sensitive::before {
      color: var(--warning);
    }

    .risk-tag.safe::before {
      color: var(--good);
    }

    .definition {
      display: block;
      margin-top: 3px;
      color: var(--muted);
      font-size: 12px;
      line-height: 1.4;
    }

    .evidence {
      display: block;
      margin-top: 4px;
      color: var(--soft);
      font-size: 12px;
      overflow-wrap: anywhere;
    }

    .evidence::before {
      content: "> ";
      color: var(--faint);
    }

    td:last-child,
    th:last-child {
      text-align: right;
      white-space: normal;
    }

    .empty {
      padding: 48px 20px;
      text-align: center;
      color: var(--muted);
      border: 1px dashed var(--line-strong);
    }

    /* ---------- trust layer tab ---------- */

    .trust-actions {
      justify-content: flex-start;
      flex-wrap: wrap;
      overflow: visible;
    }

    .trust-summary {
      margin: 0;
    }

    .trust-section {
      border: 1px solid var(--line);
      background: var(--panel);
    }

    .trust-section > summary {
      border-top: 0;
    }

    .trust-section-body {
      border-top: 1px solid var(--line);
      overflow-x: auto;
    }

    .trust-section-body table th:first-child,
    .trust-section-body table td:first-child {
      padding-left: 12px;
    }

    .llm-setup {
      display: grid;
      gap: 4px;
      padding: 10px 12px 12px;
      color: var(--soft);
    }

    .llm-setup .sub {
      font-size: 13px;
      color: var(--muted);
    }

    .llm-setup strong {
      color: var(--text);
      font-weight: 600;
    }

    .llm-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 6px;
    }

    /* ---------- modal ---------- */

    .modal-backdrop {
      position: fixed;
      inset: 0;
      display: none;
      place-items: center;
      padding: 18px;
      background: var(--backdrop);
      z-index: 20;
    }

    .modal-backdrop.open {
      display: grid;
    }

    .modal {
      width: min(780px, 100%);
      max-height: min(740px, calc(100vh - 36px));
      display: flex;
      flex-direction: column;
      border: 1px solid var(--line-strong);
      background: var(--panel);
      overflow: hidden;
    }

    .modal-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 14px;
      border-bottom: 1px solid var(--line);
    }

    .modal-title {
      font-size: 13.5px;
      font-weight: 700;
      overflow-wrap: anywhere;
    }

    .modal-body {
      padding: 12px 14px;
      overflow: auto;
      display: grid;
      gap: 10px;
    }

    .modal-content {
      margin: 0;
      padding: 12px;
      border: 1px solid var(--line);
      background: var(--bg);
      color: var(--soft);
      font-family: var(--mono);
      font-size: 13px;
      line-height: 1.55;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    /* ---------- narrow panels ---------- */

    @media (max-width: 720px) {
      main {
        padding: 12px;
      }

      header,
      .agent-head {
        display: grid;
        grid-template-columns: 1fr;
      }

      .actions {
        justify-content: flex-start;
      }

      .summary,
      .kpis {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }

      .kpi-context {
        grid-column: 1 / -1;
      }

      .agents {
        grid-template-columns: 1fr;
      }

      .usage {
        text-align: left;
      }

      .privacy-grid,
      .message-row {
        grid-template-columns: 1fr;
      }

      .model-card,
      .model-row {
        min-width: 640px;
      }
    }

    /* ---------- readability ----------
       Labels in sentence case and the UI font; tracked capitals at small sizes are hard to read.
       Monospace is kept where alignment helps: figures, the posture line, badges and code. */

    .kpi-label,
    .metric-label,
    .meter-label,
    .stat-group-label,
    .section-label,
    .token-label,
    .pill-label,
    .tab-button,
    .module > summary,
    .standby-window {
      font-family: var(--sans);
      text-transform: none;
      letter-spacing: 0;
    }

    .kpi-label,
    .metric-label,
    .token-label,
    .pill-label,
    .meter-label {
      color: var(--muted);
      font-size: 12px;
    }

    .stat-group-label,
    .section-label {
      color: var(--soft);
      font-size: 12.5px;
      font-weight: 600;
    }

    .stat-group-label::before,
    .section-label::before {
      content: none;
    }

    .tab-button {
      font-size: 13px;
    }

    .kpi-value,
    .metric-value,
    .token-value,
    .usage strong,
    .meter-caption b,
    .statusline,
    .brand-kicker,
    .status-word,
    .badge,
    .section-count,
    .tool-chip b,
    code,
    pre,
    .evidence {
      font-family: var(--mono);
    }

    .token-value {
      font-size: 15px;
    }

    .token-note {
      color: var(--muted);
      font-size: 11.5px;
      margin-top: 1px;
    }

    .subtle,
    .explain,
    .stat-group-empty,
    .pill-value,
    td {
      line-height: 1.55;
    }

    .stat-line {
      padding: 0 12px 9px;
      color: var(--soft);
      font-size: 12.5px;
    }

    .stat-line b {
      color: var(--text);
      font-family: var(--mono);
    }

    .tool-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      padding: 0 12px 10px;
    }

    .tool-chip {
      border: 1px solid var(--line-strong);
      padding: 1px 7px;
      color: var(--soft);
      font-size: 12px;
    }

    .tool-chip b {
      color: var(--text);
      margin-left: 2px;
    }


    /* ---------- live status, data used, subagents ---------- */

    .live-line {
      padding: 8px 12px;
      border-bottom: 1px solid var(--line);
      font-size: 12.5px;
      color: var(--soft);
      overflow-wrap: anywhere;
    }

    .live-line .status-word {
      margin-right: 6px;
    }

    button.link-button {
      min-height: 0;
      padding: 0;
      border: 0;
      background: none;
      color: var(--accent);
      text-decoration: underline;
      font-size: 12.5px;
    }

    .activity-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 0;
      border-top: 1px solid var(--line);
    }

    .activity-block {
      padding: 8px 12px 10px;
      min-width: 0;
      border-bottom: 1px solid var(--line);
    }

    .activity-wide {
      grid-column: 1 / -1;
    }

    .activity-title {
      color: var(--soft);
      font-size: 12.5px;
      font-weight: 600;
      margin-bottom: 4px;
    }

    .activity-list {
      list-style: none;
      margin: 0;
      padding: 0;
      display: grid;
      gap: 2px;
    }

    .activity-list li {
      display: flex;
      justify-content: space-between;
      gap: 10px;
      font-size: 12.5px;
      color: var(--text);
    }

    .activity-key {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .activity-list li {
      min-width: 0;
    }

    details.more > summary {
      margin-top: 4px;
      color: var(--accent);
      font-size: 12px;
      cursor: pointer;
    }

    .activity-count {
      flex: 0 0 auto;
      color: var(--muted);
      font-family: var(--mono);
      font-size: 12px;
    }

    .activity-list.commands code {
      font-family: var(--mono);
      font-size: 12px;
      color: var(--soft);
    }

    .activity-list li.failed code,
    .activity-list li.failed .activity-count {
      color: var(--critical);
    }

    .subagent-list {
      display: grid;
    }

    .subagent {
      border-top: 1px solid var(--line);
    }

    .subagent > summary {
      display: flex;
      gap: 8px;
      align-items: baseline;
      padding: 8px 12px;
      cursor: pointer;
      list-style: none;
    }

    .subagent > summary::-webkit-details-marker {
      display: none;
    }

    .subagent-type {
      flex: 0 0 auto;
      font-family: var(--mono);
      font-size: 12px;
      color: var(--accent);
    }

    .subagent-desc {
      flex: 1 1 auto;
      min-width: 0;
      color: var(--text);
      font-size: 12.5px;
    }

    .subagent-body {
      padding: 0 12px 10px;
    }

    .subagent-label {
      margin-top: 8px;
      color: var(--muted);
      font-size: 12px;
      font-weight: 600;
    }

    .subagent-text {
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      max-height: 260px;
      overflow: auto;
      font-size: 12.5px;
      color: var(--soft);
      border-left: 2px solid var(--line-strong);
      padding-left: 8px;
    }

    .session-when {
      flex: 0 0 auto;
      font-family: var(--mono);
      font-size: 12px;
      color: var(--muted);
    }

    .session .activity-grid,
    .session .subagent-list {
      margin-top: 6px;
      border: 1px solid var(--line);
      border-bottom: 0;
    }

    .session .stat-line {
      padding-left: 0;
    }

`;

/** Styles for the Trust Layer sidebar view (same tokens, compact layout). */
export const SIDEBAR_CSS = `${THEME_TOKENS_CSS}${BASE_CSS}
    body {
      padding: 10px;
      font-size: 13px;
    }

    .card {
      border: 1px solid var(--line);
      background: var(--panel);
      padding: 10px;
      margin-bottom: 8px;
    }

    h1 {
      font-size: 14px;
      margin: 0 0 4px;
    }

    h2 {
      font-size: 13px;
      margin: 0 0 6px;
      color: var(--muted);
    }

    .sidebarHero {
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .sidebarLogo {
      width: 34px;
      height: 34px;
      flex: 0 0 auto;
      display: grid;
      place-items: center;
      border: 1px solid var(--line-strong);
    }

    .sidebarLogo img {
      width: 22px;
      height: 22px;
      display: block;
    }

    .sidebarTitle {
      min-width: 0;
    }

    .sidebarKicker {
      color: var(--faint);
      font-size: 11.5px;
    }

    .sidebarKicker::before {
      content: "\\25CF  ";
      color: var(--good);
    }

    .stat {
      display: flex;
      justify-content: space-between;
      gap: 8px;
      margin: 3px 0;
      color: var(--muted);
    }

    .stat strong {
      color: var(--text);
      font-weight: 600;
    }

    button {
      margin: 0;
      min-height: 26px;
      font-size: 12.5px;
    }

    .actionStrip {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-top: 8px;
    }

    table {
      font-size: 12px;
    }

    th,
    td {
      padding: 5px 4px;
      font-size: 12px;
    }

    .warn {
      color: var(--text);
    }

    .warn::before {
      content: "! ";
      color: var(--critical);
      font-weight: 700;
    }

    .small,
    .sub {
      font-size: 12px;
      color: var(--muted);
    }

    summary {
      cursor: pointer;
      font-size: 12.5px;
      color: var(--soft);
      font-weight: 600;
      list-style: none;
    }

    summary::-webkit-details-marker {
      display: none;
    }

    summary::before {
      content: "\\25B8  ";
      color: var(--faint);
    }

    details[open] > summary::before {
      content: "\\25BE  ";
      color: var(--accent);
    }

    .sectionBody {
      margin-top: 8px;
      overflow-x: auto;
    }

    .llm-setup {
      display: grid;
      gap: 3px;
    }

    .llm-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-top: 6px;
    }

    /* ---------- readability ----------
       Labels in sentence case and the UI font; tracked capitals at small sizes are hard to read.
       Monospace is kept where alignment helps: figures, the posture line, badges and code. */

    .kpi-label,
    .metric-label,
    .meter-label,
    .stat-group-label,
    .section-label,
    .token-label,
    .pill-label,
    .tab-button,
    .module > summary,
    .standby-window {
      font-family: var(--sans);
      text-transform: none;
      letter-spacing: 0;
    }

    .kpi-label,
    .metric-label,
    .token-label,
    .pill-label,
    .meter-label {
      color: var(--muted);
      font-size: 12px;
    }

    .stat-group-label,
    .section-label {
      color: var(--soft);
      font-size: 12.5px;
      font-weight: 600;
    }

    .stat-group-label::before,
    .section-label::before {
      content: none;
    }

    .tab-button {
      font-size: 13px;
    }

    .kpi-value,
    .metric-value,
    .token-value,
    .usage strong,
    .meter-caption b,
    .statusline,
    .brand-kicker,
    .status-word,
    .badge,
    .section-count,
    .tool-chip b,
    code,
    pre,
    .evidence {
      font-family: var(--mono);
    }

    .token-value {
      font-size: 15px;
    }

    .token-note {
      color: var(--muted);
      font-size: 11.5px;
      margin-top: 1px;
    }

    .subtle,
    .explain,
    .stat-group-empty,
    .pill-value,
    td {
      line-height: 1.55;
    }

    .stat-line {
      padding: 0 12px 9px;
      color: var(--soft);
      font-size: 12.5px;
    }

    .stat-line b {
      color: var(--text);
      font-family: var(--mono);
    }

    .tool-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      padding: 0 12px 10px;
    }

    .tool-chip {
      border: 1px solid var(--line-strong);
      padding: 1px 7px;
      color: var(--soft);
      font-size: 12px;
    }

    .tool-chip b {
      color: var(--text);
      margin-left: 2px;
    }
`;
