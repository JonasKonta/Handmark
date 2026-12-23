# Changelog

## 1.3.0 (2026-12-23)

- Drawings follow the page: when the window is resized or the page changes, each mark moves with the words or image it was drawn on. Boxes and circles re-fit what they enclose, arrows keep pointing at their target, and handwriting stays together. Can be turned off in settings. Drawings from earlier versions start following once you open them at their original window width.
- Play (`Shift+P` or the Play button): hides your drawings and re-draws them in the order you made them, scrolling to each one. `Esc` stops.
- The 3-second countdown shows on the Play button. The floating bar hides just before the first stroke and comes back after the last one, to stay out of screen recordings.
- Playback settings: countdown on/off, draw everything at the same time, speed (Slow / Normal / Fast), and how many seconds the toolbar stays hidden afterwards.
- Privacy: to follow the page, Handmark saves where each mark's content sits in the page and a short one-way fingerprint of it. The text itself is never saved.

## 1.2.1 (2026-12-23)

- Fix: after Handmark was updated or reloaded, tabs where it was already running kept the old copy, which ignored the tool you picked (choosing Box still drew with the previous tool) and could not save. The old copy now removes itself and asks you to start Handmark again; saved drawings come back when you do.

## 1.2.0 (2026-12-20)

- Natural variation: each arrowhead, straightened line and box is drawn slightly differently, so repeated marks don't look identical. Arrowheads vary in size, spread, barb length, lopsidedness and bend, and about half are drawn as two strokes that don't quite meet at the tip; straightened lines get a visible bow to either side and their own pace; boxes vary in roughness, corner overshoot and tilt (up to about 1.4°). A mark looks the same every time it is redrawn or reloaded. Arrowheads on drawings you already saved pick up their own variation too.

## 1.1.0 (2026-12-14)

- New Box tool (`R`): sketchy, hand-drawn boxes with square corners, rounded corners or as an oval. Press `R` again to switch style; hold Shift for a perfect square or circle, Alt to draw from the centre. Each box keeps the same wobble after reloading. Works with colours, sizes, fade, undo, the eraser, saving and backups.
- Floating bar: a dotted drag handle on each end makes it clear how to move the bar. The yellow button still drags too.
- The custom colour button is now a rainbow wheel, so it no longer looks like one of the preset colours. When a custom colour is in use, it shows as a dot in the centre of the wheel.
- Arrows are smoothed into a clean curve; strength follows the Smooth setting (Off / Low / High). Start and end points stay put.
- The settings icon is now a gear (it looked like a light/dark mode switch).

## 1.0.0 (2026-11-17)

First release.

- Tools: marker brush with speed-based width, pen, highlighter, arrow with automatic head, text notes (Caveat, with Latin Extended), laser pointer, eraser, click-through.
- Line correction: stabiliser (Off / Low / High) and hold-to-straighten.
- Fade mode (3 / 5 / 8 s) for live use; fading marks are never saved.
- Controls in Chrome's side panel (default), a pop-up from the toolbar icon, or a floating bar on the page.
- Drawings saved per page, with cleaned addresses (tracking parameters removed). Saved pages list with previews, per-page "Keep drawings" switch, export/import, delete all.
- Optional "Show drawings automatically" with on-demand site access.
- Window-width check with "Match width".
- Screenshots of the visible area or the full page, with drawings.
- Undo, redo and clear page.
- Security hardening: storage locked to the extension with same-origin access through the service worker, trusted-input checks, closed shadow DOM, no `innerHTML`/`eval`, validated imports, rate limits, no network requests.
- Fix: pressing two shortcut keys quickly (e.g. a size, then a tool) could lose the second one; setting changes are now saved one at a time.
- MIT licence and a Chrome Web Store kit (listing text, screenshots, promo tiles).
- End-to-end test suite (20 checks).
