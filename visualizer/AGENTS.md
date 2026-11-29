# AGENTS.md

Project-specific guidance for AI coding agents.

## Scranton: the browser UI (React/Astryx islands)

The root `AGENTS.md` applies here too (English UI text, the dark grayscale look, tests and scratch rules). This
folder is a build-only package: its devDependencies are bundled into `public/app/` and never run on the server.

- **Shell, stores, islands.** `public/index.html` is the shell: layout containers and the hosts the islands mount
  into. `public/js/` holds stores without the DOM (`snapshot()` / `subscribe()` and actions) and the code that talks
  to the server; every panel is drawn by an island in `src/`. `npm run ui:build` (from the repository root) bundles
  them into git-ignored `public/app/`, which the page needs: without a build nothing is drawn. `public/styles.css`
  styles the classes the islands draw (see the cascade below). All of it is covered by `test/visualizer/`.
- **Islands.** Ported UI renders only through `mountIsland(host, element)` (`src/islands.jsx`) into an element of
  `index.html`. Page modules reach the bundle only through `public/js/islands.js` (`provide` / `island`), which the
  bundle imports as the external `/js/islands.js` so both share one instance. A panel is a store in `public/js/`,
  a view in `src/<name>/` with `index.jsx` exporting its mount (registered in `src/main.jsx` with `provide`), and
  tests: logic through the store (a probe in `test/visualizer/fixtures/` answers old ids from its snapshot) and the
  view in happy-dom (`fixtures/islands.js`; `fixtures/flow.js` `tree()` reads nodes in the shapes of the older
  fake DOMs). Assert on text and booleans, never on a happy-dom node (a failure would print the whole tree).
  A panel in the page's column mounts into `<div class="island-slot">` (no box until it draws). A part of the shell
  (the top bar) renders its own element with the older class the shell positions, into `<div class="island-contents">`
  (`display: contents` on the host and the theme wrapper, so sticky and flex still see the element). Parts shared by
  several modules get one store each owner fills (`topbar-store.js`: `set(part)`, `on(part, fn)`, `press(part)`).
- **CSS cascade.** `reset, legacy, astryx-base, astryx-theme`: `styles.css` is `@layer legacy`, above Core's reset
  (an island drawn with the older classes keeps their borders and paddings) and below Astryx's components; its
  element rules for form fields and code exclude Astryx parts (`:not([data-astryx-theme] *)`). The order statement
  opens both `styles.css` and `src/app.css`. `build.mjs` scopes Core's reset and the theme's prose rules to the islands
  (`[data-astryx-theme]:not(:root)`), because the root `<Theme>` marks `<html>` too. Do not import Astryx CSS any
  other way.
- **CSP** (`style-src 'self'`, no `unsafe-inline`). A component that adds a `<style>` element is refused by the
  browser. Core's Layer slide rules are handled (`public/app/layer-slide.css`, linked under the id Core checks);
  Core's own `CodeBlock`'s highlight styles are not yet, so do not use it until they are bundled the same way (the
  islands' code blocks are `src/shared/text.jsx` `CodeBlock`).
- **Theme.** `themes/scranton/` (built copy in `src/themes/scranton/`, wired in `src/astryx-themes.js`) is dark
  only: grayscale, with the four status tones of `styles.css` on the success, danger, warning and info dials.
  `scranton.theme.ts` sets the base theme's other hued tokens to grays; after a theme or Astryx upgrade, check the
  built CSS for new hued tokens. Change the theme with the editor, never with `:root` overrides.
  Geist is loaded by the `@font-face` rules in `public/styles.css` (files in `public/fonts/`); move them to
  `src/app.css` when that sheet goes. `astryx doctor` reports `theme-fonts` as failed because it only accepts
  fonts from npm font packages or font-service links; every other check must pass.
- **Stores and views.** Logic lives in DOM-free stores in `public/js/` (`*-store.js`: `subscribe` + a cached
  `snapshot`, which `src/use-store.js` renders); views live in `src/`. A snapshot must be the same object until it
  changes, or React re-renders without end. Glue that reads controls not ported yet (`settings-page.js`) goes away
  when they are ported.
- **Island tests** render with `test/visualizer/fixtures/islands.js` (happy-dom; skipped without `ui:install`).
  Keep the old element ids on the React elements so tests read them with `view(id)`. Never pass a DOM node to
  `assert.equal`/`deepEqual`: printing the failure walks the whole happy-dom graph until the heap runs out and
  takes the shell that ran the tests with it; use `assertSameNode`. Wait with `node:timers/promises`, not the page's
  `setTimeout` (happy-dom's timers do not keep a test alive). While working, run island tests with a heap cap,
  e.g. `node --max-old-space-size=768 --test <file>`.
- **Logic tests** drive the stores without React through probe fixtures (`fixtures/*-probe.js`), which answer the
  old element ids from the snapshots and move focus as the view does; a probe copies property descriptors, never
  spreads getters. A whole-page test (`installPage` + `main.js`) gets an island's stores by calling
  `provide('<name>', (host, deps) => ...)` from `public/js/islands.js` before it imports `main.js`.
- **Checks.** `node --test test/visualizer/` (includes `astryx-islands.test.js`, which needs a build), and look at
  the page in a browser: the older UI must look as before.

The Astryx guidance below is generated by `npx astryx init`; for this folder "no `<div>`" and the other rules apply
to the React code in `src/`, not to `public/index.html`.

<!-- ASTRYX:START -->
Astryx v0.7.17 · 174 components
CLI: run every command as `npx astryx <cmd>` (shown below as `astryx ...`).

SETUP (once, in app entry e.g. main.tsx) — without these, components render unstyled:
  import "@astryxdesign/core/reset.css";
  import "@astryxdesign/core/astryx.css";

WORKFLOW — start every page from a template, never from scratch:
1. `astryx build "<idea>"` — names the template to scaffold from and the parts it lacks.
2. `astryx template <name> <path>` — scaffold it; keep its frame, gap and padding; replace the content.
3. `astryx component <Name>` to read props before using one; `astryx template <Block>` prints a block example to read for a part it lacks. Astryx names differ from other libraries: buttons, badges, tokens and tabs take their text in `label` (Text, Heading and Link take children), booleans start with `is` or `has` (`isOpen`, `isDisabled`), and every input takes `value` and `onChange`.
Changing an existing page? Keep it: skip step 2 and add components inside its sections; read a block example when it helps.
Before you deliver a build, run `astryx doctor --built <dir>`; don't deliver it if it fails.

RULES:
- No <div> — components handle all layout and spacing.
- Read `astryx docs layout` before changing a template's frame.
- Dense data = rows (Table, List/Item), not Card-wrapped lists. Badge = counts only.
- Style with component props first, then tokens (var(--color-*|--spacing-*|--radius-*)). No raw hex/px. No StyleX/Tailwind compiler here — don't use xstyle/utility classes directly. Some templates use StyleX and need a compiler plugin; see `astryx docs styling-overview`.
- THEMES: palettes and custom colors go through the theme, never :root overrides; so does a denser or roomier app (`editor set <name> spacing tight`), never gap and padding changes page by page. A change to one kind of part (the sidebar, its selected item, the gaps in a form) is a theme change too, not props on one page: `editor how "<ask>"` names the `set … --on <part>` line. No app yet: `astryx experimental theme preview app <dir>` makes a starter app that shows the theme. To make or change a theme (colors, fonts, corners, spacing, a look from a picture), prefer the experimental theme editor over hand-written theme files: `astryx experimental theme editor new <name> --like neutral`, then `editor set <name> <thing> <value>` or `editor how "<what you want>"`; wire it with `astryx theme add <name>`; after each change look at it with `astryx experimental theme editor show <name> --png` (takes pictures of real components) and open the PNGs it writes; a theme change is not done until you have looked at the pictures. In code, extend an imported theme to customize it; `theme eject <slug>` only forks source. See `astryx docs theme`.
- SELF-CHECK: re-read the file; replace any raw <div>/<span>, imported .css/@apply, or hardcoded #hex/px with the component or a token.

`astryx help` lists every command. Key ones beyond the workflow:
  search "<query>"   find any component / hook / doc / template
  discover <words>   integrations you could add
  docs <topic>       getting-started, principles, tokens, theme … (`astryx docs` lists all)
  docs cli           commands and API reference
  docs authoring     build an integration package, and every field it holds
  upgrade --from <old version> --apply   run after a dependency bump
To remove this block, run `astryx init --remove-agents`, which removes it from the agent files at the project root and in the folder you run it in; from any other file it leaves, delete everything from ASTRYX:START to ASTRYX:END.
<!-- ASTRYX:END -->
