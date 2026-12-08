# Agent Instructions for py2Dmol

> Core architecture, renderer invariants, and bundle map: [`CLAUDE.md`](CLAUDE.md).
> Showcase HTML rule details: [`.agents/rules/showcase-examples.md`](.agents/rules/showcase-examples.md).

## Showcase Example HTML Documents (`examples/*.html`)

When creating or updating interactive showcase HTML documents in `examples/`:

1. **Default Theme & Tasteful Palette**:
   - Default to the **Light** theme (`<body class="light">`, `#ffffff` viewer canvas) and keep a top-bar toggle for Dark mode.
   - Default protein representation color uses the P2Rank PyMOL / ChimeraX cool light steel-grey (`#bcc5d6` light / `#a8b2cc` dark), never light green.
   - Use tasteful, high-contrast publication-grade categorical and continuous colormaps calibrated for both Light and Dark themes.

2. **Companion Pre-Made Recipes Panel Under Every Complex-Config Panel**:
   - Every panel with complex configuration controls MUST have a companion **Pre-Made Recipes** panel directly underneath it containing **3 to 6** exceptionally well-tuned, visually striking or pleasant presets.
   - Each recipe card renders a **live interactive `py2Dmol` visualization window** (not a static placeholder or screenshot). Users can drag inside the mini-window to orbit, and clicking the card (pointer travel `< 6px`) opens and applies that exact recipe inside the main control panel above (synchronizing all controls, sliders, dropdowns, checkboxes, camera framing, active card highlight, and code snippet).
   - Shared-context WebGL2 hygiene: configure `py2Dmol.configure({ gpuDirect: false })`, pass identical fixed dimensions (e.g. `320 x 210`, `follow: false`) to all recipe mini-viewers so they reuse a single FBO bucket out of `MAX_FBO_BUCKETS = 4`, lazy-mount offscreen trays via `IntersectionObserver` through a serialized async queue (mounting Section 1 eagerly), dispose mini-viewers cleanly on dataset reload, and re-theme them when Light/Dark toggles.

3. **Nicely Formatted & Syntax-Highlighted Source Code**:
   - All displayed source code snippets MUST be cleanly formatted (multi-line indentation, clear structure) and syntax-highlighted with theme-aware Light and Dark colors plus a working Copy button.
   - Keep every showcase HTML page 100% offline-capable (no external CDN scripts or CSS); implement highlighting with a built-in zero-dependency JS tokenizer and `--syn-*` CSS variables.

## Typography & Hygiene

- Never use em-dashes (`U+2014`) in UI copy, rules, comments, docs, or commit messages.
- Never use CSS help hover cursors (`cursor` set to `'help'`); use `default` on tooltip badges and `pointer` on clickable cards/controls.
