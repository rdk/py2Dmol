---
trigger: model_decision
description: >-
  Design and architecture rules when creating or editing showcase example HTML
  documents under examples/ in py2Dmol (live pre-made recipe trays, button-only open
  behavior, self-sufficient highlighted source code, light-default P2Rank steel palette).
---

# Showcase Example HTML Rules (`examples/*.html`)

Follow these rules for every multi-control showcase example HTML file in `/mnt/ssd2/uniweave/py2Dmol-uw/examples/`:

1. **Theme, Palette Restraint & Rationale**:
   - Start in **Light** theme (`<body class="light">`, white canvas `#ffffff`) with a header Dark/Light toggle (`#btnThemeToggle`).
   - Default protein cartoon/surface neutral tone matches P2Rank PyMOL/ChimeraX cool light steel-grey (`#bcc5d6` light, `#a8b2cc` dark), never light green.
   - Avoid dark-purple/muddy low-end colormaps (`viridis`, `turbo`) for score or sparse scalar channels; prefer serene light-neutral ramps (`reds` `#f2ebe0 -> #d11a24`, `rwb`, `coolwarm`, or pearl-to-crimson RGBA).
   - Keep each recipe clean and restrained (avoid mixing extra surfaces/spheres without justification), and give each card a brief caption explaining why that view is insightful or visually effective.

2. **Pre-Made Live Recipe Panel Under Every Complex-Config Panel**:
   - Directly inside/below every section that has complex configuration controls (style segments, sliders, channel selectors, surface/IDW knobs, pocket filters), render a companion `.recipe-tray` with **3 to 6** pre-made recipe `.recipe-card` tiles.
   - Each `.recipe-card` embeds a real live interactive `py2Dmol` viewer inside `.recipe-stage` (`aspect-ratio: 320 / 210`).
   - Interaction contract on each card:
     - `.recipe-stage` uses `cursor: grab` (`grabbing` while dragging) so users can orbit/inspect freely inside any mini-viewer.
     - Clicking or dragging the canvas stage, card frame, or description text MUST NOT move the recipe into the main panel above.
     - ONLY clicking the card's explicit `<button type="button" class="recipe-open-btn">Open in Controls</button>` applies that recipe inside the parent control panel, updates all controls + code snippet, marks `.recipe-card.active` (`Active in Controls`), and scrolls the parent viewer into view if clipped.
   - Performance & shared WebGL2 rules:
     - Default single and mini recipe viewers to `gpuDirectMode: 'scratch'` instead of setting global `py2Dmol.configure({ gpuDirect: false })`; mount synchronized multi-view comparison sections into a shared `gpuDirectGroup` (`gpuDirectMode: 'auto'`, `position: relative` container, transparent `.viewer-box` with `border-radius: 2px`) wired through `py2Dmol.syncCameras(...)`.
     - Give every recipe mini-viewer identical fixed canvas dimensions `{ width: 320, height: 210 }` (`follow: false`, scaled visually with CSS `width: 100%; height: 100%`) so all mini-viewers share **1** FBO size bucket out of `MAX_FBO_BUCKETS = 4`.
     - Lazy-mount offscreen trays with `IntersectionObserver` (`rootMargin: '250px 0px'`) through a serialized async mount queue (`enqueueRecipeMount`); mount Section 1's tray eagerly after initial viewers boot.
     - Use `'coarse'` meshing on full-protein mini-previews where visually equivalent while applying full-fidelity settings in the main panel; always `dispose()` mini-viewers on data reload and re-theme all mounted mini-viewers on Light/Dark toggle.

3. **Self-Sufficient, Formatted & Syntax-Highlighted Source Code (Zero External CDN)**:
   - Every snippet MUST be self-sufficient and include everything needed to reproduce what the viewer currently shows (file loading/parsing, `py2Dmol.show`, steel/ligand coloring, sidechains/clip, surface, point clouds, projections, camera framing) with zero mystery helper calls or undefined placeholders.
   - Render via a zero-dependency JS tokenizer (`highlightJsCode` / `renderHighlightedCode`) producing semantic token spans (`.tok-kw`, `.tok-str`, `.tok-num`, `.tok-fn`, `.tok-key`, `.tok-cls`, `.tok-com`, `.tok-punc`) inside `.code-line` rows with a theme-aware `--syn-*` Light/Dark palette, scrollable box, and Copy button.

4. **Verification**:
   - Confirm zero `U+2014` em-dashes and zero CSS help hover cursors.
   - Test in headless Chromium WebGL2 across all sections (verifying button-only card opening, scrolling to trigger lazy trays, toggling Light/Dark theme, verifying `gl.getError() === 0` and zero console/page errors) and visually inspect captured screenshots before committing.
