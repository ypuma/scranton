// Mounts an Astryx island into an element of index.html. Each island is its own React root under its own <Theme>:
// the theme's tokens and its scoped reset reach only what a <Theme> renders, so the older UI around it is untouched.
import { createRoot } from 'react-dom/client';
import { Theme } from '@astryxdesign/core/theme';
import { themes, defaultThemeSlug, themeModes } from './astryx-themes.js';

const theme = themes[defaultThemeSlug];
const mode = themeModes[defaultThemeSlug] ?? 'dark';

export function mountIsland(host, element) {
  const root = createRoot(host);
  const render = (next) => root.render(<Theme theme={theme} mode={mode}>{next}</Theme>);
  render(element);
  return { render, unmount: () => root.unmount() };
}
