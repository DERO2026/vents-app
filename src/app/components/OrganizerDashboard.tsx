import React, { useState, useEffect, useMemo } from 'react';
import { useTabs } from '../../lib/useTabs';
import { ventsColors } from '../../lib/ventsDesignTokens';
import { useDesktopWideShell } from '../../lib/useDesktopWideShell';
import {
  ArrowLeft,
  DollarSign,
  Ticket,
  Inbox,
  Sparkles,
  ScanLine,
  Clock,
} from 'lucide-react';
import { Sentry } from '../../lib/sentry';
import {
  BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, Cell, LabelList,
} from 'recharts';
import { supabase } from '../../lib/supabase';
import { formatPrice } from './data';
import { REGION } from '../../lib/regionConfig';
import { COUNTRY_CODES } from '../../lib/countries';
import { hasEventEnded } from '../../lib/eventLifecycle';
import { PrivateAmount, BalanceVisibilityToggle } from './BalancePrivacy';

interface OrganizerDashboardProps {
  currentUser?: { id: string; email: string; full_name: string | null; role: string } | null;
  onBack?: () => void;
  onNavigate?: (screen: string) => void;
  setActiveView: (view: 'attendee' | 'organizer') => void;
  onScanTickets?: (eventId: string) => void;
  onEventPress?: (event: any) => void;
  onManageEvents?: () => void;
}

export function OrganizerDashboard({
  currentUser = null,
  onBack = () => {},
  onNavigate = () => {},
  setActiveView = () => {},
  onScanTickets,
  onEventPress,
  onManageEvents,
}: OrganizerDashboardProps) {
  useDesktopWideShell();
  const [activeTab, setActiveTab] = useState<'live' | 'drafts' | 'past'>('live');
  const dashTabs = useTabs(['live', 'drafts', 'past'] as const, activeTab, setActiveTab, 'organizer-events');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [publishingId, setPublishingId] = useState<string | null>(null);
  const [publishErrorId, setPublishErrorId] = useState<string | null>(null);
  const [revenue, setRevenue] = useState(0);
  const [ticketsSold, setTicketsSold] = useState(0);
  const [orgEvents, setOrgEvents] = useState<any[]>([]);
  // goal is null when the organizer never set a ticket_goal for that event
  // -- this used to silently fall back to a hardcoded 500, which fabricated
  // a goal the organizer never set and could show a false "exceeded your
  // goal" (green) or "missed your goal" read on a number nobody chose.
  const [chartData, setChartData] = useState<{ name: string; sold: number; goal: number | null }[]>([]);

  useEffect(() => {
    async function loadDashboardData() {
      if (!currentUser?.id) return;
      setLoading(true);
      setLoadError(null);
      try {
        // 1. Fetch events created by the organizer — organizers always see their own events
        //    regardless of hidden_by_admin (that flag only hides from public feeds).
        //    Bounded: an organizer with more events than this is unrealistic today,
        //    but an unbounded .select('*') here silently degrades (and silently
        //    under-reports revenue below) once one isn't.
        const { data: eventsData, error: eventsError } = await supabase
          .from('events')
          .select('*')
          .eq('organizer_id', currentUser.id)
          .is('deleted_at', null)
          .order('created_at', { ascending: false })
          .limit(300);

        if (eventsError) throw eventsError;

        if (eventsData) {
          setOrgEvents(eventsData);

          // 2. Revenue and tickets sold — same aggregate RPC ManageEventsScreen
          //    and SalesAnalyticsScreen use (get_event_ticket_stats), so this
          //    figure can never again disagree with those screens for the
          //    same organizer. Aggregated server-side instead of pulling every
          //    raw ticket row to sum in the browser, and its sold_count/
          //    sold_quantity are correctly status='active' AND
          //    payment_status='paid' — a refunded ticket (payment_status
          //    still 'paid', status flipped to 'cancelled'/'refunded') no
          //    longer inflates this total the way the old raw
          //    payment_status='paid'-only query did.
          if (eventsData.length > 0) {
            const eventIds = eventsData.map((e: any) => e.id);
            const { data: statsData, error: statsError } = await supabase
              .rpc('get_event_ticket_stats', { p_event_ids: eventIds });

            if (statsError) throw statsError;

            let totalTickets = 0;
            let totalRevKobo = 0;
            const soldByEvent: Record<string, number> = {};
            (statsData || []).forEach((s: any) => {
              const qty = Number(s.sold_quantity) || 0;
              totalTickets += qty;
              totalRevKobo += Number(s.revenue_kobo) || 0;
              soldByEvent[s.event_id] = qty;
            });
            setTicketsSold(totalTickets);
            setRevenue(totalRevKobo / 100);

            // Chart data: top 5 events by tickets sold (was slice(0,5) of the
            // newest events, then sorted — labeled "top 5 by tickets sold"
            // but was actually the 5 newest events).
            const chart = eventsData
              .map((e: any) => ({
                name: (e.title as string).length > 12 ? (e.title as string).slice(0, 12) + '…' : e.title,
                sold: soldByEvent[e.id] || 0,
                goal: e.ticket_goal != null && Number(e.ticket_goal) > 0 ? Number(e.ticket_goal) : null,
              }))
              .sort((a: any, b: any) => b.sold - a.sold)
              .slice(0, 5);
            setChartData(chart);
          } else {
            setTicketsSold(0);
            setRevenue(0);
            setChartData([]);
          }
        }
      } catch (err: any) {
        // A failed load previously rendered identically to "you have no
        // events, ₦0 revenue" — indistinguishable, and the worst possible
        // false message for an organizer checking numbers on event day.
        console.error("Failed to load organizer dashboard data:", err);
        Sentry.captureException(err);
        setLoadError(err?.message || 'Could not load your dashboard. Pull to refresh or try again shortly.');
      } finally {
        setLoading(false);
      }
    }
    loadDashboardData();
  }, [currentUser]);

  // Real "Live events" count -- the exported CS1 desktop grid shows a third
  // stat card the mobile Overview never had. Same live-event definition the
  // Live/Drafts/Past tabs below already use (published, not yet ended),
  // just computed once here instead of duplicating it inline in the JSX.
  const liveEventsCount = useMemo(
    () => orgEvents.filter((e: any) => (e.status ?? 'live') !== 'draft' && !hasEventEnded({ event_date: e.event_date, end_date: e.end_date ?? null })).length,
    [orgEvents]
  );

  if (loading) {
    return (
      <div
        style={{
          background: ventsColors.bg,
          width: '100%',
          height: '100%',
          minHeight: '100dvh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          fontFamily: 'Manrope, sans-serif',
          color: ventsColors.ink2,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '16px' }}>
          <div
            style={{
              width: '40px',
              height: '40px',
              border: '3px solid rgba(123, 47, 190, 0.1)',
              borderTop: '3px solid #7B2FBE',
              borderRadius: '50%',
              animation: 'dashSpinner 0.8s linear infinite',
            }}
          />
          <style>{`
            @keyframes dashSpinner {
              0% { transform: rotate(0deg); }
              100% { transform: rotate(360deg); }
            }
          `}</style>
          <span style={{ fontSize: '14px', letterSpacing: '0.05em', color: ventsColors.ink2 }}>
            Loading Creator Hub...
          </span>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div
        style={{
          background: ventsColors.bg,
          width: '100%',
          height: '100%',
          minHeight: '100dvh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          fontFamily: 'Manrope, sans-serif',
          padding: '24px',
          textAlign: 'center',
        }}
      >
        <p style={{ color: ventsColors.ink1, fontSize: '16px', fontWeight: 700, marginBottom: '8px' }}>
          Couldn't load your dashboard
        </p>
        <p style={{ color: ventsColors.ink2, fontSize: '13px', marginBottom: '20px', maxWidth: '280px' }}>{loadError}</p>
        <button
          onClick={onBack}
          style={{
            background: 'rgba(123,47,190,0.15)',
            border: '1px solid rgba(123,47,190,0.4)',
            borderRadius: '12px',
            padding: '10px 20px',
            color: ventsColors.accentSoft,
            fontSize: '13px',
            fontWeight: 700,
            cursor: 'pointer',
          }}
        >
          Go Back
        </button>
      </div>
    );
  }

  return (
    <div
      style={{
        background: ventsColors.bg,
        width: '100%',
        height: '100%',
        minHeight: '100dvh',
        display: 'flex',
        flexDirection: 'column',
        fontFamily: 'Manrope, sans-serif',
        color: ventsColors.ink1,
        overflowY: 'auto',
      }}
    >
      {/* Top Navigation (The Sinc Switch) */}
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: 'calc(20px + env(safe-area-inset-top)) 20px 20px',
          borderBottom: '1px solid rgba(255, 255, 255, 0.04)',
          background: 'rgba(6, 10, 18, 0.85)',
          backdropFilter: 'blur(12px)',
          position: 'sticky',
          top: 0,
          zIndex: 100,
        }}
      >
        {onBack ? (
          <button
            onClick={onBack}
            style={{
              background: 'rgba(255, 255, 255, 0.03)',
              border: '1px solid rgba(255, 255, 255, 0.06)',
              borderRadius: '50%',
              width: '40px',
              height: '40px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              transition: 'all 0.2s ease',
              flexShrink: 0,
              position: 'relative',
              zIndex: 1,
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = 'rgba(255, 255, 255, 0.08)';
              e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.2)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'rgba(255, 255, 255, 0.03)';
              e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.06)';
            }}
          >
            <ArrowLeft size={18} color={ventsColors.ink2} />
          </button>
        ) : <div style={{ width: '40px', flexShrink: 0 }} />}

        <div
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: 0,
            bottom: 0,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'none',
          }}
        >
          <p style={{ color: ventsColors.ink3, fontSize: '11px', margin: '0 0 2px', fontWeight: 500, textTransform: 'uppercase', letterSpacing: '1px' }}>
            {currentUser?.full_name || currentUser?.email?.split('@')[0] || 'Organizer'}
          </p>
          <h1
            style={{
              color: ventsColors.white,
              fontSize: '20px',
              fontWeight: 700,
              fontFamily: 'Manrope, sans-serif',
              margin: 0,
              letterSpacing: '-0.02em',
            }}
          >
            Creator Studio
          </h1>
        </div>

        <div style={{ width: '40px', flexShrink: 0 }} />
      </header>

      {/* Style block for responsive grid and the desktop Creator Studio shell (CS1) */}
      <style>{`
        .metrics-grid {
          display: grid;
          grid-template-columns: repeat(2, 1fr);
          gap: 12px;
          margin-bottom: 28px;
        }
        @media (max-width: 600px) {
          .metrics-grid {
            grid-template-columns: 1fr;
            gap: 16px;
          }
        }
        /* Exported CS1 desktop grid shows 3 stat cards (Total Revenue,
           Tickets Sold, Live events), not 2 -- matches at the same
           min-width the sidebar/shell itself switches on below. */
        @media (min-width: 900px) {
          .metrics-grid {
            grid-template-columns: repeat(3, 1fr);
          }
        }
        .cs-sidebar { display: none; }
        @media (min-width: 900px) {
          .cs-shell {
            display: flex;
            align-items: flex-start;
            max-width: 1200px;
            width: 100%;
            margin: 0 auto;
          }
          .cs-sidebar {
            display: flex;
            flex-direction: column;
            gap: 4px;
            width: 220px;
            flex: none;
            padding: 20px 14px;
            border-right: 1px solid rgba(255,255,255,0.07);
            position: sticky;
            top: 81px;
          }
          .cs-sidebar-item {
            display: flex;
            align-items: center;
            height: 42px;
            border-radius: 12px;
            padding: 0 12px;
            font-size: 14px;
            font-weight: 600;
            cursor: pointer;
            border: 1px solid transparent;
            background: none;
            text-align: left;
            width: 100%;
          }
          .cs-shell > main {
            max-width: none;
            margin: 0;
          }
          .metrics-grid {
            grid-template-columns: repeat(3, 1fr);
          }
        }
      `}</style>

      <div className="cs-shell">
        <nav className="cs-sidebar" aria-label="Creator Studio navigation">
          {[
            { key: 'overview', label: 'Overview', action: undefined },
            { key: 'events', label: 'Events', action: onManageEvents },
            { key: 'sales', label: 'Sales & Analytics', action: () => onNavigate('sales-analytics') },
            { key: 'promotions', label: 'Promotions', action: () => onNavigate('promotions') },
            { key: 'earnings', label: 'Earnings', action: () => onNavigate('wallet') },
          ].map((item) => (
            <button
              key={item.key}
              className="cs-sidebar-item"
              onClick={item.action}
              disabled={!item.action}
              style={
                item.key === 'overview'
                  ? { background: 'rgba(142,92,247,0.14)', border: '1px solid rgba(142,92,247,0.4)', color: ventsColors.white }
                  : { color: ventsColors.ink2, cursor: item.action ? 'pointer' : 'default' }
              }
            >
              {item.label}
            </button>
          ))}
        </nav>

      {/* Main Content Area */}
      <main
        style={{
          flex: 1,
          padding: '24px 20px 110px',
          maxWidth: '800px',
          width: '100%',
          boxSizing: 'border-box',
          margin: '0 auto',
        }}
      >

        {/* Metrics Hero Section */}
        <div className="metrics-grid">
          {/* Card 1: Total Revenue */}
          <div
            style={{
              background: ventsColors.surface,
              border: '1px solid rgba(255, 255, 255, 0.05)',
              borderRadius: '20px',
              padding: '20px 16px',
              position: 'relative',
              overflow: 'hidden',
              display: 'flex',
              flexDirection: 'column',
              transition: 'transform 0.2s ease, border-color 0.2s ease',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.transform = 'translateY(-2px)';
              e.currentTarget.style.borderColor = 'rgba(123, 47, 190, 0.2)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.transform = 'translateY(0)';
              e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.06)';
            }}
          >
            <div
              style={{
                width: '38px',
                height: '38px',
                borderRadius: '10px',
                background: 'rgba(16, 185, 129, 0.1)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                marginBottom: '14px',
              }}
            >
              <DollarSign size={18} color={ventsColors.success} />
            </div>
            <span style={{ color: ventsColors.ink3, fontSize: '11px', fontWeight: 500, marginBottom: '6px', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '6px' }}>
              Total Revenue
              <BalanceVisibilityToggle size={13} color={ventsColors.ink3} />
            </span>
            <span style={{ color: ventsColors.white, fontSize: '22px', fontWeight: 700, fontFamily: 'Manrope, sans-serif', fontVariantNumeric: 'tabular-nums lining-nums' }}>
              {/* formatPrice(0) intentionally reads "Free" for a ticket
                  PRICE (0 = free ticket) -- wrong here, where 0 means "no
                  revenue collected yet", not "this organizer's events are
                  free". */}
              <PrivateAmount testId="organizer-revenue-masked">{revenue ? formatPrice(revenue) : `${REGION.currencySymbol}0`}</PrivateAmount>
            </span>
          </div>

          {/* Card 2: Tickets Sold */}
          <div
            style={{
              background: ventsColors.surface,
              border: '1px solid rgba(255, 255, 255, 0.05)',
              borderRadius: '20px',
              padding: '20px 16px',
              position: 'relative',
              overflow: 'hidden',
              display: 'flex',
              flexDirection: 'column',
              transition: 'transform 0.2s ease, border-color 0.2s ease',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.transform = 'translateY(-2px)';
              e.currentTarget.style.borderColor = 'rgba(79, 70, 229, 0.2)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.transform = 'translateY(0)';
              e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.06)';
            }}
          >
            <div
              style={{
                width: '38px',
                height: '38px',
                borderRadius: '10px',
                background: 'rgba(79, 70, 229, 0.1)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                marginBottom: '14px',
              }}
            >
              <Ticket size={18} color={ventsColors.accent} />
            </div>
            <span style={{ color: ventsColors.ink3, fontSize: '11px', fontWeight: 500, marginBottom: '6px', textTransform: 'uppercase' }}>
              Tickets Sold
            </span>
            <span style={{ color: ventsColors.white, fontSize: '22px', fontWeight: 700, fontFamily: 'Manrope, sans-serif' }}>
              {ticketsSold}
            </span>
          </div>

          {/* Card 3: Live events -- real count (see liveEventsCount above),
              not shown at all on the old mobile 2-card layout; the exported
              CS1 desktop grid adds it as a third card. */}
          <div
            style={{
              background: ventsColors.surface,
              border: '1px solid rgba(255, 255, 255, 0.05)',
              borderRadius: '20px',
              padding: '20px 16px',
              position: 'relative',
              overflow: 'hidden',
              display: 'flex',
              flexDirection: 'column',
              transition: 'transform 0.2s ease, border-color 0.2s ease',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.transform = 'translateY(-2px)';
              e.currentTarget.style.borderColor = 'rgba(96, 165, 250, 0.2)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.transform = 'translateY(0)';
              e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.06)';
            }}
          >
            <div
              style={{
                width: '38px',
                height: '38px',
                borderRadius: '10px',
                background: 'rgba(96, 165, 250, 0.14)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                marginBottom: '14px',
              }}
            >
              <Clock size={18} color="#93C5FD" />
            </div>
            <span style={{ color: ventsColors.ink3, fontSize: '11px', fontWeight: 500, marginBottom: '6px', textTransform: 'uppercase' }}>
              Live events
            </span>
            <span style={{ color: ventsColors.white, fontSize: '22px', fontWeight: 700, fontFamily: 'Manrope, sans-serif' }}>
              {liveEventsCount}
            </span>
          </div>
        </div>

        {/* ── Tickets Sold vs Goal Chart ──────────────────────────────────── */}
        {chartData.length > 0 && (
          // Modest accent treatment -- same faint purple border + soft
          // glow used on Home's search bar refinement, applied here so
          // the one data card on this screen reads as a live, premium
          // surface rather than a flat grey panel. Data/layout unchanged.
          <div style={{ background: ventsColors.surface, borderRadius: '20px', border: '1px solid rgba(139,92,246,0.18)', boxShadow: '0 2px 14px rgba(139,92,246,0.08)', padding: '20px', marginBottom: '28px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <div>
                <h3 style={{ color: ventsColors.ink1, fontSize: '14px', fontWeight: 700, margin: 0, fontFamily: 'Manrope, sans-serif' }}>Tickets Sold vs Goal</h3>
                <p style={{ color: ventsColors.ink2, fontSize: '11px', margin: '2px 0 0' }}>
                  {ticketsSold} sold across {orgEvents.length} event{orgEvents.length !== 1 ? 's' : ''}
                </p>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                  <div style={{ width: '10px', height: '10px', borderRadius: '2px', background: ventsColors.accentSoft }} />
                  <span style={{ color: ventsColors.ink2, fontSize: '10px' }}>Sold</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                  <div style={{ width: '10px', height: '10px', borderRadius: '2px', background: 'rgba(167,139,250,0.2)', border: '1px solid rgba(167,139,250,0.3)' }} />
                  <span style={{ color: ventsColors.ink2, fontSize: '10px' }}>Goal</span>
                </div>
              </div>
            </div>
            <ResponsiveContainer width="100%" height={180}>
              <BarChart data={chartData} barGap={4} margin={{ top: 8, right: 0, left: -20, bottom: 0 }}>
                <XAxis dataKey="name" tick={{ fill: ventsColors.ink3, fontSize: 10 }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fill: ventsColors.ink3, fontSize: 10 }} axisLine={false} tickLine={false} />
                <Tooltip
                  contentStyle={{ background: ventsColors.surface, border: '1px solid rgba(255,255,255,0.08)', borderRadius: '10px', fontSize: '12px' }}
                  labelStyle={{ color: ventsColors.ink1, fontWeight: 700, marginBottom: '4px' }}
                  itemStyle={{ color: ventsColors.accentSoft }}
                />
                {/* No goal bar/fill for an event with goal: null -- recharts
                    simply skips a null value, so an event with no
                    ticket_goal set shows no goal bar at all rather than a
                    fabricated one. */}
                <Bar dataKey="goal" fill="rgba(167,139,250,0.15)" radius={[4, 4, 0, 0]} name="Goal" />
                <Bar dataKey="sold" radius={[4, 4, 0, 0]} name="Sold">
                  {chartData.map((entry, idx) => (
                    <Cell
                      key={idx}
                      fill={entry.goal != null && entry.sold >= entry.goal
                        ? ventsColors.success  // green = hit a REAL goal the organizer actually set
                        : entry.sold > 0 ? ventsColors.accent : 'rgba(167,139,250,0.3)'  // solid accent or empty -- never claims "hit goal" when there's no real goal to compare against
                      }
                    />
                  ))}
                  <LabelList dataKey="sold" position="top" style={{ fill: ventsColors.accentSoft, fontSize: 10, fontWeight: 700 }} />
                </Bar>
              </BarChart>
            </ResponsiveContainer>
            {chartData.some((d) => d.goal == null) && (
              <p style={{ color: ventsColors.ink3, fontSize: '10.5px', margin: '10px 0 0' }}>
                No goal bar is shown for an event with no ticket goal set.
              </p>
            )}
          </div>
        )}

        {/* Action buttons row -- visible on mobile AND desktop (unlike
            .cs-sidebar, which is hidden below 900px), so Promotions has a
            real entry point on mobile too, not just the desktop sidebar
            item above. This is the fix for Creator Studio's inconsistent
            mobile/desktop navigation: Sales & Analytics and Earnings still
            have no mobile-visible entry point here (out of scope for this
            change, which only had to make Promotions consistent), but
            Promotions now does. */}
        <div style={{ display: 'flex', gap: '12px', marginBottom: '16px' }}>
          <button
            onClick={() => onManageEvents?.()}
            style={{
              flex: 1,
              background: 'rgba(123,47,190,0.15)',
              border: 'none',
              borderRadius: '16px',
              padding: '10px 20px',
              color: '#C084FC',
              fontFamily: 'Manrope, sans-serif',
              fontSize: '14px',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            Edit All Events
          </button>
          <button
            onClick={() => onNavigate?.('promotions')}
            data-testid="org-dashboard-promotions-action"
            style={{
              flex: 1,
              background: 'rgba(96,165,250,0.15)',
              border: 'none',
              borderRadius: '16px',
              padding: '10px 20px',
              color: ventsColors.info,
              fontFamily: 'Manrope, sans-serif',
              fontSize: '14px',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            Promotions
          </button>
        </div>

        {/* Primary Action (Create Event) */}
        <button
          onClick={() => onNavigate?.('create-event')}
          style={{
            width: '100%',
            background: '#7B2FBE',
            border: 'none',
            borderRadius: '16px',
            padding: '16px 24px',
            color: ventsColors.white,
            fontFamily: 'Manrope, sans-serif',
            fontSize: '16px',
            fontWeight: 700,
            cursor: 'pointer',
            boxShadow: '0 8px 30px rgba(123, 47, 190, 0.3)',
            marginBottom: '36px',
            transition: 'all 0.25s cubic-bezier(0.4, 0, 0.2, 1)',
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.transform = 'translateY(-2px)';
            e.currentTarget.style.boxShadow = '0 12px 35px rgba(123, 47, 190, 0.45)';
            e.currentTarget.style.opacity = '0.95';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.transform = 'translateY(0)';
            e.currentTarget.style.boxShadow = '0 8px 30px rgba(123, 47, 190, 0.3)';
            e.currentTarget.style.opacity = '1';
          }}
        >
          + Create New Event
        </button>

        {/* Event Management Tabs */}
        <div {...dashTabs.tabListProps('Your events')}
          style={{
            display: 'flex',
            borderBottom: '1px solid rgba(255, 255, 255, 0.06)',
            marginBottom: '28px',
            gap: '24px',
          }}
        >
          {(['live', 'drafts', 'past'] as const).map((tab) => {
            const label = tab === 'live' ? 'Live Events' : tab === 'drafts' ? 'Drafts' : 'Past Events';
            const isActive = activeTab === tab;
            return (
              <button
                key={tab}
                {...dashTabs.tabProps(tab)}
                onClick={() => setActiveTab(tab)}
                style={{
                  background: 'none',
                  border: 'none',
                  padding: '12px 4px 16px',
                  color: isActive ? ventsColors.white : ventsColors.ink2,
                  fontFamily: 'Manrope, sans-serif',
                  fontSize: '15px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  position: 'relative',
                  transition: 'color 0.2s ease',
                }}
              >
                {label}
                {isActive && (
                  <div
                    style={{
                      position: 'absolute',
                      bottom: 0,
                      left: 0,
                      right: 0,
                      height: '2px',
                      background: '#8E5CF7',
                      borderRadius: '2px',
                    }}
                  />
                )}
              </button>
            );
          })}
        </div>

        {(() => {
          // Resolve event status — treat null/undefined as 'live' for backward compat
          const getStatus = (e: any): string => e.status ?? 'live';

          // "Ended" now uses the SAME canonical rule as everywhere else
          // (server-side purchase guards, Home/Explore discovery, the
          // EventDetailsScreen CTA — see supabase/migrations/0051 and
          // src/lib/eventLifecycle.ts): COALESCE(end_date, event_date + 24h)
          // vs now(), not a bare "event_date before local midnight today"
          // comparison. The old check only looked at the START date against
          // a LOCAL-timezone midnight boundary, ignored end_date entirely,
          // and never accounted for the actual end time — so a multi-day
          // event that started days ago but hasn't ended yet could get
          // dropped into Past, while an event that started and ended
          // earlier TODAY stayed in Live until local midnight.
          const ended = (e: any) => hasEventEnded({ event_date: e.event_date, end_date: e.end_date ?? null });

          const displayEvents = activeTab === 'live'
            ? orgEvents.filter(e => getStatus(e) !== 'draft' && !ended(e))
            : activeTab === 'drafts'
            ? orgEvents.filter(e => getStatus(e) === 'draft')
            : orgEvents.filter(e => getStatus(e) !== 'draft' && ended(e));


          if (displayEvents.length > 0) {
            return (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {displayEvents.map((event) => {
                  const dateStr = event.event_date ? new Date(event.event_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '';
                  // The row's own DB `status` column means "published vs
                  // draft", not "has it ended" -- badging a Past-tab row
                  // with the raw status read as "LIVE" even though it's
                  // sorted into Past, which is what was reported. Show
                  // "Ended" for anything in the Past tab instead.
                  const badgeLabel = ended(event) ? 'ended' : getStatus(event);
                  return (
                    <div
                      key={event.id}
                      onClick={() => onEventPress?.(event)}
                      style={{
                        background: ventsColors.surface,
                        border: '1px solid rgba(255,255,255,0.05)',
                        borderRadius: '16px',
                        padding: '16px',
                        display: 'flex',
                        gap: '16px',
                        alignItems: 'center',
                        cursor: onEventPress ? 'pointer' : 'default',
                      }}
                    >
                      <img
                        src={event.image_url || 'https://images.unsplash.com/photo-1501281668745-f7f57925c3b4?w=800'}
                        alt=""
                        style={{ width: '64px', height: '64px', borderRadius: '12px', objectFit: 'cover', flexShrink: 0 }}
                      />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
                          <span style={{
                            fontSize: '9px',
                            background: badgeLabel === 'live' ? 'rgba(16, 185, 129, 0.12)' : badgeLabel === 'draft' ? 'rgba(245, 158, 11, 0.12)' : 'rgba(239, 68, 68, 0.12)',
                            color: badgeLabel === 'live' ? ventsColors.success : badgeLabel === 'draft' ? ventsColors.pending : ventsColors.error,
                            padding: '2px 6px',
                            borderRadius: '4px',
                            fontWeight: 700,
                            textTransform: 'uppercase' as const
                          }}>
                            {badgeLabel}
                          </span>
                          <span style={{ color: ventsColors.ink2, fontSize: '10px' }}>{event.category}</span>
                        </div>
                        <h4 style={{ color: ventsColors.white, fontSize: '15px', fontWeight: 700, margin: '0 0 4px 0' }} className="truncate">
                          {event.title}
                        </h4>
                        <p style={{ color: ventsColors.ink3, fontSize: '12px', margin: 0 }} className="truncate">
                          {dateStr}
                          {(event.location || (event.country && COUNTRY_CODES.find((c) => c.iso === event.country)?.name)) &&
                            ` • ${event.location || COUNTRY_CODES.find((c) => c.iso === event.country)?.name}`}
                        </p>
                      </div>
                      <div style={{ textAlign: 'right', flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '8px' }}>
                        <span style={{ color: ventsColors.pending, fontSize: '13px', fontWeight: 700, display: 'block', fontVariantNumeric: 'tabular-nums lining-nums' }}>
                          {formatPrice(Number(event.price || 0))}
                        </span>
                        {activeTab === 'live' && (
                          <button
                            onClick={() => onScanTickets?.(event.id)}
                            style={{
                              background: '#7B2FF7',
                              border: 'none',
                              borderRadius: '12px',
                              padding: '10px 20px',
                              color: ventsColors.white,
                              fontSize: '13px',
                              fontWeight: 700,
                              cursor: 'pointer',
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px',
                            }}
                          >
                            <ScanLine size={16} />
                            Scan Tickets
                          </button>
                        )}
                        {activeTab === 'drafts' && (
                          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '4px' }}>
                            <button
                              disabled={publishingId === event.id}
                              onClick={async (e) => {
                                e.stopPropagation();
                                setPublishingId(event.id);
                                setPublishErrorId(null);
                                try {
                                  // A draft with a planned sales opening (0224) is
                                  // published as Coming Soon; the server never lets
                                  // it go straight on sale.
                                  const nextStatus = (event as any).sales_open_at ? 'coming_soon' : 'live';
                                  const { error } = await supabase
                                    .from('events')
                                    .update({ status: nextStatus })
                                    .eq('id', event.id);
                                  if (error) throw error;
                                  setOrgEvents(prev => prev.map(ev => ev.id === event.id ? { ...ev, status: nextStatus } : ev));
                                } catch (err) {
                                  console.error('Failed to publish event:', err);
                                  Sentry.captureException(err);
                                  setPublishErrorId(event.id);
                                } finally {
                                  setPublishingId(null);
                                }
                              }}
                              style={{
                                background: 'rgba(16,185,129,0.12)',
                                border: '1px solid rgba(16,185,129,0.3)',
                                borderRadius: '8px',
                                padding: '5px 10px',
                                color: ventsColors.success,
                                fontSize: '10px',
                                fontWeight: 700,
                                cursor: publishingId === event.id ? 'not-allowed' : 'pointer',
                                opacity: publishingId === event.id ? 0.6 : 1,
                                display: 'flex',
                                alignItems: 'center',
                                gap: '4px',
                              }}
                            >
                              {publishingId === event.id ? 'Publishing...' : '✓ Publish'}
                            </button>
                            {publishErrorId === event.id && (
                              <p style={{ color: ventsColors.error, fontSize: '10px', margin: 0 }}>
                                Couldn't publish — try again.
                              </p>
                            )}
                          </div>
                        )}
                      </div>

                    </div>
                  );
                })}
              </div>
            );
          }

          if (activeTab === 'live') {
            return (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: '64px 20px',
                  background: ventsColors.surface,
                  border: '1px solid rgba(255, 255, 255, 0.05)',
                  borderRadius: '20px',
                  textAlign: 'center',
                }}
              >
                <div
                  style={{
                    width: '72px',
                    height: '72px',
                    borderRadius: '50%',
                    background: 'rgba(123, 47, 190, 0.08)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    marginBottom: '20px',
                    border: '1px solid rgba(123, 47, 190, 0.15)',
                  }}
                >
                  <Inbox size={28} color={ventsColors.accent} />
                </div>
                <h3
                  style={{
                    color: ventsColors.ink1,
                    fontFamily: 'Manrope, sans-serif',
                    fontSize: '16px',
                    fontWeight: 700,
                    margin: '0 0 8px 0',
                    lineHeight: '1.4',
                  }}
                >
                  No live events yet. Tap Create New Event to start hosting.
                </h3>
                <p
                  style={{
                    color: ventsColors.ink2,
                    fontSize: '13px',
                    margin: 0,
                    lineHeight: '1.5',
                    maxWidth: '280px',
                  }}
                >
                  Publish your first event and start selling tickets on Vents.
                </p>
              </div>
            );
          }

          if (activeTab === 'drafts') {
            return (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: '64px 20px',
                  background: ventsColors.surface,
                  border: '1px solid rgba(255, 255, 255, 0.05)',
                  borderRadius: '20px',
                  textAlign: 'center',
                }}
              >
                <div
                  style={{
                    width: '72px',
                    height: '72px',
                    borderRadius: '50%',
                    background: 'rgba(255, 255, 255, 0.03)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    marginBottom: '20px',
                    border: '1px solid rgba(255, 255, 255, 0.06)',
                  }}
                >
                  <Inbox size={28} color={ventsColors.ink2} />
                </div>
                <h3
                  style={{
                    color: ventsColors.ink1,
                    fontFamily: 'Manrope, sans-serif',
                    fontSize: '16px',
                    fontWeight: 700,
                    margin: '0 0 8px 0',
                    lineHeight: '1.4',
                  }}
                >
                  No draft events
                </h3>
                <p
                  style={{
                    color: ventsColors.ink2,
                    fontSize: '13px',
                    margin: 0,
                    lineHeight: '1.5',
                    maxWidth: '280px',
                  }}
                >
                  Any in-progress event set ups will appear here.
                </p>
              </div>
            );
          }

          return (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                padding: '64px 20px',
                background: ventsColors.surface,
                border: '1px solid rgba(255, 255, 255, 0.05)',
                borderRadius: '20px',
                textAlign: 'center',
              }}
            >
              <div
                style={{
                  width: '72px',
                  height: '72px',
                  borderRadius: '50%',
                  background: 'rgba(255, 255, 255, 0.03)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  marginBottom: '20px',
                  border: '1px solid rgba(255, 255, 255, 0.06)',
                }}
              >
                <Inbox size={28} color={ventsColors.ink2} />
              </div>
              <h3
                style={{
                  color: ventsColors.ink1,
                  fontFamily: 'Manrope, sans-serif',
                  fontSize: '16px',
                  fontWeight: 700,
                  margin: '0 0 8px 0',
                  lineHeight: '1.4',
                }}
              >
                No past events
              </h3>
              <p
                style={{
                  color: ventsColors.ink2,
                  fontSize: '13px',
                  margin: 0,
                  lineHeight: '1.5',
                  maxWidth: '280px',
                }}
              >
                Completed events will be listed here for record-keeping.
              </p>
            </div>
          );
        })()}
      </main>
      </div>
    </div>
  );
}
