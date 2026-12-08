# opencode-aa-scores

Show the **[Artificial Analysis](https://artificialanalysis.ai/) Intelligence Index** score next to every OpenCode model name:

```
DeepSeek V4.1 Flash 1017 [AA 32]
Claude Sonnet 5.5 [AA 55]
GLM-5.4 [AA 42]
```

…plus a custom, color-coded model picker (`/aamodels`) and a colored footer badge in the terminal UI.

| Built-in picker (plain) | Custom `/aamodels` picker (colored) |
|---|---|
| `Muse Ember 1.1 Free [AA 41]` | `Muse Ember 1.1 Free` <span style="color:#3fb950">`[AA 41]`</span> |
| `DeepSeek V4.1 Flash 1017 [AA 32]` | `DeepSeek V4.1 Flash 1017` <span style="color:#d29922">`[AA 32]`</span> |
| `Nemotron 3.5 Super VL [AA 14]` | `Nemotron 3.5 Super VL` <span style="color:#f85149">`[AA 14]`</span> |

Score colors (traffic light): **green ≥ 40** (good) · **yellow ≥ 25** (ok) · **red below** (not so good).

## Features

- **[AA n] badge in the built-in model picker** for every model Artificial Analysis has scored — the server part renames models via `ctx.model.transform`, so the badge appears everywhere OpenCode displays a model name (picker, `/models`, session header).
- **`/aamodels` custom picker** (TUI): models **grouped by provider** under color-coded headers (each provider gets a stable color), type-to-filter, ↑↓ + Enter, preselects and marks (`●current`) your active model, smooth scrolling fitted to your terminal height, long-name truncation.
  - **Tab** toggles between provider-grouped view and flat best-score-first sort; selection is preserved across toggles.
  - Enter switches the current session's model (open it inside a session).
- **Colored footer badge**: `[AA n]` for the current model in the prompt footer status row, colored by the same traffic-light rules.
- **Automatic coverage**: beyond AA's leaderboard embed, the plugin visits the AA page of every registered model that has one (via AA's sitemap) and extracts its score — new AA evaluations are picked up automatically within the cache TTLs.

## Install

**Requirements:** OpenCode v2 (tested on 2.4.6) and network access to `artificialanalysis.ai`.

1. Clone this repo into your global OpenCode plugins directory:

   ```powershell
   git clone https://github.com/artanvrajolli/opencode-aa-scores.git "$HOME\.config\opencode\plugins\aa-scores"
   ```
   ```bash
   git clone https://github.com/artanvrajolli/opencode-aa-scores.git ~/.config/opencode/plugins/aa-scores
   ```

2. Register it in `~/.config/opencode/opencode.json` (relative paths resolve from the config file):

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["./plugins/aa-scores"]
   }
   ```

3. The TUI part imports `solid-js`. If `/aamodels` doesn't appear after restarting the TUI, install it into the config's dependencies:
   ```bash
   cd ~/.config/opencode && npm install solid-js
   ```

4. **Restart the OpenCode TUI.** Scores appear on first start after a background fetch (a few seconds; per-model pages continue in the background and badges pop in as they arrive).

> Publishing note: this repo is install-from-source for now; the `package.json` is npm-ready (`npm publish` compatible) if you want to fork/publish it.

## How it works

Artificial Analysis has **no public API**, so scores are read from the data embedded in their server-rendered pages (Next.js RSC payloads). Two parts:

```
┌──────────────────────────── Server part (index.js) ────────────────────────────┐
│ artificialanalysis.ai                          OpenCode model registry        │
│  ├─ /leaderboards/models  (per-effort)  ─┐                                       │
│  ├─ /models/<slug>        (headline)    ─┤  parse ─► cache ─► ctx.model.       │
│  ├─ /sitemap.xml          (slug list)   ─┤               transform rename:     │
│  └─ /models/<slug>        (per-model)   ─┘               "Name [AA 32]"        │
└────────────────────────────────────────────────────────────────────────────────┘
┌───────────────────────────── TUI part (tui.tsx) ───────────────────────────────┐
│ Reads renamed names, parses "[AA n]" back out, re-renders colored:             │
│  • /aamodels custom picker (grouped by provider, traffic-light scores)         │
│  • prompt footer status badge (current model only)                             │
└────────────────────────────────────────────────────────────────────────────────┘
```

### Data sources & caches (plugin storage)

| Source | What | Refresh |
|---|---|---|
| `/leaderboards/models` | Per-effort scores (e.g. max/high/low variants) | 24 h (bulk) |
| One `/models/<slug>` page | Headline score per release | 24 h (bulk) |
| `/sitemap.xml` | Canonical AA model slug list (552 slugs) | 7 days |
| `/models/<slug>` per unmatched model | That model's own embedded scores | 7 days, max 3 concurrent, ≤300 pages/run |

Failed fetches are never cached (retried on next run); offline or AA-down simply keeps the last cached scores. First run downloads the leaderboard page (~1.5 MB) plus one page per candidate model (~1 MB each) in the background — after that, only the daily bulk refresh re-downloads the two bulk pages.

### Parsing

Three embedded-JSON shapes are regex-parsed from the (quote-unescaped) HTML:

1. **Leaderboard objects** — `{"release":{"slug":…},"name":…,"shortName":…,"suffix":…,"intelligenceIndex":…}`
2. **Headline releases list** — `{"slug":…,"name":…,"releaseDate":…,"intelligenceIndex":…}`
3. **Full model objects** (the only shape carrying older/non-leaderboard models, on their own pages) — `{"slug":…,"name":…,"shortName":…,"suffix":…,…,"release":{…},…,"intelligenceIndex":…}`

### Matching OpenCode models → AA releases

Conservative, layered (never guesses):

1. Exact slug match on the model ID's last segment (`claude-haiku-5-5`).
2. Exact variant-name match (`… (max)`).
3. Core-token match — effort words, provider junk (`-free`, `:tee`, `-latest`, `-contributor`), and ≥4-digit date codes (`1017`) stripped; version numbers kept, so `gpt-5.6-luna` never matches `gpt-6-luna`.
4. Brand-less match (`hy4-flash` → `tencent-hy4-flash`).
5. Trailing `.0` noise (`Ergo 1.0` → `amazon-ergo`).
6. `-latest` aliases only: token sequences may differ by numeric version tokens inserted/dropped (`~google/gemini-hydrogen-latest` → `gemini-4-hydrogen`), unique candidate required.

The displayed score is the release's headline score, or its **max-effort variant** when no headline exists (AA's convention), rounded to an integer — matching AA's own display (`32.404…` → `[AA 32]`).

## Configuration

Plugin options via the object form in `opencode.json`:

```jsonc
{
  "plugins": [
    {
      "package": "./plugins/aa-scores",
      "options": { "format": "[{score} AA]", "ttlHours": 12 }
    }
  ]
}
```

- `format` — suffix template; `{score}` and `{name}` placeholders. Default: `[AA {score}]`.
- `ttlHours` — bulk cache lifetime (default 24).

Color thresholds are constants at the top of `tui.tsx`: `GREEN_MIN` (40), `YELLOW_MIN` (25), `GREEN`/`YELLOW`/`RED` hex colors, and the per-provider palette.

## Limitations & disclaimer

- **Coverage is bounded by AA itself.** Under the current Intelligence Index (v5.0.2 at time of writing) AA scores only recent releases (~93). Older models return `intelligenceIndex: null` on their AA pages, and many catalog models have no AA page at all — those show no badge. The plugin covers *every* model AA scores today and picks up new evaluations automatically.
- The built-in picker/footer render the badge as plain text (the server API exposes model names as plain strings — per-character colors exist only in the custom picker and footer badge).
- `/aamodels` switches the model of the **current session**; open it from within a session (on the home screen it explains this).
- Scores are fetched from publicly served pages for personal use. Respect [Artificial Analysis' terms](https://artificialanalysis.ai/terms-of-use) — this is not an official AA product or API client.

## Privacy

The plugin only fetches `artificialanalysis.ai` pages (with a identifying `User-Agent`). No prompts, code, or usage data are sent anywhere. Caches live in OpenCode's plugin storage on your machine.

## Uninstall

Remove the `aa-scores` folder from `~/.config/opencode/plugins/`, remove the `plugins` entry from `opencode.json`, and restart OpenCode. (Or disable without deleting: `"plugins": ["-aa-scores"]`.)

## Development

```
index.js     Server plugin: fetching, parsing, matching, model rename transform
tui.tsx      TUI plugin: colored footer badge + /aamodels custom picker
package.json Exports "." (server) and "./tui" (TUI part)
```

Quick checks:

```bash
node --check index.js          # server syntax
bun -e "new Bun.Transpiler({loader:'tsx'}).transformSync(await Bun.file('tui.tsx').text())"  # TUI syntax
```

The parser/matcher helpers (`parseLeaderboardPage`, `parseModelPage`, `parseModelObjects`, `parseSitemap`, `matchModel`, `candidateSlugsForModel`, …) are exported from `index.js` for testing.

## License

MIT — see [LICENSE](LICENSE). Artificial Analysis and its Intelligence Index are trademarks of their respective owners; this is an independent personal-use plugin.
