import { ventsColors, ventsTypography } from '../../lib/ventsDesignTokens';

import { flyerScrim } from '../../lib/flyerScrim';
import { rowShowsAttendanceCount } from '../../lib/attendanceVisibility';
import { useState, useEffect, memo, useMemo, useRef, useCallback } from 'react';
import {
  Search, Bell, MapPin, X, SlidersHorizontal, Plus,
  Clock, Calendar, CalendarDays, LayoutGrid, Music, Cpu, UtensilsCrossed, Laugh, Palette,
  Dumbbell, Presentation, Heart, Moon, Sparkles, Activity, BookOpen, Diamond,
  Gamepad2, TrendingUp, Sun, Gift, Film, Landmark, Compass, Star, Image, Mic, Wrench,
  ChevronDown,
} from 'lucide-react';
import { Event, ServiceProvider } from './types';
import { supabase } from '../../lib/supabase';
import { fetchApprovedServiceProviders, fetchNearbyServiceProviders, withProviderRatings, NearbyServiceProvider } from '../../lib/serviceProviders';
import { useGeolocation } from '../../lib/useGeolocation';
import { ServiceProviderCompactCard } from './ServiceProviderCard';
import { analytics } from '../../lib/analyticsEvents';
import { escapePostgrestOrValue } from '../../lib/sanitize';
import { EVENT_CARD_ASPECT_CSS } from '../../lib/eventCardAspect';
import { isEventDiscoverable } from '../../lib/eventLifecycle';
import { formatSalesOpen, useComingSoonEvents, useSaleAlerts } from '../../lib/comingSoon';
import { VentsLogo } from './VentsLogo';
import BadgeChip from './BadgeChip';
import { formatEventDateRange, formatCardCTA } from './data';
import { haptics } from '../../lib/haptics';
import { CATEGORIES as CATEGORY_LIST } from './categories';
import { subdivisionsForCountry } from '../../lib/countrySubdivisions';
import { COUNTRY_CODES as COUNTRY_CODES_HOME } from '../../lib/countries';
import { PickerSheet } from './shared/PickerSheet';
import { ImageCarousel } from './ImageCarousel';
import { SkeletonCard } from './SkeletonCard';
import { useDesktopWideShell } from '../../lib/useDesktopWideShell';
import { BOTTOM_NAV_CLEARANCE } from './BottomNav';

// Root admin account — same convention used in App.tsx / the Admin Console.
const ROOT_UID = 'c9eb5eb6-d4d3-4ecb-9cda-b6e8b9bf2832';

interface HomeScreenProps {
  onEventPress: (event: Event) => void;
  savedEvents: string[];
  onToggleSave: (eventId: string) => void;
  onNotificationsPress?: () => void;
  onSearchPress?: () => void;
  onProfilePress?: () => void;
  onCreatePress?: () => void;
  onUserPress?: (user: { id: string; name: string; username: string; avatar_url?: string }) => void;
  selectedState?: string;
  onStateChange?: (stateName: string) => void;
  onLiveMapPress?: () => void;
  onServicesPress?: () => void;
  // Contextual VENTS AI entry point -- the sparkle control inside the
  // search bar per the approved redesign prototype (Design Foundation,
  // "04 - CORE JOURNEY MAP": "one AI control lives inside the search bar
  // on Home and Services"). Optional so this screen still renders sanely
  // in existing tests/stories that don't pass it -- the icon simply
  // doesn't render without a handler, same pattern as onServicesPress.
  onOpenVentsAi?: () => void;
  onProviderPress?: (provider: ServiceProvider) => void;
  dbEvents: Event[];
  loading: boolean;
  fetchEvents: () => void;
  currentUser?: { id: string; email: string; full_name: string | null; role: string; isOrganizer?: boolean; avatar_url?: string; country?: string } | null;
  hasMore?: boolean;
  onLoadMore?: () => void;
  unreadNotificationsCount?: number;
  // Organizer ids this user has blocked (App Store Guideline 1.2 UGC
  // requirement) — App.tsx's fetchEvents already excludes these from the
  // base feed, but search and category/price/state filtering both ran over
  // their own separately-fetched result sets that didn't apply this filter.
  blockedUserIds?: string[];
  // Bumped by App.tsx's handleTabChange on every tap of the Home tab
  // (including while already on Home) so this screen can scroll back to
  // the top — the "tap the active tab to jump to top" gesture users expect
  // from Home tabs generally. A plain number rather than a boolean/callback
  // so repeated taps (same intent, no other state change) still each fire
  // the effect below, which keys off the value changing.
  scrollToTopSignal?: number;
  // Shared discovery-country state (Stage B) -- lifted up to App.tsx so
  // Home and Services read/write the exact same value instead of each
  // keeping their own local country state, which is what previously let
  // them disagree (opening Services from Home could show a stale/different
  // country). Always a specific ISO code, never 'all' -- there is no more
  // "All Countries" option.
  countryFilter: string;
  onCountryFilterChange: (iso: string) => void;
}



function useCardCountdown(eventDate?: string): string | null {
  const target = useMemo(() => {
    if (!eventDate) return NaN;
    const t = new Date(eventDate).getTime();
    return isNaN(t) ? NaN : t;
  }, [eventDate]);

  const [remaining, setRemaining] = useState(() => {
    if (isNaN(target)) return 0;
    return Math.max(0, target - Date.now());
  });

  useEffect(() => {
    if (isNaN(target) || target <= 0) return;
    const id = setInterval(() => {
      const r = target - Date.now();
      if (r <= 0) { setRemaining(0); clearInterval(id); } else { setRemaining(r); }
    }, 30000); // update every 30s on cards (not per-second)
    setRemaining(Math.max(0, target - Date.now()));
    return () => clearInterval(id);
  }, [target]);

  if (isNaN(target)) return null;
  const now = Date.now();
  // Happening now: event started but within 6h window
  if (target <= now && now - target < 6 * 3600000) return 'Happening now';
  if (target <= now) return null; // past
  const d = Math.floor(remaining / 86400000);
  const h = Math.floor((remaining % 86400000) / 3600000);
  const m = Math.floor((remaining % 3600000) / 60000);
  if (d > 30) return null; // too far out, don't clutter card
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

const CATEGORIES = [{ id: 'all', label: 'All', icon: '' }, ...CATEGORY_LIST];

// Compact "SEP 12" style date badge for the top-left corner of an event
// image (matches the approved landing/Home mockup's card treatment) --
// purely a display parse of event_date, no new data. Renders nothing if
// event_date can't be parsed rather than showing a broken/blank badge.
// Handoff spec (file 1, B1 HomeScreen card anatomy): a single-line dark
// glass pill overlaid on the card image top-left -- "FRI 11" in JetBrains
// Mono caps -- not a two-line solid-white badge.
function DateBadge({ eventDate }: { eventDate?: string }) {
  const parsed = useMemo(() => {
    if (!eventDate) return null;
    const d = new Date(eventDate);
    if (isNaN(d.getTime())) return null;
    return `${d.toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase()} ${d.getDate()}`;
  }, [eventDate]);
  if (!parsed) return null;
  return (
    <div style={{
      position: 'absolute', top: '8px', left: '8px',
      background: 'rgba(8,7,12,0.6)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
      border: '1px solid rgba(255,255,255,0.14)', borderRadius: '6px', padding: '4px 7px',
      fontFamily: "'JetBrains Mono', monospace", fontSize: '10px', fontWeight: 700,
      letterSpacing: '0.1em', color: ventsColors.ink1,
    }}>{parsed}</div>
  );
}

// end_time is stored as a raw 24h "HH:MM" (straight from <input type="time">)
// — reformatted to match event.time's 12h "h:mm AM/PM" so the two never
// display side-by-side in mismatched formats (e.g. EventDetailsScreen's
// "7:00 PM – 19:00").
function formatTimeOfDay(hhmm: string | null | undefined): string {
  if (!hhmm) return '';
  const [h, m] = hhmm.split(':').map(Number);
  if (isNaN(h) || isNaN(m)) return '';
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

export function mapDbEventToFrontend(dbEvent: any): Event {
  const dt = dbEvent.event_date ? new Date(dbEvent.event_date) : null;
  const dateStr = dbEvent.event_date ? formatEventDateRange(dbEvent.event_date, dbEvent.end_date) : '';
  const timeStr = dt ? dt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : '';
  
  const parts = (dbEvent.location || '').split(',');
  const venue = (parts[0] || '').trim();
  // Location format from CreateEventScreen: "venue, stateName, city[, address]"
  const stateFromLocation = parts.length >= 3 ? (parts[1] || '').trim() : '';
  const city = parts.length >= 3 ? (parts[2] || '').trim() : (parts[1] || 'Lagos').trim();
  
  const categoryIconMap: Record<string, string> = {
    'Music': '🎵',
    'Technology': '💻',
    'Food & Drinks': '🍔',
    'Comedy Shows': '🎤',
    'Arts & Culture': '🎨',
    'Sports & Wellness': '⚽',
    'Conferences': '💼',
    'Family Events': '👨‍👩‍👧‍👦'
  };

  return {
    id: dbEvent.id,
    title: dbEvent.title,
    category: dbEvent.category || 'Music',
    categoryIcon: categoryIconMap[dbEvent.category] || '🎵',
    date: dateStr,
    time: timeStr,
    endTime: formatTimeOfDay(dbEvent.end_time),
    venue: venue,
    area: venue,
    city: city,
    state: stateFromLocation || city,
    country: dbEvent.country || 'NG',
    price: Number(dbEvent.price || 0),
    image: dbEvent.image_url || 'https://images.unsplash.com/photo-1501281668745-f7f57925c3b4?w=800',
    images: [
      ...(dbEvent.image_url ? [dbEvent.image_url] : []),
      ...(Array.isArray(dbEvent.gallery_urls) ? dbEvent.gallery_urls.filter(Boolean) : []),
    ],
    description: dbEvent.description || '',
    organizer: dbEvent.organizer_name || dbEvent.organizer_username || 'Verified Organizer',
    organizerVcBadge: dbEvent.organizer_vc_badge || null,
    organizerVerified: true,
    isFeatured: dbEvent.is_featured === true && (
      !dbEvent.featured_until || new Date(dbEvent.featured_until) > new Date()
    ),
    // Admin-only manual Trending placement (0182_admin_manual_trending_control.sql,
    // admin_set_event_trending RPC) -- unlike isFeatured above, this has no
    // expiry column to check: a manually trending event has no bounded
    // duration to begin with, it stays trending until an admin removes it.
    isTrending: dbEvent.admin_trending === true,
    attendees: 0,
    capacity: Number(dbEvent.ticket_goal || dbEvent.capacity || 1000),
    rating: 0,
    reviewCount: 0,
    ticketTypes: Array.isArray(dbEvent.ticket_types) && dbEvent.ticket_types.length > 0
      ? dbEvent.ticket_types.map((t: any, idx: number) => ({
          id: t.id || `t_${idx}`,
          name: t.name || 'Regular',
          price: Number(t.price ?? dbEvent.price ?? 0),
          description: t.description || 'General Admission',
          available: Number(t.available ?? t.quantity ?? 500)
        }))
      : [
          {
            id: 't1',
            name: 'Regular',
            price: Number(dbEvent.price || 0),
            description: 'General Admission',
            available: 500
          }
        ],
    organizer_id: dbEvent.organizer_id,
    created_at: dbEvent.created_at,
    event_date: dbEvent.event_date,
    endDate: dbEvent.end_date || null,
    is_18_plus: dbEvent.is_18_plus === true,
    showAttendanceCount: rowShowsAttendanceCount(dbEvent),
    latitude: dbEvent.latitude != null ? Number(dbEvent.latitude) : null,
    longitude: dbEvent.longitude != null ? Number(dbEvent.longitude) : null,
    placeId: dbEvent.place_id || null,
    locationType: dbEvent.location_type || 'in_person',
    contactPhone: dbEvent.show_phone && dbEvent.contact_phone ? dbEvent.contact_phone : '',
    status: dbEvent.status || 'live',
    salesOpenAt: dbEvent.sales_open_at || null,
  };
}

export const FeedCard = memo(function FeedCard({ event, onPress, isSaved, onToggleSave }: {
  event: Event;
  onPress: (e: Event) => void;
  isSaved: boolean;
  onToggleSave: (id: string) => void;
}) {
  // A sales-based badge: never for an event whose organizer hides its count.
  const isSelling = event.showAttendanceCount !== false && (event.bookingsCount ?? 0) > 50;
  const countdown = useCardCountdown(event.event_date);

  const cardImages = event.images && event.images.length > 0 ? event.images : (event.image ? [event.image] : []);

  return (
    <div
      onClick={() => onPress(event)}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPress(event); } }}
      role="button" tabIndex={0}
      className="relative overflow-hidden cursor-pointer active:opacity-90 flex flex-col"
      style={{
        width: '100%',
        background: ventsColors.surface,
        borderRadius: '22px',
        border: '1px solid rgba(255,255,255,0.08)',
        boxShadow: '0 20px 40px rgba(88,28,135,0.16), 0 2px 10px rgba(0,0,0,0.3)',
      }}
    >
      <div style={{ aspectRatio: EVENT_CARD_ASPECT_CSS, position: 'relative' }}>
        <ImageCarousel
          images={cardImages}
          alt={event.title}
          imageFit="cover"
          showDots={cardImages.length > 1}
          style={{ width: '100%', height: '100%' }}
        />
        <DateBadge eventDate={event.event_date} />
        {/* FOMO tag -- offset below the date badge so the two never overlap */}
        {isSelling && (
          <div style={{ position: 'absolute', top: '46px', left: '8px', background: 'rgba(255,0,110,0.18)', backdropFilter: 'blur(4px)', border: '1px solid rgba(255,0,110,0.5)', borderRadius: '999px', padding: '3px 9px', display: 'flex', alignItems: 'center', gap: '3px' }}>
            <span style={{ fontSize: '9px', color: '#FF006E', fontWeight: 800, letterSpacing: '0.02em' }}>Selling Fast!</span>
          </div>
        )}
        <button
          onClick={(e) => {
            e.stopPropagation();
            haptics.light();
            onToggleSave(event.id);
          }}
          className="absolute top-2 right-2 w-7 h-7 rounded-full flex items-center justify-center"
          style={{ background: 'rgba(0,0,0,0.5)', backdropFilter: 'blur(8px)', border: 'none', cursor: 'pointer' }}
        >
          <svg key={String(isSaved)} width="12" height="12" viewBox="0 0 24 24" fill={isSaved ? ventsColors.accentSoft : 'none'} stroke={isSaved ? ventsColors.accentSoft : ventsColors.white} strokeWidth="2.5" style={{ animation: 'bookmarkPop 0.35s cubic-bezier(0.34, 1.56, 0.64, 1)' }}>
            <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
          </svg>
        </button>
      </div>

      <div style={{ padding: '12px', display: 'flex', flexDirection: 'column', flex: 1 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginBottom: '4px' }}>
          <span
            style={{
              fontSize: '9px',
              color: ventsColors.accentSoft,
              fontWeight: 700,
              background: 'rgba(167,139,250,0.14)',
              border: '1px solid rgba(167,139,250,0.3)',
              padding: '3px 9px',
              borderRadius: '999px',
              width: 'fit-content',
              letterSpacing: '0.03em',
            }}
          >
            {event.category.toUpperCase()}
          </span>
          {event.isPromoted && (
            <span
              style={{
                fontSize: '8px',
                color: event.promoPlan === 'trending' ? ventsColors.error : event.promoPlan === 'featured' ? ventsColors.pending : '#3B82F6',
                fontWeight: 800,
                background: event.promoPlan === 'trending' ? 'rgba(239,68,68,0.12)' : event.promoPlan === 'featured' ? 'rgba(245,158,11,0.12)' : 'rgba(59,130,246,0.12)',
                border: `1px solid ${event.promoPlan === 'trending' ? 'rgba(239,68,68,0.3)' : event.promoPlan === 'featured' ? 'rgba(245,158,11,0.3)' : 'rgba(59,130,246,0.3)'}`,
                padding: '2px 5px',
                borderRadius: '999px',
                letterSpacing: '0.05em',
              }}
            >
              {event.promoPlan === 'trending' ? 'TRENDING' : event.promoPlan === 'featured' ? 'FEATURED' : 'SPOTLIGHT'}
            </span>
          )}
        </div>
        {/* Title gets its own full-width line — no longer squeezed against
            the start time, so the two-line clamp reads as the card's clear
            primary heading. */}
        <h4
          style={{
            color: ventsColors.ink1,
            fontSize: '13px',
            fontWeight: 700,
            lineHeight: 1.35,
            marginBottom: '4px',
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical' as const,
            overflow: 'hidden',
          }}
        >
          {event.title}
        </h4>

        {/* Organizer (who) on the left, countdown urgency (when-relative) on
            the right — pairing primary and secondary facts on one row
            instead of stacking every line keeps the card scannable. */}
        {(event.organizer && event.organizer !== 'Verified Organizer') || countdown ? (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '4px', minHeight: '15px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', minWidth: 0 }}>
              {event.organizer && event.organizer !== 'Verified Organizer' && (
                <>
                  <span style={{ fontSize: '9px', color: ventsColors.accentSoft, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    @{event.organizer}
                  </span>
                  <BadgeChip tier={event.organizerVcBadge} />
                </>
              )}
            </div>
            {countdown && (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '3px', flexShrink: 0, background: countdown === 'Happening now' ? 'rgba(16,185,129,0.12)' : 'rgba(168,85,247,0.1)', border: `1px solid ${countdown === 'Happening now' ? 'rgba(16,185,129,0.3)' : 'rgba(168,85,247,0.25)'}`, borderRadius: '5px', padding: '2px 6px' }}>
                <span style={{ fontSize: '9px', color: countdown === 'Happening now' ? '#10B981' : ventsColors.accent, fontWeight: 700, whiteSpace: 'nowrap' }}>
                  {countdown === 'Happening now' ? '🟢 Now' : `⏱ ${countdown}`}
                </span>
              </div>
            )}
          </div>
        ) : null}

        {/* When (left) / where (right) — the two facts read together as
            "date · time" on one side and place on the other, instead of
            competing for the same left-aligned line. */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px', minWidth: 0 }}>
            <Calendar size={10} color={ventsColors.ink2} style={{ flexShrink: 0 }} />
            <span style={{ fontSize: '10px', color: ventsColors.ink2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {event.date}{event.time ? ` · ${event.time}` : ''}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px', minWidth: 0, flexShrink: 1 }}>
            <MapPin size={10} color={ventsColors.ink2} style={{ flexShrink: 0 }} />
            <span style={{ fontSize: '10px', color: ventsColors.ink2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {event.city}
            </span>
          </div>
        </div>

        {/* A CTA, not a price readout — "From Free" or a bare min price told
            you a fact but not what to do with it. Driven entirely by the
            actual ticket types, never the single events.price column (only
            ever the LOWEST ticket price, so a free tier sitting alongside a
            paid one would otherwise read as a fully free event). */}
        <div style={{ marginTop: 'auto', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
          {(() => {
            const cta = formatCardCTA(event.ticketTypes);
            const isFree = cta === 'Book Free';
            return (
              <span style={{
                fontSize: '11px', fontWeight: 800, letterSpacing: '0.02em', width: 'fit-content',
                borderRadius: '20px', padding: '4px 12px',
                color: isFree ? ventsColors.success : ventsColors.white,
                background: isFree ? 'rgba(6,214,160,0.15)' : '#7B2FBE',
                border: isFree ? '1px solid rgba(6,214,160,0.4)' : 'none',
              }}>
                {cta}
              </span>
            );
          })()}
          {event.is_18_plus && (
            <span style={{ fontSize: '10px', background: 'rgba(239,68,68,0.15)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: '5px', padding: '1px 5px', color: ventsColors.error, fontWeight: 700, flexShrink: 0, width: 'fit-content' }}>18+</span>
          )}
        </div>
      </div>
    </div>
  );
});

function CardSkeleton() {
  return (
    <div
      style={{
        width: '100%',
        height: '210px',
        background: ventsColors.surface,
        borderRadius: '16px',
        border: '1px solid rgba(255,255,255,0.07)',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        opacity: 0.6,
      }}
    >
      <div style={{ height: '110px', background: ventsColors.elevated }} />
      <div style={{ padding: '10px', display: 'flex', flexDirection: 'column', gap: '6px', flex: 1 }}>
        <div style={{ width: '50px', height: '12px', background: ventsColors.elevated, borderRadius: '4px' }} />
        <div style={{ width: '80%', height: '14px', background: ventsColors.elevated, borderRadius: '4px' }} />
        <div style={{ width: '60%', height: '10px', background: ventsColors.elevated, borderRadius: '4px', marginTop: '4px' }} />
        <div style={{ width: '40%', height: '10px', background: ventsColors.elevated, borderRadius: '4px' }} />
      </div>
    </div>
  );
}

export const HorizontalEventCard = memo(function HorizontalEventCard({ event, onPress, isSaved, onToggleSave, badgeText, badgeColor }: {
  event: Event;
  onPress: (e: Event) => void;
  isSaved: boolean;
  onToggleSave: (id: string) => void;
  badgeText?: string;
  badgeColor?: string;
}) {
  const countdown = useCardCountdown(event.event_date);
  return (
    <div
      onClick={() => onPress(event)}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPress(event); } }}
      role="button" tabIndex={0}
      className="relative overflow-hidden cursor-pointer active:opacity-90 flex flex-col"
      style={{
        width: '162px',
        background: ventsColors.surface,
        borderRadius: '16px',
        border: '1px solid rgba(255,255,255,0.08)',
        flexShrink: 0,
        boxShadow: '0 10px 26px rgba(88,28,135,0.14), 0 2px 8px rgba(0,0,0,0.25)',
      }}
    >
      <div style={{ height: '110px', position: 'relative' }}>
        <img
          src={event.image}
          alt={event.title}
          loading="lazy"
          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
          onError={(e) => {
            const el = e.currentTarget as HTMLImageElement;
            el.style.display = 'none';
            const parent = el.parentElement;
            if (parent && !parent.querySelector('.img-fallback')) {
              const fb = document.createElement('div');
              fb.className = 'img-fallback';
              fb.style.cssText = 'width:100%;height:100%;background:#1A1724;display:flex;align-items:center;justify-content:center;font-size:28px;';
              fb.textContent = '🎉';
              parent.insertBefore(fb, parent.firstChild);
            }
          }}
        />
        <DateBadge eventDate={event.event_date} />
        {badgeText && (
          <div
            style={{
              position: 'absolute',
              top: '46px',
              left: '8px',
              background: badgeColor || 'rgba(168,85,247,0.9)',
              backdropFilter: 'blur(4px)',
              padding: '3px 9px',
              borderRadius: '999px',
              display: 'flex',
              alignItems: 'center',
              boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
            }}
          >
            <span style={{ color: ventsColors.white, fontSize: '9px', fontWeight: 800, letterSpacing: '0.05em' }}>
              {badgeText}
            </span>
          </div>
        )}
        <button
          onClick={(e) => {
            e.stopPropagation();
            haptics.light();
            onToggleSave(event.id);
          }}
          className="absolute top-2 right-2 w-7 h-7 rounded-full flex items-center justify-center"
          style={{ background: 'rgba(0,0,0,0.45)', backdropFilter: 'blur(8px)', border: 'none', cursor: 'pointer' }}
        >
          <svg key={String(isSaved)} width="12" height="12" viewBox="0 0 24 24" fill={isSaved ? ventsColors.accentSoft : 'none'} stroke={isSaved ? ventsColors.accentSoft : ventsColors.white} strokeWidth="2.5" style={{ animation: 'bookmarkPop 0.35s cubic-bezier(0.34, 1.56, 0.64, 1)' }}>
            <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
          </svg>
        </button>
      </div>

      <div style={{ padding: '12px', display: 'flex', flexDirection: 'column', flex: 1, gap: '4px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
          <span
            style={{
              fontSize: '9px',
              color: ventsColors.accentSoft,
              fontWeight: 700,
              background: 'rgba(167,139,250,0.14)',
              border: '1px solid rgba(167,139,250,0.3)',
              padding: '3px 9px',
              borderRadius: '999px',
              width: 'fit-content',
              letterSpacing: '0.03em',
            }}
          >
            {event.category.toUpperCase()}
          </span>
          {event.isPromoted && (
            <span
              style={{
                fontSize: '8px',
                color: event.promoPlan === 'trending' ? ventsColors.error : event.promoPlan === 'featured' ? ventsColors.pending : '#3B82F6',
                fontWeight: 800,
                background: event.promoPlan === 'trending' ? 'rgba(239,68,68,0.12)' : event.promoPlan === 'featured' ? 'rgba(245,158,11,0.12)' : 'rgba(59,130,246,0.12)',
                border: `1px solid ${event.promoPlan === 'trending' ? 'rgba(239,68,68,0.3)' : event.promoPlan === 'featured' ? 'rgba(245,158,11,0.3)' : 'rgba(59,130,246,0.3)'}`,
                padding: '2px 5px',
                borderRadius: '999px',
                letterSpacing: '0.05em',
              }}
            >
              {event.promoPlan === 'trending' ? 'TRENDING' : event.promoPlan === 'featured' ? 'FEATURED' : 'SPOTLIGHT'}
            </span>
          )}
        </div>
        <h4
          style={{
            color: ventsColors.ink1,
            fontSize: '13px',
            fontWeight: 700,
            lineHeight: 1.3,
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
            height: '34px',
            marginTop: '2px',
          }}
        >
          {event.title}
        </h4>
        {/* Date (left) / countdown urgency (right) — paired instead of
            stacked so the narrow rail card doesn't run out of vertical
            room before it even reaches price. */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', marginTop: '2px', minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px', minWidth: 0 }}>
            <Calendar size={10} color={ventsColors.ink2} style={{ flexShrink: 0 }} />
            <span style={{ fontSize: '10px', color: ventsColors.ink2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{event.date}</span>
          </div>
          {countdown && (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '3px', flexShrink: 0, background: countdown === 'Happening now' ? 'rgba(16,185,129,0.12)' : 'rgba(168,85,247,0.1)', border: `1px solid ${countdown === 'Happening now' ? 'rgba(16,185,129,0.3)' : 'rgba(168,85,247,0.25)'}`, borderRadius: '5px', padding: '2px 5px' }}>
              <span style={{ fontSize: '8px', color: countdown === 'Happening now' ? '#10B981' : ventsColors.accent, fontWeight: 700, whiteSpace: 'nowrap' }}>
                {countdown === 'Happening now' ? '🟢 Now' : `⏱ ${countdown}`}
              </span>
            </div>
          )}
        </div>

        {/* Location (left) / organizer (right) — same pairing logic. */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px', minWidth: 0 }}>
            <MapPin size={10} color={ventsColors.ink2} style={{ flexShrink: 0 }} />
            <span style={{ fontSize: '10px', color: ventsColors.ink2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {event.city}
            </span>
          </div>
          {event.organizer && event.organizer !== 'Verified Organizer' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0, minWidth: 0 }}>
              <span style={{ fontSize: '9px', color: ventsColors.accentSoft, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>@{event.organizer}</span>
              <BadgeChip tier={event.organizerVcBadge} />
            </div>
          )}
        </div>

        <div style={{ marginTop: 'auto', paddingTop: '6px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          {(() => {
            const cta = formatCardCTA(event.ticketTypes);
            const isFree = cta === 'Book Free';
            return (
              <span style={{
                fontSize: '11px', fontWeight: 800, letterSpacing: '0.02em', width: 'fit-content',
                borderRadius: '20px', padding: '4px 12px',
                color: isFree ? ventsColors.success : ventsColors.white,
                background: isFree ? 'rgba(6,214,160,0.15)' : '#7B2FBE',
                border: isFree ? '1px solid rgba(6,214,160,0.4)' : 'none',
              }}>
                {cta}
              </span>
            );
          })()}
        </div>
      </div>
    </div>
  );
});

const shimmerBg: React.CSSProperties = {
  background: '#1a1d2e',
  animation: 'shimmer 1.4s infinite ease-in-out',
};

function HorizontalCardSkeleton() {
  return (
    <div
      style={{
        width: '180px',
        height: '220px',
        background: ventsColors.surface,
        borderRadius: '18px',
        border: '1px solid rgba(255,255,255,0.07)',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        flexShrink: 0,
      }}
    >
      <div style={{ height: '110px', borderRadius: 0, ...shimmerBg }} />
      <div style={{ padding: '12px', display: 'flex', flexDirection: 'column', gap: '6px', flex: 1 }}>
        <div style={{ width: '50px', height: '12px', borderRadius: '4px', ...shimmerBg }} />
        <div style={{ width: '80%', height: '14px', borderRadius: '4px', ...shimmerBg }} />
        <div style={{ width: '60%', height: '10px', borderRadius: '4px', marginTop: '4px', ...shimmerBg }} />
        <div style={{ width: '40%', height: '10px', borderRadius: '4px', ...shimmerBg }} />
      </div>
    </div>
  );
}

// ── Featured Carousel ─────────────────────────────────────────────
// Exported for the QA harness (qa-harness/main.tsx 'featured-card') and tests.
export function FeaturedCarousel({
  events, currentIndex, onIndexChange, onEventPress, isSaved, onToggleSave,
}: {
  events: Event[];
  currentIndex: number;
  onIndexChange: (i: number | ((prev: number) => number)) => void;
  onEventPress: (e: Event) => void;
  isSaved: string[];
  onToggleSave: (id: string) => void;
}) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touchStartX = useRef<number | null>(null);

  const advance = useCallback(() => {
    onIndexChange((prev) => (prev + 1) % events.length);
  }, [events.length, onIndexChange]);

  const resetTimer = useCallback(() => {
    if (timerRef.current) clearInterval(timerRef.current);
    if (events.length <= 1) return;
    timerRef.current = setInterval(advance, 4000);
  }, [advance, events.length]);

  useEffect(() => {
    if (events.length <= 1) return;
    timerRef.current = setInterval(advance, 4000);
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [advance, events.length]);

  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartX.current = e.touches[0].clientX;
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (touchStartX.current === null) return;
    const dx = e.changedTouches[0].clientX - touchStartX.current;
    touchStartX.current = null;
    if (Math.abs(dx) < 40) return;
    if (dx < 0) {
      onIndexChange((prev) => (prev + 1) % events.length);
    } else {
      onIndexChange((prev) => (prev - 1 + events.length) % events.length);
    }
    resetTimer();
  };

  const event = events[currentIndex % events.length];
  if (!event) return null;

  return (
    <div className="mb-6">
      <div className="flex items-center justify-between px-4 mb-3">
        <h3 style={{ color: ventsColors.ink1, fontSize: '15px', fontWeight: 800, fontFamily: 'Manrope, sans-serif', textTransform: 'uppercase', letterSpacing: '1px' }}>
          Featured
        </h3>
        {events.length > 1 && (
          <div style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
            {events.map((_, i) => (
              <button
                key={i}
                onClick={() => onIndexChange(i)}
                style={{
                  width: i === currentIndex ? '18px' : '6px',
                  height: '6px',
                  borderRadius: '3px',
                  background: i === currentIndex ? ventsColors.accentSoft : 'rgba(255,255,255,0.2)',
                  border: 'none',
                  cursor: 'pointer',
                  padding: 0,
                  transition: 'width 0.3s, background 0.3s',
                }}
              />
            ))}
          </div>
        )}
      </div>
      <div
        className="px-4"
        onClick={() => onEventPress(event)}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onEventPress(event); } }}
        role="button" tabIndex={0}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
        style={{ cursor: 'pointer' }}
      >
        <div style={{ borderRadius: '28px', overflow: 'hidden', position: 'relative', height: '52vh', minHeight: '280px', maxHeight: '460px', background: ventsColors.surface, border: '1px solid rgba(168,85,247,0.15)', boxShadow: '0 24px 48px rgba(88,28,135,0.22), 0 4px 12px rgba(0,0,0,0.35)' }}>
          {/* This card's own swipe (above) switches between featured EVENTS;
              a single event's own image list rarely has more than one entry
              today (events only store one image_url), so ImageCarousel's own
              swipe handling is effectively inert here for now. */}
          <ImageCarousel
            images={event.images && event.images.length > 0 ? event.images : (event.image ? [event.image] : [])}
            alt={event.title}
            imageFit="cover"
            showDots={false}
            style={{ width: '100%', height: '100%' }}
          />
          {/* Bottom-only scrim behind the text. It replaces a flat
              rgba(0,0,0,0.75) band over the lower 55% of the card that greyed
              out half of every flyer. The flyer stays fully visible above;
              the scrim starts transparent and only darkens (VENTS background
              #060A14) behind the title, date, place and CTA. */}
          <div data-testid="featured-scrim" aria-hidden style={flyerScrim(40)} />
          {/* FEATURED badge -- handoff anatomy: dark glass pill, JetBrains
              Mono caps, not a purple gradient pill. */}
          <div style={{ position: 'absolute', top: '14px', left: '14px' }}>
            <span style={{
              background: 'rgba(8,7,12,0.55)', backdropFilter: 'blur(14px)', WebkitBackdropFilter: 'blur(14px)',
              border: '1px solid rgba(255,255,255,0.16)', color: ventsColors.white,
              fontFamily: "'JetBrains Mono', monospace", fontSize: '9px', fontWeight: 700,
              padding: '6px 10px', borderRadius: '8px', letterSpacing: '0.14em',
            }}>FEATURED</span>
          </div>
          {/* Save button */}
          <button
            onClick={(ev) => { ev.stopPropagation(); haptics.light(); onToggleSave(event.id); }}
            style={{ position: 'absolute', top: '14px', right: '14px', background: 'rgba(0,0,0,0.45)', backdropFilter: 'blur(8px)', border: 'none', borderRadius: '50%', width: '34px', height: '34px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
          >
            <span style={{ fontSize: '14px', filter: isSaved.includes(event.id) ? 'none' : 'grayscale(1) opacity(0.6)' }}>🔖</span>
          </button>
          {/* Info overlay at bottom */}
          <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, padding: '20px 16px 18px' }}>
            {event.organizer && event.organizer !== 'Verified Organizer' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '5px', marginBottom: '4px' }}>
                <p style={{ color: ventsColors.accentSoft, fontSize: '11px', fontWeight: 600, margin: 0 }}>@{event.organizer}</p>
                <BadgeChip tier={event.organizerVcBadge} />
              </div>
            )}
            <p style={{ color: ventsColors.white, fontSize: '20px', fontWeight: 900, margin: '0 0 10px', fontFamily: 'Manrope, sans-serif', lineHeight: 1.2, textShadow: '0 1px 8px rgba(0,0,0,0.6)' }}>{event.title}</p>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <span style={{ color: 'rgba(255,255,255,0.92)', fontSize: '12px', display: 'flex', alignItems: 'center', gap: '4px', textShadow: '0 1px 6px rgba(0,0,0,0.7)' }}>{event.date}</span>
              <span style={{ color: 'rgba(255,255,255,0.92)', fontSize: '12px', display: 'flex', alignItems: 'center', gap: '4px', textShadow: '0 1px 6px rgba(0,0,0,0.7)' }}>{event.city}</span>
              {(() => {
                const cta = formatCardCTA(event.ticketTypes);
                const isFree = cta === 'Book Free';
                return (
                  <span style={{
                    fontSize: '12px', fontWeight: 800, width: 'fit-content',
                    borderRadius: '20px', padding: '4px 12px',
                    color: isFree ? ventsColors.success : ventsColors.white,
                    background: isFree ? 'rgba(6,214,160,0.15)' : '#7B2FBE',
                    border: isFree ? '1px solid rgba(6,214,160,0.4)' : 'none',
                  }}>
                    {cta}
                  </span>
                );
              })()}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function FilterChip({ label, onClear }: { label: string; onClear: () => void }) {
  return (
    <button
      onClick={onClear}
      style={{
        display: 'flex', alignItems: 'center', gap: '5px',
        background: 'rgba(123,47,247,0.12)', border: '1px solid rgba(123,47,247,0.3)',
        borderRadius: '999px', padding: '5px 8px 5px 10px', cursor: 'pointer',
      }}
    >
      <span style={{ color: ventsColors.accentSoft, fontSize: '11px', fontWeight: 600, maxWidth: '100px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
      <X size={11} color={ventsColors.accentSoft} />
    </button>
  );
}

// ── Coming Soon Carousel (0224) ───────────────────────────────────
// Same visual system as FeaturedCarousel above, token for token: section
// heading, dot pager, 4s auto-advance, swipe, 28px card radius, 52vh card
// (280-460px), border, shadow, full-bleed flyer, flyerScrim(40), glass badge
// pill, save button, and the overlay's type scale. FeaturedCarousel itself is
// untouched. Differences are content only: the badge reads COMING SOON, the
// sales opening time is shown, and the CTA pill is "Notify me" (there is no
// purchase CTA -- these events are not on sale).
export function ComingSoonCarousel({
  events, onEventPress, isSaved, onToggleSave, isNotifying, isNotifyPending, onToggleNotify,
}: {
  events: Event[];
  onEventPress: (e: Event) => void;
  isSaved: string[];
  onToggleSave: (id: string) => void;
  isNotifying: (id: string) => boolean;
  isNotifyPending: (id: string) => boolean;
  onToggleNotify: (id: string) => Promise<{ ok: boolean; error?: string }>;
}) {
  const [currentIndex, setCurrentIndex] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touchStartX = useRef<number | null>(null);

  const advance = useCallback(() => {
    setCurrentIndex((prev) => (prev + 1) % events.length);
  }, [events.length]);

  const resetTimer = useCallback(() => {
    if (timerRef.current) clearInterval(timerRef.current);
    if (events.length <= 1) return;
    timerRef.current = setInterval(advance, 4000);
  }, [advance, events.length]);

  useEffect(() => {
    if (events.length <= 1) return;
    timerRef.current = setInterval(advance, 4000);
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [advance, events.length]);

  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartX.current = e.touches[0].clientX;
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (touchStartX.current === null) return;
    const dx = e.changedTouches[0].clientX - touchStartX.current;
    touchStartX.current = null;
    if (Math.abs(dx) < 40) return;
    if (dx < 0) {
      setCurrentIndex((prev) => (prev + 1) % events.length);
    } else {
      setCurrentIndex((prev) => (prev - 1 + events.length) % events.length);
    }
    resetTimer();
  };

  const event = events[currentIndex % events.length];
  if (!event) return null;
  const notifying = isNotifying(event.id);
  const pending = isNotifyPending(event.id);
  const salesLabel = formatSalesOpen(event.salesOpenAt);

  return (
    <div className="mb-6" data-testid="coming-soon-section">
      <div className="flex items-center justify-between px-4 mb-3">
        <h3 style={{ color: ventsColors.ink1, fontSize: '15px', fontWeight: 800, fontFamily: 'Manrope, sans-serif', textTransform: 'uppercase', letterSpacing: '1px' }}>
          Coming Soon
        </h3>
        {events.length > 1 && (
          <div style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
            {events.map((_, i) => (
              <button
                key={i}
                aria-label={`Show coming soon event ${i + 1}`}
                onClick={() => { setCurrentIndex(i); resetTimer(); }}
                style={{
                  width: i === currentIndex ? '18px' : '6px',
                  height: '6px',
                  borderRadius: '3px',
                  background: i === currentIndex ? ventsColors.accentSoft : 'rgba(255,255,255,0.2)',
                  border: 'none',
                  cursor: 'pointer',
                  padding: 0,
                  transition: 'width 0.3s, background 0.3s',
                }}
              />
            ))}
          </div>
        )}
      </div>
      <div
        className="px-4"
        data-testid="coming-soon-card"
        onClick={() => onEventPress(event)}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onEventPress(event); } }}
        role="button" tabIndex={0}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
        style={{ cursor: 'pointer' }}
      >
        <div style={{ borderRadius: '28px', overflow: 'hidden', position: 'relative', height: '52vh', minHeight: '280px', maxHeight: '460px', background: ventsColors.surface, border: '1px solid rgba(168,85,247,0.15)', boxShadow: '0 24px 48px rgba(88,28,135,0.22), 0 4px 12px rgba(0,0,0,0.35)' }}>
          <ImageCarousel
            images={event.images && event.images.length > 0 ? event.images : (event.image ? [event.image] : [])}
            alt={event.title}
            imageFit="cover"
            showDots={false}
            style={{ width: '100%', height: '100%' }}
          />
          <div data-testid="coming-soon-scrim" aria-hidden style={flyerScrim(40)} />
          <div style={{ position: 'absolute', top: '14px', left: '14px' }}>
            <span data-testid="coming-soon-badge" style={{
              background: 'rgba(8,7,12,0.55)', backdropFilter: 'blur(14px)', WebkitBackdropFilter: 'blur(14px)',
              border: '1px solid rgba(255,255,255,0.16)', color: ventsColors.white,
              fontFamily: "'JetBrains Mono', monospace", fontSize: '9px', fontWeight: 700,
              padding: '6px 10px', borderRadius: '8px', letterSpacing: '0.14em',
            }}>COMING SOON</span>
          </div>
          <button
            aria-label={isSaved.includes(event.id) ? 'Remove from saved' : 'Save event'}
            onClick={(ev) => { ev.stopPropagation(); haptics.light(); onToggleSave(event.id); }}
            style={{ position: 'absolute', top: '14px', right: '14px', background: 'rgba(0,0,0,0.45)', backdropFilter: 'blur(8px)', border: 'none', borderRadius: '50%', width: '34px', height: '34px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
          >
            <span style={{ fontSize: '14px', filter: isSaved.includes(event.id) ? 'none' : 'grayscale(1) opacity(0.6)' }}>🔖</span>
          </button>
          <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, padding: '20px 16px 18px' }}>
            {event.organizer && event.organizer !== 'Verified Organizer' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '5px', marginBottom: '4px' }}>
                <p style={{ color: ventsColors.accentSoft, fontSize: '11px', fontWeight: 600, margin: 0 }}>@{event.organizer}</p>
                <BadgeChip tier={event.organizerVcBadge} />
              </div>
            )}
            <p style={{ color: ventsColors.white, fontSize: '20px', fontWeight: 900, margin: '0 0 10px', fontFamily: 'Manrope, sans-serif', lineHeight: 1.2, textShadow: '0 1px 8px rgba(0,0,0,0.6)' }}>{event.title}</p>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <span style={{ color: 'rgba(255,255,255,0.92)', fontSize: '12px', display: 'flex', alignItems: 'center', gap: '4px', textShadow: '0 1px 6px rgba(0,0,0,0.7)' }}>{event.date}</span>
              <span style={{ color: 'rgba(255,255,255,0.92)', fontSize: '12px', display: 'flex', alignItems: 'center', gap: '4px', textShadow: '0 1px 6px rgba(0,0,0,0.7)' }}>{event.venue && event.venue !== event.city ? `${event.venue}, ${event.city}` : event.city}</span>
              <button
                type="button"
                data-testid="coming-soon-notify"
                aria-pressed={notifying}
                disabled={pending}
                onClick={async (ev) => {
                  ev.stopPropagation();
                  haptics.light();
                  const res = await onToggleNotify(event.id);
                  setNotice(res.ok ? null : (res.error || null));
                }}
                style={{
                  fontSize: '12px', fontWeight: 800, width: 'fit-content',
                  borderRadius: '20px', padding: '4px 12px', cursor: pending ? 'default' : 'pointer',
                  color: notifying ? ventsColors.success : ventsColors.white,
                  background: notifying ? 'rgba(6,214,160,0.15)' : '#7B2FBE',
                  border: notifying ? '1px solid rgba(6,214,160,0.4)' : 'none',
                }}
              >
                {notifying ? '✓ Notifying you' : '🔔 Notify me'}
              </button>
            </div>
            {salesLabel && (
              <p data-testid="coming-soon-sales-open" style={{ color: 'rgba(255,255,255,0.92)', fontSize: '12px', margin: '8px 0 0', textShadow: '0 1px 6px rgba(0,0,0,0.7)' }}>
                Tickets on sale {salesLabel}
              </p>
            )}
            {notice && (
              <p role="status" style={{ color: ventsColors.pending, fontSize: '11px', fontWeight: 700, margin: '6px 0 0' }}>{notice}</p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function HomeScreen({
  onEventPress,
  savedEvents,
  onToggleSave,
  onNotificationsPress,
  onSearchPress: _onSearchPress,
  onProfilePress,
  onCreatePress,
  onUserPress,
  onLiveMapPress,
  onServicesPress,
  onOpenVentsAi,
  onProviderPress,
  dbEvents,
  loading,
  fetchEvents,
  currentUser,
  hasMore,
  onLoadMore,
  unreadNotificationsCount,
  blockedUserIds,
  scrollToTopSignal,
  countryFilter,
  onCountryFilterChange,
}: HomeScreenProps) {
  useDesktopWideShell();
  const blockedIdSet = useMemo(() => new Set(blockedUserIds || []), [blockedUserIds]);

  // Providers Near You (Services surfaced directly on Home, per the
  // redesign) -- real GPS-distance discovery when granted
  // (get_nearby_service_providers, 0056_service_provider_geolocation.sql),
  // falling back to the account's country the same way Services' own home
  // screen does when location is denied/unavailable/still resolving.
  const homeGeo = useGeolocation(true);
  const [nearbyProviders, setNearbyProviders] = useState<(ServiceProvider | NearbyServiceProvider)[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (homeGeo.status === 'requesting' || homeGeo.status === 'idle') return;
    if (homeGeo.status === 'granted' && homeGeo.lat != null && homeGeo.lng != null) {
      // Country-scoped even in the GPS branch -- see ServicesHomeScreen's
      // identical fix. countryFilter is the country the user explicitly
      // selected (or their account default); GPS proximity must never
      // override that with another country's providers.
      fetchNearbyServiceProviders(homeGeo.lat, homeGeo.lng, { limit: 10, country: countryFilter })
        .then((rows) => withProviderRatings(rows))
        .then((rows) => { if (!cancelled) setNearbyProviders(rows); })
        .catch(() => { if (!cancelled) setNearbyProviders([]); });
    } else {
      fetchApprovedServiceProviders({ limit: 10, country: countryFilter })
        .then((rows) => withProviderRatings(rows))
        .then((rows) => { if (!cancelled) setNearbyProviders(rows); })
        .catch(() => { if (!cancelled) setNearbyProviders([]); });
    }
    return () => { cancelled = true; };
  }, [homeGeo.status, homeGeo.lat, homeGeo.lng, countryFilter]);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  // Scroll anchors for the new quick-action row's "Trending"/"Near You"
  // chips -- both sections already exist further down; these chips jump to
  // the real thing rather than duplicating it as a separate filtered view.
  const trendingSectionRef = useRef<HTMLDivElement>(null);
  const nearbyProvidersRef = useRef<HTMLDivElement>(null);
  // Skip the very first signal value (mount) — only an actual tap-while-on-
  // Home should scroll; landing on Home fresh shouldn't jump anything.
  const scrollSignalMounted = useRef(false);
  useEffect(() => {
    if (!scrollSignalMounted.current) {
      scrollSignalMounted.current = true;
      return;
    }
    scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [scrollToTopSignal]);
  // Search & Filter state
  const [searchQuery, setSearchQuery] = useState('');
  const [inputValue, setInputValue] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeCategory, setActiveCategory] = useState('all');
  const [stateFilter, setStateFilter] = useState<string>('all');
  // Discovery country is controlled by App.tsx now (see countryFilter/
  // onCountryFilterChange props) -- one shared piece of state read and
  // written by both Home and Services, so the two can never disagree about
  // which country is being browsed. Always a specific ISO code; there is
  // no "All Countries" state to default to or fall back on. App.tsx owns
  // defaulting it to the account's country and never silently resetting a
  // country the user has deliberately picked -- this component only needs
  // to forward changes upward and keep its own subdivision filter in sync.
  const [showCountryPicker, setShowCountryPicker] = useState(false);
  const handleCountryFilterChange = useCallback((iso: string) => {
    onCountryFilterChange(iso);
    // A subdivision chosen for the previous country (e.g. "Lagos" while
    // browsing Nigeria) is meaningless once the browsing country changes —
    // clear it rather than silently applying a stale, invalid filter (or,
    // worse, one that happens to collide with a same-named place elsewhere).
    setStateFilter((prev) => {
      if (prev === 'all') return prev;
      const subs = subdivisionsForCountry(iso);
      return subs && subs.options.includes(prev) ? prev : 'all';
    });
  }, [onCountryFilterChange]);
  // The single source of truth for which subdivision list (if any) applies
  // to the country currently being browsed -- Nigeria states, Rwanda
  // provinces, Qatar municipalities, or null (no subdivision field shown)
  // for every other country. Never a hardcoded Nigeria-only list.
  const subdivisions = useMemo(() => subdivisionsForCountry(countryFilter), [countryFilter]);
  const [priceFilter, setPriceFilter] = useState<'all' | 'free' | 'paid'>('all');
  const [upcomingOnly, setUpcomingOnly] = useState(true);
  const [featuredIndex, setFeaturedIndex] = useState(0);
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  // Temp states used inside the sheet before Apply
  const [tempCategory, setTempCategory] = useState('all');
  const [tempState, setTempState] = useState('all');
  const [tempPrice, setTempPrice] = useState<'all' | 'free' | 'paid'>('all');

  const openFilterSheet = () => {
    setTempCategory(activeCategory);
    setTempState(stateFilter);
    setTempPrice(priceFilter);
    setFilterSheetOpen(true);
  };
  const applyFilters = () => {
    setActiveCategory(tempCategory);
    setStateFilter(tempState);
    setPriceFilter(tempPrice);
    setFilterSheetOpen(false);
  };
  const clearFilters = () => {
    setTempCategory('all');
    setTempState('all');
    setTempPrice('all');
  };
  // Country is intentionally excluded here -- it's always a specific
  // selection now (never 'all'), so it's the base browsing context (shown
  // permanently via the country pill), not a togglable "filter" that should
  // light up the Filters button's dot or add a clearable chip.
  const hasActiveFilters = stateFilter !== 'all' || priceFilter !== 'all'
    || (activeCategory !== 'all' && activeCategory !== 'today' && activeCategory !== 'week');

  // Pull-to-refresh
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const pullStartY = useRef<number | null>(null);
  const handlePullTouchStart = (e: React.TouchEvent) => {
    pullStartY.current = e.touches[0].clientY;
  };
  const handlePullTouchEnd = async (e: React.TouchEvent) => {
    if (pullStartY.current === null) return;
    const dy = e.changedTouches[0].clientY - pullStartY.current;
    pullStartY.current = null;
    if (dy > 400 && !pullRefreshing) {
      setPullRefreshing(true);
      try { await fetchEvents(); } finally { setPullRefreshing(false); }
    }
  };

  const ICON_CATEGORIES: { id: string; label: string; icon: React.ElementType; color: string }[] = [
    { id: 'today', label: 'Today', icon: Clock, color: '#A0A0A0' },
    { id: 'week', label: 'This Week', icon: CalendarDays, color: '#A8DADC' },
    { id: 'all', label: 'All', icon: LayoutGrid, color: ventsColors.accent },
    { id: 'Music', label: 'Music', icon: Music, color: '#FF6B6B' },
    { id: 'Technology', label: 'Tech', icon: Cpu, color: '#4ECDC4' },
    { id: 'Food & Drinks', label: 'Food', icon: UtensilsCrossed, color: '#FFE66D' },
    { id: 'Comedy Shows', label: 'Comedy', icon: Laugh, color: '#FF8C42' },
    { id: 'Arts & Culture', label: 'Arts', icon: Palette, color: '#C77DFF' },
    { id: 'Sports & Wellness', label: 'Sports', icon: Dumbbell, color: ventsColors.success },
    { id: 'Conferences', label: 'Conferences', icon: Presentation, color: '#4CC9F0' },
    { id: 'Family Events', label: 'Family', icon: Heart, color: '#FF6B9D' },
    { id: 'Nightlife', label: 'Nightlife', icon: Moon, color: '#9B5DE5' },
    { id: 'Fashion', label: 'Fashion', icon: Sparkles, color: '#F72585' },
    { id: 'Health & Wellness', label: 'Wellness', icon: Activity, color: '#43AA8B' },
    { id: 'Education', label: 'Education', icon: BookOpen, color: '#4361EE' },
    { id: 'Weddings', label: 'Weddings', icon: Diamond, color: '#FFD166' },
    { id: 'Gaming', label: 'Gaming', icon: Gamepad2, color: '#7209B7' },
    { id: 'Business & Finance', label: 'Finance', icon: TrendingUp, color: '#3A86FF' },
    { id: 'Religious & Spiritual', label: 'Religious', icon: Sun, color: '#FFBE0B' },
    { id: 'Charity & Fundraising', label: 'Charity', icon: Gift, color: '#FB5607' },
    { id: 'Film & Media', label: 'Film', icon: Film, color: '#8338EC' },
    { id: 'Politics', label: 'Politics', icon: Landmark, color: '#023E8A' },
    { id: 'Travel & Adventure', label: 'Travel', icon: Compass, color: '#0096C7' },
    { id: 'Kids & Family', label: 'Kids', icon: Star, color: '#FFCA3A' },
    { id: 'Art Exhibition', label: 'Exhibition', icon: Image, color: '#E9C46A' },
    { id: 'Open Mic', label: 'Open Mic', icon: Mic, color: '#F4A261' },
    { id: 'Workshop', label: 'Workshop', icon: Wrench, color: '#2EC4B6' },
  ];

  // Debounce search query
  useEffect(() => {
    const handler = setTimeout(() => {
      setSearchQuery(inputValue);
    }, 300);
    return () => clearTimeout(handler);
  }, [inputValue]);

  // Server-side fuzzy event search (typo-tolerant, synonym-aware, spans the
  // full dataset instead of just whatever page is already loaded locally —
  // see migrations/20260712200000_fuzzy-event-search.sql). null = no active
  // search (fall back to the locally loaded feed); [] = search ran, no hits.
  const [searchResults, setSearchResults] = useState<Event[] | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);

  const searchTrackTimer = useRef<number | null>(null);
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) { setSearchResults(null); setSearchLoading(false); return; }
    let cancelled = false;
    setSearchLoading(true);
    (async () => {
      try {
        const userDob = (currentUser as any)?.date_of_birth;
        const userAgeYears = userDob
          ? Math.floor((Date.now() - new Date(userDob).getTime()) / (365.25 * 24 * 60 * 60 * 1000))
          : 99;
        const { data, error } = await supabase.rpc('search_events_fuzzy', {
          p_query: q,
          p_limit: 40,
          p_exclude_18_plus: userAgeYears < 18,
        });
        if (cancelled) return;
        if (error || !data) { setSearchResults([]); return; }

        const rows = data as any[];
        const eventIds = rows.map((r) => r.id);
        let bookingsMap: Record<string, number> = {};
        if (eventIds.length > 0) {
          const { data: statsRes } = await supabase.rpc('get_event_ticket_stats', { p_event_ids: eventIds });
          (statsRes || []).forEach((t: any) => { bookingsMap[t.event_id] = t.sold_count || 0; });
        }
        // search_events_fuzzy has no knowledge of this specific viewer's
        // block list (it's a general-purpose RPC, not per-user), so blocked
        // organizers' events would otherwise reappear the moment a user
        // searches even though the base feed already excludes them.
        const mapped = rows
          .filter((r) => !blockedIdSet.has(r.organizer_id))
          .map((r) => {
            const evt = mapDbEventToFrontend(r);
            const bookings = bookingsMap[evt.id] || 0;
            return { ...evt, bookingsCount: bookings, attendees: bookings };
          });
        if (!cancelled) setSearchResults(mapped);
        // Debounced analytics: only log the search once the query settles
        // (~900ms after the last keystroke), with the final result count —
        // avoids one event per character typed.
        if (searchTrackTimer.current) window.clearTimeout(searchTrackTimer.current);
        searchTrackTimer.current = window.setTimeout(() => {
          analytics.searchPerformed(q.length, mapped.length);
        }, 900);
      } catch {
        if (!cancelled) setSearchResults([]);
      } finally {
        if (!cancelled) setSearchLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      if (searchTrackTimer.current) window.clearTimeout(searchTrackTimer.current);
    };
  }, [searchQuery, currentUser, blockedIdSet]);

  // People search state (for full-screen search overlay)
  const [searchPeople, setSearchPeople] = useState<any[]>([]);
  const [loadingPeople, setLoadingPeople] = useState(false);

  // Handoff B2: the pre-typing state shows "Recent" (past search terms) and
  // "Browse categories" -- not a suggested-people/popular-events preview.
  // Recent searches are real, locally-remembered past queries (no backend
  // search-suggestion API exists to power the mockup's keyword-autocomplete
  // list, so that part isn't fabricated here); per-account key so they don't
  // leak across accounts on a shared device.
  const recentSearchesKey = currentUser?.id ? `vents_recent_searches_${currentUser.id}` : 'vents_recent_searches_guest';
  const [recentSearches, setRecentSearches] = useState<string[]>([]);
  useEffect(() => {
    try {
      const saved = localStorage.getItem(recentSearchesKey);
      if (saved) setRecentSearches(JSON.parse(saved));
    } catch { /* ignore */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recentSearchesKey]);

  const saveRecentSearch = useCallback((term: string) => {
    const trimmed = term.trim();
    if (!trimmed) return;
    setRecentSearches((prev) => {
      const next = [trimmed, ...prev.filter((t) => t.toLowerCase() !== trimmed.toLowerCase())].slice(0, 6);
      try { localStorage.setItem(recentSearchesKey, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recentSearchesKey]);

  // Remembers a search once the user has paused typing (same 300ms debounce
  // as the query itself commits on) -- only while the overlay is actually
  // open, so unrelated searchQuery changes elsewhere never pollute Recent.
  useEffect(() => {
    if (!searchOpen || !searchQuery.trim()) return;
    saveRecentSearch(searchQuery);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQuery, searchOpen]);

  useEffect(() => {
    const q = inputValue.trim();
    if (!q) { setSearchPeople([]); return; }
    setLoadingPeople(true);
    const t = setTimeout(async () => {
      try {
        const like = escapePostgrestOrValue(`%${q.toLowerCase()}%`);
        const { data } = await supabase
          .from('public_profiles')
          .select('id, full_name, username, avatar_url, is_verified, role, vc_badge')
          .or(`username.ilike.${like},full_name.ilike.${like}`)
          .limit(8);
        setSearchPeople(data || []);
      } catch { /* ignore */ } finally { setLoadingPeople(false); }
    }, 300);
    return () => clearTimeout(t);
  }, [inputValue]);

  // Trigger fresh fetch on mount
  useEffect(() => {
    fetchEvents();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);


  // O(1) saved-status lookups instead of re-scanning savedEvents (O(n)) for
  // every card on every render pass — matters once the feed is long.
  const savedEventsSet = useMemo(() => new Set(savedEvents), [savedEvents]);

  // Category/state/price filters used to run over `dbEvents` alone — the
  // currently-loaded, paginated home feed (20 events at a time). Picking a
  // category with no matches in that first page read as "the filters are
  // broken" even when matching events existed further down the feed. When
  // any real filter is active (and no text search — that already queries
  // the whole dataset via search_events_fuzzy) this fetches a much larger,
  // server-filtered set instead of relying on whatever happens to be
  // preloaded. null = no active filter fetch (fall back to dbEvents).
  const [filterResults, setFilterResults] = useState<Event[] | null>(null);
  const [filterLoading, setFilterLoading] = useState(false);
  // Always true now: countryFilter is always a specific ISO code (never
  // 'all'), and dbEvents (App.tsx's paginated feed) has no server-side
  // country scoping at all -- so the country/category/state/price-scoped
  // query below must always run to actually filter by country, not just
  // when category/state/price happen to be non-default.
  const filtersActive = true;

  // Narrowed to the single primitive field this effect actually reads off
  // currentUser -- depending on the whole `currentUser` object below meant
  // any unrelated update to it (role sync, profile edits, etc. all replace
  // it with a new object reference even when date_of_birth is unchanged)
  // re-ran this fetch, re-showing the filter-grid skeleton for no reason
  // related to what the user was doing.
  const currentUserDob = (currentUser as any)?.date_of_birth;

  useEffect(() => {
    const q = searchQuery.trim();
    if (q || !filtersActive) { setFilterResults(null); setFilterLoading(false); return; }
    let cancelled = false;
    setFilterLoading(true);
    (async () => {
      try {
        const userAgeYears = currentUserDob
          ? Math.floor((Date.now() - new Date(currentUserDob).getTime()) / (365.25 * 24 * 60 * 60 * 1000))
          : 99;

        // See src/lib/eventLifecycle.ts: conservative server prefilter
        // (widest possible active window) + exact client-side filter below,
        // instead of a date-only `event_date >= today` check that let an
        // event which started AND ended earlier today stay visible/
        // purchasable until midnight and ignored end_date/archived_at.
        const nowIso = new Date().toISOString();
        const cutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        let query = supabase
          .from('events')
          .select('*, users!events_organizer_id_fkey(username, full_name, vc_badge)')
          .eq('hidden_by_admin', false)
          .is('deleted_at', null)
          .is('archived_at', null)
          .or(`end_date.gte.${nowIso},and(end_date.is.null,event_date.gte.${cutoffIso})`)
          .in('status', ['live', 'published']);

        if (activeCategory !== 'all' && activeCategory !== 'today' && activeCategory !== 'week') {
          query = query.eq('category', activeCategory);
        }
        if (priceFilter === 'free') query = query.eq('price', 0);
        if (priceFilter === 'paid') query = query.gt('price', 0);
        if (stateFilter !== 'all') query = query.ilike('location', `%, ${stateFilter},%`);
        // countryFilter is always a specific ISO code now -- no 'all' branch.
        query = query.eq('country', countryFilter);
        if (userAgeYears < 18) query = query.eq('is_18_plus', false);
        if (blockedIdSet.size > 0) query = query.not('organizer_id', 'in', `(${[...blockedIdSet].join(',')})`);

        const { data: rawData, error } = await query.limit(200);
        if (cancelled) return;
        if (error || !rawData) { setFilterResults([]); return; }
        const data = rawData.filter((e: any) => isEventDiscoverable(e));

        // Trending/Featured now source from this same country/state/
        // category/price-scoped set (see baseEvents below) rather than the
        // separately-fetched, country-blind dbEvents page -- so this fetch
        // needs the same trending score every event card elsewhere relies
        // on (App.tsx's own fetchEvents computes it identically).
        const eventIds = data.map((e: any) => e.id);
        let trendingScoreMap: Record<string, number> = {};
        if (eventIds.length > 0) {
          const { data: trendingRes } = await supabase.rpc('get_event_trending_scores', { p_event_ids: eventIds });
          (trendingRes || []).forEach((t: any) => { trendingScoreMap[t.event_id] = Number(t.trending_score) || 0; });
        }

        const mapped = data.map((e: any) => {
          const orgUser = e.users;
          return {
            ...mapDbEventToFrontend({
              ...e,
              organizer_name: orgUser?.username || orgUser?.full_name || null,
              organizer_vc_badge: orgUser?.vc_badge || null,
            }),
            trendingScore: trendingScoreMap[e.id] || 0,
          };
        });
        setFilterResults(mapped);
      } catch {
        if (!cancelled) setFilterResults([]);
      } finally {
        if (!cancelled) setFilterLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [searchQuery, activeCategory, priceFilter, stateFilter, countryFilter, currentUserDob, blockedIdSet, filtersActive]);

  // While a search query is active, filter/sort the server's fuzzy-matched
  // results instead of the locally loaded feed page — search_events_fuzzy
  // already spans every upcoming event, not just what's paginated in. Same
  // reasoning for a category/state/price filter with no search query — use
  // the dedicated server-filtered fetch above instead of just dbEvents.
  const searchActive = !!searchQuery.trim();
  const baseEvents = searchActive ? (searchResults ?? []) : filtersActive ? (filterResults ?? []) : dbEvents;

  // Filter events locally based on requirements. Memoized so an unrelated
  // re-render (e.g. toggling a save, which only changes savedEventsSet)
  // doesn't re-run this filter+sort pass over the whole events array.
  const filteredEvents = useMemo(() => baseEvents.filter((event) => {
    if (blockedIdSet.has((event as any).organizer_id)) return false;

    // Category filter (today/week are date-based). Featured events used to
    // bypass this entirely (`event.isFeatured ||`) — a featured Music event
    // would show up under every single category tab, which reads as the
    // filter being broken rather than as a promotion.
    const matchCategory =
      activeCategory === 'all' ||
      activeCategory === 'today' ||
      activeCategory === 'week' ||
      event.category.toLowerCase() === activeCategory.toLowerCase();

    const evtDt = event.event_date ? new Date(event.event_date) : (event.date ? new Date(event.date) : null);
    const _now = new Date();
    const _todayStart = new Date(_now.toISOString().split('T')[0]);
    const _todayEnd = new Date(_todayStart); _todayEnd.setDate(_todayEnd.getDate() + 1);
    const _weekEnd = new Date(_todayStart); _weekEnd.setDate(_weekEnd.getDate() + 7);
    const matchDateCategory =
      (activeCategory !== 'today' && activeCategory !== 'week') ||
      (activeCategory === 'today' && evtDt !== null && evtDt >= _todayStart && evtDt < _todayEnd) ||
      (activeCategory === 'week' && evtDt !== null && evtDt >= _now && evtDt <= _weekEnd);

    // State filter
    const matchState =
      stateFilter === 'all' ||
      event.state?.toLowerCase() === stateFilter.toLowerCase();

    // Country filter -- discovery-default metadata only, never a real
    // access restriction (see events.country's own doc comment).
    // countryFilter is always a specific ISO code now -- no 'all' branch.
    const matchCountry = (event.country || 'NG').toUpperCase() === countryFilter.toUpperCase();

    // Price filter (free vs paid). "Paid" means at least one ticket tier
    // costs money — event.price alone is only ever the LOWEST tier, so an
    // event with a free tier alongside a paid one would otherwise never
    // show up under "Paid" even though attending some tiers costs money.
    const maxTicketPrice = event.ticketTypes && event.ticketTypes.length > 0
      ? Math.max(...event.ticketTypes.map(t => Number(t.price) || 0))
      : event.price;
    const matchPrice =
      priceFilter === 'all' ||
      (priceFilter === 'free' && !event.price) ||
      (priceFilter === 'paid' && maxTicketPrice > 0);

    // Upcoming events only validation (event_date >= now)
    const dt = event.event_date ? new Date(event.event_date) : new Date(event.date + ' ' + event.time);
    const matchUpcoming = !upcomingOnly || dt >= new Date();

    return matchCategory && matchDateCategory && matchState && matchCountry && matchPrice && matchUpcoming;
  }).sort((a, b) => {
    // Nearest date to furthest across the board.
    const dtA = a.event_date ? new Date(a.event_date).getTime() : (a.date ? new Date(a.date).getTime() : Infinity);
    const dtB = b.event_date ? new Date(b.event_date).getTime() : (b.date ? new Date(b.date).getTime() : Infinity);
    return dtA - dtB;
  }), [baseEvents, activeCategory, stateFilter, countryFilter, priceFilter, upcomingOnly, blockedIdSet]);

  const byNearestDate = (a: any, b: any) => {
    const dtA = a.event_date ? new Date(a.event_date).getTime() : (a.date ? new Date(a.date).getTime() : Infinity);
    const dtB = b.event_date ? new Date(b.event_date).getTime() : (b.date ? new Date(b.date).getTime() : Infinity);
    return dtA - dtB;
  };

  // Trending/Featured source from `baseEvents` -- the SAME pool the main
  // grid uses (server-side country/state/category/price-scoped via
  // filterResults whenever any filter is active, falling back to the
  // country-blind dbEvents page only when browsing with every filter at
  // its neutral "all" value). Previously these two sourced from dbEvents/
  // upcomingDbEvents directly and only re-applied country/state as a
  // client-side pass -- correct as far as it went, but blind to any
  // matching event outside whatever page of the country-blind feed
  // happened to already be loaded. Sourcing from baseEvents instead means
  // Trending and Featured are always exactly as country/state-aware as the
  // grid immediately below them, with the same data.
  const todayStart = new Date(new Date().toISOString().split('T')[0]);
  const upcomingBaseEvents = useMemo(() => baseEvents.filter(e => {
    if (blockedIdSet.has((e as any).organizer_id)) return false;
    const d = e.event_date ? new Date(e.event_date) : (e.date ? new Date(e.date) : null);
    return d && d >= todayStart;
  }), [baseEvents, blockedIdSet]);

  // Trending events: two independent sources, neither one fabricating the
  // other's signal.
  //
  // 1. Organic: the real, server-computed trending score
  //    (get_event_trending_scores — recent booking velocity weighted well
  //    above lifetime sales/saves, migrations/20260801134748). A brand-new
  //    event scores 0 until it earns real engagement, and this ranking
  //    among organic events is never reordered by anything below.
  // 2. Admin-pinned: an admin's manual Trending placement (isTrending,
  //    sourced from events.admin_trending via admin_set_event_trending,
  //    0182_admin_manual_trending_control.sql) — included regardless of
  //    trendingScore, with no fabricated score of its own, so an admin can
  //    manually trend an eligible event without an organizer having to buy
  //    a promotion, and without inventing fake engagement numbers to get
  //    there organically.
  //
  // Admin-pinned events always appear (an explicit admin decision isn't
  // capped by slot count the way organic discovery is); any remaining
  // slots up to 5 total go to the organic ranking. Display order is
  // nearest-date-first, same as before.
  const trendingEvents = useMemo(() => {
    const adminPinned = upcomingBaseEvents.filter((e) => e.isTrending);
    const adminPinnedIds = new Set(adminPinned.map((e) => e.id));
    const organicSlots = Math.max(0, 5 - adminPinned.length);
    const organic = [...upcomingBaseEvents]
      .filter((e) => !adminPinnedIds.has(e.id) && (e.trendingScore || 0) > 0)
      .sort((a, b) => (b.trendingScore || 0) - (a.trendingScore || 0))
      .slice(0, organicSlots);
    return [...adminPinned, ...organic].sort(byNearestDate);
  }, [upcomingBaseEvents]);

  // Featured events: selection stays isFeatured + upcoming, display order
  // nearest-date-first.
  const featuredEvents = useMemo(() =>
    upcomingBaseEvents.filter(e => e.isFeatured).sort(byNearestDate),
    [upcomingBaseEvents]
  );

  const isDefaultState = !searchQuery.trim() && activeCategory === 'all' && priceFilter === 'all';

  // Coming Soon (0224): its own query (status 'coming_soon' never appears in
  // the on-sale feed above), same country/age/block scoping as that feed.
  const comingSoonIsMinor = currentUserDob
    ? (Date.now() - new Date(currentUserDob).getTime()) / (365.25 * 24 * 60 * 60 * 1000) < 18
    : false;
  const { events: comingSoonEvents } = useComingSoonEvents(
    { country: countryFilter, blockedOrganizerIds: blockedIdSet, isMinor: comingSoonIsMinor },
    mapDbEventToFrontend,
  );
  const saleAlerts = useSaleAlerts(currentUser?.id ?? null);

  return (
    <div
      className="flex flex-col h-full"
      style={{ background: ventsColors.bg, position: 'relative', overflow: 'hidden' }}
      onTouchStart={handlePullTouchStart}
      onTouchEnd={handlePullTouchEnd}
    >
      {/* Pull-to-refresh spinner */}
      {pullRefreshing && (
        <div style={{
          position: 'fixed', top: '50%', left: '50%',
          transform: 'translate(-50%, -50%)', zIndex: 200,
        }}>
          <div style={{
            width: '40px', height: '40px', borderRadius: '50%',
            border: '3px solid rgba(123,47,247,0.2)',
            borderTop: '3px solid #7B2FBE',
            animation: 'spin 0.8s linear infinite',
          }} />
        </div>
      )}
      {/* Full-screen Search overlay */}
      {searchOpen && (
        <div style={{ position: 'absolute', inset: 0, zIndex: 100, background: ventsColors.bg, display: 'flex', flexDirection: 'column' }}>
          {/* Search bar */}
          <div style={{ padding: 'calc(14px + env(safe-area-inset-top)) 16px 10px', flexShrink: 0, display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', gap: '10px', background: ventsColors.surface, borderRadius: '14px', border: '1px solid rgba(255,255,255,0.07)', padding: '0 14px', height: '46px' }}>
              <Search size={17} color={ventsColors.ink2} />
              <input
                autoFocus
                type="text"
                value={inputValue}
                onChange={e => setInputValue(e.target.value)}
                placeholder="Search people and events..."
                style={{ flex: 1, background: 'none', border: 'none', outline: 'none', color: ventsColors.ink1, fontSize: '14px', fontFamily: 'Manrope, sans-serif' }}
              />
              {inputValue && (
                <button onClick={() => { setInputValue(''); setSearchQuery(''); }} style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, display: 'flex' }}>
                  <X size={15} color={ventsColors.ink2} />
                </button>
              )}
            </div>
            <button
              onClick={() => { setSearchOpen(false); setInputValue(''); setSearchQuery(''); }}
              style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '4px', color: ventsColors.accentSoft, fontSize: '14px', fontWeight: 600, whiteSpace: 'nowrap' }}
            >
              Cancel
            </button>
          </div>

          {/* Results */}
          <div style={{ flex: 1, overflowY: 'auto', scrollbarWidth: 'none', padding: '0 16px 32px' }}>
            {!inputValue.trim() ? (
              <>
                {/* Handoff B2: Recent (real past search terms, per-account,
                    localStorage-backed) then Browse categories -- not a
                    suggested-people/popular-events preview. There's no
                    backend keyword-suggestion API to power the mockup's
                    "afrobeats"/"afro house night" autocomplete list, so that
                    part isn't fabricated; Recent is genuinely what the user
                    searched before. */}
                {recentSearches.length > 0 && (
                  <>
                    <p style={{ color: 'rgba(237,234,245,0.55)', fontFamily: ventsTypography.fontMono, fontSize: '11px', fontWeight: 700, letterSpacing: '0.18em', textTransform: 'uppercase', marginBottom: '12px' }}>Recent</p>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '22px' }}>
                      {recentSearches.map((term) => (
                        <button
                          key={term}
                          onClick={() => setInputValue(term)}
                          style={{ height: '36px', padding: '0 14px', borderRadius: '999px', background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.12)', color: ventsColors.ink1, fontSize: '14px', fontWeight: 600, cursor: 'pointer' }}
                        >
                          {term}
                        </button>
                      ))}
                    </div>
                  </>
                )}

                <p style={{ color: 'rgba(237,234,245,0.55)', fontFamily: ventsTypography.fontMono, fontSize: '11px', fontWeight: 700, letterSpacing: '0.18em', textTransform: 'uppercase', marginBottom: '12px' }}>Browse categories</p>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                  {CATEGORY_LIST.slice(0, 6).map((cat) => (
                    <button
                      key={cat.id}
                      onClick={() => { setActiveCategory(cat.id); setSearchOpen(false); setInputValue(''); }}
                      style={{ height: '62px', borderRadius: '14px', background: ventsColors.surface, border: '1px solid rgba(255,255,255,0.09)', display: 'flex', alignItems: 'center', padding: '0 16px', fontSize: '15px', fontWeight: 700, color: ventsColors.ink1, cursor: 'pointer', textAlign: 'left' }}
                    >
                      {cat.label}
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <>
                {/* People results */}
                <p style={{ color: ventsColors.ink2, fontSize: '11px', fontWeight: 700, letterSpacing: '0.07em', marginBottom: '10px' }}>PEOPLE</p>
                {loadingPeople ? (
                  <p style={{ color: ventsColors.ink2, fontSize: '13px', marginBottom: '16px' }}>Searching…</p>
                ) : searchPeople.length === 0 ? (
                  <p style={{ color: ventsColors.ink2, fontSize: '13px', marginBottom: '16px' }}>No people found</p>
                ) : (
                  <>
                    {searchPeople.map((u: any) => (
                      <div
                        key={u.id}
                        onClick={() => { setSearchOpen(false); setInputValue(''); onUserPress?.({ id: u.id, name: u.full_name || u.username || 'Vents User', username: u.username || '', avatar_url: u.avatar_url }); }}
                        style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '10px 0', borderBottom: '1px solid rgba(255,255,255,0.04)', cursor: 'pointer' }}
                      >
                        <div style={{ width: '40px', height: '40px', borderRadius: '50%', background: ventsColors.accentStrong, overflow: 'hidden', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative' }}>
                          <span style={{ color: ventsColors.white, fontSize: '14px', fontWeight: 700 }}>{(u.full_name || u.username || 'U')[0]?.toUpperCase()}</span>
                          {u.avatar_url && (
                            <img src={u.avatar_url} alt="" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                          )}
                        </div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                            <span style={{ color: ventsColors.ink1, fontSize: '14px', fontWeight: 600 }}>{u.full_name || u.username}</span>
                            <BadgeChip tier={u.vc_badge} />
                          </div>
                          <span style={{ color: ventsColors.ink2, fontSize: '12px' }}>@{u.username}</span>
                        </div>
                      </div>
                    ))}
                  </>
                )}

                {/* Event results -- handoff B4: result-count header + active
                    filter chip (real, from the same activeCategory/priceFilter
                    state the main feed uses -- not a fabricated filter count),
                    and a per-event availability badge computed from real
                    ticketTypes[].available stock, not a placeholder. */}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', margin: '14px 0 10px' }}>
                  <p style={{ color: ventsColors.ink2, fontSize: '11px', fontWeight: 700, letterSpacing: '0.07em', margin: 0 }}>
                    {searchLoading ? 'EVENTS' : `${filteredEvents.length} RESULT${filteredEvents.length !== 1 ? 'S' : ''}`}
                  </p>
                  {activeCategory !== 'all' && activeCategory !== 'today' && activeCategory !== 'week' && (
                    <FilterChip label={activeCategory} onClear={() => setActiveCategory('all')} />
                  )}
                </div>
                {searchLoading ? (
                  <>
                    {Array.from({ length: 4 }).map((_, i) => <SkeletonCard key={i} variant="row" />)}
                  </>
                ) : filteredEvents.length === 0 ? (
                  <p style={{ color: ventsColors.ink2, fontSize: '13px' }}>No events found</p>
                ) : (
                  filteredEvents.slice(0, 8).map(ev => {
                    const totalAvailable = ev.ticketTypes?.reduce((sum, t) => sum + (t.available || 0), 0) ?? 0;
                    const availability =
                      totalAvailable <= 0 ? { label: 'SOLD OUT', color: '#F87171', bg: 'rgba(248,113,113,0.12)' }
                      : totalAvailable < 20 ? { label: 'FEW LEFT', color: '#FBBF24', bg: 'rgba(251,191,36,0.12)' }
                      : { label: 'AVAILABLE', color: '#4ADE80', bg: 'rgba(74,222,128,0.12)' };
                    return (
                      <div
                        key={ev.id}
                        onClick={() => { setSearchOpen(false); onEventPress(ev); }}
                        style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '10px 0', borderBottom: '1px solid rgba(255,255,255,0.04)', cursor: 'pointer' }}
                      >
                        <div style={{ width: '44px', height: '44px', borderRadius: '10px', overflow: 'hidden', flexShrink: 0, background: ventsColors.surface }}>
                          <img src={ev.image} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                        </div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <span style={{ color: ventsColors.ink1, fontSize: '13px', fontWeight: 600, display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{ev.title}</span>
                          <span style={{ color: ventsColors.ink2, fontSize: '11px' }}>{ev.date} · {ev.venue}</span>
                        </div>
                        <span style={{ flexShrink: 0, fontSize: '9px', fontWeight: 700, letterSpacing: '0.06em', color: availability.color, background: availability.bg, border: `1px solid ${availability.color}33`, borderRadius: '999px', padding: '4px 8px' }}>
                          {availability.label}
                        </span>
                      </div>
                    );
                  })
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* Hero header -- solid band (same flat background as WelcomeScreen,
          so Home reads as a continuation of the landing screen, not a
          different app) carrying brand, location, account
          actions, and a clear Events/Services quick-switch -- the two
          verticals surfaced as equals right under the logo, not one hidden
          behind a small icon button. */}
      <div style={{ position: 'relative', flexShrink: 0, overflow: 'hidden', background: '#020005' }}>
        {/* Row 1: logo | compact search pill | notifications (+ create).
            One location control total lives in Row 2 below -- the old
            duplicate country pill that sat under the logo, and the second
            one in the discovery row further down, are both gone. */}
        <div
          style={{
            position: 'relative', display: 'flex', alignItems: 'center', gap: '10px',
            padding: 'calc(14px + env(safe-area-inset-top)) 16px 0',
          }}
        >
          <VentsLogo size={26} />
          {/* Compact "Search" pill per the export (was a full-width input
              showing its own placeholder text -- this still opens the same
              real search overlay via setSearchOpen). A second tap target
              for the sparkle (VENTS AI) sits inside the same visual pill,
              per the approved prototype's "one AI control lives inside the
              search bar" spec -- a <div> wrapper with two inner buttons
              rather than a nested <button>, which HTML disallows. */}
          <div
            // Modest refinement only: a faint purple-tinted border and a
            // soft outer glow (matching the accent used throughout the
            // rest of the app) so this pill reads as a live, tappable
            // control rather than a flat grey bar -- same blur/pill shape,
            // same copy, same tap target and accessibility as before.
            style={{
              flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: '2px',
              background: 'rgba(255,255,255,0.07)', backdropFilter: 'blur(20px) saturate(180%)', WebkitBackdropFilter: 'blur(20px) saturate(180%)',
              border: '1px solid rgba(139,92,246,0.22)', boxShadow: '0 0 0 1px rgba(139,92,246,0.06), 0 2px 10px rgba(139,92,246,0.10)',
              borderRadius: '999px', padding: '3px 3px 3px 14px',
            }}
          >
            <button
              onClick={() => setSearchOpen(true)}
              style={{
                flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px',
                background: 'none', border: 'none', padding: '6px 0', cursor: 'pointer',
              }}
            >
              <Search size={14} color={ventsColors.ink2} style={{ flexShrink: 0 }} />
              <span style={{ color: ventsColors.ink2, fontSize: '13px', fontWeight: 500 }}>Search people and events</span>
            </button>
            {onOpenVentsAi && (
              <button
                onClick={(e) => { e.stopPropagation(); onOpenVentsAi(); }}
                aria-label="Ask VENTS AI"
                style={{
                  flexShrink: 0, width: '30px', height: '30px', borderRadius: '50%',
                  background: '#8E5CF7',
                  border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
                }}
              >
                <Sparkles size={13} color={ventsColors.white} />
              </button>
            )}
          </div>
          {/* Services header icon removed -- it duplicated BottomNav's own
              "services" tab (BottomNav.tsx, confirmed present and tested,
              see BottomNav.test.tsx's activeTab="services" case), which is
              already reachable from every screen that shows the bottom
              nav. onServicesPress itself is NOT removed: the "Providers
              Near You" section further down this screen still uses it
              (its "See all" link and provider-card press), and
              App.tsx:3089 still wires it to handleTabChange('services') --
              so Services navigation stays intact, this was only the
              redundant second entry point at the very top of Home. */}
          <button
            onClick={onNotificationsPress}
            style={{ width: '36px', height: '36px', borderRadius: '50%', background: 'rgba(255,255,255,0.08)', backdropFilter: 'blur(20px) saturate(180%)', WebkitBackdropFilter: 'blur(20px) saturate(180%)', border: '1px solid rgba(255,255,255,0.13)', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative', flexShrink: 0 }}
          >
            <Bell size={16} color={ventsColors.ink2} />
            {!!unreadNotificationsCount && unreadNotificationsCount > 0 && (
              <span
                style={{
                  position: 'absolute', top: '-4px', right: '-4px',
                  minWidth: '16px', height: '16px', padding: '0 4px',
                  borderRadius: '9px', background: ventsColors.errorStrong, border: `2px solid ${ventsColors.bg}`,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: '9px', fontWeight: 800, color: ventsColors.white, lineHeight: 1,
                }}
              >
                {unreadNotificationsCount > 99 ? '99+' : unreadNotificationsCount}
              </span>
            )}
          </button>
          {(!!currentUser?.isOrganizer || currentUser?.role === 'admin' || currentUser?.role === 'sub-admin' || currentUser?.id === ROOT_UID) && (
            <button
              onClick={onCreatePress}
              style={{ width: '36px', height: '36px', borderRadius: '50%', background: ventsColors.accent, border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 3px 10px rgba(0,0,0,0.3)', flexShrink: 0 }}
            >
              <Plus size={17} color={ventsColors.white} strokeWidth={2.5} />
            </button>
          )}
        </div>


        {/* ONE single horizontally scrollable control row -- Nigeria,
            Trending/Near You/This Weekend/Free Events, and Filters are all
            direct children of the same overflowX:auto container, so the
            whole row scrolls together as one strip (no pinned/fixed ends,
            no second row, no separate section). */}
        <div style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 16px 0', overflowX: 'auto', scrollbarWidth: 'none' }}>
          <button
            onClick={() => setShowCountryPicker(true)}
            style={{
              display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0,
              background: 'rgba(255,255,255,0.08)', backdropFilter: 'blur(20px) saturate(180%)', WebkitBackdropFilter: 'blur(20px) saturate(180%)',
              border: '1px solid rgba(255,255,255,0.14)',
              borderRadius: '999px', padding: '7px 12px', cursor: 'pointer',
            }}
          >
            <MapPin size={12} color={ventsColors.accent} style={{ flexShrink: 0 }} />
            <span style={{ fontSize: '12px', fontWeight: 700, color: ventsColors.ink1, whiteSpace: 'nowrap' }}>
              {COUNTRY_CODES_HOME.find((c) => c.iso === countryFilter)?.name || 'your area'}
            </span>
            <ChevronDown size={11} color={ventsColors.ink2} />
          </button>

          {[
            { label: 'Trending', icon: TrendingUp, onClick: () => trendingSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }) },
            { label: 'Near You', icon: MapPin, onClick: () => nearbyProvidersRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }) },
            { label: 'This Weekend', icon: CalendarDays, onClick: () => setActiveCategory(activeCategory === 'week' ? 'all' : 'week') },
            { label: 'Free Events', icon: Gift, onClick: () => setPriceFilter(priceFilter === 'free' ? 'all' : 'free') },
          ].map(({ label, icon: Icon, onClick }) => {
            const active = (label === 'This Weekend' && activeCategory === 'week') || (label === 'Free Events' && priceFilter === 'free');
            // A11Y-013: the two filter chips are toggles; the other two jump
            // to a section and have no on/off state to announce.
            const isToggle = label === 'This Weekend' || label === 'Free Events';
            return (
              <button
                key={label}
                aria-pressed={isToggle ? active : undefined}
                onClick={onClick}
                style={{
                  display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0,
                  background: active ? 'rgba(168,85,247,0.16)' : 'rgba(255,255,255,0.07)',
                  backdropFilter: 'blur(20px) saturate(160%)', WebkitBackdropFilter: 'blur(20px) saturate(160%)',
                  border: active ? '1px solid rgba(196,181,253,0.3)' : '1px solid rgba(255,255,255,0.13)',
                  borderRadius: '999px', padding: '7px 13px', cursor: 'pointer',
                }}
              >
                <Icon size={12} color={active ? ventsColors.accentSoft : ventsColors.ink2} />
                <span style={{ color: active ? ventsColors.ink1 : ventsColors.ink1, fontSize: '12px', fontWeight: 600, whiteSpace: 'nowrap' }}>{label}</span>
              </button>
            );
          })}

          <button
            onClick={openFilterSheet}
            aria-haspopup="dialog"
            aria-label={hasActiveFilters ? 'Filters, some applied' : 'Filters'}
            style={{
              display: 'flex', alignItems: 'center', gap: '5px', flexShrink: 0,
              background: hasActiveFilters ? 'rgba(168,85,247,0.16)' : 'rgba(255,255,255,0.08)',
              backdropFilter: 'blur(20px) saturate(180%)', WebkitBackdropFilter: 'blur(20px) saturate(180%)',
              border: hasActiveFilters ? '1px solid rgba(196,181,253,0.3)' : '1px solid rgba(255,255,255,0.14)',
              borderRadius: '999px', padding: '7px 13px', cursor: 'pointer', position: 'relative',
            }}
          >
            <SlidersHorizontal size={12} color={hasActiveFilters ? ventsColors.accentSoft : ventsColors.ink2} />
            <span style={{ fontSize: '12px', fontWeight: 700, color: hasActiveFilters ? ventsColors.ink1 : ventsColors.ink1, whiteSpace: 'nowrap' }}>Filters</span>
            {hasActiveFilters && (
              <span style={{ position: 'absolute', top: '-2px', right: '-2px', width: '8px', height: '8px', borderRadius: '50%', background: ventsColors.accentSoft, border: `2px solid ${ventsColors.bg}` }} />
            )}
          </button>
        </div>

      </div>

      {/* Scrollable content -- Events/Services quick-switch now lives here,
          as the first thing in the normal scroll flow, so it moves with the
          rest of Home instead of staying pinned in the fixed hero above. */}
      <div ref={scrollContainerRef} className="flex-1 overflow-y-auto" style={{ scrollbarWidth: 'none', paddingBottom: BOTTOM_NAV_CLEARANCE }}>

        {/* Combined active-filter summary -- one place to see (and clear)
            category/state/price filters narrowing the feed. Country is
            deliberately not shown here: it's always a specific selection
            (shown permanently via the country pill above, changed only
            through that picker), not a togglable filter with its own clear
            control -- and there's exactly one "clear everything" action in
            this screen now, in the Filters sheet below, rather than a
            second one duplicated here. */}
        {/* priceFilter deliberately has no chip here when it was set via the
            Free Events quick chip above -- that chip already shows its own
            active state (tap it again to clear), so a second "Free ×" chip
            immediately below it read as redundant filter UI reappearing
            rather than the feed just... showing free events. A price
            filter set via the Filters sheet itself still needs no separate
            chip either, for the same reason -- the sheet's own Apply/Clear
            already covers it, and the section heading above now names
            "Free Events" directly. */}
        {(activeCategory !== 'all' && activeCategory !== 'today' && activeCategory !== 'week') || stateFilter !== 'all' ? (
          <div className="px-4 mb-3" style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            {activeCategory !== 'all' && activeCategory !== 'today' && activeCategory !== 'week' && (
              <FilterChip label={activeCategory} onClear={() => setActiveCategory('all')} />
            )}
            {stateFilter !== 'all' && (
              <FilterChip label={stateFilter} onClear={() => setStateFilter('all')} />
            )}
          </div>
        ) : null}

        {/* Results / Feed sections */}
        {/* Stale-while-revalidate: only show skeletons on the very first load
            (no cached events yet). Background revalidations keep showing the
            already-fetched list instead of blanking it out. */}
        {loading && dbEvents.length === 0 ? (
          <>
            {isDefaultState && (
              <>
                <div className="mb-6">
                  <div className="px-4 mb-3">
                    <div style={{ width: '120px', height: '18px', background: ventsColors.elevated, borderRadius: '4px' }} />
                  </div>
                  <div className="flex gap-3 px-4 overflow-x-auto" style={{ scrollbarWidth: 'none' }}>
                    {Array.from({ length: 3 }).map((_, i) => (
                      <HorizontalCardSkeleton key={i} />
                    ))}
                  </div>
                </div>

                <div className="mb-6">
                  <div className="px-4 mb-3">
                    <div style={{ width: '140px', height: '18px', background: ventsColors.elevated, borderRadius: '4px' }} />
                  </div>
                  <div className="flex gap-3 px-4 overflow-x-auto" style={{ scrollbarWidth: 'none' }}>
                    {Array.from({ length: 3 }).map((_, i) => (
                      <HorizontalCardSkeleton key={i} />
                    ))}
                  </div>
                </div>
              </>
            )}

            <div className="px-4">
              <div className="mb-3">
                <div style={{ width: '100px', height: '16px', background: ventsColors.elevated, borderRadius: '4px' }} />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {Array.from({ length: 4 }).map((_, i) => (
                  <CardSkeleton key={i} />
                ))}
              </div>
            </div>
          </>
        ) : (
          <>
            {isDefaultState && (
              <>
                {/* Featured Events Carousel */}
                {featuredEvents.length > 0 && (
                  <FeaturedCarousel
                    events={featuredEvents}
                    currentIndex={featuredIndex}
                    onIndexChange={setFeaturedIndex}
                    onEventPress={onEventPress}
                    isSaved={savedEvents}
                    onToggleSave={onToggleSave}
                  />
                )}

                {/* Coming Soon Events (0224) -- same visual system as Featured */}
                {comingSoonEvents.length > 0 && (
                  <ComingSoonCarousel
                    events={comingSoonEvents}
                    onEventPress={onEventPress}
                    isSaved={savedEvents}
                    onToggleSave={onToggleSave}
                    isNotifying={saleAlerts.isSubscribed}
                    isNotifyPending={saleAlerts.isPending}
                    onToggleNotify={saleAlerts.toggle}
                  />
                )}

                {/* Trending Events */}
                {trendingEvents.length > 0 && (
                  <div className="mb-6" ref={trendingSectionRef}>
                    <div className="flex items-center justify-between px-4 mb-3">
                      <h3 style={{ color: ventsColors.ink1, fontSize: '15px', fontWeight: 800, fontFamily: 'Manrope, sans-serif', textTransform: 'uppercase', letterSpacing: '1px' }}>
                        Trending Events
                      </h3>
                    </div>
                    <div className="flex gap-3 overflow-x-auto" style={{ scrollbarWidth: 'none', paddingBottom: '4px', paddingLeft: '16px', paddingRight: '0' }}>
                      {trendingEvents.map((event) => (
                        <HorizontalEventCard
                          key={`trending-${event.id}`}
                          event={event}
                          onPress={onEventPress}
                          isSaved={savedEventsSet.has(event.id)}
                          onToggleSave={onToggleSave}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {/* Providers Near You -- Services surfaced directly on
                    Home (redesign requirement: Events + Services clearly
                    integrated, not siloed behind a header icon). Reuses
                    the exact same compact card component Services' own
                    home screen uses, so a provider looks identical
                    wherever it's shown. */}
                {nearbyProviders && nearbyProviders.length > 0 && (
                  <div className="mb-6" ref={nearbyProvidersRef}>
                    <div className="flex items-center justify-between px-4 mb-3">
                      <h3 style={{ color: ventsColors.ink1, fontSize: '15px', fontWeight: 800, fontFamily: 'Manrope, sans-serif', textTransform: 'uppercase', letterSpacing: '1px' }}>
                        {homeGeo.status === 'granted' ? 'Providers Near You' : 'Book a Service'}
                      </h3>
                      {onServicesPress && (
                        <button onClick={onServicesPress} style={{ background: 'none', border: 'none', color: ventsColors.accent, fontSize: '12px', fontWeight: 700, cursor: 'pointer' }}>
                          See all
                        </button>
                      )}
                    </div>
                    <div className="flex gap-3 overflow-x-auto" style={{ scrollbarWidth: 'none', paddingBottom: '4px', paddingLeft: '16px', paddingRight: '0' }}>
                      {nearbyProviders.map((provider) => (
                        <ServiceProviderCompactCard
                          key={provider.id}
                          provider={provider}
                          onPress={onProviderPress || (() => onServicesPress?.())}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {/* Recently Created Events section removed */}
              </>
            )}

            {/* Main grid of events -- tablet (TB1): two-column card grid at
                >=768px with 32px margins, per the design's §07/§28 tablet
                composition. Desktop (>=1100px) goes to three columns and
                caps its own content width -- without this, HomeScreen has
                no inner max-width of its own (unlike screens with a bespoke
                desktop layout), so the global #root widening added for
                Creator Studio/ManageEvents/SalesAnalytics would otherwise
                stretch a single FeedCard edge-to-edge into one oversized
                card instead of a real desktop grid. */}
            <style>{`
              @media (min-width: 768px) and (max-width: 1099px) {
                .vents-home-main-section { padding-left: 32px; padding-right: 32px; }
                .vents-home-feed-grid {
                  display: grid !important;
                  grid-template-columns: repeat(2, 1fr);
                  gap: 16px;
                }
              }
              @media (min-width: 1100px) {
                .vents-home-main-section { max-width: 1100px; margin: 0 auto; padding-left: 32px; padding-right: 32px; box-sizing: border-box; }
                .vents-home-feed-grid {
                  display: grid !important;
                  grid-template-columns: repeat(3, 1fr);
                  gap: 16px;
                }
              }
            `}</style>
            <div className="px-4 vents-home-main-section">
              <div className="flex items-center justify-between mb-3">
                <h3 style={{ color: ventsColors.ink1, fontSize: '15px', fontWeight: 800, fontFamily: 'Manrope, sans-serif', textTransform: 'uppercase', letterSpacing: '1px' }}>
                  {isDefaultState
                    ? 'Explore Events'
                    // Name the section after what's actually applied when
                    // that's the ONLY thing narrowing it (the Free Events/
                    // This Weekend quick chips), rather than the generic
                    // "Search Results" label -- so tapping Free Events
                    // visibly shows "Free Events" with the matching feed
                    // below it, not an ambiguous relabeled search view.
                    : (!searchQuery.trim() && stateFilter === 'all' && activeCategory === 'all' && priceFilter === 'free')
                    ? 'Free Events'
                    : (!searchQuery.trim() && stateFilter === 'all' && activeCategory === 'week' && priceFilter === 'all')
                    ? 'This Weekend'
                    : 'Search Results'}
                </h3>
                <span style={{ color: ventsColors.ink2, fontSize: '11px' }}>
                  {searchActive && searchLoading ? 'Searching…' : filtersActive && filterLoading ? 'Loading…' : `${filteredEvents.length} event${filteredEvents.length !== 1 ? 's' : ''}`}
                </span>
              </div>

              {/* Stale-while-revalidate here too: only show the skeleton for
                  this section's very first fetch (searchResults/filterResults
                  still null). A background refetch (e.g. countryFilter's
                  effect re-running) keeps the already-fetched cards on
                  screen instead of blanking them -- same principle as the
                  dbEvents skeleton above. Since countryFilter now defaults
                  to the account's country instead of 'all', filtersActive
                  is true for essentially every normal user by default, so
                  this is no longer a rare edge case -- it's the default
                  browsing path. */}
              {(searchActive && searchLoading && searchResults === null) || (filtersActive && filterLoading && filterResults === null) ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                  {Array.from({ length: 4 }).map((_, i) => <SkeletonCard key={i} variant="feed" />)}
                </div>
              ) : filteredEvents.length === 0 ? (
                <div className="flex flex-col items-center py-12 px-4 text-center">
                  {searchActive ? (
                    <>
                      <Search size={48} color="#2A2D3E" strokeWidth={1.5} />
                      <p style={{ color: ventsColors.ink2, fontSize: '16px', fontWeight: 600, marginTop: '12px' }}>
                        No matches
                      </p>
                      <p style={{ color: ventsColors.ink3, fontSize: '13px', marginTop: '4px' }}>
                        Try a different search or browse all events.
                      </p>
                    </>
                  ) : (
                    // Country is always a specific selection now, so a zero
                    // result set is always at least partly "this country/
                    // filter combination has nothing" rather than "genuinely
                    // nothing exists in the app" -- one message covers both,
                    // same reasoning that originally justified splitting this
                    // copy out, just no longer gated on hasActiveFilters
                    // (which now deliberately excludes country).
                    <>
                      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#2A2D3E" strokeWidth="1.5" style={{ marginBottom: '12px' }}><path d="M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"/></svg>
                      <p style={{ color: ventsColors.ink2, fontSize: '16px', fontWeight: 600, marginTop: '4px' }}>
                        No events match your filters
                      </p>
                      <p style={{ color: ventsColors.ink3, fontSize: '13px', marginTop: '6px', lineHeight: 1.6, maxWidth: '260px' }}>
                        Try a different country, category, or price.
                      </p>
                      {hasActiveFilters && (
                        <button
                          onClick={() => { setActiveCategory('all'); setStateFilter('all'); setPriceFilter('all'); }}
                          style={{ marginTop: '14px', background: 'rgba(168,85,247,0.12)', border: '1px solid rgba(168,85,247,0.3)', borderRadius: '10px', padding: '9px 18px', color: ventsColors.accent, fontSize: '13px', fontWeight: 700, cursor: 'pointer' }}
                        >
                          Clear filters
                        </button>
                      )}
                    </>
                  )}
                </div>
              ) : (
                <div className="vents-home-feed-grid" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                  {filteredEvents.map((event) => (
                    <div key={event.id} style={{ width: '100%' }}>
                      <FeedCard
                        event={event}
                        onPress={onEventPress}
                        isSaved={savedEventsSet.has(event.id)}
                        onToggleSave={onToggleSave}
                      />
                    </div>
                  ))}
                </div>
              )}

              {hasMore && onLoadMore && (
                <div style={{ display: 'flex', justifyContent: 'center', marginTop: '16px', marginBottom: '8px' }}>
                  <button
                    onClick={onLoadMore}
                    style={{
                      background: 'rgba(167,139,250,0.1)',
                      border: '1px solid rgba(167,139,250,0.2)',
                      borderRadius: '12px',
                      padding: '10px 20px',
                      color: ventsColors.accentSoft,
                      fontSize: '13px',
                      fontWeight: 600,
                      cursor: 'pointer',
                      transition: 'all 0.2s',
                      fontFamily: 'Manrope, sans-serif',
                    }}
                  >
                    Load More Events
                  </button>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Filter bottom sheet */}
      {filterSheetOpen && (
        <>
          {/* Backdrop */}
          <div
            onClick={() => setFilterSheetOpen(false)}
            style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 200 }}
          />
          {/* Sheet */}
          <div style={{
            position: 'absolute', bottom: 0, left: 0, right: 0, zIndex: 201,
            background: ventsColors.surface, borderRadius: '24px 24px 0 0',
            border: '1px solid rgba(255,255,255,0.08)',
            paddingBottom: 'calc(20px + env(safe-area-inset-bottom))',
            maxHeight: '85vh', display: 'flex', flexDirection: 'column',
          }}>
            {/* Handle */}
            <div style={{ display: 'flex', justifyContent: 'center', padding: '12px 0 4px' }}>
              <div style={{ width: '36px', height: '4px', borderRadius: '2px', background: 'rgba(255,255,255,0.15)' }} />
            </div>
            {/* Title -- handoff B3: title + a plain "Reset" text link (no
                X-close icon; the sheet dismisses via backdrop tap or the
                footer buttons, same as the design). */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 20px 16px' }}>
              <span style={{ color: ventsColors.white, fontSize: '22px', fontWeight: 800, letterSpacing: '-0.02em' }}>Filters</span>
              <button onClick={clearFilters} style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '4px', fontSize: '15px', fontWeight: 700, color: ventsColors.accentSoft }}>
                Reset
              </button>
            </div>

            {/* Scrollable content */}
            <div style={{ overflowY: 'auto', flex: 1, scrollbarWidth: 'none', padding: '0 20px' }}>
              {/* CATEGORY -- moved here from a permanently-visible icon row
                  on the main screen (the redesign's whole point: a clean,
                  uncrowded Home) into this existing Filters sheet. Same
                  ids/logic as before (tempCategory -> applyFilters ->
                  setActiveCategory), just presented as compact wrapped
                  chips instead of a horizontal icon rail. */}
              <p style={{ fontFamily: ventsTypography.fontMono, fontSize: '11px', letterSpacing: '0.18em', textTransform: 'uppercase', color: 'rgba(237,234,245,0.55)', marginBottom: '12px' }}>Category</p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '24px' }}>
                {ICON_CATEGORIES.map((cat) => {
                  const active = tempCategory === cat.id;
                  return (
                    <button
                      key={cat.id}
                      aria-pressed={active}
                      onClick={() => setTempCategory(active && cat.id !== 'all' ? 'all' : cat.id)}
                      style={{
                        height: '38px', padding: '0 16px', borderRadius: '9999px', fontSize: '14px',
                        fontWeight: active ? 700 : 600, cursor: 'pointer',
                        border: active ? 'none' : '1px solid rgba(255,255,255,0.14)',
                        background: active ? ventsColors.ink1 : 'rgba(255,255,255,0.07)',
                        color: active ? ventsColors.bg : ventsColors.ink1,
                      }}
                    >
                      {cat.label}
                    </button>
                  );
                })}
              </div>

              {/* SUBDIVISION -- Nigeria states, Rwanda provinces, Qatar
                  municipalities, driven entirely by countrySubdivisions.ts
                  for whichever country is currently being browsed. No
                  subdivision list exists for most countries yet, so the
                  whole field is simply omitted rather than showing a
                  mismatched (or empty) list -- never a Nigeria-only
                  fallback for a non-Nigeria country. */}
              {subdivisions && (
                <>
                  <p style={{ fontFamily: ventsTypography.fontMono, fontSize: '11px', letterSpacing: '0.18em', textTransform: 'uppercase', color: 'rgba(237,234,245,0.55)', marginBottom: '12px' }}>{subdivisions.label}</p>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '24px' }}>
                    {[`All ${subdivisions.label}s`, ...subdivisions.options].map((st) => {
                      const stId = st === `All ${subdivisions.label}s` ? 'all' : st;
                      const active = tempState === stId;
                      return (
                        <button
                          key={st}
                          onClick={() => setTempState(stId)}
                          style={{
                            height: '38px', padding: '0 16px', borderRadius: '9999px', fontSize: '14px',
                            fontWeight: active ? 700 : 600, cursor: 'pointer',
                            border: active ? 'none' : '1px solid rgba(255,255,255,0.14)',
                            background: active ? ventsColors.ink1 : 'rgba(255,255,255,0.07)',
                            color: active ? ventsColors.bg : ventsColors.ink1,
                          }}
                        >{st}</button>
                      );
                    })}
                  </div>
                </>
              )}

              {/* PRICE -- kept as a 3-way All/Free/Paid control rather than
                  the design's binary "Free events only" toggle: a toggle
                  would drop the real, working "paid only" filter, which the
                  design's simpler mock never had to account for. Restyled
                  to the same pill language as Category/{subdivision} above. */}
              <p style={{ fontFamily: ventsTypography.fontMono, fontSize: '11px', letterSpacing: '0.18em', textTransform: 'uppercase', color: 'rgba(237,234,245,0.55)', marginBottom: '12px' }}>Price</p>
              <div style={{ display: 'flex', gap: '8px', marginBottom: '24px' }}>
                {(['all', 'free', 'paid'] as const).map((p) => {
                  const active = tempPrice === p;
                  return (
                    <button
                      key={p}
                      onClick={() => setTempPrice(p)}
                      style={{
                        flex: 1, height: '38px', borderRadius: '9999px', fontSize: '14px',
                        fontWeight: active ? 700 : 600, cursor: 'pointer',
                        border: active ? 'none' : '1px solid rgba(255,255,255,0.14)',
                        background: active ? ventsColors.ink1 : 'rgba(255,255,255,0.07)',
                        color: active ? ventsColors.bg : ventsColors.ink1,
                      }}
                    >{p === 'all' ? 'All' : p === 'free' ? 'Free' : 'Paid'}</button>
                  );
                })}
              </div>
            </div>

            {/* Footer buttons */}
            <div style={{ display: 'flex', gap: '10px', padding: '16px 20px 0' }}>
              <button
                onClick={clearFilters}
                style={{
                  flex: 1, height: '54px', borderRadius: '15px', fontSize: '16px', fontWeight: 700,
                  background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.14)',
                  color: ventsColors.white, cursor: 'pointer',
                }}
              >Clear</button>
              <button
                onClick={applyFilters}
                style={{
                  flex: 2, height: '54px', borderRadius: '15px', fontSize: '16px', fontWeight: 700,
                  background: ventsColors.accentStrong, border: 'none', color: ventsColors.white, cursor: 'pointer',
                  boxShadow: '0 12px 34px -14px rgba(142,92,247,1)',
                }}
              >Show results</button>
            </div>
          </div>
        </>
      )}

      {showCountryPicker && (
        <PickerSheet
          title="Discover Events In"
          searchPlaceholder="Search country..."
          value={countryFilter}
          options={COUNTRY_CODES_HOME.map((c) => ({ value: c.iso, label: c.name }))}
          onSelect={(v) => { handleCountryFilterChange(v); setShowCountryPicker(false); }}
          onClose={() => setShowCountryPicker(false)}
        />
      )}
    </div>
  );
}
