import { useEffect, useRef } from 'react';
import type { Screen } from '../app/components/types';

// A11Y-014: every in-app navigation is announced like a page change.
//  1. document.title names the screen ("Checkout · VENTS").
//  2. Focus moves to the new screen's level-1 heading, so a screen-reader user
//     hears where they are instead of staying on a button that no longer
//     exists. It retries for headings that render late (lazy screens, data),
//     falls back to the <main> landmark, and never steals focus that the new
//     screen or the user has already placed, or focus inside an open dialog.

export const SCREEN_TITLES: Record<Screen, string> = {
  referral: 'Invitation', splash: 'Loading', welcome: 'Welcome', 'country-select': 'Choose your country',
  auth: 'Sign in', home: 'Home', explore: 'Explore', search: 'Search', saved: 'Saved events',
  notifications: 'Notifications', profile: 'Profile', settings: 'Settings', 'privacy-policy': 'Privacy policy',
  'help-support': 'Help and support', 'privacy-security': 'Privacy and security', 'my-tickets': 'My tickets',
  'ticket-detail': 'Ticket', 'event-details': 'Event details', 'ticket-select': 'Choose tickets', checkout: 'Checkout',
  'payment-success': 'Payment successful',
  // Since DEF-016 this screen also covers payments we could not confirm, so
  // "failed" would be wrong.
  'payment-failed': 'Payment problem',
  'payment-request': 'Ask someone to pay', 'payment-request-sent': 'Payment request sent',
  'payment-requests': 'Payment requests', 'vents-work': 'VENTS Work', 'vents-earnings': 'Earnings',
  'representative-rewards': 'Representative rewards', 'representative-dashboard': 'Representative dashboard',
  'org-dashboard': 'Organizer dashboard', 'create-event': 'Create event', 'manage-events': 'Manage events',
  'sales-analytics': 'Sales analytics', 'attendee-list': 'Attendees', 'user-profile': 'Profile',
  'promote-event': 'Promote event', promotions: 'Promotions', 'nigeria-live': 'Nigeria Live',
  'admin-console': 'Admin console', 'checkin-scanner': 'Check-in scanner', 'vents-ai': 'VENTS AI',
  'door-manager': 'Door manager', inbox: 'Inbox', conversation: 'Conversation', wallet: 'Wallet',
  'customer-wallet': 'Wallet', 'earnings-wallet': 'Earnings wallet', representatives: 'Representatives',
  'services-home': 'Services', 'services-category': 'Services', 'service-provider-profile': 'Service provider',
  'service-provider-setup': 'Become a service provider', 'service-provider-verify': 'Provider verification',
  'manage-provider-services': 'My services', 'service-bookings': 'My bookings',
  'provider-service-bookings': 'Bookings', 'ticket-refund': 'Ticket refund',
};

export const screenTitle = (s: Screen): string => `${SCREEN_TITLES[s] ?? 'VENTS'} · VENTS`;

export const FOCUS_RETRY_MS = [50, 250, 600, 1200] as const;
export const MAIN_ID = 'main-content';

const HEADING = 'h1, [role="heading"][aria-level="1"]';
const DIALOG = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';

function dialogOpen(): boolean {
  return document.querySelector(DIALOG) !== null;
}

/** Focus the heading (or, on the last try, <main>). Returns true when done. */
function tryFocus(main: HTMLElement, prev: Element | null, last: boolean): boolean {
  if (dialogOpen()) return true;                       // a dialog owns focus
  const active = document.activeElement;
  const stale = !active || active === document.body || active === prev || !active.isConnected;
  if (!stale) return true;                             // someone placed focus: leave it
  const heading = main.querySelector<HTMLElement>(HEADING);
  const target = heading ?? (last ? main : null);
  if (!target) return false;
  if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
  target.focus({ preventScroll: true });
  return true;
}

export function useScreenA11y(screen: Screen): void {
  const first = useRef(true);
  useEffect(() => {
    document.title = screenTitle(screen);
    if (first.current) { first.current = false; return; }   // no focus move on app start
    const prev = document.activeElement;
    const timers: ReturnType<typeof setTimeout>[] = [];
    let done = false;
    FOCUS_RETRY_MS.forEach((ms, i) => {
      timers.push(setTimeout(() => {
        if (done) return;
        const main = document.getElementById(MAIN_ID);
        if (!main) { done = true; return; }
        done = tryFocus(main, prev, i === FOCUS_RETRY_MS.length - 1);
      }, ms));
    });
    return () => timers.forEach(clearTimeout);
  }, [screen]);
}
