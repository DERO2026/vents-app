import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
const confetti = vi.fn();
vi.mock('canvas-confetti', () => ({ default: (...a: any[]) => confetti(...a) }));
import { celebrate } from './celebrate';

const setReduce = (reduce: boolean) => {
  window.matchMedia = ((q: string) => ({ matches: reduce && q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {} })) as any;
};

describe('A11Y-020: celebrations respect reduced motion', () => {
  beforeEach(() => confetti.mockReset());
  it('with reduce motion on, no confetti', () => {
    setReduce(true);
    expect(celebrate({ particleCount: 10 })).toBe(false);
    expect(confetti).not.toHaveBeenCalled();
  });
  it('otherwise confetti fires, with the library\'s own reduced-motion guard as well', () => {
    setReduce(false);
    expect(celebrate({ particleCount: 10 })).toBe(true);
    expect(confetti).toHaveBeenCalledWith({ particleCount: 10, disableForReducedMotion: true });
  });
  it('no screen calls canvas-confetti directly (every burst goes through celebrate)', () => {
    const offenders: string[] = [];
    const walk = (d: string) => readdirSync(d).forEach((f) => {
      const p = join(d, f);
      if (statSync(p).isDirectory()) return walk(p);
      if (!/\.(tsx?|jsx?)$/.test(f) || /\.test\./.test(f) || p.endsWith('celebrate.ts')) return;
      if (/canvas-confetti/.test(readFileSync(p, 'utf8'))) offenders.push(p);
    });
    walk(join(__dirname, '..'));
    expect(offenders).toEqual([]);
  });
  it('the global stylesheet stops CSS animation and transitions under reduce motion', () => {
    const css = readFileSync(join(__dirname, '..', 'styles', 'index.css'), 'utf8');
    const block = css.match(/@media \(prefers-reduced-motion: reduce\) \{\s*\*, \*::before, \*::after \{([^}]*)\}/);
    expect(block).toBeTruthy();
    for (const rule of ['animation-duration: 0.01ms !important', 'animation-iteration-count: 1 !important', 'transition-duration: 0.01ms !important', 'scroll-behavior: auto !important'])
      expect(block![1]).toContain(rule);
  });
});
