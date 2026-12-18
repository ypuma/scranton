import {defineTheme} from '@astryxdesign/core/theme';
import {scrantonSettings} from './scranton.settings';

// Graphite surfaces shared with the desktop shell.
export const scrantonTheme = defineTheme({
  extends: scrantonSettings,
  name: 'scranton',
  tokens: {
    '--color-background-body': '#1b1b1c',
    '--color-background-surface': '#242425',
    '--color-background-card': '#282829',
    '--color-background-popover': '#303031',
    '--color-background-muted': '#323233',
    '--color-border': '#373738',
    '--color-border-emphasized': '#515153',
    '--color-text-primary': '#f1f0ee',
    '--color-text-secondary': '#b6b5b4',
    '--color-icon-primary': '#e3e2e0',
    '--color-icon-secondary': '#b3b2b1',
    '--color-accent': '#eeede9',
    '--color-on-accent': '#202021',
    '--focus-outline-color': '#d8d7d4',
    '--shadow-inset-selected': 'inset 0 0 0 2px var(--focus-outline-color)',
  },
});
