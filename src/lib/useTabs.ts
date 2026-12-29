// A11Y-013: a row of buttons that switches views is a tab list. Screen
// readers then announce "tab, 2 of 3, selected"; Left/Right/Home/End move
// between tabs (roving tabindex, so Tab leaves the strip in one step).
import { useRef, type KeyboardEvent } from 'react';

export function useTabs<const K extends string>(keys: readonly K[], active: NoInfer<K>, onSelect: (key: NoInfer<K>) => void, idBase: string) {
  const refs = useRef(new Map<K, HTMLElement | null>());

  const move = (to: K) => { onSelect(to); refs.current.get(to)?.focus(); };
  const onKeyDown = (e: KeyboardEvent) => {
    const i = keys.indexOf(active);
    let next: number | null = null;
    if (e.key === 'ArrowRight') next = (i + 1) % keys.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + keys.length) % keys.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = keys.length - 1;
    if (next === null) return;
    e.preventDefault();
    move(keys[next]);
  };

  return {
    tabListProps: (label: string) => ({ role: 'tablist' as const, 'aria-label': label, onKeyDown }),
    tabProps: (key: K) => ({
      role: 'tab' as const,
      id: `${idBase}-tab-${key}`,
      'aria-selected': key === active,
      tabIndex: key === active ? 0 : -1,
      ref: (el: HTMLElement | null) => { refs.current.set(key, el); },
    }),
    panelProps: () => ({ role: 'tabpanel' as const, 'aria-labelledby': `${idBase}-tab-${active}` }),
  };
}
