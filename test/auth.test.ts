import { describe, expect, it } from 'vitest';
import { isAuthorized } from '../src/auth.js';

describe('isAuthorized', () => {
  it('accepts a Bearer token or the legacy X-Vapi-Secret header', () => {
    expect(isAuthorized({ authorization: 'Bearer s3cret' }, 's3cret')).toBe(true);
    expect(isAuthorized({ 'x-vapi-secret': 's3cret' }, 's3cret')).toBe(true);
  });

  it('rejects a wrong or missing secret', () => {
    expect(isAuthorized({ authorization: 'Bearer nope' }, 's3cret')).toBe(false);
    expect(isAuthorized({}, 's3cret')).toBe(false);
    expect(isAuthorized({ authorization: 'Bearer ' }, '')).toBe(false);
  });
});
