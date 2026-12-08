---
trigger: model_decision
description: >-
  Design and architecture rules when creating or editing showcase example HTML
  documents under examples/ in py2Dmol (live pre-made recipe trays, click-to-open
  behavior, formatted syntax-highlighted source code, light-default P2Rank steel palette).
---

# Showcase Example HTML Rules (`examples/*.html`)

Follow these rules for every multi-control showcase example HTML file in `/mnt/ssd2/uniweave/py2Dmol/examples/`:

1. **Theme & Protein Color Defaults**:
   - Start in **Light** theme (`<body class="light">`, white canvas `#ffffff`) with a header Dark/Light toggle (`#btnThemeToggle`).
   - Default protein cartoon/surface neutral tone matches P2Rank PyMOL/ChimeraX cool light steel-grey (`#bcc5d6` light, `#a8b2cc` dark), never light green.

2. **Pre-Made Live Recipe Panel Under Every Complex-Config Panel**:
   - Directly inside/below every section that has complex configuration controls (style segments, sliders, channel selectors, surface/IDW knobs, pocket filters), render a companion `.recipe-tray` with **3 to 6** pre-made recipe `.recipe-card` tiles.
   - Each `.recipe-card` embeds a real live interactive `py2Dmol` viewer inside `.recipe-stage` (`aspect-ratio: 320 / 210`).
   - Pointer interaction contract on each card:
     - Clicking `.recipe-meta` OR clicking `.recipe-stage` with `< 6px` pointer travel applies/opens that recipe inside the parent control panel above, updates every control input + readout + overlay badge + code block, marks `.recipe-card.active`, and scrolls the parent viewer into view if clipped off-screen.
     - Dragging `>= 6px` inside `.recipe-stage` orbits the live preview naturally without overriding the main panel.
   - Performance & shared WebGL2 rules:
     - Configure `py2Dmol.configure({ gpuDirect: false })`.
     - Give every recipe mini-viewer identical fixed canvas dimensions `{ width: 320, height: 210 }` (`follow: false`, scaled visually with CSS `width: 100%; height: 100%`) so all mini-viewers share **1** FBO size bucket out of `MAX_FBO_BUCKETS = 4`.
     - Lazy-mount offscreen trays with `IntersectionObserver` (`rootMargin: '250px 0px'`) through a serialized async mount queue (`enqueueRecipeMount`); mount Section 1's tray eagerly after initial viewers boot.
     - Use `'coarse'` meshing on full-protein mini-previews where visually equivalent to keep mounts snappy while applying full-fidelity settings in the main interactive panel; always `dispose()` mini-viewers on data reload and re-theme all mounted mini-viewers on Light/Dark toggle.

3. **Formatted & Syntax-Highlighted Source Code (Zero External CDN)**:
   - Format every code snippet with clean multi-line indentation and descriptive comments.
   - Render via a zero-dependency JS tokenizer (`highlightJsCode` / `renderHighlightedCode`) producing semantic token spans (`.tok-kw`, `.tok-str`, `.tok-num`, `.tok-fn`, `.tok-key`, `.tok-cls`, `.tok-com`, `.tok-punc`) inside `.code-line` rows with a theme-aware `--syn-*` Light/Dark palette and a Copy button.

4. **Verification**:
   - Confirm zero `U+2014` em-dashes and zero CSS help hover cursors.
   - Test in headless Chromium WebGL2 across all sections (scrolling to trigger lazy trays, clicking recipe cards, toggling Light/Dark theme, verifying `gl.getError() === 0` and zero console/page errors) and visually inspect captured screenshots before committing.
