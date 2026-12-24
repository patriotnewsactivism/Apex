/**
 * Paths the dashboard app renders itself: the landing/desk root and public
 * webinar rooms (App.tsx reads /webinar/:slug from the URL). Any other path
 * still gets the app shell, but with a 404 status, so crawlers and link
 * checkers stop treating every typo URL as a copy of the homepage.
 */
export function isClientRoutePath(path: string): boolean {
  return path === '/' || path === '/index.html' || /^\/webinar\/[^/]+\/?$/.test(path);
}
