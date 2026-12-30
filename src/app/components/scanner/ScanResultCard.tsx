// ── UI: scan result overlay (success / error) ────────────────────────────────
// Pure presentational. Renders a full-frame verdict over the still-running
// preview: a large animated status glyph plus attendee/ticket/event detail on
// success, or a clear reason on failure. Auto-dismissal is the caller's job.

import { CheckCircle2, XCircle, AlertTriangle, WifiOff } from 'lucide-react';
import type { ScanOutcome } from './ticketValidation';

// Door Manager export's exact per-state colors: valid #34d399 (green),
// already_scanned/offline #fbbf24 (amber), denied #f87171 (red) -- were
// #10B981/#F59E0B/#EF4444, close but not the export's hexes.
const THEME = {
  valid: { color: '#34d399', glow: 'rgba(52,211,153,0.45)', ring: 'rgba(52,211,153,0.16)' },
  already_scanned: { color: '#fbbf24', glow: 'rgba(251,191,36,0.45)', ring: 'rgba(251,191,36,0.16)' },
  denied: { color: '#f87171', glow: 'rgba(248,113,113,0.45)', ring: 'rgba(248,113,113,0.16)' },
  // Deliberately amber, not the "denied" red — a network failure says
  // nothing about whether the ticket is real, so it must never look
  // identical to an actual denial at a glance.
  offline: { color: '#fbbf24', glow: 'rgba(251,191,36,0.45)', ring: 'rgba(251,191,36,0.16)' },
} as const;

export function ScanResultCard({ outcome }: { outcome: ScanOutcome }) {
  const t = THEME[outcome.status];
  const Icon = outcome.status === 'valid' ? CheckCircle2
    : outcome.status === 'already_scanned' ? AlertTriangle
    : outcome.status === 'offline' ? WifiOff
    : XCircle;

  return (
    <div
      key={outcome.headline + (outcome.checkinTime || '') + (outcome.errorMsg || '')}
      data-testid={`scan-result-${outcome.status}`}
      role={outcome.status === 'valid' ? 'status' : 'alert'}
      aria-live={outcome.status === 'valid' ? 'polite' : 'assertive'}
      style={{
        position: 'absolute', inset: 0, zIndex: 20,
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
        padding: '32px 24px', textAlign: 'center',
        background: 'rgba(2,0,5,0.9)',
        animation: 'ventsResultIn 0.22s ease-out',
      }}
    >
      <style>{`
        @keyframes ventsResultIn { 0% { opacity: 0; } 100% { opacity: 1; } }
        @keyframes ventsResultPop { 0% { transform: scale(.6); opacity: 0; } 60% { transform: scale(1.08); } 100% { transform: scale(1); opacity: 1; } }
        @keyframes ventsResultRing { 0% { transform: scale(.8); opacity: .7; } 100% { transform: scale(1.5); opacity: 0; } }
      `}</style>

      <div style={{ position: 'relative', width: '96px', height: '96px', display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: '20px' }}>
        <div style={{ position: 'absolute', inset: 0, borderRadius: '50%', border: `2px solid ${t.color}`, animation: 'ventsResultRing 0.9s ease-out forwards' }} />
        <div style={{ width: '96px', height: '96px', borderRadius: '50%', background: t.ring, display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: `0 0 40px ${t.glow}`, animation: 'ventsResultPop 0.3s ease-out' }}>
          <Icon size={54} color={t.color} strokeWidth={2.4} />
        </div>
      </div>

      <h2 style={{ color: t.color, fontSize: '24px', fontWeight: 900, letterSpacing: '0.02em', margin: '0 0 6px', fontFamily: 'Manrope, sans-serif' }}>
        {outcome.headline}
      </h2>

      {outcome.status === 'valid' ? (
        <>
          {outcome.holderName && (
            <p style={{ color: '#F5F5FF', fontSize: '19px', fontWeight: 800, margin: '6px 0 2px' }}>{outcome.holderName}</p>
          )}
          {outcome.ticketType && (
            <span style={{ display: 'inline-block', color: '#FFB830', fontSize: '11px', fontWeight: 800, letterSpacing: '0.06em', textTransform: 'uppercase', background: 'rgba(255,184,48,0.12)', border: '1px solid rgba(255,184,48,0.4)', borderRadius: '100px', padding: '4px 14px', margin: '6px 0' }}>
              {outcome.ticketType}
            </span>
          )}
          {outcome.eventName && (
            <p style={{ color: '#C4C9E0', fontSize: '13px', margin: '6px 0 0' }}>{outcome.eventName}</p>
          )}
          {outcome.checkinTime && (
            <p style={{ color: '#8B8FA8', fontSize: '12.5px', margin: '4px 0 0' }}>Checked in at {outcome.checkinTime}</p>
          )}
          {outcome.note && (
            <p data-testid="scan-result-note" style={{ color: '#C4C9E0', fontSize: '13px', lineHeight: 1.5, margin: '8px 0 0', maxWidth: '300px' }}>{outcome.note}</p>
          )}
          <p style={{ color: t.color, fontSize: '13px', fontWeight: 700, margin: '16px 0 0' }}>Checked In Successfully</p>
        </>
      ) : (
        <>
          {outcome.holderName && (
            <p style={{ color: '#F5F5FF', fontSize: '16px', fontWeight: 700, margin: '4px 0 2px' }}>{outcome.holderName}</p>
          )}
          {outcome.ticketType && (
            <span data-testid="scan-result-ticket-type" style={{ display: 'inline-block', color: '#FFB830', fontSize: '11px', fontWeight: 800, letterSpacing: '0.06em', textTransform: 'uppercase', background: 'rgba(255,184,48,0.12)', border: '1px solid rgba(255,184,48,0.4)', borderRadius: '100px', padding: '4px 14px', margin: '6px 0' }}>
              {outcome.ticketType}
            </span>
          )}
          {outcome.errorMsg && (
            <p style={{ color: '#C4C9E0', fontSize: '14px', lineHeight: 1.5, margin: '6px 0 0', maxWidth: '300px' }}>{outcome.errorMsg}</p>
          )}
        </>
      )}
    </div>
  );
}
