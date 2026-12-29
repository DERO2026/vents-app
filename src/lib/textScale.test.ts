import { describe, it, expect, afterEach, vi } from 'vitest';
import { clampScale, applyTextScale, installTextScale, MAX_SCALE, MIN_SCALE, BASE_BODY_PX } from './textScale';

// A11Y-016: follow iOS Dynamic Type; owner rules: cap 200%, never shrink.
afterEach(() => {
  const h = document.documentElement;
  h.removeAttribute('style'); h.removeAttribute('data-text-scale');
  vi.restoreAllMocks();
});

describe('A11Y-016 scale rules', () => {
  it('constants are the owner decision: 17px base, 100%..200%', () => {
    expect([BASE_BODY_PX, MIN_SCALE, MAX_SCALE]).toEqual([17, 1, 2]);
  });
  it('default iOS size (17px) is 100%', () => { expect(clampScale(17)).toBe(1); });
  it('larger sizes scale up proportionally', () => { expect(clampScale(23.8)).toBeCloseTo(1.4); });
  it('the largest accessibility size (53px, ~310%) stops at 200%', () => { expect(clampScale(53)).toBe(2); });
  it('smaller-than-default settings never shrink text', () => { expect(clampScale(14)).toBe(1); });
  it('garbage readings fall back to 100%', () => {
    expect(clampScale(NaN)).toBe(1); expect(clampScale(0)).toBe(1); expect(clampScale(-5)).toBe(1);
  });
});

describe('A11Y-016 application', () => {
  it('applies text-size-adjust, a CSS variable and a data attribute on <html>', () => {
    applyTextScale(1.5);
    const h = document.documentElement;
    expect(h.style.getPropertyValue('-webkit-text-size-adjust')).toBe('150%');
    expect(h.style.getPropertyValue('--os-text-scale')).toBe('1.5');
    expect(h.getAttribute('data-text-scale')).toBe('1.5');
  });
  it('does nothing on web or Android', () => {
    installTextScale('web')(); installTextScale('android')();
    expect(document.documentElement.getAttribute('data-text-scale')).toBeNull();
  });
  it('on iOS reads the -apple-system-body probe and applies the clamped scale', () => {
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ fontSize: '34px' } as CSSStyleDeclaration);
    const stop = installTextScale('ios');
    expect(document.documentElement.getAttribute('data-text-scale')).toBe('2');
    expect(document.querySelectorAll('[aria-hidden="true"]').length).toBe(0); // probe removed
    stop();
  });
  it('re-reads when the app returns to the foreground', () => {
    let px = '17px';
    vi.spyOn(window, 'getComputedStyle').mockImplementation(() => ({ fontSize: px } as CSSStyleDeclaration));
    const stop = installTextScale('ios');
    expect(document.documentElement.getAttribute('data-text-scale')).toBe('1');
    px = '25.5px';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(document.documentElement.getAttribute('data-text-scale')).toBe('1.5');
    stop();
  });
  it('main.tsx installs it once with the Capacitor platform', async () => {
    const { readFileSync } = await import('node:fs'); const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, '..', 'main.tsx'), 'utf8');
    expect(src.match(/installTextScale\(Capacitor\.getPlatform\(\)\)/g)?.length).toBe(1);
  });
});
