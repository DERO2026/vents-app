// ── Ticket Scanner (rebuilt from scratch) ────────────────────────────────────
// Clean, layered architecture:
//   • useCamera        — owns getUserMedia + the <video> we render (no injected
//                        DOM; this is the fix for the old 0px-preview bug)
//   • useQrScanner     — decode loop (BarcodeDetector fast path / jsQR fallback)
//   • validateTicket   — backend check-in (verify_entry_pass), UNCHANGED logic
//   • ScannerFrame /
//     ScanResultCard   — pure presentational UI
// This screen composes them and owns only the scan→verify→result→resume state
// machine, stats, and haptics. The camera is started once and never recreated
// between scans, so it stays stable across thousands of check-ins.

import { useState, useEffect, useRef, useCallback } from 'react';
import { ArrowLeft, Camera, Shield, ScanLine, CalendarX, Flashlight, FlashlightOff, SwitchCamera, FlaskConical, Keyboard, X } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { Event } from './types';
import { useCamera } from './scanner/useCamera';
import { useQrScanner } from './scanner/useQrScanner';
import { ScannerFrame } from './scanner/ScannerFrame';
import { ScanResultCard } from './scanner/ScanResultCard';
import { validateTicket, validateManualCode, type ScanOutcome } from './scanner/ticketValidation';
import { analytics } from '../../lib/analyticsEvents';
import { getDoorDeviceId } from '../../lib/doorDevice';

const ROOT_UID = 'c9eb5eb6-d4d3-4ecb-9cda-b6e8b9bf2832';

// Per-result display windows; the loop auto-resumes after these (camera never
// stops). A same-code debounce stops a QR left in-frame from re-firing.
const RESUME_MS = { valid: 1500, already_scanned: 1600, denied: 1100 } as const;
const SAME_CODE_DEBOUNCE_MS = 2500;
const STATS_RECONCILE_MS = 8000;

function triggerHaptic(kind: 'detect' | 'success' | 'error') {
  if (typeof navigator === 'undefined' || !('vibrate' in navigator)) return;
  try {
    navigator.vibrate(kind === 'detect' ? 8 : kind === 'success' ? 40 : [30, 60, 30]);
  } catch { /* ignore */ }
}

interface CheckinScannerScreenProps {
  onBack: () => void;
  currentUser: any;
  selectedEvent?: Event | null;
  scanningDisabled?: boolean;
}

function GuardScreen({ icon, title, body, onBack }: { icon: React.ReactNode; title: string; body: string; onBack: () => void }) {
  return (
    <div style={{ position: 'absolute', inset: 0, background: '#020005', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '24px', textAlign: 'center' }}>
      {icon}
      <h2 style={{ color: '#F0F0FF', fontSize: '18px', fontWeight: 800, marginTop: '16px' }}>{title}</h2>
      <p style={{ color: '#8B8FA8', fontSize: '13px', marginTop: '8px', lineHeight: 1.6, maxWidth: '300px' }}>{body}</p>
      <button onClick={onBack} style={{ marginTop: '24px', background: '#7B2FBE', border: 'none', borderRadius: '12px', padding: '12px 28px', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: '14px' }}>
        Go Back
      </button>
    </div>
  );
}

export function CheckinScannerScreen({ onBack, currentUser, selectedEvent, scanningDisabled = false }: CheckinScannerScreenProps) {
  const isOrganizer =
    !!currentUser?.isOrganizer ||
    currentUser?.role === 'admin' ||
    currentUser?.role === 'sub-admin' ||
    currentUser?.id === ROOT_UID;

  // QR-07: an organizer may only scan for their own event (staff may scan
  // any). The server refuses every ticket otherwise, which used to show
  // "WRONG EVENT" for each guest; say so once, up front. When the event's
  // organizer isn't known here, the server still decides.
  const isStaff = currentUser?.role === 'admin' || currentUser?.role === 'sub-admin' || currentUser?.id === ROOT_UID;
  const notOwnEvent = !isStaff && !!selectedEvent?.organizer_id && !!currentUser?.id && selectedEvent.organizer_id !== currentUser.id;

  const active = isOrganizer && !notOwnEvent && !scanningDisabled && !!selectedEvent?.id;

  const cam = useCamera(active);

  const [outcome, setOutcome] = useState<ScanOutcome | null>(null);
  const [stats, setStats] = useState({ checkedIn: 0, total: 0 });
  // QR-04: a failed count read is unknown, not "0 / 0".
  const [statsUnknown, setStatsUnknown] = useState(false);
  const [simInput, setSimInput] = useState('');
  const isDev = import.meta.env.DEV;

  // Manual code fallback (design: "always reachable, even mid-permission-
  // denial") — for when a guest's QR won't scan or their phone is dead.
  // Reachable independent of camera status; only requires the same
  // `active` gate (organizer + event selected + scanning not disabled)
  // the camera itself requires.
  const [manualOpen, setManualOpen] = useState(false);
  const [manualCode, setManualCode] = useState('');
  const [manualBusy, setManualBusy] = useState(false);

  const processingRef = useRef(false);
  const lastScanRef = useRef<{ value: string; at: number }>({ value: '', at: 0 });
  const mountedRef = useRef(true);
  const timersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const lastStatsAtRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    const timers = timersRef.current;
    return () => { mountedRef.current = false; timers.forEach(clearTimeout); timers.clear(); };
  }, []);

  const later = useCallback((fn: () => void, ms: number) => {
    const id = setTimeout(() => { timersRef.current.delete(id); if (mountedRef.current) fn(); }, ms);
    timersRef.current.add(id);
  }, []);

  // ── Check-in stats: optimistic bump + throttled server reconcile ────────────
  const loadStats = useCallback(async (force = false) => {
    const id = selectedEvent?.id;
    if (!id) return;
    const now = Date.now();
    if (!force && now - lastStatsAtRef.current < STATS_RECONCILE_MS) return;
    lastStatsAtRef.current = now;
    try {
      const { count: checked, error: e1 } = await supabase.from('checkins').select('id', { count: 'exact', head: true }).eq('event_id', id);
      const { count: total, error: e2 } = await supabase.from('tickets').select('id', { count: 'exact', head: true }).eq('event_id', id).eq('status', 'active');
      if (!mountedRef.current) return;
      if (e1 || e2 || typeof checked !== 'number' || typeof total !== 'number') { setStatsUnknown(true); return; }
      setStats({ checkedIn: checked, total });
      setStatsUnknown(false);
    } catch {
      if (mountedRef.current) setStatsUnknown(true);
    }
  }, [selectedEvent?.id]);

  useEffect(() => { if (active) loadStats(true); }, [active, loadStats]);

  // ── Scan → verify → result → resume ─────────────────────────────────────────
  // QR-04: the server's own door_stats, sent with every answer, are the
  // count; a local +1 is only a fallback for an older answer without them.
  const applyStats = useCallback((result: ScanOutcome) => {
    if (result.stats) {
      setStats(result.stats);
      setStatsUnknown(false);
      return;
    }
    if (result.status === 'valid') {
      setStats((s) => ({ checkedIn: s.checkedIn + 1, total: Math.max(s.total, s.checkedIn + 1) }));
      loadStats(false);
    }
  }, [loadStats]);

  const handleDecode = useCallback((raw: string) => {
    if (processingRef.current) return;
    const value = raw.trim();
    if (!value) return;
    const now = Date.now();
    if (value === lastScanRef.current.value && now - lastScanRef.current.at < SAME_CODE_DEBOUNCE_MS) return;

    processingRef.current = true;
    lastScanRef.current = { value, at: now };
    triggerHaptic('detect');

    validateTicket(value, currentUser.id, selectedEvent?.title, { expectedEventId: selectedEvent?.id, deviceId: getDoorDeviceId() }).then((result) => {
      if (!mountedRef.current) return;
      triggerHaptic(result.status === 'valid' ? 'success' : 'error');
      applyStats(result);
      analytics.ticketScanned(result.status, selectedEvent?.id ?? undefined);
      setOutcome(result);
      later(() => {
        setOutcome(null);
        processingRef.current = false;
      }, RESUME_MS[result.status]);
    });
  }, [currentUser?.id, selectedEvent?.id, selectedEvent?.title, later, applyStats]);

  const handleManualSubmit = useCallback(() => {
    const code = manualCode.trim();
    if (!code || manualBusy) return;
    setManualBusy(true);
    validateManualCode(code, currentUser.id, selectedEvent?.title, { expectedEventId: selectedEvent?.id, deviceId: getDoorDeviceId() }).then((result) => {
      if (!mountedRef.current) return;
      triggerHaptic(result.status === 'valid' ? 'success' : 'error');
      applyStats(result);
      analytics.ticketScanned(result.status, selectedEvent?.id ?? undefined);
      setManualBusy(false);
      setManualOpen(false);
      setManualCode('');
      // Reuses the exact same result overlay + auto-resume as a camera scan
      // (processingRef guards the decode loop, not this path, so pause it
      // too — a QR left in frame while the manual sheet was open must not
      // fire the moment the sheet closes and the same result is still up).
      processingRef.current = true;
      setOutcome(result);
      later(() => {
        setOutcome(null);
        processingRef.current = false;
      }, RESUME_MS[result.status] ?? 1600);
    });
  }, [manualCode, manualBusy, currentUser?.id, selectedEvent?.id, selectedEvent?.title, later, applyStats]);

  // Decode loop is paused whenever a result is showing / being processed /
  // the manual-entry sheet is open (a QR still in frame must not fire
  // underneath the sheet).
  useQrScanner({
    videoRef: cam.videoRef,
    enabled: active && cam.status === 'ready' && outcome === null && !manualOpen,
    onDecode: handleDecode,
  });

  // ── Guards ──────────────────────────────────────────────────────────────────
  if (!isOrganizer) {
    return <GuardScreen onBack={onBack} icon={<Shield size={48} color="#EF4444" />} title="Organizers Only" body="The check-in scanner is only accessible to event organizers." />;
  }
  if (notOwnEvent) {
    return <GuardScreen onBack={onBack} icon={<Shield size={48} color="#EF4444" />} title="Not Your Event" body="Only this event's organizer (or VENTS staff) can check in its tickets." />;
  }
  if (scanningDisabled) {
    return <GuardScreen onBack={onBack} icon={<ScanLine size={48} color="#8B8FA8" />} title="Scanning Temporarily Paused" body="Ticket scanning is temporarily disabled platform-wide. Please try again shortly." />;
  }
  if (!selectedEvent?.id) {
    return <GuardScreen onBack={onBack} icon={<CalendarX size={48} color="#F59E0B" />} title="No Event Selected" body="Open the scanner from an event's page or your organizer dashboard." />;
  }

  const pct = stats.total > 0 ? Math.round((stats.checkedIn / stats.total) * 100) : 0;
  const showFrame = cam.status === 'ready' && outcome === null;

  return (
    <div style={{ position: 'absolute', inset: 0, background: '#000', overflow: 'hidden', fontFamily: 'Manrope, sans-serif' }}>
      {/* Live camera preview — owned by us, fills the screen, cannot collapse. */}
      <video
        ref={cam.videoRef}
        autoPlay
        muted
        playsInline
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', background: '#000' }}
      />

      {/* Scanning frame + dimmed mask */}
      {showFrame && <ScannerFrame />}

      {/* Result overlay */}
      {outcome && <ScanResultCard outcome={outcome} />}

      {/* Starting / error states over the black preview */}
      {cam.status !== 'ready' && cam.status !== 'error' && (
        <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: '#8B8FA8', fontSize: '13px', gap: '14px' }}>
          <span style={{ width: '30px', height: '30px', borderRadius: '50%', border: '2px solid rgba(167,139,250,0.25)', borderTopColor: '#A78BFA', display: 'inline-block', animation: 'ventsSpin 0.8s linear infinite' }} />
          Starting camera…
          <style>{`@keyframes ventsSpin { to { transform: rotate(360deg); } }`}</style>
        </div>
      )}
      {/* outcome === null guard: without it, a manual/simulated check-in
          result (ScanResultCard) rendered ON TOP of this permanent camera-
          error state instead of replacing it, since this block had no
          reason to ever unmount once the camera failed -- a real, visible
          collision on any device with a broken/denied camera that still
          uses the manual-code fallback (which stays reachable exactly
          because the camera doesn't work). */}
      {cam.status === 'error' && outcome === null && (
        <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', textAlign: 'center', padding: '0 28px', gap: '12px' }}>
          <div style={{ width: '72px', height: '72px', borderRadius: '50%', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Camera size={32} color="#EF4444" />
          </div>
          <p style={{ color: '#F0F0FF', fontSize: '15px', fontWeight: 800, margin: 0 }}>Camera Unavailable</p>
          <p style={{ color: '#C4C9E0', fontSize: '13px', margin: 0, lineHeight: 1.6, maxWidth: '300px' }}>{cam.error}</p>
          <button onClick={cam.retry} style={{ marginTop: '6px', background: '#7B2FBE', border: 'none', borderRadius: '12px', padding: '12px 28px', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: '14px' }}>
            Try Again
          </button>
          {/* Manual fallback is reachable even while the camera is denied/
              unavailable — a guest's ticket shouldn't be unscanneable just
              because this device's camera permission was refused. */}
          <button onClick={() => setManualOpen(true)} style={{ marginTop: '2px', background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.14)', borderRadius: '12px', padding: '10px 22px', color: '#C4C9E0', fontWeight: 700, cursor: 'pointer', fontSize: '13px', display: 'flex', alignItems: 'center', gap: '7px' }}>
            <Keyboard size={15} /> Enter Code Manually
          </button>
        </div>
      )}

      {/* ── Top bar: back + event + camera controls ─────────────────────────── */}
      <div style={{ position: 'absolute', top: 0, left: 0, right: 0, zIndex: 30, display: 'flex', alignItems: 'center', gap: '12px', padding: 'calc(16px + env(safe-area-inset-top)) 16px 14px', background: 'rgba(2,0,5,0.85)' }}>
        <button onClick={onBack} aria-label="Back" style={{ background: 'rgba(9,5,20,0.7)', backdropFilter: 'blur(8px)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '50%', width: '38px', height: '38px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flexShrink: 0 }}>
          <ArrowLeft size={17} color="#F0F0FF" />
        </button>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h1 style={{ color: '#fff', fontSize: '16px', fontWeight: 800, fontFamily: 'Manrope, sans-serif', margin: 0 }}>Ticket Scanner</h1>
          {selectedEvent && (
            <p style={{ color: '#C4C9E0', fontSize: '11px', margin: '2px 0 0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{selectedEvent.title}</p>
          )}
        </div>
        {/* Manual code fallback — always reachable while the scanner is
            active, not just when the camera has failed. */}
        <button onClick={() => setManualOpen(true)} aria-label="Enter code manually" style={{ background: 'rgba(9,5,20,0.7)', backdropFilter: 'blur(8px)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '50%', width: '38px', height: '38px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flexShrink: 0 }}>
          <Keyboard size={17} color="#F0F0FF" />
        </button>
        {cam.status === 'ready' && cam.canSwitchCamera && (
          <button onClick={cam.switchCamera} aria-label="Switch camera" style={{ background: 'rgba(9,5,20,0.7)', backdropFilter: 'blur(8px)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '50%', width: '38px', height: '38px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flexShrink: 0 }}>
            <SwitchCamera size={17} color="#F0F0FF" />
          </button>
        )}
        {cam.status === 'ready' && cam.torchSupported && (
          <button onClick={cam.toggleTorch} aria-label="Toggle flashlight" style={{ background: cam.torchOn ? '#FFB830' : 'rgba(9,5,20,0.7)', backdropFilter: 'blur(8px)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '50%', width: '38px', height: '38px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flexShrink: 0 }}>
            {cam.torchOn ? <Flashlight size={17} color="#020005" /> : <FlashlightOff size={17} color="#F0F0FF" />}
          </button>
        )}
      </div>

      {/* ── Bottom: prompt + live check-in count ─────────────────────────────── */}
      <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, zIndex: 30, padding: '20px 20px calc(22px + env(safe-area-inset-bottom))', background: 'rgba(2,0,5,0.9)', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '12px' }}>
        {showFrame && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
            <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: '#10B981', boxShadow: '0 0 8px #10B981', animation: 'ventsLiveDot 1.3s ease-in-out infinite' }} />
            <span style={{ color: '#E6FFF4', fontSize: '13px', fontWeight: 700 }}>Point at a Vents ticket QR</span>
            <style>{`@keyframes ventsLiveDot { 0%,100% { opacity: 1; } 50% { opacity: .35; } }`}</style>
          </div>
        )}
        <div style={{ width: '100%', maxWidth: '340px', background: 'rgba(9,5,20,0.72)', backdropFilter: 'blur(8px)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '14px', padding: '10px 14px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '7px' }}>
            <span style={{ color: '#8B8FA8', fontSize: '12px' }}>Checked in</span>
            <span style={{ color: '#F0F0FF', fontSize: '13px', fontWeight: 700 }}>{statsUnknown ? <span data-testid="scanner-stats-unknown">— / —</span> : <>{stats.checkedIn} / {stats.total}<span style={{ color: '#A78BFA', marginLeft: '6px' }}>{pct}%</span></>}</span>
          </div>
          <div style={{ background: 'rgba(255,255,255,0.06)', borderRadius: '100px', height: '5px', overflow: 'hidden' }}>
            <div style={{ background: '#8E5CF7', borderRadius: '100px', height: '100%', width: `${pct}%`, transition: 'width 0.4s ease' }} />
          </div>
        </div>

        {/* Dev-only simulator: exercises the full verify path without a camera. */}
        {isDev && (
          <div style={{ width: '100%', maxWidth: '340px', display: 'flex', gap: '8px', alignItems: 'center' }}>
            <FlaskConical size={13} color="#F59E0B" style={{ flexShrink: 0 }} />
            <input value={simInput} onChange={(e) => setSimInput(e.target.value)} placeholder="payload.signature" style={{ flex: 1, minWidth: 0, background: '#060A12', border: '1px solid rgba(245,158,11,0.3)', borderRadius: '8px', padding: '7px 10px', color: '#F0F0FF', fontSize: '12px', outline: 'none', fontFamily: 'monospace' }} />
            <button onClick={() => { if (simInput.trim()) handleDecode(simInput.trim()); }} style={{ background: 'rgba(245,158,11,0.15)', border: '1px solid rgba(245,158,11,0.4)', borderRadius: '8px', padding: '7px 12px', color: '#F59E0B', fontSize: '12px', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' }}>Simulate</button>
          </div>
        )}
      </div>

      {/* Manual code fallback sheet */}
      {manualOpen && (
        <div
          style={{ position: 'absolute', inset: 0, zIndex: 40, background: 'rgba(2,0,5,0.82)', backdropFilter: 'blur(4px)', display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}
          onClick={() => { if (!manualBusy) { setManualOpen(false); setManualCode(''); } }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{ width: '100%', maxWidth: '480px', background: '#0B0A11', borderRadius: '24px 24px 0 0', border: '1px solid rgba(255,255,255,0.09)', borderBottom: 'none', padding: '22px 20px calc(22px + env(safe-area-inset-bottom))' }}
          >
            <div style={{ width: '36px', height: '4px', background: 'rgba(255,255,255,0.15)', borderRadius: '2px', margin: '0 auto 18px' }} />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
              <h2 style={{ color: '#F0F0FF', fontSize: '17px', fontWeight: 800, margin: 0, fontFamily: 'Manrope, sans-serif' }}>Enter Ticket Code</h2>
              <button onClick={() => { setManualOpen(false); setManualCode(''); }} aria-label="Close" style={{ background: 'rgba(255,255,255,0.06)', border: 'none', borderRadius: '50%', width: '30px', height: '30px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
                <X size={15} color="#C4C9E0" />
              </button>
            </div>
            <p style={{ color: '#8B8FA8', fontSize: '12.5px', margin: '0 0 16px', lineHeight: 1.6 }}>
              For when a guest's QR won't scan or their phone is dead. Ask them to read out the reference code on their ticket (starts with "VT-"). This is logged as a manual override.
            </p>
            <input
              autoFocus
              value={manualCode}
              onChange={(e) => setManualCode(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleManualSubmit(); }}
              placeholder="VT-XXXXX-XXXXX-XXXXX-XXXXX-X"
              disabled={manualBusy}
              style={{ width: '100%', boxSizing: 'border-box', background: '#060A12', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '12px', padding: '14px', color: '#F0F0FF', fontSize: '15px', outline: 'none', fontFamily: 'monospace', letterSpacing: '0.03em', marginBottom: '14px' }}
            />
            <button
              onClick={handleManualSubmit}
              disabled={!manualCode.trim() || manualBusy}
              style={{
                width: '100%', height: '50px', border: 'none', borderRadius: '14px',
                background: '#7B2FBE', color: '#fff', fontWeight: 700, fontSize: '15px',
                cursor: (!manualCode.trim() || manualBusy) ? 'not-allowed' : 'pointer',
                opacity: (!manualCode.trim() || manualBusy) ? 0.6 : 1,
              }}
            >
              {manualBusy ? 'Checking…' : 'Check In'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
