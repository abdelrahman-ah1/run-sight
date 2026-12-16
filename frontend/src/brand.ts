// The RunSight brand: the lockup that heads the page and the tab icon, one file each for the dark and the light theme,
// served from public/brand/. They are SVG, so one file stays sharp at every size and the page's JavaScript carries none
// of the artwork.
//
// An exported session file loads nothing, so the session template replaces these four paths with the files' own bytes
// as data URLs when it builds (session-template.ts); the paths below are what the served page uses.
export const LOGO = { light: '/brand/runsight-logo.svg', dark: '/brand/runsight-logo-dark.svg' } as const;
export const ICON = { light: '/brand/runsight-icon.svg', dark: '/brand/runsight-icon-dark.svg' } as const;
// The page background of each theme, for the browser's own bar (the same colours as --bg in style.css).
export const BAR = { light: '#f6f7f9', dark: '#0d0f12' } as const;

// Point the tab icon and the browser bar at the theme the app is showing. Called on every theme change, so a pick
// that differs from the system setting still gets the matching icon.
export function applyThemeChrome(dark: boolean): void {
  const mode = dark ? 'dark' : 'light';
  const links = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]'));
  let icon = links[0];
  if (!icon) {
    icon = document.createElement('link');
    icon.rel = 'icon';
    document.head.append(icon);
  }
  for (const extra of links.slice(1)) extra.remove();
  icon.type = 'image/svg+xml';
  icon.removeAttribute('media');
  icon.href = ICON[mode];
  const bars = Array.from(document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
  for (const extra of bars.slice(1)) extra.remove();
  if (bars[0]) { bars[0].removeAttribute('media'); bars[0].content = BAR[mode]; }
}
