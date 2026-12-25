# Christmas theme on the public pages (#664)

Approved by Andy on 2026-12-25 from the live mockups (option C).

## Intent

Seasonal fun on andykeys.me that comes back every December by itself: nobody has to remember to switch it on or off, and no deploy is needed.

## Goals

- **Look (Andy chose mockup C, "full Christmas dress"):**
  - falling snow
  - a deep red-to-green header with a snow cap along its top edge
  - a string of twinkling lights under the header
  - a dark red nav bar
  - red and green accents (tags, buttons, links, the accent colour)
- **When (Andy):** on every December, off otherwise. My call: by the visitor's own date, 1 to 31 December.
- **Where (my call, agreed):** every public page: home, blog, travel, AI blog and their post pages, GitHub, search and login. Admin pages and the retired `/setup/` page don't change.
- **Both themes:** it works in light and dark mode. Text colours are unchanged, so readability is unchanged.
- **Snow off switch (my call, agreed):** a ❄ button next to the dark mode button stops the snow (decorations stay). The choice is remembered in `localStorage` like dark mode.
- **Reduced motion (my call, agreed):** when the device asks for reduced motion there is no falling snow and no twinkling, even if the visitor never pressed ❄.
- **Testing outside December (my call, agreed):** `?christmas=1` on any page turns the theme on, and `?christmas=0` turns it off. The E2E tests use both, so they pass in any month.

## Non-goals and anti-goals

- No admin switch and no server-side date logic: the date rule is the switch.
- No new libraries, external images or fonts (the CSP is `script-src 'self'`).
- It must never hurt reading: no colour change to body text, no snow catching clicks (`pointer-events: none`), no layout shift.
- It must stay cheap on phones: a modest flake count, one `<canvas>` with `requestAnimationFrame`, paused while the tab is hidden.

## Approach

There is one sensible way:
1. A small classic script, `resources/js/season.js`, is loaded in the `<head>` of each public page so there's no flash of the normal colours. It decides whether the season is on (from the URL override, else the date) and sets `data-season="christmas"` on `<html>`.
2. `styles.css` restyles the page under `[data-season="christmas"]`: colour variables, the header gradient, the snow cap and lights as CSS-only decorations, and the twinkle animation.
3. After the DOM loads, the script adds the ❄ button beside the dark mode button and runs the snow on a fixed full-screen canvas.

Doing it on the server instead (nginx or the backend deciding, or a cron job flipping a setting) would need a deploy or a scheduled job every December, which is what Andy wants to avoid.

## Left to the builder

- The exact shades, snowflake count, sizes and speeds, within the mockup's look.
- How the lights are drawn: CSS gradients on a header pseudo-element, so no extra markup.
- Script internals. It exposes `window.akSeason.isChristmas(date, search)` so the E2E can check the date rule directly.
