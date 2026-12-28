import { describe, expect, it } from 'vitest';
import { isClientRoutePath } from '../client-routes.js';

describe('isClientRoutePath', () => {
  it('treats the root and public webinar rooms as client routes', () => {
    expect(isClientRoutePath('/')).toBe(true);
    expect(isClientRoutePath('/index.html')).toBe(true);
    expect(isClientRoutePath('/webinar/apex-live')).toBe(true);
    expect(isClientRoutePath('/webinar/apex-live/')).toBe(true);
  });

  it('answers 404 for anything else', () => {
    expect(isClientRoutePath('/pricing')).toBe(false);
    expect(isClientRoutePath('/webinar')).toBe(false);
    expect(isClientRoutePath('/booking')).toBe(false);
    expect(isClientRoutePath('/consent')).toBe(false);
    expect(isClientRoutePath('/webinar/a/b')).toBe(false);
    expect(isClientRoutePath('/wp-login.php')).toBe(false);
  });
});
