// The scranton theme. `astryx experimental theme editor` wrote this file once and never changes it again.
// The checked settings live in scranton.settings.json and the generated scranton.settings.ts;
// change them with `astryx experimental theme editor set scranton ...`. Add your own changes below: they win over the settings.
import {defineTheme} from '@astryxdesign/core/theme';
import {scrantonSettings} from './scranton.settings';

// Scranton's UI is grayscale but for the four status tones of public/styles.css (--ok, --bad, --warn, --run), which
// the editor's success, danger, warning and info dials carry. The base theme's other hued tokens (syntax, the
// named color families, the hover and selection rings) are set here to the gray of the same lightness.
export const scrantonTheme = defineTheme({
  extends: scrantonSettings,
  name: 'scranton',
  tokens: {
    '--color-syntax-keyword': ['#414141','#c1c1c1'],
    '--color-syntax-string': ['#4a4a4a','#c9c9c9'],
    '--color-syntax-number': ['#444444','#c4c4c4'],
    '--color-syntax-function': ['#464646','#c7c7c7'],
    '--color-syntax-type': ['#414141','#c1c1c1'],
    '--color-syntax-constant': ['#444444','#c4c4c4'],
    '--color-syntax-tag': ['#424242','#c3c3c3'],
    '--color-syntax-attribute': ['#464646','#c9c9c9'],
    '--color-syntax-property': ['#494949','#c9c9c9'],
    '--color-background-red': ['#d2d2d2','#393939'],
    '--color-border-red': ['#c3c3c3','#979797'],
    '--color-icon-red': ['#373737','#b4b4b4'],
    '--color-text-red': ['#373737','#c3c3c3'],
    '--color-background-orange': ['#d2d2d2','#3a3a3a'],
    '--color-border-orange': ['#d2d2d2','#9b9b9b'],
    '--color-icon-orange': ['#393939','#b5b5b5'],
    '--color-text-orange': ['#393939','#c4c4c4'],
    '--color-background-yellow': ['#e3e3e3','#3b3b3b'],
    '--color-border-yellow': ['#c6c6c6','#9e9e9e'],
    '--color-icon-yellow': ['#3b3b3b','#bbbbbb'],
    '--color-text-yellow': ['#3b3b3b','#c9c9c9'],
    '--color-background-green': ['#d6d6d6','#3c3c3c'],
    '--color-border-green': ['#c9c9c9','#a2a2a2'],
    '--color-icon-green': ['#3e3e3e','#bcbcbc'],
    '--color-text-green': ['#3e3e3e','#bcbcbc'],
    '--color-background-teal': ['#d7d7d7','#3c3c3c'],
    '--color-border-teal': ['#c9c9c9','#a1a1a1'],
    '--color-icon-teal': ['#3d3d3d','#bcbcbc'],
    '--color-text-teal': ['#3d3d3d','#c9c9c9'],
    '--color-background-cyan': ['#d7d7d7','#3c3c3c'],
    '--color-border-cyan': ['#c9c9c9','#a0a0a0'],
    '--color-icon-cyan': ['#3d3d3d','#bbbbbb'],
    '--color-text-cyan': ['#3d3d3d','#c9c9c9'],
    '--color-background-blue': ['#d4d4d4','#3b3b3b'],
    '--color-border-blue': ['#c7c7c7','#9e9e9e'],
    '--color-icon-blue': ['#3a3a3a','#b9b9b9'],
    '--color-text-blue': ['#3a3a3a','#c7c7c7'],
    '--color-background-purple': ['#e0e0e0','#393939'],
    '--color-border-purple': ['#d1d1d1','#a4a4a4'],
    '--color-icon-purple': ['#363636','#b3b3b3'],
    '--color-text-purple': ['#363636','#c2c2c2'],
    '--color-background-pink': ['#d1d1d1','#393939'],
    '--color-border-pink': ['#d1d1d1','#a4a4a4'],
    '--color-icon-pink': ['#373737','#b3b3b3'],
    '--color-text-pink': ['#373737','#c2c2c2'],
    '--shadow-inset-hover': 'inset 0px 0px 0px 2px #7676764D',
    '--shadow-inset-selected': 'inset 0px 0px 0px 2px #76767680',
  },
  // the neutral family's own fill for an accent status (a blue in neutral)
  localTokens: {
    '--astryx-theme-neutral-color-status-fill-accent': ['#4e4e4e', '#a3a3a3'],
  },
});
