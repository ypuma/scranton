import {defineTheme} from '@astryxdesign/core/theme';
import {scrantonSettings} from './scranton.settings';

// The editor supplies the accent and status scales. These surfaces also back the desktop shell.
export const scrantonTheme = defineTheme({
  extends: scrantonSettings,
  name: 'scranton',
  tokens: {
    '--color-background-body': '#141525',
    '--color-background-surface': '#1b1d32',
    '--color-background-card': '#23253c',
    '--color-background-popover': '#24263f',
    '--color-background-muted': '#292b46',
    '--color-border': '#383a55',
    '--color-border-emphasized': '#5e607c',
    '--color-text-primary': '#f5f1fc',
    '--color-text-secondary': '#bebbd3',
    '--color-icon-primary': '#e5dff2',
    '--color-icon-secondary': '#b3aec9',
    '--color-accent': '#ffbd99',
    '--color-on-accent': '#322032',
    '--focus-outline-color': '#c8b9ff',
    '--shadow-inset-selected': 'inset 0 0 0 2px #ad94ed',
  },
});
