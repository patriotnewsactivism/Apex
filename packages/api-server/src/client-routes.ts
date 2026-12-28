/**
 * Paths the dashboard app renders itself: the landing/desk root and public
 * webinar rooms (App.tsx reads /webinar/:slug from the URL). Any other path
 * is an unknown URL and must be served as a real 404 page, not the homepage.
 */
export function isClientRoutePath(path: string): boolean {
  return path === '/' || path === '/index.html' || /^\/webinar\/[^/]+\/?$/.test(path);
}
