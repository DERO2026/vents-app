import { useState, useEffect, useRef, useCallback } from 'react';
import { supabase, getAuthToken } from '../../lib/supabase';
import { uploadAllowanceError } from '../../lib/uploadAllowance';
import { PREVIEW_READ_ONLY_MESSAGE } from '../../lib/previewReadOnly';
import { pickImage } from '../../lib/pickImage';
import { openExternalUrl } from '../../lib/externalLink';
import { analytics } from '../../lib/analyticsEvents';
import { sanitize } from '../../lib/sanitize';
import { REGION } from '../../lib/regionConfig';
import {
  ArrowLeft, Bell, Shield, HelpCircle, LogOut, MessageCircle,
  ChevronRight, Globe, Star, Plus, Trash2, CheckCircle,
  Smartphone, X, ExternalLink, Copy, ThumbsUp,
  Eye, EyeOff, Check, Clock, MessageSquare, User, Link2,
  Mail, ArrowLeftRight, Moon, Wallet, Gift, Receipt, Info, ShieldCheck, Sparkles, Users,
} from 'lucide-react';
import { SiInstagram, SiX, SiTiktok } from 'react-icons/si';
import { compressImage } from '../../lib/compressImage';
import { withTimeoutFallback } from '../../lib/withTimeoutFallback';
import { Sentry } from '../../lib/sentry';
import { ImageCropperModal } from './ImageCropperModal';
import { ConfirmDialog } from './ConfirmDialog';
import { subdivisionsForCountry } from '../../lib/countrySubdivisions';
import { PhoneInput, COUNTRY_CODES } from './PhoneInput';
import { DEFAULT_COUNTRY, isPlausibleNationalNumber } from '../../lib/countries';
import { PickerField, PickerSheet } from './shared/PickerSheet';
import { appVersionLabel } from '../../lib/appVersion';
import { isMobileNativeForAiGate } from '../../lib/platform';
import { fetchDeletionBlockers, parseDeletionBlocked, deletionBlockerMessage } from '../../lib/accountDeletionBlockers';

interface SettingsScreenProps {
  currentUser: { id: string; email: string; full_name: string | null; role: string; username?: string; phone_number?: string; state?: string; vc_badge?: string; is_verified?: boolean } | null;
  onBack: () => void;
  onSignOut: () => void;
  // Signs out and lands directly on the login screen with "Forgot
  // Password" pre-selected -- used by Change Password's "don't remember
  // your current password" link. Optional/falls back to onSignOut so this
  // screen degrades gracefully if a caller doesn't wire it.
  onForgotPassword?: () => void;
  onNavigate?: (screen: string) => void;
  isDark: boolean;
  onToggleDark: () => void;
  // Device-local on/off switch for the SI bottom-nav destination (see
  // src/lib/ventsAiPreference.ts and BottomNav.tsx's siEnabled gate).
  // Both optional with safe fallbacks so this screen still renders (minus
  // the row) for any caller -- e.g. the QA harness -- that hasn't wired
  // them up.
  ventsAiEnabled?: boolean;
  onToggleVentsAi?: (enabled: boolean) => void;
  onProfileUpdated?: (fields: { full_name?: string; username?: string; bio?: string; phone_number?: string; avatar_url?: string; state?: string }) => void;
  // QA-harness-only deep link into a sub-screen (see qa-harness/main.tsx) --
  // real app callers never pass this, so subScreen still always starts at
  // the main list for every real navigation into Settings.
  initialSubScreen?: SubScreen;
}

type SubScreen = null | 'profile' | 'help' | 'change-password' | 'delete-account' | 'connected-accounts';


function Toggle({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <div
      onClick={() => onChange(!on)}
      style={{
        width: '44px',
        height: '26px',
        borderRadius: '13px',
        background: on ? '#7B2FBE' : '#1A1625',
        cursor: 'pointer',
        position: 'relative',
        transition: 'background 0.25s ease',
        flexShrink: 0,
      }}
    >
      <div
        style={{
          position: 'absolute',
          width: '20px',
          height: '20px',
          borderRadius: '50%',
          background: '#fff',
          top: '3px',
          left: on ? '21px' : '3px',
          transition: 'left 0.25s ease',
          boxShadow: '0 1px 4px rgba(0,0,0,0.3)',
        }}
      />
    </div>
  );
}

function SettingRow({
  icon: Icon,
  label,
  value,
  toggle,
  onToggle,
  onPress,
  accent = false,
  danger = false,
  testId,
  disabled = false,
}: {
  icon: React.ElementType;
  label: string;
  value?: string;
  toggle?: boolean;
  onToggle?: (v: boolean) => void;
  onPress?: () => void;
  accent?: boolean;
  danger?: boolean;
  testId?: string;
  disabled?: boolean;
}) {
  return (
    <div
      data-testid={testId}
      // Root cause of the Sign Out -> Forgot Password bug: this was
      // `onClick={onPress}`, which forwards React's click SyntheticEvent as
      // onPress's first argument. Every other row's onPress ignores that
      // extra argument, but Sign Out is wired straight through to
      // handleSignOut(toForgotPassword?: boolean) in App.tsx -- the leaked
      // event object landed in that boolean parameter and, being truthy,
      // made `if (toForgotPassword)` true, routing a plain Sign Out tap into
      // the Forgot Password flow. Explicitly calling onPress with no
      // arguments closes off this whole class of accidental-argument bugs
      // for every row, not just Sign Out.
      onClick={() => !disabled && onPress?.()}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '12px',
        width: '100%',
        padding: '14px 0',
        opacity: disabled ? 0.5 : 1,
        cursor: disabled ? 'default' : onPress || onToggle ? 'pointer' : 'default',
      }}
    >
      <div
        style={{
          width: '36px',
          height: '36px',
          borderRadius: '10px',
          background: danger ? 'rgba(239,68,68,0.1)' : 'rgba(123,47,190,0.15)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
        }}
      >
        <Icon size={17} color={danger ? '#EF4444' : '#7B2FBE'} />
      </div>
      <span style={{ flex: 1, color: danger ? '#EF4444' : '#FFFFFF', fontSize: '15px', fontWeight: 500 }}>
        {label}
      </span>
      {typeof toggle === 'boolean' && onToggle ? (
        <Toggle on={toggle} onChange={(v) => !disabled && onToggle(v)} />
      ) : value ? (
        <span style={{ color: '#94A3B8', fontSize: '13px' }}>{value}</span>
      ) : onPress ? (
        <ChevronRight size={16} color="#94A3B8" />
      ) : null}
    </div>
  );
}

// Same row layout/sizing as SettingRow, but with a brand-colored icon
// swatch (for platform recognition) instead of the fixed purple one.
function SocialRow({ icon: Icon, label, background, onPress }: { icon: React.ElementType; label: string; background: string; onPress: () => void }) {
  return (
    <div onClick={onPress} style={{ display: 'flex', alignItems: 'center', gap: '12px', width: '100%', padding: '14px 0', cursor: 'pointer' }}>
      <div style={{ width: '36px', height: '36px', borderRadius: '10px', background, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        <Icon size={16} color="#fff" />
      </div>
      <span style={{ flex: 1, color: '#FFFFFF', fontSize: '15px', fontWeight: 500 }}>{label}</span>
      <ChevronRight size={16} color="#94A3B8" />
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{ marginBottom: '8px' }}>
      <p style={{ color: '#94A3B8', fontSize: '12px', fontWeight: 600, letterSpacing: '0.5px', textTransform: 'uppercase', marginBottom: '2px', paddingLeft: '4px' }}>
        {title}
      </p>
      <div style={{ background: '#090514', border: '1px solid rgba(255,255,255,0.05)', borderRadius: '16px', padding: '0 14px' }}>
        {children}
      </div>
    </div>
  );
}

function Divider() {
  return <div style={{ height: '1px', background: 'rgba(255,255,255,0.05)' }} />;
}

function SubHeader({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: 'calc(20px + env(safe-area-inset-top)) 16px 14px', borderBottom: '1px solid rgba(255,255,255,0.06)', position: 'relative' }}>
      <button onClick={onBack} style={{ background: '#090514', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '50%', width: '34px', height: '34px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flexShrink: 0, position: 'relative', zIndex: 1 }}>
        <ArrowLeft size={15} color="#C4C9E0" />
      </button>
      <h2 style={{ color: '#F0F0FF', fontSize: '17px', fontWeight: 700, position: 'absolute', left: 0, right: 0, textAlign: 'center', pointerEvents: 'none' }}>{title}</h2>
      <div style={{ width: '34px', flexShrink: 0 }} />
    </div>
  );
}

// ── Sub-screens ──────────────────────────────────────────────────

// Never surface a raw DB/RLS/network error to the user — this is what's
// shown instead, no matter what actually failed underneath.
const VERIFICATION_UPLOAD_ERROR = "We couldn't upload your certificate. Please try again or contact support if the issue continues.";

// Client-side upload validation (Task 8). The storage bucket also enforces a
// hard 50MB cap server-side, but validating type + size here gives the user
// instant feedback and avoids wasting an upload round-trip on a bad file.
const MAX_CAC_FILE_BYTES = 10 * 1024 * 1024; // 10MB — a CAC certificate scan
const ACCEPTED_CAC_MIME = /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/i;
const ACCEPTED_CAC_EXT = /\.(jpe?g|png|webp|heic|heif|pdf)$/i;
// Returns an error string if the file is invalid, or null if it's acceptable.
function validateCacFile(file: File): string | null {
  const typeOk = ACCEPTED_CAC_MIME.test(file.type) || (!file.type && ACCEPTED_CAC_EXT.test(file.name));
  if (!typeOk) return 'Please upload an image (JPG/PNG) or a PDF document.';
  if (file.size > MAX_CAC_FILE_BYTES) return 'File is too large. Please upload a document under 10MB.';
  if (file.size === 0) return 'That file appears to be empty. Please choose another.';
  return null;
}

// Real byte-level upload progress via XHR (fetch has no upload progress
// event). Uploads straight to Supabase Storage's REST endpoint for the
// verification-docs bucket; the storage.objects RLS policy (see
// supabase/migrations/0019_verification_docs_storage_policies.sql) is what
// actually authorizes this write for the signed-in user. Resolves with the
// bucket-relative object key (not a full URL) — matching the format
// document_url already stores for previously-migrated rows, since this
// private bucket is read back via a signed URL generated from that key
// (see the Admin Console's Verification screen), not a
// directly-fetchable public URL.
function uploadVerificationCertificate(file: File, token: string, onProgress: (pct: number) => void): Promise<string> {
  // Direct upload, outside the Supabase client: refuse it on a read-only Preview.
  if (__VENTS_PREVIEW_READ_ONLY__) return Promise.reject(new Error(PREVIEW_READ_ONLY_MESSAGE));
  return new Promise((resolve, reject) => {
    const key = `${crypto.randomUUID()}-${file.name}`;
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${import.meta.env.VITE_SUPABASE_URL}/storage/v1/object/verification-docs/${encodeURIComponent(key)}`);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('apikey', import.meta.env.VITE_SUPABASE_ANON_KEY);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(`verification-docs/${key}`);
      } else {
        let data: any = null;
        try { data = JSON.parse(xhr.responseText); } catch { /* non-JSON error body */ }
        reject(new Error(`verification_upload_failed:${xhr.status}:${data?.error || data?.message || 'unknown'}`));
      }
    };
    xhr.onerror = () => reject(new Error('verification_upload_failed:network'));
    xhr.send(file);
  });
}

// Deliberate, curated business-rule messages submit_organizer_verification
// raises on purpose (see migrations/20260716175945_organizer-verification-
// workflow-v2.sql) — safe to show verbatim. Anything else (a genuine bug, an
// RLS error, a network failure) falls back to a generic friendly message.
const VERIFICATION_SUBMIT_ERROR = "We couldn't submit your verification request. Please try again or contact support if the issue continues.";
const KNOWN_VERIFICATION_RPC_ERRORS = new Set([
  'Business name is required', 'CAC number is required', 'Business address is required',
  'Your name is required', 'A valid registration date is required', 'A valid business email is required',
  'Business phone is required', 'A verification document is required',
  'Only organizers can request brand verification', 'You already have a pending verification request',
  'Not authenticated', "organizer_type must be 'individual' or 'business'", 'A valid country is required',
  'A valid NIN is required', 'NIN must be 11 digits', 'Unsupported identity document type for Nigeria',
]);

interface VerificationRow {
  request_id: string; status: 'pending' | 'approved' | 'rejected'; admin_note: string | null;
  created_at: string; reviewed_at: string | null;
  organizer_type: 'individual' | 'business'; country: string;
  company_name: string | null; cac_number: string | null; owner_name: string; registration_date: string | null;
  business_email: string | null; business_phone: string | null; business_address: string | null;
  identity_id_type: string | null; identity_id_number: string | null;
  document_url: string;
}

// Professional "Verification Pending" status page (Task 4) — business name,
// submission date, status, estimated review time, a friendly reference ID
// derived from the request UUID, and a Contact Support action.
function VerificationPendingCard({ v, onContactSupport }: { v: VerificationRow; onContactSupport?: () => void }) {
  const refId = `VER-${v.request_id.slice(0, 8).toUpperCase()}`;
  const submittedDate = new Date(v.created_at).toLocaleDateString('en-NG', { dateStyle: 'medium' });
  const rows: { label: string; value: string; color?: string; mono?: boolean }[] = [
    v.organizer_type === 'individual'
      ? { label: 'Name', value: v.owner_name }
      : { label: 'Business Name', value: v.company_name || v.owner_name },
    { label: 'Submission Date', value: submittedDate },
    { label: 'Status', value: 'Pending Review', color: '#F59E0B' },
    { label: 'Estimated Review Time', value: '1–3 business days' },
    { label: 'Verification Reference ID', value: refId, mono: true },
  ];
  return (
    <div style={{ marginTop: '12px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '10px', padding: '28px 20px 22px', background: 'transparent', borderRadius: '20px', border: '1px solid rgba(168,85,247,0.2)' }}>
        <div style={{ width: '56px', height: '56px', borderRadius: '50%', background: 'rgba(245,158,11,0.12)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <Clock size={28} color="#F59E0B" />
        </div>
        <p style={{ color: '#F0F0FF', fontSize: '18px', fontWeight: 800, margin: 0, fontFamily: 'Manrope, sans-serif' }}>Verification Pending</p>
        <p style={{ color: '#8B8FA8', fontSize: '13px', margin: 0, lineHeight: 1.5, maxWidth: '280px' }}>
          Your brand verification request is under review. We'll email you once a decision is made.
        </p>
      </div>

      <div style={{ background: '#090514', border: '1px solid rgba(255,255,255,0.06)', borderRadius: '16px', padding: '4px 16px' }}>
        {rows.map((row, i) => (
          <div key={row.label} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '14px 0', borderBottom: i < rows.length - 1 ? '1px solid rgba(255,255,255,0.05)' : 'none', gap: '12px' }}>
            <span style={{ color: '#8B8FA8', fontSize: '13px', flexShrink: 0 }}>{row.label}</span>
            <span style={{ color: row.color || '#F0F0FF', fontSize: '13px', fontWeight: 700, fontFamily: row.mono ? 'ui-monospace, monospace' : 'inherit', textAlign: 'right' }}>{row.value}</span>
          </div>
        ))}
      </div>

      {onContactSupport && (
        <button
          onClick={onContactSupport}
          style={{ width: '100%', padding: '14px', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '14px', color: '#C4C9E0', fontSize: '14px', fontWeight: 700, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px' }}
        >
          <MessageSquare size={16} /> Contact Support
        </button>
      )}
    </div>
  );
}

export function CACVerificationScreen({ currentUser, onBack, onContactSupport }: { currentUser: any; onBack: () => void; onContactSupport?: () => void }) {
  const [status, setStatus] = useState<'loading' | 'form' | 'pending' | 'rejected'>('loading');
  const [verification, setVerification] = useState<VerificationRow | null>(null);
  const [showSuccess, setShowSuccess] = useState(false);

  // Individual vs. registered business -- previously this screen only
  // ever submitted a CAC/business request. Defaults to 'individual' since
  // most organizers hosting events on VENTS aren't registered companies;
  // business is an explicit, deliberate choice.
  const [organizerType, setOrganizerType] = useState<'individual' | 'business'>('individual');
  // Defaults from the account's country (set at signup) but stays fully
  // editable -- a verification's country need not match users.country,
  // and this write never touches users.country itself.
  const [country, setCountry] = useState<string>(currentUser?.country || DEFAULT_COUNTRY.iso);
  const [companyName, setCompanyName] = useState('');
  const [cacNumber, setCacNumber] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [registrationDate, setRegistrationDate] = useState('');
  const [businessEmail, setBusinessEmail] = useState('');
  const [businessPhone, setBusinessPhone] = useState('');
  const [phoneCountryCode, setPhoneCountryCode] = useState<string>(REGION.phoneCountryCode);
  const [businessAddress, setBusinessAddress] = useState('');
  const [nin, setNin] = useState('');
  const [showCountryPicker, setShowCountryPicker] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Guards against setState after unmount (the success overlay's timer, or a
  // slow upload/RPC that resolves after the user has navigated away) — no
  // memory leaks / "setState on unmounted component" warnings (Task 9).
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  const todayStr = new Date().toISOString().slice(0, 10);

  // Validate the chosen certificate immediately on selection (Task 8), before
  // it's ever uploaded, so a wrong type/oversize file is caught up front.
  const handleFileSelect = useCallback((f: File | null) => {
    setError('');
    if (!f) { setFile(null); return; }
    const problem = validateCacFile(f);
    if (problem) { setError(problem); setFile(null); return; }
    setFile(f);
  }, []);

  const inputStyle: React.CSSProperties = {
    width: '100%',
    background: '#090514',
    border: '1px solid rgba(255,255,255,0.08)',
    borderRadius: '12px',
    padding: '12px 14px',
    color: '#F0F0FF',
    fontSize: '14px',
    outline: 'none',
    fontFamily: 'Manrope, sans-serif',
    boxSizing: 'border-box',
  };

  const loadLatest = useCallback(async () => {
    if (!currentUser?.id) return;
    try {
      const { data } = await supabase.rpc('my_latest_organizer_verification' as any);
      const row = Array.isArray(data) ? data[0] : data;
      if (row?.status === 'pending' || row?.status === 'rejected') {
        setVerification(row as VerificationRow);
        setStatus(row.status);
        return;
      }
      setStatus('form');
    } catch {
      setStatus('form');
    }
  }, [currentUser?.id]);

  useEffect(() => { loadLatest(); }, [loadLatest]);

  // What's actually required is country/type-conditional -- mirrors the
  // exact branches submit_organizer_verification() enforces server-side
  // (see 0037_organizer_verification_country_aware.sql), so a rejected
  // submission never reaches the network with a confusing generic error.
  const isNigeriaIndividual = organizerType === 'individual' && country === 'NG';
  const requiresCac = organizerType === 'business' && country === 'NG';

  const handleSubmit = async () => {
    setError('');
    // 1. Validate every field before touching the network.
    if (!ownerName.trim()) { setError('Your name is required.'); return; }
    if (!file) { setError('Please upload your verification document.'); return; }

    if (organizerType === 'business') {
      if (!companyName.trim()) { setError('Business name is required.'); return; }
      if (requiresCac && !cacNumber.trim()) { setError('CAC registration number is required.'); return; }
      if (!businessAddress.trim()) { setError('Business address is required.'); return; }
      if (!registrationDate) { setError('Registration date is required.'); return; }
      if (registrationDate > todayStr) { setError('Registration date cannot be in the future.'); return; }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(businessEmail.trim())) { setError('A valid business email is required.'); return; }
      if (businessPhone.replace(/\D/g, '').length < 6) { setError('A valid business phone number is required.'); return; }
    } else if (isNigeriaIndividual) {
      if (!/^\d{11}$/.test(nin.trim())) { setError('A valid 11-digit NIN is required.'); return; }
    }

    setSubmitting(true);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const token = sessionData.session?.access_token;
      if (!token) throw new Error('Session expired. Please sign out and back in.');

      // Financial-hardening: this upload went straight to the Storage REST
      // endpoint via raw XHR with no VENTS-side count limit at all. Same
      // check_media_upload_rate_limit RPC every other upload path uses,
      // checked before the XHR fires.
      const { error: limitError } = await supabase.rpc('check_media_upload_rate_limit');
      if (limitError) {
        setError(uploadAllowanceError(limitError).message);
        setSubmitting(false);
        return;
      }

      // 2. Upload the certificate (real progress shown throughout) → get
      // back its secure storage key. Upload failures are never shown raw.
      setUploading(true);
      setUploadProgress(0);
      let documentUrl: string;
      try {
        documentUrl = await withTimeoutFallback(
          uploadVerificationCertificate(file, token, setUploadProgress),
          { timeoutMs: 20000, timeoutMessage: 'verification_upload_failed:timeout' }
        );
      } catch (uploadErr) {
        Sentry.captureException(uploadErr, { tags: { feature: 'organizer-verification-upload' }, extra: { userId: currentUser?.id } });
        setError(VERIFICATION_UPLOAD_ERROR);
        return;
      } finally {
        setUploading(false);
      }

      // 3. Save that URL directly into the organizer's verification record
      // (status defaults to 'pending'; the RPC also blocks duplicate
      // pending submissions server-side). Business-only fields are sent
      // as undefined (-> SQL NULL) for an individual submission, and vice
      // versa -- the RPC itself enforces which are actually required for
      // this organizer_type/country combination.
      const { error: rpcError } = await supabase.rpc('submit_organizer_verification' as any, {
        p_organizer_type: organizerType,
        p_country: country,
        p_owner_name: ownerName.trim(),
        p_document_url: documentUrl,
        p_company_name: organizerType === 'business' ? companyName.trim() : undefined,
        p_cac_number: organizerType === 'business' ? cacNumber.trim() : undefined,
        p_business_address: organizerType === 'business' ? businessAddress.trim() : undefined,
        p_registration_date: organizerType === 'business' ? registrationDate : undefined,
        p_business_email: organizerType === 'business' ? businessEmail.trim() : undefined,
        p_business_phone: organizerType === 'business' ? `${phoneCountryCode}${businessPhone.replace(/\D/g, '')}` : undefined,
        p_identity_id_type: isNigeriaIndividual ? 'NIN' : undefined,
        p_identity_id_number: isNigeriaIndividual ? nin.trim() : undefined,
      });
      if (rpcError) throw rpcError;
      analytics.organizerVerificationSubmitted();

      // 4. Success confirmation, then land on the Pending status page.
      if (!mountedRef.current) return;
      setShowSuccess(true);
      await loadLatest();
      setTimeout(() => { if (mountedRef.current) setShowSuccess(false); }, 1800);
    } catch (err: any) {
      const msg = err?.message || '';
      Sentry.captureException(err, { tags: { feature: 'organizer-verification-submit' }, extra: { userId: currentUser?.id } });
      setError(KNOWN_VERIFICATION_RPC_ERRORS.has(msg) ? msg : VERIFICATION_SUBMIT_ERROR);
    } finally {
      setSubmitting(false);
    }
  };

  // Plain JSX (not a nested component function) — this is the actual fix for
  // the keyboard-dismiss-on-every-keystroke bug. The previous implementation
  // declared `function CACForm() { ... }` INSIDE this component's body and
  // rendered it as `<CACForm />`. Every keystroke updates state here, which
  // re-renders CACVerificationScreen, which re-creates a BRAND NEW CACForm
  // function value each time — React treats a new function/component
  // reference as a different component type, so the reconciler unmounted and
  // remounted the entire input subtree (and its DOM nodes) on every single
  // keystroke, which is exactly what drops focus and dismisses the mobile
  // keyboard. Inlined `<input>`/`<textarea>` elements are plain DOM tags, not
  // components — their "type" is the stable string 'input'/'textarea', so
  // React patches attributes in place across renders instead of remounting.
  const form = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', marginTop: status === 'form' ? '8px' : 0 }}>
      <p style={{ color: '#8B8FA8', fontSize: '13px', lineHeight: 1.5, margin: 0 }}>
        Verify yourself or your business with Vents to unlock a verified badge on your organizer profile — helping attendees trust your events.
      </p>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
        <label style={{ color: '#8B8FA8', fontSize: '12px', fontWeight: 600 }}>Verifying as</label>
        {/* ROOT CAUSE of the horizontal-overflow bug on this screen: `flex: 1`
            alone does not let a flex child shrink below its own content's
            intrinsic (min-content) width -- the browser default is
            `min-width: auto`, not 0. Two buttons each needing enough width
            to fit "Individual Organizer"/"Registered Business" on one line
            forced this row (and the whole scroll container, since nothing
            above constrained it either) wider than a narrow iPhone's
            viewport. `minWidth: 0` on each flex child is the actual fix --
            letting them shrink and their text wrap onto two lines instead of
            pushing the layout sideways. */}
        <div style={{ display: 'flex', gap: '8px', minWidth: 0 }}>
          {(['individual', 'business'] as const).map(t => (
            <button
              key={t} type="button" onClick={() => setOrganizerType(t)}
              style={{
                flex: 1, minWidth: 0, padding: '12px 8px', borderRadius: '12px', fontSize: '13px', fontWeight: 700, cursor: 'pointer',
                background: organizerType === t ? '#7B2FBE' : '#090514',
                border: organizerType === t ? 'none' : '1px solid rgba(255,255,255,0.08)',
                color: '#fff',
                lineHeight: 1.3,
              }}
            >
              {t === 'individual' ? 'Individual Organizer' : 'Registered Business'}
            </button>
          ))}
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
        <label style={{ color: '#8B8FA8', fontSize: '12px', fontWeight: 600 }}>Country</label>
        <PickerField
          value={COUNTRY_CODES.find(c => c.iso === country)?.name || ''}
          placeholder="Select country"
          onOpen={() => setShowCountryPicker(true)}
        />
      </div>

      {organizerType === 'business' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <label style={{ color: '#8B8FA8', fontSize: '12px', fontWeight: 600 }}>Business Legal Registered Name</label>
          <input value={companyName} onChange={e => setCompanyName(e.target.value)} placeholder="e.g. Vents Events Ltd" style={inputStyle} />
        </div>
      )}

      {requiresCac && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <label style={{ color: '#8B8FA8', fontSize: '12px', fontWeight: 600 }}>CAC Registration Number</label>
          <input value={cacNumber} onChange={e => setCacNumber(e.target.value)} placeholder="e.g. RC1234567" style={inputStyle} />
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
        <label style={{ color: '#8B8FA8', fontSize: '12px', fontWeight: 600 }}>{organizerType === 'business' ? 'Owner / Director Full Name' : 'Full Name'}</label>
        <input value={ownerName} onChange={e => setOwnerName(e.target.value)} placeholder="e.g. Jane Doe" style={inputStyle} />
      </div>

      {isNigeriaIndividual && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <label style={{ color: '#8B8FA8', fontSize: '12px', fontWeight: 600 }}>NIN (National Identification Number)</label>
          <input
            value={nin} onChange={e => setNin(e.target.value.replace(/\D/g, '').slice(0, 11))}
            placeholder="11-digit NIN" inputMode="numeric" style={inputStyle}
          />
        </div>
      )}

      {organizerType === 'individual' && !isNigeriaIndividual && (
        <p style={{ color: '#8B8FA8', fontSize: '12px', lineHeight: 1.5, margin: 0 }}>
          We don't have a specific ID requirement for {COUNTRY_CODES.find(c => c.iso === country)?.name || 'your country'} yet — upload a government-issued ID or other proof of identity below.
        </p>
      )}

      {organizerType === 'business' && (
        <>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <label style={{ color: '#8B8FA8', fontSize: '12px', fontWeight: 600 }}>Registration Date</label>
            <input
              type="date" value={registrationDate} max={todayStr}
              onChange={e => setRegistrationDate(e.target.value)}
              style={{ ...inputStyle, colorScheme: 'dark' }}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <label style={{ color: '#8B8FA8', fontSize: '12px', fontWeight: 600 }}>Business Email</label>
            <input type="email" value={businessEmail} onChange={e => setBusinessEmail(e.target.value)} placeholder="business@yourcompany.com" style={inputStyle} />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <label style={{ color: '#8B8FA8', fontSize: '12px', fontWeight: 600 }}>Business Phone</label>
            <PhoneInput countryCode={phoneCountryCode} onCountryCodeChange={setPhoneCountryCode} value={businessPhone} onChange={setBusinessPhone} placeholder="801 234 5678" height={45} />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <label style={{ color: '#8B8FA8', fontSize: '12px', fontWeight: 600 }}>Official Business Address</label>
            <textarea value={businessAddress} onChange={e => setBusinessAddress(e.target.value)} rows={3} style={{ ...inputStyle, resize: 'none', fontFamily: 'inherit' }} />
          </div>
        </>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
        <label style={{ color: '#8B8FA8', fontSize: '12px', fontWeight: 600 }}>
          {organizerType === 'business' ? 'Certificate of Incorporation' : 'Government-issued ID'}
        </label>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf"
          onChange={e => handleFileSelect(e.target.files?.[0] || null)}
          style={{ display: 'none' }}
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={uploading || submitting}
          style={{ width: '100%', background: 'rgba(255,255,255,0.07)', border: '1px dashed rgba(255,255,255,0.2)', borderRadius: '12px', padding: '16px', color: file ? '#10B981' : '#8B8FA8', fontSize: '13px', cursor: (uploading || submitting) ? 'not-allowed' : 'pointer', textAlign: 'center' }}
        >
          {file ? `✓ ${file.name}` : 'Tap to upload document (image or PDF)'}
        </button>

        {uploading && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '2px' }}>
            <div style={{ width: '100%', height: '6px', borderRadius: '3px', background: 'rgba(255,255,255,0.08)', overflow: 'hidden' }}>
              <div
                style={{
                  width: `${uploadProgress}%`, height: '100%', borderRadius: '3px',
                  background: '#8E5CF7',
                  transition: 'width 0.2s ease',
                }}
              />
            </div>
            <span style={{ color: '#8B8FA8', fontSize: '11px' }}>Uploading certificate… {uploadProgress}%</span>
          </div>
        )}
      </div>

      {error && <p style={{ color: '#EF4444', fontSize: '12px', margin: 0 }}>{error}</p>}

      <button
        onClick={handleSubmit}
        disabled={submitting}
        style={{ marginTop: '4px', width: '100%', height: '48px', borderRadius: '14px', background: '#7B2FBE', border: 'none', color: '#fff', fontSize: '15px', fontWeight: 700, cursor: submitting ? 'wait' : 'pointer', opacity: submitting ? 0.7 : 1 }}
      >
        {uploading ? `Uploading… ${uploadProgress}%` : submitting ? 'Submitting…' : 'Submit for Verification'}
      </button>
    </div>
  );

  return (
    <div style={{ background: '#020005', width: '100%', height: '100%', display: 'flex', flexDirection: 'column', position: 'relative' }}>
      <style>{`@keyframes vfFadeIn { from { opacity: 0; } to { opacity: 1; } }`}</style>
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: 'calc(20px + env(safe-area-inset-top)) 16px 14px' }}>
        <button onClick={onBack} style={{ background: '#090514', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '50%', width: '36px', height: '36px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
          <ArrowLeft size={16} color="#C4C9E0" />
        </button>
        <h1 style={{ color: '#FFFFFF', fontSize: '20px', fontWeight: 700 }}>Get Verified</h1>
      </div>

      {showSuccess && (
        <div style={{ position: 'absolute', inset: 0, background: 'rgba(2,0,5,0.94)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '16px', zIndex: 10, animation: 'vfFadeIn .25s ease' }}>
          <div style={{ width: '64px', height: '64px', borderRadius: '50%', background: 'rgba(16,185,129,0.15)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <CheckCircle size={36} color="#10B981" />
          </div>
          <p style={{ color: '#F0F0FF', fontSize: '17px', fontWeight: 800, margin: 0 }}>Request Submitted!</p>
          <p style={{ color: '#8B8FA8', fontSize: '13px', margin: 0 }}>Your certificate is now under review.</p>
        </div>
      )}

      <div style={{ flex: 1, overflowY: 'auto', padding: '4px 16px calc(40px + env(safe-area-inset-bottom))', minWidth: 0, WebkitOverflowScrolling: 'touch' }}>
        {status === 'loading' && (
          <p style={{ color: '#8B8FA8', fontSize: '13px', textAlign: 'center', marginTop: '40px' }}>Loading…</p>
        )}

        {status === 'pending' && verification && (
          <VerificationPendingCard v={verification} onContactSupport={onContactSupport} />
        )}

        {status === 'rejected' && (
          <div style={{ marginTop: '8px' }}>
            <div style={{ background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.25)', borderRadius: '16px', padding: '16px', marginBottom: '20px' }}>
              <p style={{ color: '#EF4444', fontSize: '13px', fontWeight: 700, margin: '0 0 6px' }}>Previous request not approved</p>
              {verification?.admin_note && <p style={{ color: '#C4C9E0', fontSize: '13px', margin: 0, lineHeight: 1.5 }}>{verification.admin_note}</p>}
            </div>
            <p style={{ color: '#8B8FA8', fontSize: '13px', marginBottom: '16px' }}>You can submit a new request below.</p>
            {form}
          </div>
        )}

        {status === 'form' && form}
      </div>

      {showCountryPicker && (
        <PickerSheet
          title="Select Country"
          options={COUNTRY_CODES.map(c => ({ value: c.iso, label: c.name }))}
          value={country}
          onSelect={(v) => { setCountry(v); setShowCountryPicker(false); }}
          onClose={() => setShowCountryPicker(false)}
        />
      )}
    </div>
  );
}

function ProfileDetailsScreen({ currentUser, onBack, onProfileUpdated, onDeleteAccount, onOpenConnectedAccounts }: { currentUser: any; onBack: () => void; onProfileUpdated?: (fields: any) => void; onDeleteAccount?: () => void; onOpenConnectedAccounts?: () => void }) {
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const [bio, setBio] = useState('');
  // Raw national-number digits only — country dial code tracked separately.
  const [phone, setPhone] = useState('');
  const [phoneCountryCode, setPhoneCountryCode] = useState<string>(REGION.phoneCountryCode);
  const [stateValue, setStateValue] = useState('');
  const [showStateModal, setShowStateModal] = useState(false);
  // Unset (legacy pre-country-column accounts) defaults to Nigeria, since
  // every account that predates users.country was signed up Nigeria-only --
  // an accurate historical fallback, not an invented one. A curated
  // subdivision list only exists for a few countries (countrySubdivisions.ts);
  // any other account falls back to a free-text field.
  const accountSubdivisions = subdivisionsForCountry(currentUser?.country || 'NG');
  const [avatarUrl, setAvatarUrl] = useState('');
  const [coverUrl, setCoverUrl] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const coverInputRef = useRef<HTMLInputElement>(null);

  const [cropImageSrc, setCropImageSrc] = useState<string | null>(null);
  const [coverCropSrc, setCoverCropSrc] = useState<string | null>(null);
  // Holds the already-cropped blob after a failed upload so "Retry" can
  // re-attempt the same processed image instead of forcing the user back
  // through picking and cropping from scratch.
  const [pendingAvatarBlob, setPendingAvatarBlob] = useState<Blob | null>(null);
  const [pendingCoverBlob, setPendingCoverBlob] = useState<Blob | null>(null);
  const [usernameChecking, setUsernameChecking] = useState(false);
  const [usernameAvailable, setUsernameAvailable] = useState<boolean | null>(null);

  useEffect(() => {
    if (!username.trim()) {
      setUsernameAvailable(null);
      return;
    }
    const cleanUsername = username.trim().toLowerCase();
    if (cleanUsername === currentUser?.username?.toLowerCase()) {
      setUsernameAvailable(true);
      return;
    }

    setUsernameChecking(true);
    const delayDebounceFn = setTimeout(async () => {
      try {
        const { data, error } = await supabase
          .from('users')
          .select('id')
          .eq('username', cleanUsername)
          .maybeSingle();

        if (error) throw error;
        if (data) {
          setUsernameAvailable(false);
        } else {
          setUsernameAvailable(true);
        }
      } catch (err) {
        console.error("Failed to check username availability:", err);
        Sentry.captureException(err);
      } finally {
        setUsernameChecking(false);
      }
    }, 500);

    return () => clearTimeout(delayDebounceFn);
  }, [username, currentUser]);

  useEffect(() => {
    async function loadProfile() {
      if (!currentUser?.id) return;
      try {
        const { data, error } = await supabase
          .from('users')
          .select('*')
          .eq('id', currentUser.id)
          .maybeSingle();

        if (error) throw error;
        if (data) {
          setName(data.full_name || '');
          setUsername(data.username || '');
          setBio(data.bio || '');
          {
            const storedPhone: string = data.phone_number || '';
            const matchedCountry = COUNTRY_CODES.find((c) => storedPhone.startsWith(c.code));
            if (matchedCountry) {
              setPhoneCountryCode(matchedCountry.code);
              setPhone(storedPhone.slice(matchedCountry.code.length));
            } else {
              setPhone(storedPhone.replace(/\D/g, ''));
            }
          }
          setStateValue(data.state || '');
          setAvatarUrl(data.avatar_url || '');
          setCoverUrl(data.cover_url || '');
        }
      } catch (err) {
        console.error("Failed to load profile:", err);
        Sentry.captureException(err);
      } finally {
        setLoading(false);
      }
    }
    loadProfile();
  }, [currentUser]);

  const closeCropper = useCallback(() => {
    setCropImageSrc((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
  }, []);

  const closeCoverCropper = useCallback(() => {
    setCoverCropSrc((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
  }, []);

  const processAvatarFile = (file: File) => {
    if (!currentUser?.id) return;
    // Cover photos already had this guard (below); avatars didn't, so an
    // extreme-size original (some phone cameras produce 20-50MB raw
    // photos) could reach the cropper/canvas compression step uncapped.
    if (file.size > 15 * 1024 * 1024) { setErrorMessage('Photo must be under 15MB.'); return; }
    setErrorMessage(null);
    setCropImageSrc(URL.createObjectURL(file));
  };
  const handleUploadPhoto = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) processAvatarFile(file);
  };
  const openAvatarPicker = async () => {
    const native = await pickImage();
    if (native) { processAvatarFile(native); return; }
    fileInputRef.current?.click();
  };

  const handleCropComplete = async (croppedBlob: Blob, isRetry = false) => {
    if (!currentUser?.id) return;
    if (!isRetry) closeCropper();
    // Kept for the duration of the attempt so a failure can offer "Retry"
    // against this exact already-cropped image instead of forcing the user
    // back through picking and cropping again.
    setPendingAvatarBlob(croppedBlob);
    setSaving(true);
    setErrorMessage(null);
    try {
      await getAuthToken();
      // Financial-hardening: same check_media_upload_rate_limit RPC every
      // other upload path in this codebase uses (30/hr/user), called
      // before any compression/network work -- this path had none at all.
      const { error: limitError } = await supabase.rpc('check_media_upload_rate_limit');
      if (limitError) throw uploadAllowanceError(limitError);
      const { blob: compressed, mimeType, extension } = await compressImage(croppedBlob);
      const croppedFile = new File([compressed], `avatar.${extension}`, { type: mimeType });
      const key = `${crypto.randomUUID()}.${extension}`;
      // 30s, not the 8s default -- this is a real network upload (not a
      // quick RPC/canvas op), and compressImage can fall back to the
      // original, uncompressed file (several MB from a phone camera) if
      // canvas compression itself times out or fails, so this needs
      // headroom for a slow connection carrying a genuinely large file.
      const { error: uploadError } = await withTimeoutFallback(
        supabase.storage.from('avatars').upload(key, croppedFile, { contentType: mimeType, upsert: false }),
        { timeoutMs: 30000, timeoutMessage: 'Photo upload is taking too long. Please check your connection and try again.' }
      );
      if (uploadError) throw new Error(`Upload failed: ${uploadError.message}`);
      const { data: urlData } = supabase.storage.from('avatars').getPublicUrl(key);
      const url: string | null = urlData?.publicUrl ?? null;
      if (url) {
        setAvatarUrl(url);
        const { error: updateError } = await supabase
          .from('users')
          .update({ avatar_url: url })
          .eq('id', currentUser.id);
        if (updateError) throw updateError;
        if (onProfileUpdated) {
          onProfileUpdated({ avatar_url: url });
        }
        setSaved(true);
        setTimeout(() => setSaved(false), 2500);
      }
      setPendingAvatarBlob(null);
    } catch (err: any) {
      setErrorMessage(err.message || "Failed to upload photo");
    } finally {
      setSaving(false);
    }
  };

  // Reuses the same DB write handleCropComplete ends with (users.avatar_url
  // + onProfileUpdated), just skipping the whole upload/crop pipeline --
  // there's nothing to upload, so no storage/compress/crop step is needed.
  const [removingAvatar, setRemovingAvatar] = useState(false);
  const handleRemoveAvatar = async () => {
    if (!currentUser?.id || removingAvatar) return;
    setRemovingAvatar(true);
    setErrorMessage(null);
    try {
      const { error: updateError } = await supabase
        .from('users')
        .update({ avatar_url: null })
        .eq('id', currentUser.id);
      if (updateError) throw updateError;
      setAvatarUrl('');
      if (onProfileUpdated) {
        onProfileUpdated({ avatar_url: undefined });
      }
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (err: any) {
      setErrorMessage(err.message || 'Failed to remove photo');
    } finally {
      setRemovingAvatar(false);
    }
  };

  const processCoverFile = (file: File) => {
    if (file.size > 15 * 1024 * 1024) { setErrorMessage('Cover photo must be under 15MB.'); return; }
    setCoverCropSrc(URL.createObjectURL(file));
    if (coverInputRef.current) coverInputRef.current.value = '';
  };
  const handleCoverUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) processCoverFile(file);
  };
  const openCoverPicker = async () => {
    const native = await pickImage();
    if (native) { processCoverFile(native); return; }
    coverInputRef.current?.click();
  };

  const handleCoverCropComplete = async (croppedBlob: Blob, isRetry = false) => {
    if (!currentUser?.id) return;
    if (!isRetry) closeCoverCropper();
    setPendingCoverBlob(croppedBlob);
    setSaving(true);
    setErrorMessage(null);
    try {
      await getAuthToken();
      // Financial-hardening: same check as the avatar path above.
      const { error: limitError } = await supabase.rpc('check_media_upload_rate_limit');
      if (limitError) throw uploadAllowanceError(limitError);
      const { blob: compressedCover, mimeType, extension } = await compressImage(croppedBlob);
      const croppedFile = new File([compressedCover], `cover.${extension}`, { type: mimeType });
      const key = `${crypto.randomUUID()}.${extension}`;
      // 30s, not the 8s default -- same reasoning as the avatar path above.
      const { error: uploadError } = await withTimeoutFallback(
        supabase.storage.from('avatars').upload(key, croppedFile, { contentType: mimeType, upsert: false }),
        { timeoutMs: 30000, timeoutMessage: 'Cover photo upload is taking too long. Please check your connection and try again.' }
      );
      if (uploadError) throw new Error(`Upload failed: ${uploadError.message}`);
      const { data: urlData } = supabase.storage.from('avatars').getPublicUrl(key);
      const url: string | null = urlData?.publicUrl ?? null;
      if (url) {
        setCoverUrl(url);
        const { error: updateError } = await supabase
          .from('users')
          .update({ cover_url: url })
          .eq('id', currentUser.id);
        if (updateError) throw updateError;
        setSaved(true);
        setTimeout(() => setSaved(false), 2500);
      }
      setPendingCoverBlob(null);
    } catch (err: any) {
      setErrorMessage(err.message || 'Failed to upload cover photo');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveProfile = async () => {
    if (!currentUser?.id) return;
    setSaving(true);
    setErrorMessage(null);
    try {
      if (username.trim().length < 3) {
        throw new Error("Username must be at least 3 characters.");
      }
      if (usernameAvailable === false) {
        throw new Error("Username is already taken.");
      }

      const rawDigits = phone.replace(/\D/g, '').replace(/^0+/, '');
      // null, not '' -- phone_number is UNIQUE-constrained, and Postgres
      // treats an empty string as a real, comparable value (unlike NULL,
      // which is exempt from uniqueness checks). Two different users who
      // both leave their phone blank previously collided on that shared
      // '' value, surfacing a raw "duplicate key" error to the second one
      // to save, even though neither was actually claiming a phone number.
      let cleanPhone: string | null = null;
      if (rawDigits) {
        cleanPhone = phoneCountryCode + rawDigits;
        if (phoneCountryCode === REGION.phoneCountryCode) {
          if (!REGION.phoneRegex.test(cleanPhone)) {
            throw new Error("Please enter a valid Nigerian phone number (+234 format).");
          }
        } else {
          // Every other country: same plausible-digit-count check used at
          // signup (src/lib/countries.ts) — previously this branch did no
          // validation at all for any non-Nigerian number.
          const selectedCountry = COUNTRY_CODES.find((c) => c.code === phoneCountryCode) || DEFAULT_COUNTRY;
          if (!isPlausibleNationalNumber(rawDigits, selectedCountry)) {
            throw new Error(`Please enter a valid ${selectedCountry.name} phone number.`);
          }
        }
      }

      const { error } = await supabase
        .from('users')
        .update({
          full_name: sanitize(name),
          username: sanitize(username).toLowerCase(),
          bio: sanitize(bio),
          phone_number: cleanPhone,
          state: stateValue || null,
        })
        .eq('id', currentUser.id);

      if (error) {
        // A real, meaningful message instead of the raw Postgres driver
        // string ("duplicate key value violates unique constraint
        // \"users_phone_number_key\"") -- still an accurate reflection of
        // what actually happened, not a generic catch-all or a silently
        // swallowed failure.
        if (error.code === '23505') {
          if (error.message?.includes('phone_number')) {
            throw new Error('This phone number is already linked to another account.');
          }
          if (error.message?.includes('username')) {
            throw new Error('This username was just taken by someone else. Please choose another.');
          }
        }
        throw error;
      }
      analytics.profileUpdated();
      if (onProfileUpdated) {
        onProfileUpdated({
          full_name: sanitize(name),
          username: sanitize(username).toLowerCase(),
          bio: sanitize(bio),
          phone_number: cleanPhone || undefined,
          state: stateValue || undefined,
        });
      }
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (err: any) {
      setErrorMessage(err.message || "Failed to update profile");
    } finally {
      setSaving(false);
    }
  };

  const inputStyle: React.CSSProperties = {
    width: '100%',
    background: '#090514',
    border: '1px solid rgba(255,255,255,0.08)',
    borderRadius: '12px',
    padding: '12px 14px',
    color: '#F0F0FF',
    fontSize: '14px',
    outline: 'none',
    fontFamily: 'Manrope, sans-serif',
    boxSizing: 'border-box',
  };

  if (!currentUser) {
    return (
      <div style={{ background: '#020005', width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#8B8FA8', fontFamily: 'Manrope, sans-serif' }}>
        Loading profile details...
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: '#020005' }}>
      <SubHeader title="Profile Details" onBack={onBack} />
      <div style={{ flex: 1, overflowY: 'auto', padding: '20px 16px', scrollbarWidth: 'none' }}>
        {loading ? (
          <div style={{ color: '#8B8FA8', textAlign: 'center', padding: '40px' }}>Loading profile details...</div>
        ) : (
          <>
            {/* Cover Photo */}
            <div style={{ marginBottom: '20px' }}>
              <label style={{ color: '#8B8FA8', fontSize: '12px', fontWeight: 600, display: 'block', marginBottom: '8px' }}>Cover Photo</label>
              <div
                onClick={openCoverPicker}
                style={{ width: '100%', height: '100px', borderRadius: '14px', background: coverUrl ? 'none' : '#131629', border: coverUrl ? 'none' : '2px dashed rgba(255,255,255,0.12)', overflow: 'hidden', cursor: 'pointer', position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
              >
                {coverUrl ? (
                  <img src={coverUrl} alt="Cover" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                ) : (
                  <span style={{ color: '#555C7A', fontSize: '13px' }}>Tap to upload cover photo</span>
                )}
                {coverUrl && (
                  <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.3)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <span style={{ color: '#fff', fontSize: '12px', fontWeight: 600 }}>Change Cover</span>
                  </div>
                )}
              </div>
              <input ref={coverInputRef} type="file" accept="image/*" onChange={handleCoverUpload} style={{ display: 'none' }} />
            </div>

            {/* Avatar */}
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', marginBottom: '28px' }}>
              <div style={{ width: '80px', height: '80px', borderRadius: '50%', background: '#7B2FBE', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', marginBottom: '12px', boxShadow: '0 8px 24px rgba(123,47,190,0.4)' }}>
                {avatarUrl ? (
                  <img src={avatarUrl} alt="Avatar" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                ) : (
                  <span style={{ color: '#fff', fontSize: '28px', fontWeight: 800 }}>
                    {(name || currentUser?.email || 'A').charAt(0).toUpperCase()}
                  </span>
                )}
              </div>
              <input
                type="file"
                ref={fileInputRef}
                onChange={handleUploadPhoto}
                style={{ display: 'none' }}
                accept="image/*"
              />
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  onClick={openAvatarPicker}
                  disabled={saving || removingAvatar}
                  style={{ background: 'rgba(167,139,250,0.1)', border: '1px solid rgba(167,139,250,0.2)', borderRadius: '10px', padding: '8px 16px', color: '#A78BFA', fontSize: '13px', fontWeight: 600, cursor: 'pointer' }}
                >
                  {saving ? 'Uploading...' : avatarUrl ? 'Change Photo' : 'Add Photo'}
                </button>
                {avatarUrl && (
                  <button
                    onClick={handleRemoveAvatar}
                    disabled={saving || removingAvatar}
                    style={{ background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.2)', borderRadius: '10px', padding: '8px 16px', color: '#EF4444', fontSize: '13px', fontWeight: 600, cursor: removingAvatar ? 'wait' : 'pointer', opacity: removingAvatar ? 0.7 : 1 }}
                  >
                    {removingAvatar ? 'Removing...' : 'Remove Photo'}
                  </button>
                )}
              </div>
            </div>

            {errorMessage && (
              <div style={{ background: 'rgba(239, 68, 68, 0.1)', border: '1px solid rgba(239, 68, 68, 0.25)', borderRadius: '12px', padding: '12px', marginBottom: '16px', color: '#EF4444', fontSize: '13px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <span>{errorMessage}</span>
                {(pendingAvatarBlob || pendingCoverBlob) && (
                  <button
                    onClick={() => {
                      if (pendingAvatarBlob) handleCropComplete(pendingAvatarBlob, true);
                      else if (pendingCoverBlob) handleCoverCropComplete(pendingCoverBlob, true);
                    }}
                    disabled={saving}
                    style={{ alignSelf: 'flex-start', background: 'rgba(239,68,68,0.15)', border: '1px solid rgba(239,68,68,0.4)', borderRadius: '8px', padding: '6px 14px', color: '#EF4444', fontSize: '12px', fontWeight: 700, cursor: saving ? 'not-allowed' : 'pointer' }}
                  >
                    {saving ? 'Retrying…' : 'Retry Upload'}
                  </button>
                )}
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div>
                <p style={{ color: '#8B8FA8', fontSize: '12px', marginBottom: '6px', fontWeight: 500 }}>Full Name</p>
                <input value={name} onChange={(e) => setName(e.target.value)} style={inputStyle} />
              </div>

              <div>
                <p style={{ color: '#8B8FA8', fontSize: '12px', marginBottom: '6px', fontWeight: 500 }}>Username</p>
                {currentUser?.id === 'c9eb5eb6-d4d3-4ecb-9cda-b6e8b9bf2832' ? (
                  <input
                    value={username}
                    readOnly
                    style={{ ...inputStyle, opacity: 0.5, cursor: 'not-allowed' }}
                  />
                ) : (
                  <div style={{ position: 'relative' }}>
                    <input
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      style={inputStyle}
                    />
                    {usernameChecking && (
                      <span style={{ position: 'absolute', right: '12px', top: '12px', color: '#A78BFA', fontSize: '12px' }}>
                        Checking...
                      </span>
                    )}
                  </div>
                )}
                {currentUser?.id !== 'c9eb5eb6-d4d3-4ecb-9cda-b6e8b9bf2832' && username.trim() && username.trim().toLowerCase() !== currentUser?.username?.toLowerCase() && usernameAvailable !== null && !usernameChecking && (
                  <p style={{
                    fontSize: '12px',
                    marginTop: '4px',
                    color: usernameAvailable ? '#10B981' : '#EF4444'
                  }}>
                    {usernameAvailable ? '✓ Username is available' : '✗ Username is already taken'}
                  </p>
                )}
              </div>

              <div>
                <p style={{ color: '#8B8FA8', fontSize: '12px', marginBottom: '6px', fontWeight: 500 }}>Phone Number</p>
                <PhoneInput
                  countryCode={phoneCountryCode}
                  onCountryCodeChange={setPhoneCountryCode}
                  value={phone}
                  onChange={setPhone}
                />
                {phone.trim() && phoneCountryCode === REGION.phoneCountryCode && !REGION.phoneRegex.test(phoneCountryCode + phone.replace(/^0+/, '')) && (
                  <p style={{ color: '#EF4444', fontSize: '11px', marginTop: '4px' }}>
                    Enter a valid Nigerian number (e.g. 0801 234 5678)
                  </p>
                )}
                {phone.trim() && phoneCountryCode !== REGION.phoneCountryCode && !isPlausibleNationalNumber(phone.replace(/\D/g, ''), COUNTRY_CODES.find((c) => c.code === phoneCountryCode) || DEFAULT_COUNTRY) && (
                  <p style={{ color: '#EF4444', fontSize: '11px', marginTop: '4px' }}>
                    Enter a valid phone number for {(COUNTRY_CODES.find((c) => c.code === phoneCountryCode) || DEFAULT_COUNTRY).name}
                  </p>
                )}
              </div>
              <div>
                <p style={{ color: '#8B8FA8', fontSize: '12px', marginBottom: '6px', fontWeight: 500 }}>State / Region / Province</p>
                {/* A country with a curated subdivision list (see
                    countrySubdivisions.ts -- Nigeria, including legacy
                    accounts predating users.country which were exclusively
                    Nigerian at the time) gets that picker; every other
                    account gets a free-text field -- same fallback
                    AuthScreen's signup form already uses. Previously this
                    always showed the Nigeria picker regardless of
                    currentUser.country. */}
                {accountSubdivisions ? (
                  <PickerField
                    value={stateValue}
                    placeholder={`Select your ${accountSubdivisions.label.toLowerCase()}`}
                    onOpen={() => setShowStateModal(true)}
                  />
                ) : (
                  <input
                    value={stateValue}
                    onChange={(e) => setStateValue(e.target.value)}
                    placeholder="State / Region / Province"
                    style={inputStyle}
                  />
                )}
              </div>
              <div>
                <p style={{ color: '#8B8FA8', fontSize: '12px', marginBottom: '6px', fontWeight: 500 }}>Bio</p>
                <textarea
                  value={bio}
                  onChange={(e) => setBio(e.target.value)}
                  rows={3}
                  style={{ ...inputStyle, resize: 'none', lineHeight: 1.5 }}
                />
              </div>
              <div>
                <p style={{ color: '#8B8FA8', fontSize: '12px', marginBottom: '6px', fontWeight: 500 }}>Email Address</p>
                <input value={currentUser?.email || ''} readOnly style={{ ...inputStyle, opacity: 0.5 }} />
              </div>
              {onOpenConnectedAccounts && (
                <button
                  onClick={onOpenConnectedAccounts}
                  style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: '#090514', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '12px', padding: '13px 14px', color: '#F0F0FF', fontSize: '14px', fontWeight: 600, cursor: 'pointer' }}
                >
                  Connected Accounts
                  <ChevronRight size={16} color="#94A3B8" />
                </button>
              )}
            </div>

            {saved && (
              <div style={{ background: '#065F46', borderRadius: '12px', padding: '12px', marginTop: '16px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <CheckCircle size={16} color="#fff" />
                <span style={{ color: '#fff', fontSize: '13px', fontWeight: 600 }}>Profile saved successfully!</span>
              </div>
            )}

            {/* Delete Account -- moved here from Settings' main list (it
                previously sat directly under Sign Out). This is the
                account-details screen, so a destructive account-level
                action belongs here, clearly separated from the save flow
                above rather than mixed into it. The underlying delete
                confirmation flow/RPC (DeleteAccountScreen) is unchanged --
                only its entry point moved. */}
            {onDeleteAccount && (
              <div style={{ marginTop: '28px', paddingTop: '20px', borderTop: '1px solid rgba(239,68,68,0.15)' }}>
                <p style={{ color: '#8B8FA8', fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: '10px' }}>Danger Zone</p>
                <button
                  onClick={onDeleteAccount}
                  style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.4)', borderRadius: '14px', padding: '14px', color: '#EF4444', fontSize: '14px', fontWeight: 700, cursor: 'pointer' }}
                >
                  <Trash2 size={16} />
                  Delete Account
                </button>
              </div>
            )}
          </>
        )}
      </div>
      <div style={{ padding: '12px 16px 28px', borderTop: '1px solid rgba(255,255,255,0.06)' }}>
        <button
          onClick={handleSaveProfile}
          disabled={loading || saving}
          style={{ width: '100%', background: '#7B2FBE', border: 'none', borderRadius: '14px', padding: '14px', color: '#fff', fontSize: '15px', fontWeight: 700, fontFamily: 'Manrope, sans-serif', cursor: (loading || saving) ? 'not-allowed' : 'pointer' }}
        >
          {saving ? 'Saving...' : 'Save Changes'}
        </button>
      </div>

      {cropImageSrc && (
        <ImageCropperModal
          imageSrc={cropImageSrc}
          onCropComplete={handleCropComplete}
          onClose={closeCropper}
        />
      )}

      {coverCropSrc && (
        <ImageCropperModal
          imageSrc={coverCropSrc}
          onCropComplete={handleCoverCropComplete}
          onClose={closeCoverCropper}
          aspect={16 / 9}
          cropShape="rect"
          title="Crop Cover Photo"
        />
      )}

      {showStateModal && accountSubdivisions && (
        <PickerSheet
          title={`Select ${accountSubdivisions.label}`}
          searchPlaceholder={`Search ${accountSubdivisions.label.toLowerCase()}...`}
          value={stateValue}
          options={accountSubdivisions.options.map((name) => ({ value: name, label: name }))}
          onSelect={(v) => { setStateValue(v); setShowStateModal(false); }}
          onClose={() => setShowStateModal(false)}
        />
      )}
    </div>
  );
}

function HelpCenterScreen({ onBack }: { onBack: () => void }) {
  const articles = [
    { title: 'How to buy a ticket', category: 'Tickets', emoji: '🎟️' },
    { title: 'Refund & cancellation policy', category: 'Tickets', emoji: '💰' },
    { title: 'How to transfer a ticket', category: 'Tickets', emoji: '↔️' },
    { title: 'Using USSD payment', category: 'Payments', emoji: '📱' },
    { title: 'Bank transfer guide', category: 'Payments', emoji: '🏦' },
    { title: 'Promo codes & discounts', category: 'Payments', emoji: '🏷️' },
    { title: 'Creating an event as organizer', category: 'Organizers', emoji: '📋' },
    { title: 'Promoting your event', category: 'Organizers', emoji: '🚀' },
    { title: 'Viewing attendee analytics', category: 'Organizers', emoji: '📊' },
  ];

  const categories = Array.from(new Set(articles.map((a) => a.category)));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: '#020005' }}>
      <SubHeader title="Help Center" onBack={onBack} />
      <div style={{ flex: 1, overflowY: 'auto', padding: '16px 16px 32px', scrollbarWidth: 'none' }}>
        {/* Contact support */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '20px' }}>
          {/* Email Support */}
          <div style={{ background: 'rgba(142,92,247,0.15)', border: '1px solid rgba(255,255,255,0.06)', borderRadius: '16px', padding: '16px', display: 'flex', alignItems: 'center', gap: '14px' }}>
            <div style={{ width: '40px', height: '40px', borderRadius: '12px', background: 'rgba(168,85,247,0.1)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <Globe size={18} color="#A855F7" />
            </div>
            <div style={{ flex: 1 }}>
              <p style={{ color: '#F0F0FF', fontSize: '14px', fontWeight: 700 }}>Email Support</p>
              <p style={{ color: '#C4C9E0', fontSize: '12px' }}>support@getvents.com</p>
            </div>
            <button
              onClick={() => openExternalUrl('mailto:support@getvents.com')}
              style={{ background: 'rgba(167,139,250,0.15)', border: 'none', borderRadius: '10px', padding: '8px 12px', cursor: 'pointer' }}
            >
              <ExternalLink size={15} color="#A78BFA" />
            </button>
          </div>

          {/* WhatsApp Support */}
          <div style={{ background: 'rgba(16,185,129,0.1)', border: '1px solid rgba(255,255,255,0.06)', borderRadius: '16px', padding: '16px', display: 'flex', alignItems: 'center', gap: '14px' }}>
            <div style={{ width: '40px', height: '40px', borderRadius: '12px', background: 'rgba(16,185,129,0.1)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <Smartphone size={18} color="#10B981" />
            </div>
            <div style={{ flex: 1 }}>
              <p style={{ color: '#F0F0FF', fontSize: '14px', fontWeight: 700 }}>WhatsApp Support</p>
              <p style={{ color: '#C4C9E0', fontSize: '12px' }}>09030737368</p>
            </div>
            <button
              onClick={() => openExternalUrl('https://wa.me/2349030737368')}
              style={{ background: 'rgba(16,185,129,0.15)', border: 'none', borderRadius: '10px', padding: '8px 12px', cursor: 'pointer' }}
            >
              <ExternalLink size={15} color="#10B981" />
            </button>
          </div>
        </div>

        {categories.map((cat) => (
          <div key={cat} style={{ marginBottom: '16px' }}>
            <p style={{ color: '#8B8FA8', fontSize: '11px', fontWeight: 600, letterSpacing: '0.07em', marginBottom: '8px' }}>{cat.toUpperCase()}</p>
            <div style={{ background: '#090514', border: '1px solid rgba(255,255,255,0.06)', borderRadius: '16px', padding: '0 14px' }}>
              {articles.filter((a) => a.category === cat).map((article, i, arr) => (
                <div key={article.title}>
                  <button
                    onClick={() => openExternalUrl('mailto:support@getvents.com')}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '12px',
                      width: '100%',
                      padding: '14px 0',
                      background: 'none',
                      border: 'none',
                      cursor: 'pointer',
                      textAlign: 'left',
                    }}
                  >
                    <span style={{ fontSize: '18px' }}>{article.emoji}</span>
                    <span style={{ flex: 1, color: '#F0F0FF', fontSize: '13px', fontWeight: 500 }}>{article.title}</span>
                    <ExternalLink size={14} color="#8B8FA8" />
                  </button>
                  {i < arr.length - 1 && <div style={{ height: '1px', background: 'rgba(255,255,255,0.05)' }} />}
                </div>
              ))}
            </div>
          </div>
        ))}

        <div style={{ textAlign: 'center', marginTop: '8px' }}>
          <p style={{ color: '#8B8FA8', fontSize: '12px', marginBottom: '8px' }}>Need more help?</p>
          <button
            onClick={() => openExternalUrl('mailto:support@getvents.com')}
            style={{ background: 'rgba(167,139,250,0.1)', border: '1px solid rgba(167,139,250,0.2)', borderRadius: '12px', padding: '10px 20px', color: '#A78BFA', fontSize: '13px', fontWeight: 600, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
          >
            <ExternalLink size={14} />
            Visit Full Help Center
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Change Password Sub-screen ────────────────────────────────────
const pwInputStyle: React.CSSProperties = {
  width: '100%', background: '#090514', border: '1px solid rgba(255,255,255,0.08)',
  borderRadius: '12px', padding: '12px 44px 12px 14px', color: '#F0F0FF', fontSize: '14px',
  outline: 'none', boxSizing: 'border-box',
};
const pwLabelStyle: React.CSSProperties = { color: '#8B8FA8', fontSize: '12px', fontWeight: 600, letterSpacing: '0.05em' };

// A masked password input with its OWN independent Show/Hide eye toggle.
// Masked (type="password") by default; the eye cross-fades smoothly on toggle.
function PasswordField({
  label, value, onChange, placeholder, show, onToggleShow, autoComplete, enterKeyHint, invalid,
}: {
  label: string; value: string; onChange: (v: string) => void; placeholder: string;
  show: boolean; onToggleShow: () => void; autoComplete: string;
  enterKeyHint?: 'next' | 'done'; invalid?: boolean;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
      <label style={pwLabelStyle}>{label}</label>
      <div style={{ position: 'relative' }}>
        <input
          type={show ? 'text' : 'password'}
          value={value}
          onChange={e => onChange(e.target.value)}
          placeholder={placeholder}
          required
          autoComplete={autoComplete}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint={enterKeyHint}
          style={{ ...pwInputStyle, border: `1px solid ${invalid ? 'rgba(239,68,68,0.45)' : 'rgba(255,255,255,0.08)'}` }}
        />
        <button
          type="button"
          onClick={onToggleShow}
          aria-label={show ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
          tabIndex={-1}
          style={{
            position: 'absolute', right: '6px', top: '50%', transform: 'translateY(-50%)',
            width: '34px', height: '34px', display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: 'none', border: 'none', cursor: 'pointer', padding: 0, color: '#8B8FA8',
          }}
        >
          <span
            key={show ? 'on' : 'off'}
            style={{ display: 'inline-flex', animation: 'pwEyeFade .18s ease' }}
          >
            {show ? <EyeOff size={17} /> : <Eye size={17} />}
          </span>
        </button>
      </div>
    </div>
  );
}

function ChangePasswordScreen({ currentUser, onBack, onForgotPassword, onSignOut }: { currentUser: { email: string } | null; onBack: () => void; onForgotPassword?: () => void; onSignOut: () => void }) {
  const [step, setStep] = useState<'verify' | 'otp'>('verify');
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showOld, setShowOld] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [otp, setOtp] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  // ── Live password-strength rules ──────────────────────────────────
  const rules = [
    { key: 'len', label: 'At least 8 characters', met: newPassword.length >= 8 },
    { key: 'upper', label: 'One uppercase letter', met: /[A-Z]/.test(newPassword) },
    { key: 'number', label: 'One number', met: /\d/.test(newPassword) },
    { key: 'symbol', label: 'One symbol', met: /[^A-Za-z0-9]/.test(newPassword) },
  ];
  const metCount = rules.filter(r => r.met).length;
  const allRulesMet = metCount === rules.length;
  const passwordsMatch = confirmPassword.length > 0 && newPassword === confirmPassword;
  const differsFromOld = newPassword.length > 0 && newPassword !== oldPassword;
  // Continue stays STRICTLY disabled until every requirement passes.
  const canSubmit = !!oldPassword && allRulesMet && passwordsMatch && differsFromOld && !loading;

  const strengthColor = metCount <= 1 ? '#EF4444' : metCount === 2 ? '#F59E0B' : metCount === 3 ? '#FBBF24' : '#10B981';
  const strengthLabel = metCount <= 1 ? 'Weak' : metCount === 2 ? 'Fair' : metCount === 3 ? 'Good' : 'Strong';

  async function handleVerify(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!currentUser?.email) { setError('No email on account.'); return; }
    if (!differsFromOld) { setError('New password must differ from the current password.'); return; }
    if (!allRulesMet) { setError('New password does not meet the strength requirements.'); return; }
    if (!passwordsMatch) { setError('New passwords do not match.'); return; }
    setLoading(true);
    try {
      // Verify old password via a real sign-in call — never compare against anything cached
      const { error: verifyErr } = await supabase.auth.signInWithPassword({ email: currentUser.email, password: oldPassword });
      if (verifyErr) { setError('Current password is incorrect.'); return; }
      // Send OTP to user's email for the reset step
      const { error: sendErr } = await supabase.auth.resetPasswordForEmail(currentUser.email);
      if (sendErr) throw sendErr;
      setStep('otp');
    } catch (err: any) {
      setError(err?.message || 'Failed to send reset email.');
    } finally {
      setLoading(false);
    }
  }

  async function handleOtp(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!otp.trim()) { setError('Please enter the OTP from your email.'); return; }
    setLoading(true);
    try {
      // verifyOtp establishes a fresh session for this same user (there's no
      // separate "exchange code for reset token" step like InsForge had —
      // see AuthScreen.tsx's forgot-password rewrite for the same pattern),
      // then updateUser sets the new password on that session. The user
      // stays signed in as themselves throughout — no explicit sign-out
      // needed, unlike the AuthScreen recovery flow where the user wasn't
      // signed in to begin with.
      const { error: verifyErr } = await supabase.auth.verifyOtp({
        email: currentUser?.email || '',
        token: otp.trim(),
        type: 'recovery',
      });
      if (verifyErr) throw verifyErr;
      const { error: updateErr } = await supabase.auth.updateUser({ password: newPassword });
      if (updateErr) throw updateErr;
      // A password change is a real security event -- without this, a
      // session an attacker (or the account owner on another device) held
      // before the password was changed stays valid indefinitely, since
      // Supabase's updateUser doesn't revoke other sessions on its own.
      // `scope: 'global'` revokes every refresh token for this user,
      // including this device's, so the app must sign the user back in with
      // the new password afterward (via onSignOut below) rather than just
      // closing this screen.
      await supabase.auth.signOut({ scope: 'global' }).catch(() => {});
      setSuccess(true);
    } catch (err: any) {
      setError(err?.message || 'Failed to update password. Check your OTP and try again.');
    } finally {
      setLoading(false);
    }
  }

  const inputStyle: React.CSSProperties = {
    width: '100%', background: '#090514', border: '1px solid rgba(255,255,255,0.08)',
    borderRadius: '12px', padding: '12px 14px', color: '#F0F0FF', fontSize: '14px',
    outline: 'none', boxSizing: 'border-box',
  };

  // Keyboard-safe scroll region: the form scrolls independently and carries a
  // tall bottom pad so the on-screen keyboard (iOS/Android WebView) can never
  // overlap the focused field or the Continue button.
  const scrollFormStyle: React.CSSProperties = {
    flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch',
    padding: '8px 16px calc(120px + env(safe-area-inset-bottom))',
    display: 'flex', flexDirection: 'column', gap: '16px',
  };

  return (
    <div style={{ background: '#020005', width: '100%', height: '100%', display: 'flex', flexDirection: 'column' }}>
      <style>{`@keyframes pwEyeFade { from { opacity: 0; transform: scale(.8); } to { opacity: 1; transform: scale(1); } }`}</style>
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: 'calc(20px + env(safe-area-inset-top)) 16px 14px', flexShrink: 0 }}>
        <button onClick={onBack} style={{ background: '#090514', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '50%', width: '36px', height: '36px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
          <ArrowLeft size={16} color="#C4C9E0" />
        </button>
        <h1 style={{ color: '#F0F0FF', fontSize: '20px', fontWeight: 700, margin: 0 }}>Change Password</h1>
      </div>

      {success ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '32px', gap: '16px' }}>
          <CheckCircle size={48} color="#10B981" />
          <p style={{ color: '#F0F0FF', fontSize: '16px', fontWeight: 700, textAlign: 'center', margin: 0 }}>Password updated!</p>
          <p style={{ color: '#8B8FA8', fontSize: '13px', textAlign: 'center', margin: 0 }}>For your security, you've been signed out everywhere. Sign back in with your new password.</p>
          <button onClick={onSignOut} style={{ marginTop: '8px', padding: '12px 32px', background: '#7B2FBE', border: 'none', borderRadius: '12px', color: '#fff', fontSize: '14px', fontWeight: 700, cursor: 'pointer' }}>Done</button>
        </div>
      ) : step === 'verify' ? (
        <form onSubmit={handleVerify} style={scrollFormStyle}>
          {error && (
            <div style={{ background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: '10px', padding: '10px 14px' }}>
              <p style={{ color: '#F87171', fontSize: '13px', margin: 0 }}>{error}</p>
            </div>
          )}

          <PasswordField
            label="CURRENT PASSWORD" value={oldPassword} onChange={setOldPassword}
            placeholder="Enter current password" show={showOld} onToggleShow={() => setShowOld(v => !v)}
            autoComplete="current-password" enterKeyHint="next"
          />
          <p style={{ color: '#8B8FA8', fontSize: '12px', margin: '-8px 0 0', lineHeight: 1.5 }}>
            Don't remember your current password?{' '}
            {onForgotPassword ? (
              <button
                type="button"
                onClick={onForgotPassword}
                style={{ background: 'none', border: 'none', padding: 0, color: '#A78BFA', fontSize: '12px', fontWeight: 600, cursor: 'pointer', textDecoration: 'underline' }}
              >
                Sign out and use Forgot Password
              </button>
            ) : (
              <>Use <strong style={{ color: '#C4C9E0' }}>Forgot Password</strong> on the login screen instead.</>
            )}
          </p>

          <PasswordField
            label="NEW PASSWORD" value={newPassword} onChange={setNewPassword}
            placeholder="Create a strong password" show={showNew} onToggleShow={() => setShowNew(v => !v)}
            autoComplete="new-password" enterKeyHint="next"
          />

          {/* Live strength meter + requirement checklist */}
          {newPassword.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '-6px' }}>
              <div style={{ display: 'flex', gap: '6px' }}>
                {rules.map((_, i) => (
                  <div key={i} style={{ flex: 1, height: '4px', borderRadius: '2px', background: i < metCount ? strengthColor : 'rgba(255,255,255,0.1)', transition: 'background .3s ease' }} />
                ))}
              </div>
              <span style={{ fontSize: '11px', fontWeight: 600, color: strengthColor }}>Strength: {strengthLabel}</span>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', padding: '2px' }}>
                {rules.map(r => (
                  <div key={r.key} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    {r.met ? <Check size={12} color="#10B981" /> : <X size={12} color="#8B8FA8" />}
                    <span style={{ fontSize: '11px', color: r.met ? '#10B981' : '#8B8FA8', transition: 'color .2s ease' }}>{r.label}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <PasswordField
            label="CONFIRM NEW PASSWORD" value={confirmPassword} onChange={setConfirmPassword}
            placeholder="Repeat new password" show={showConfirm} onToggleShow={() => setShowConfirm(v => !v)}
            autoComplete="new-password" enterKeyHint="done"
            invalid={confirmPassword.length > 0 && !passwordsMatch}
          />
          {confirmPassword.length > 0 && !passwordsMatch && (
            <p style={{ color: '#F87171', fontSize: '11px', margin: '-8px 0 0', display: 'flex', alignItems: 'center', gap: '4px' }}>
              <X size={12} /> Passwords don't match
            </p>
          )}

          <button
            type="submit"
            disabled={!canSubmit}
            style={{
              marginTop: '8px', padding: '14px',
              background: canSubmit ? '#7B2FBE' : '#2D2D4E',
              border: 'none', borderRadius: '12px',
              color: canSubmit ? '#fff' : '#6B6F8A', fontSize: '14px', fontWeight: 700,
              cursor: canSubmit ? 'pointer' : 'not-allowed', opacity: canSubmit ? 1 : 0.85,
              transition: 'background .2s ease, opacity .2s ease',
            }}
          >
            {loading ? 'Verifying…' : 'Continue'}
          </button>
        </form>
      ) : (
        <form onSubmit={handleOtp} style={scrollFormStyle}>
          <div style={{ background: 'rgba(167,139,250,0.08)', border: '1px solid rgba(167,139,250,0.2)', borderRadius: '12px', padding: '14px' }}>
            <p style={{ color: '#C4C9E0', fontSize: '13px', margin: 0 }}>A verification code was sent to <strong style={{ color: '#F0F0FF' }}>{currentUser?.email}</strong>. Enter it below to confirm your new password.</p>
          </div>
          {error && (
            <div style={{ background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: '10px', padding: '10px 14px' }}>
              <p style={{ color: '#F87171', fontSize: '13px', margin: 0 }}>{error}</p>
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <label style={{ color: '#8B8FA8', fontSize: '12px', fontWeight: 600, letterSpacing: '0.05em' }}>VERIFICATION CODE</label>
            <input type="text" value={otp} onChange={e => setOtp(e.target.value)} placeholder="Enter code from email" required inputMode="numeric" autoComplete="one-time-code" enterKeyHint="done" style={{ ...inputStyle, letterSpacing: '0.1em', fontSize: '16px' }} />
          </div>
          <button type="submit" disabled={loading} style={{ marginTop: '8px', padding: '14px', background: loading ? '#2D2D4E' : '#7B2FBE', border: 'none', borderRadius: '12px', color: loading ? '#8B8FA8' : '#fff', fontSize: '14px', fontWeight: 700, cursor: loading ? 'not-allowed' : 'pointer' }}>
            {loading ? 'Updating…' : 'Update Password'}
          </button>
          <button type="button" onClick={() => { setStep('verify'); setError(null); }} style={{ padding: '10px', background: 'none', border: 'none', color: '#8B8FA8', fontSize: '13px', cursor: 'pointer' }}>
            ← Back
          </button>
        </form>
      )}
    </div>
  );
}

// ── Main Settings Screen ──────────────────────────────────────────

export function SettingsScreen({
  currentUser,
  onBack,
  onSignOut,
  onForgotPassword,
  onNavigate,
  isDark,
  onToggleDark,
  ventsAiEnabled = true,
  onToggleVentsAi,
  onProfileUpdated,
  initialSubScreen,
}: SettingsScreenProps) {
  if (!currentUser) {
    return (
      <div style={{ background: '#020005', width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#8B8FA8', fontFamily: 'Manrope, sans-serif' }}>
        Loading settings...
      </div>
    );
  }

  const [pushNotifs, setPushNotifs] = useState(true);
  const [emailNotifs, setEmailNotifs] = useState(true);
  const [promoNotifs, setPromoNotifs] = useState(true);
  const [locationServices, setLocationServices] = useState(true);
  // Announcement-group mute preferences (announcement_mutes, migration
  // 0189) -- keyed by announcement_groups.id, NOT by role. Membership
  // (announcement_group_members) is entirely automatic, synced server-side
  // from users.is_organizer/is_service_provider by a SECURITY DEFINER
  // trigger (0190) that grants this client role no write access at all --
  // this screen only ever reads membership, never writes it, so a user can
  // mute/unmute but can never join or leave a group themselves. Everyone
  // broadcasts are structurally outside this: announcement_groups has no
  // 'everyone' row (its own CHECK constraint forbids the key), so there is
  // no group_id an Everyone mute could ever reference -- these toggles
  // physically cannot affect an Everyone send.
  const [announcementGroupIds, setAnnouncementGroupIds] = useState<{ organizers?: string; service_providers?: string }>({});
  const [mutedAnnouncementGroupIds, setMutedAnnouncementGroupIds] = useState<Set<string>>(new Set());
  const [announcementPrefsLoading, setAnnouncementPrefsLoading] = useState(true);
  const [announcementMutePending, setAnnouncementMutePending] = useState<Record<string, boolean>>({});
  // A rapid double-click on the same toggle fires both handlers before
  // React re-renders with the first click's setState -- the same race
  // this codebase's suspendingAllRef pattern already guards against
  // elsewhere. A synchronous ref (mutated immediately, not via setState)
  // closes that window; announcementMutePending (state) stays only for
  // the toggle's disabled/opacity rendering.
  const announcementMutePendingRef = useRef<Set<string>>(new Set());
  const [subScreen, setSubScreen] = useState<SubScreen>(initialSubScreen ?? null);
  const [clearingNotifs, setClearingNotifs] = useState(false);
  const [notifsCleared, setNotifsCleared] = useState(false);
  const [showClearNotifsConfirm, setShowClearNotifsConfirm] = useState(false);

  const handleClearNotifications = async () => {
    if (!currentUser?.id || clearingNotifs) return;
    setShowClearNotifsConfirm(false);
    setClearingNotifs(true);
    try {
      const { error } = await supabase
        .from('notifications')
        .delete()
        .eq('user_id', currentUser.id);
      if (error) throw error;
      setNotifsCleared(true);
      setTimeout(() => setNotifsCleared(false), 2500);
    } catch (err) {
      console.error('Failed to clear notifications:', err);
      Sentry.captureException(err);
    } finally {
      setClearingNotifs(false);
    }
  };

  // Load promotions_enabled from DB on mount
  useEffect(() => {
    if (!currentUser?.id) return;
    supabase
      .from('users')
      .select('promotions_enabled')
      .eq('id', currentUser.id)
      .maybeSingle()
      .then(({ data }) => {
        if (data && typeof data.promotions_enabled === 'boolean') {
          setPromoNotifs(data.promotions_enabled);
        }
      });
  }, [currentUser?.id]);

  const handlePromoToggle = async (val: boolean) => {
    setPromoNotifs(val);
    if (!currentUser?.id) return;
    await supabase
      .from('users')
      .update({ promotions_enabled: val })
      .eq('id', currentUser.id);
  };

  // Load this user's own announcement-group membership and mute state.
  // RLS (0189) scopes both reads to the signed-in user's own rows
  // (user_id = auth.uid()) -- no other user's membership/mute data is
  // ever reachable from here, by server-enforced policy, not just by this
  // query's own filter.
  useEffect(() => {
    if (!currentUser?.id) { setAnnouncementPrefsLoading(false); return; }
    let cancelled = false;
    (async () => {
      const [membershipRes, muteRes] = await Promise.all([
        supabase
          .from('announcement_group_members')
          .select('group_id, announcement_groups(key)')
          .eq('user_id', currentUser.id),
        supabase
          .from('announcement_mutes')
          .select('group_id')
          .eq('user_id', currentUser.id),
      ]);
      if (cancelled) return;
      const ids: { organizers?: string; service_providers?: string } = {};
      for (const row of (membershipRes.data as any[]) || []) {
        const key = row.announcement_groups?.key;
        if (key === 'organizers' || key === 'service_providers') ids[key] = row.group_id;
      }
      setAnnouncementGroupIds(ids);
      setMutedAnnouncementGroupIds(new Set(((muteRes.data as any[]) || []).map((r) => r.group_id)));
      setAnnouncementPrefsLoading(false);
    })();
    return () => { cancelled = true; };
  }, [currentUser?.id]);

  // enabled=true means "I want these" (unmuted) -- insert/delete the
  // user's own announcement_mutes row for exactly this one group_id.
  // RLS (0189) further enforces user_id = auth.uid() on both the INSERT's
  // WITH CHECK and the DELETE's USING clause -- this handler could not
  // write another user's mute row even if groupId/currentUser.id were
  // tampered with client-side, because the server still checks auth.uid()
  // itself, not whatever this code sends. Scoped to a single group_id, so
  // muting one group's announcements never touches the other's mute row.
  const handleToggleAnnouncementMute = async (groupId: string, enabled: boolean) => {
    if (!currentUser?.id || announcementMutePendingRef.current.has(groupId)) return;
    announcementMutePendingRef.current.add(groupId);
    setAnnouncementMutePending((p) => ({ ...p, [groupId]: true }));
    setMutedAnnouncementGroupIds((prev) => {
      const next = new Set(prev);
      if (enabled) next.delete(groupId); else next.add(groupId);
      return next;
    });
    try {
      if (enabled) {
        const { error } = await supabase
          .from('announcement_mutes')
          .delete()
          .eq('user_id', currentUser.id)
          .eq('group_id', groupId);
        if (error) throw error;
      } else {
        const { error } = await supabase
          .from('announcement_mutes')
          .insert([{ user_id: currentUser.id, group_id: groupId }]);
        if (error) throw error;
      }
    } catch (err) {
      // Revert the optimistic update -- the server rejected or failed the
      // write, so the toggle must not silently claim a state that never
      // actually persisted.
      setMutedAnnouncementGroupIds((prev) => {
        const next = new Set(prev);
        if (enabled) next.add(groupId); else next.delete(groupId);
        return next;
      });
      console.error('Failed to update announcement mute preference:', err);
      Sentry.captureException(err);
    } finally {
      announcementMutePendingRef.current.delete(groupId);
      setAnnouncementMutePending((p) => ({ ...p, [groupId]: false }));
    }
  };

  if (subScreen === 'profile') return <ProfileDetailsScreen currentUser={currentUser} onBack={() => setSubScreen(null)} onProfileUpdated={onProfileUpdated} onDeleteAccount={() => setSubScreen('delete-account')} onOpenConnectedAccounts={() => setSubScreen('connected-accounts')} />;
  if (subScreen === 'help') return <HelpCenterScreen onBack={() => setSubScreen(null)} />;
  if (subScreen === 'change-password') return <ChangePasswordScreen currentUser={currentUser} onBack={() => setSubScreen(null)} onForgotPassword={onForgotPassword || onSignOut} onSignOut={onSignOut} />;
  if (subScreen === 'delete-account') return <DeleteAccountScreen currentUser={currentUser} onBack={() => setSubScreen(null)} onDeleted={onSignOut} />;
  if (subScreen === 'connected-accounts') return <ConnectedAccountsScreen currentUser={currentUser} onBack={() => setSubScreen(null)} onProfileUpdated={onProfileUpdated} />;

  return (
    <div style={{ background: '#08050f', width: '100%', height: '100%', display: 'flex', flexDirection: 'column', position: 'relative' }}>
      {/* Header -- matches PD3: left-aligned back + title, not centered. */}
      <div style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: '14px', padding: 'calc(16px + env(safe-area-inset-top)) 20px 4px' }}>
        <button
          onClick={onBack}
          style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '50%', width: '36px', height: '36px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
        >
          <ArrowLeft size={16} color="#f6f4f9" />
        </button>
        <h1 style={{ color: '#f6f4f9', fontSize: '20px', fontWeight: 800, margin: 0 }}>Settings</h1>
      </div>

      {/* Content */}
      <div style={{ position: 'relative', flex: 1, overflowY: 'auto', padding: '0 0 calc(120px + env(safe-area-inset-bottom))', scrollbarWidth: 'none' }}>
        {/* Profile card -- PD3 has this at the top after all (real avatar/
            name/handle/email), opens the same ProfileDetailsScreen as
            "Edit Profile" below. */}
        <button
          onClick={() => setSubScreen('profile')}
          style={{ display: 'flex', alignItems: 'center', gap: '12px', width: 'calc(100% - 40px)', margin: '18px 20px 0', padding: '14px', borderRadius: '16px', background: 'rgba(255,255,255,0.045)', border: '1px solid rgba(255,255,255,0.08)', cursor: 'pointer', textAlign: 'left' }}
        >
          <div style={{ width: '48px', height: '48px', borderRadius: '50%', background: '#7B2FBE', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '18px', fontWeight: 800, color: '#fff', flexShrink: 0, overflow: 'hidden' }}>
            {(currentUser as any)?.avatar_url ? (
              <img src={(currentUser as any).avatar_url} alt="Avatar" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            ) : (
              (currentUser?.full_name || currentUser?.email || 'A').trim().charAt(0).toUpperCase()
            )}
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: '15px', fontWeight: 700, color: '#f6f4f9', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{currentUser?.full_name || currentUser?.email || 'Guest User'}</div>
            <div style={{ fontSize: '12px', color: '#9a93a8', marginTop: '2px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {currentUser?.username ? `@${currentUser.username} • ` : ''}{currentUser?.email}
            </div>
          </div>
          <span style={{ color: '#6b6478', fontSize: '16px' }}>›</span>
        </button>

        {/* Become an Organizer / Get Verified as an Organizer moved to
            ProfileScreen, directly below Become a Service Provider -- one
            authoritative location for both capability entry points instead
            of a duplicate here. */}

        <Section title="ACCOUNT">
          <SettingRow icon={User} label="Edit Profile" onPress={() => setSubScreen('profile')} />
          <Divider />
          {/* Same real destination as Edit Profile -- ProfileDetailsScreen
              already shows email (read-only) and phone (editable) fields,
              this is just the export's second named entry point to them. */}
          <SettingRow icon={Mail} label="Email & Phone" onPress={() => setSubScreen('profile')} />
          <Divider />
          <SettingRow icon={Link2} label="Connected Accounts" onPress={() => setSubScreen('connected-accounts')} />
          <Divider />
          {/* Moved out of PAYMENTS: Representatives is a role/identity
              a user takes on (recruiter), not a payment destination --
              rewards are claimed and withdrawn from VENTS Work / the
              earnings wallet, not from here. Account-level placement
              also makes it visible to someone who has never registered as
              a Representative before, same as every other row in this
              section. */}
          <SettingRow icon={Users} label="Representatives" onPress={() => onNavigate?.('representatives')} />
          {currentUser?.role !== 'organizer' && (
            <>
              <Divider />
              {/* No standalone "switch role" toggle exists -- the real
                  Become-an-Organizer flow lives on the Profile tab, so this
                  honestly routes there rather than fabricating an instant
                  role-switch action. */}
              <SettingRow icon={ArrowLeftRight} label="Switch to Organizer" onPress={() => onNavigate?.('profile')} />
            </>
          )}
        </Section>

        <Section title="PREFERENCES">
          <SettingRow icon={Bell} label="Push Notifications" toggle={pushNotifs} onToggle={setPushNotifs} />
          <Divider />
          <SettingRow icon={Moon} label="Dark Mode" toggle={isDark} onToggle={onToggleDark} />
          <Divider />
          {/* Device-local on/off switch for the VENTS AI bottom-nav
              destination -- see src/lib/ventsAiPreference.ts. onToggle only
              fires the real toggle() handler below (not a bare
              SyntheticEvent-leak pattern, same guard as every other row
              here -- see SettingRow's own comment). VENTS AI is web-only
              for this release, so this row -- a promotional entry point in
              its own right -- doesn't render on either mobile platform;
              web is unaffected. */}
          {!isMobileNativeForAiGate() && (
            <>
              <SettingRow
                icon={Sparkles}
                label="VENTS AI"
                toggle={ventsAiEnabled}
                onToggle={(v) => onToggleVentsAi?.(v)}
              />
              <Divider />
            </>
          )}
          {/* No real localization system exists yet (single hardcoded
              English UI) -- shown as an honest static value rather than a
              working picker, instead of fabricating language options. */}
          <SettingRow icon={Globe} label="Language" value="English" />
        </Section>

        <Section title="SECURITY">
          <SettingRow icon={Shield} label="Change Password" onPress={() => setSubScreen('change-password')} />
          <Divider />
          <SettingRow icon={Shield} label="Location Services" toggle={locationServices} onToggle={setLocationServices} />
          <Divider />
          <SettingRow icon={Shield} label="Privacy & Security" onPress={() => onNavigate?.('privacy-security')} />
          {/* No "Face ID Login" or "Linked Devices" row -- there is no
              login-time biometric toggle or active-session list anywhere in
              the backend (the only real biometric check in the app is
              WalletScreen's local transaction-confirmation gate, a
              different feature), so PD3's third/fourth Security rows are
              not reproduced rather than faked. */}
        </Section>

        <Section title="PAYMENTS">
          <SettingRow icon={Wallet} label="Wallet & Cards" onPress={() => onNavigate?.('customer-wallet')} />
          <Divider />
          <SettingRow icon={Gift} label="Vents Cents" onPress={() => onNavigate?.('referral')} />
          <Divider />
          {/* No separate transaction-history screen exists -- the wallet
              screen already lists real transactions, so this is a second
              real entry point into that same data, not a new feature. */}
          <SettingRow icon={Receipt} label="Transaction History" onPress={() => onNavigate?.('customer-wallet')} />
        </Section>

        <Section title="SUPPORT & LEGAL">
          <SettingRow icon={HelpCircle} label="Help Center" onPress={() => onNavigate?.('help-support')} />
          <Divider />
          <SettingRow icon={Shield} label="Terms & Privacy" onPress={() => openExternalUrl('https://getvents.com/terms')} />
          <Divider />
          {/* No dedicated About screen exists -- shown as a real, static
              version value rather than inventing new "about" content. */}
          <SettingRow icon={Info} label="About VENTS" value={appVersionLabel()} />
        </Section>

        {/* Additional real, working settings that PD3 doesn't depict but
            that would otherwise be deleted functionality if dropped --
            kept below the PD3-matching primary structure rather than
            removed. */}
        <Section title="MORE NOTIFICATIONS">
          <SettingRow icon={Bell} label="Email Updates" toggle={emailNotifs} onToggle={setEmailNotifs} />
          <Divider />
          <SettingRow icon={Star} label="Promotions & Deals" toggle={promoNotifs} onToggle={handlePromoToggle} />
          {/* Announcement-group mute controls -- shown only for a group
              this user is actually (automatically) a member of. Never
              rendered as editable membership: there is no "join"/"leave"
              control here, only mute/unmute of announcements for a
              membership the server already granted. */}
          {!announcementPrefsLoading && announcementGroupIds.organizers && (
            <>
              <Divider />
              <SettingRow
                testId="setting-row-organizer-announcements"
                icon={Bell}
                label="Organizer Announcements"
                toggle={!mutedAnnouncementGroupIds.has(announcementGroupIds.organizers)}
                onToggle={(v) => handleToggleAnnouncementMute(announcementGroupIds.organizers!, v)}
                disabled={!!announcementMutePending[announcementGroupIds.organizers]}
              />
            </>
          )}
          {!announcementPrefsLoading && announcementGroupIds.service_providers && (
            <>
              <Divider />
              <SettingRow
                testId="setting-row-service-provider-announcements"
                icon={Bell}
                label="Service Provider Announcements"
                toggle={!mutedAnnouncementGroupIds.has(announcementGroupIds.service_providers)}
                onToggle={(v) => handleToggleAnnouncementMute(announcementGroupIds.service_providers!, v)}
                disabled={!!announcementMutePending[announcementGroupIds.service_providers]}
              />
            </>
          )}
          <Divider />
          <SettingRow
            icon={Trash2}
            label={clearingNotifs ? 'Clearing…' : notifsCleared ? 'Cleared ✓' : 'Clear Notification History'}
            onPress={() => setShowClearNotifsConfirm(true)}
          />
        </Section>

        {/* APPEARANCE section removed — Midnight Neon is enforced system-wide.
            Location Services / Privacy & Security now live once, in the
            SECURITY section above — not duplicated here. */}
        <Section title="LEGAL LINKS">
          <SettingRow icon={Shield} label="Privacy Policy" onPress={() => openExternalUrl('https://getvents.com/privacy')} />
          <Divider />
          <SettingRow icon={Shield} label="Refund Policy" onPress={() => openExternalUrl('https://getvents.com/refunds')} />
        </Section>

        <Section title="RESOURCES">
          <SettingRow icon={MessageCircle} label="Contact Support" onPress={() => openExternalUrl('mailto:support@getvents.com')} />
          <Divider />
          <SocialRow icon={SiInstagram} label="Follow on Instagram" background="#8E5CF7" onPress={() => openExternalUrl('https://instagram.com/vents.app')} />
          <Divider />
          <SocialRow icon={SiX} label="Follow on X" background="#000" onPress={() => openExternalUrl('https://x.com/vents_app')} />
          <Divider />
          <SocialRow icon={SiTiktok} label="Follow on TikTok" background="#000" onPress={() => openExternalUrl('https://www.tiktok.com/@vents.app')} />
        </Section>

        {/* Log Out -- matches PD3's centered red pill (not the old left-
            aligned row-with-icon treatment). Delete Account kept as its own
            separate danger row underneath, same as before. */}
        <div
          onClick={onSignOut}
          style={{ textAlign: 'center', margin: '26px 20px 6px', fontSize: '14px', fontWeight: 600, color: '#f87171', padding: '13px 0', borderRadius: '14px', background: 'rgba(248,113,113,0.08)', border: '1px solid rgba(248,113,113,0.2)', cursor: 'pointer' }}
        >
          Log Out
        </div>
        <div style={{ margin: '0 20px 8px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={{ background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.2)', borderRadius: '16px', padding: '0 14px' }}>
            <SettingRow icon={Trash2} label="Delete Account" onPress={() => setSubScreen('delete-account')} danger />
          </div>
        </div>

        <p style={{ textAlign: 'center', color: '#5c5566', fontSize: '12px', margin: '0 20px 30px' }}>
          {appVersionLabel()}
        </p>
      </div>

      <ConfirmDialog
        open={showClearNotifsConfirm}
        title="Clear notification history?"
        message="This will remove all notification history and cannot be undone."
        confirmLabel="Clear"
        danger
        onConfirm={handleClearNotifications}
        onCancel={() => setShowClearNotifsConfirm(false)}
      />
    </div>
  );
}

// Handoff PD2: real per-user Instagram/X/TikTok handles (users.
// instagram_handle/x_handle/tiktok_handle, 0079_user_social_handles.sql),
// editable here and shown on the public organizer profile
// (UserProfileScreen) -- distinct from the "RESOURCES" section's static
// links to VENTS' own corporate social accounts, which this screen does
// not touch.
const SOCIAL_HANDLE_FIELDS = [
  { key: 'instagram_handle' as const, label: 'Instagram', icon: SiInstagram, background: '#8E5CF7', placeholder: 'username' },
  { key: 'x_handle' as const, label: 'X (Twitter)', icon: SiX, background: '#000', placeholder: 'username' },
  { key: 'tiktok_handle' as const, label: 'TikTok', icon: SiTiktok, background: '#000', placeholder: 'username' },
];

function ConnectedAccountsScreen({ currentUser, onBack, onProfileUpdated }: { currentUser: any; onBack: () => void; onProfileUpdated?: (fields: any) => void }) {
  const [handles, setHandles] = useState<Record<string, string>>({ instagram_handle: '', x_handle: '', tiktok_handle: '' });
  const [loading, setLoading] = useState(true);
  const [editingField, setEditingField] = useState<typeof SOCIAL_HANDLE_FIELDS[number] | null>(null);
  const [draftValue, setDraftValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    async function load() {
      if (!currentUser?.id) return;
      try {
        const { data, error: err } = await supabase
          .from('users')
          .select('instagram_handle, x_handle, tiktok_handle')
          .eq('id', currentUser.id)
          .maybeSingle();
        if (err) throw err;
        if (data) {
          setHandles({
            instagram_handle: data.instagram_handle || '',
            x_handle: data.x_handle || '',
            tiktok_handle: data.tiktok_handle || '',
          });
        }
      } catch (err) {
        console.error('Failed to load connected accounts:', err);
        Sentry.captureException(err);
      } finally {
        setLoading(false);
      }
    }
    load();
  }, [currentUser?.id]);

  function openEditor(field: typeof SOCIAL_HANDLE_FIELDS[number]) {
    setError(null);
    setDraftValue(handles[field.key]);
    setEditingField(field);
  }

  async function saveHandle() {
    if (!editingField || !currentUser?.id) return;
    const cleaned = draftValue.trim().replace(/^@/, '');
    const format = editingField.key === 'x_handle' ? /^[A-Za-z0-9_]{1,15}$/ : editingField.key === 'tiktok_handle' ? /^[A-Za-z0-9._]{1,24}$/ : /^[A-Za-z0-9._]{1,30}$/;
    if (cleaned && !format.test(cleaned)) {
      setError(`Enter a valid ${editingField.label} handle, or leave blank to disconnect.`);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const { error: err } = await supabase
        .from('users')
        .update({ [editingField.key]: cleaned || null })
        .eq('id', currentUser.id);
      if (err) throw err;
      setHandles((prev) => ({ ...prev, [editingField.key]: cleaned }));
      onProfileUpdated?.({ [editingField.key]: cleaned || null });
      setEditingField(null);
    } catch (err: any) {
      setError(err?.message || 'Could not save. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  const inputStyle: React.CSSProperties = {
    width: '100%', background: '#090514', border: '1px solid rgba(255,255,255,0.08)',
    borderRadius: '12px', padding: '12px 14px', color: '#F0F0FF', fontSize: '14px',
    outline: 'none', boxSizing: 'border-box',
  };

  return (
    <div style={{ background: '#020005', width: '100%', height: '100%', display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: 'calc(20px + env(safe-area-inset-top)) 16px 14px', flexShrink: 0 }}>
        <button onClick={onBack} style={{ background: '#090514', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '50%', width: '36px', height: '36px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
          <ArrowLeft size={16} color="#C4C9E0" />
        </button>
        <h1 style={{ color: '#F0F0FF', fontSize: '20px', fontWeight: 700, margin: 0 }}>Connected Accounts</h1>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: '8px 16px calc(24px + env(safe-area-inset-bottom))' }}>
        {loading ? (
          <p style={{ color: '#8B8FA8', fontSize: '13px' }}>Loading…</p>
        ) : (
          <>
            <p style={{ color: '#8B8FA8', fontSize: '11px', fontWeight: 700, letterSpacing: '0.5px', textTransform: 'uppercase', margin: '8px 0 8px 4px' }}>Social</p>
            <div style={{ borderRadius: '16px', background: '#121019', border: '1px solid rgba(255,255,255,0.06)', padding: '0 14px' }}>
              {SOCIAL_HANDLE_FIELDS.map((field, i) => (
                <button
                  key={field.key}
                  onClick={() => openEditor(field)}
                  style={{
                    width: '100%', display: 'flex', alignItems: 'center', gap: '12px',
                    padding: '14px 0', background: 'none', border: 'none', cursor: 'pointer', textAlign: 'left',
                    borderBottom: i < SOCIAL_HANDLE_FIELDS.length - 1 ? '1px solid rgba(255,255,255,0.05)' : 'none',
                  }}
                >
                  <span style={{ width: '36px', height: '36px', borderRadius: '10px', background: field.background, border: field.key === 'x_handle' ? '1px solid rgba(255,255,255,0.12)' : 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    <field.icon size={16} color="#fff" />
                  </span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ fontSize: '15px', fontWeight: 600, color: '#fff', display: 'block' }}>{field.label}</span>
                    <span style={{ fontSize: '12px', color: 'rgba(237,234,245,0.55)' }}>{handles[field.key] ? `@${handles[field.key]}` : 'Not connected'}</span>
                  </div>
                  <ChevronRight size={16} color="rgba(237,234,245,0.4)" />
                </button>
              ))}
            </div>
            <p style={{ fontSize: '12px', lineHeight: 1.5, color: 'rgba(237,234,245,0.45)', margin: '14px 4px 0' }}>
              Connected accounts show on your public organizer profile so attendees can find you elsewhere.
            </p>
          </>
        )}
      </div>

      {editingField && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'flex-end', zIndex: 50 }} onClick={() => setEditingField(null)}>
          <div
            onClick={(e) => e.stopPropagation()}
            style={{ width: '100%', background: '#121019', borderRadius: '20px 20px 0 0', border: '1px solid rgba(255,255,255,0.1)', padding: '20px 20px calc(20px + env(safe-area-inset-bottom))', display: 'flex', flexDirection: 'column', gap: '12px' }}
          >
            <span style={{ width: '38px', height: '4px', borderRadius: '99px', background: 'rgba(255,255,255,0.22)', alignSelf: 'center', marginBottom: '4px' }} />
            <h2 style={{ margin: 0, fontSize: '17px', fontWeight: 700, color: '#fff' }}>{editingField.label} handle</h2>
            {error && <p style={{ color: '#F87171', fontSize: '13px', margin: 0 }}>{error}</p>}
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', background: '#090514', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '12px', padding: '0 14px' }}>
              <span style={{ color: 'rgba(237,234,245,0.5)', fontSize: '14px' }}>@</span>
              <input
                value={draftValue}
                onChange={(e) => setDraftValue(e.target.value.replace(/^@/, ''))}
                placeholder={editingField.placeholder}
                autoFocus
                style={{ ...inputStyle, border: 'none', padding: '12px 0', background: 'none' }}
              />
            </div>
            <button
              onClick={saveHandle}
              disabled={saving}
              style={{ height: '52px', borderRadius: '14px', background: '#7B2FBE', border: 'none', color: '#fff', fontSize: '15px', fontWeight: 700, cursor: saving ? 'wait' : 'pointer', marginTop: '4px' }}
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
            <button onClick={() => setEditingField(null)} style={{ height: '44px', background: 'none', border: 'none', color: 'rgba(237,234,245,0.66)', fontSize: '14px', fontWeight: 600, cursor: 'pointer' }}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function DeleteAccountScreen({
  currentUser,
  onBack,
  onDeleted,
}: {
  currentUser: { id: string; email: string; full_name: string | null; role: string } | null;
  onBack: () => void;
  onDeleted: () => void;
}) {
  const [confirmText, setConfirmText] = useState('');
  const [step, setStep] = useState<'warn' | 'blocked' | 'confirm' | 'done'>('warn');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blockers, setBlockers] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);

  const continueToConfirm = async () => {
    setChecking(true);
    const codes = await fetchDeletionBlockers();
    setChecking(false);
    setBlockers(codes);
    setStep(codes.length > 0 ? 'blocked' : 'confirm');
  };

  const handleDelete = async () => {
    if (confirmText !== 'DELETE') return;
    setLoading(true);
    setError(null);
    try {
      // Ensure hc.userToken is set so auth.uid() resolves inside the RPC —
      // without this, a stale/unset client token intermittently makes the
      // function see auth.uid() as null and fail with "Not authenticated"
      // even though the user is genuinely signed in.
      await getAuthToken();
      const { error: rpcErr } = await supabase.rpc('delete_own_account' as any);
      if (rpcErr) {
        const codes = parseDeletionBlocked(rpcErr);
        if (codes) { setBlockers(codes); setStep('blocked'); return; }
        throw rpcErr;
      }
      setStep('done');
      setTimeout(() => onDeleted(), 3000);
    } catch (err: any) {
      console.error('Account deletion failed:', err);
      Sentry.captureException(err);
      setError('Account deletion failed. Please try again or contact support@getvents.com.');
    } finally {
      setLoading(false);
    }
  };

  if (step === 'done') {
    return (
      <div style={{ background: '#020005', height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '32px', textAlign: 'center', fontFamily: 'Manrope, sans-serif' }}>
        <span style={{ fontSize: '48px', marginBottom: '20px' }}>✓</span>
        <p style={{ color: '#F0F0FF', fontSize: '18px', fontWeight: 700, marginBottom: '12px' }}>Account Deleted</p>
        <p style={{ color: '#8B8FA8', fontSize: '14px', lineHeight: 1.6, marginBottom: '16px' }}>
          Your personal data has been anonymized and your account has been closed.
        </p>
        <p style={{ color: '#8B8FA8', fontSize: '13px', lineHeight: 1.6 }}>
          If this was a mistake, contact us:<br />
          <strong style={{ color: '#A78BFA' }}>support@getvents.com</strong><br />
          WhatsApp: <strong style={{ color: '#A78BFA' }}>+234 9030737368</strong>
        </p>
      </div>
    );
  }

  return (
    <div style={{ background: '#020005', height: '100%', display: 'flex', flexDirection: 'column', fontFamily: 'Manrope, sans-serif' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
        <button onClick={onBack} style={{ background: 'none', border: 'none', color: '#8B8FA8', cursor: 'pointer', padding: '4px' }}>
          <ArrowLeft size={20} />
        </button>
        <span style={{ color: '#EF4444', fontSize: '16px', fontWeight: 700 }}>Delete Account</span>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: '20px 16px' }}>
        {step === 'warn' && (
          <>
            <div style={{ background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.2)', borderRadius: '16px', padding: '20px', marginBottom: '20px' }}>
              <p style={{ color: '#EF4444', fontSize: '15px', fontWeight: 700, marginBottom: '12px' }}>⚠️ This cannot be undone</p>
              <p style={{ color: '#C4C9E0', fontSize: '13px', lineHeight: 1.6 }}>Deleting your account will permanently:</p>
              <ul style={{ color: '#C4C9E0', fontSize: '13px', lineHeight: 1.8, marginTop: '8px', paddingLeft: '20px' }}>
                <li>Anonymize your name, email, username, and profile photo</li>
                <li>Remove your bio, phone number, and cover photo</li>
                <li>Delete reviews you have written and messages you have sent</li>
                <li>Cancel any pending ticket reservations</li>
                <li>Block future sign-up with this email address</li>
              </ul>
            </div>
            <div style={{ background: 'rgba(16,185,129,0.06)', border: '1px solid rgba(16,185,129,0.15)', borderRadius: '16px', padding: '16px', marginBottom: '24px' }}>
              <p style={{ color: '#10B981', fontSize: '13px', fontWeight: 600, marginBottom: '6px' }}>What is kept:</p>
              <ul style={{ color: '#C4C9E0', fontSize: '13px', lineHeight: 1.8, paddingLeft: '20px' }}>
                <li>Ticket purchase history (required by Nigerian law for 7 years)</li>
                <li>Wallet and payout transaction history, for financial record-keeping.</li>
              </ul>
              <p style={{ color: '#C4C9E0', fontSize: '13px', lineHeight: 1.6, marginTop: '8px' }}>You can't delete your account while money or a booking is still open — for example a wallet balance, a payout, an upcoming event with tickets sold, or a refund in progress.</p>
            </div>
            <button onClick={continueToConfirm} disabled={checking} aria-busy={checking} style={{ width: '100%', background: 'rgba(239,68,68,0.15)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: '14px', padding: '14px', color: '#EF4444', fontSize: '15px', fontWeight: 700, cursor: 'pointer', marginBottom: '8px' }}>
              {checking ? 'Checking your account…' : 'I understand, continue'}
            </button>
            <button onClick={onBack} style={{ width: '100%', background: 'none', border: 'none', color: '#8B8FA8', fontSize: '14px', cursor: 'pointer', padding: '10px' }}>
              Cancel
            </button>
          </>
        )}

        {step === 'blocked' && (
          <div data-testid="delete-account-blocked">
            <p role="alert" style={{ color: '#F0F0FF', fontSize: '15px', fontWeight: 700, marginBottom: '8px' }}>You can't delete your account yet</p>
            <p style={{ color: '#8B8FA8', fontSize: '13px', marginBottom: '12px', lineHeight: 1.5 }}>Resolve these first:</p>
            <ul style={{ color: '#C4C9E0', fontSize: '13px', lineHeight: 1.7, paddingLeft: '20px', marginBottom: '16px' }}>
              {blockers.map((code) => <li key={code}>{deletionBlockerMessage(code)}</li>)}
            </ul>
            <p style={{ color: '#8B8FA8', fontSize: '13px', marginBottom: '20px', lineHeight: 1.5 }}>Need help? Contact support@getvents.com.</p>
            <button onClick={onBack} style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: 'none', borderRadius: '14px', padding: '14px', color: '#F0F0FF', fontSize: '15px', fontWeight: 700, cursor: 'pointer' }}>
              Back to settings
            </button>
          </div>
        )}

        {step === 'confirm' && (
          <>
            <p style={{ color: '#F0F0FF', fontSize: '15px', fontWeight: 700, marginBottom: '8px' }}>Type DELETE to confirm</p>
            <p style={{ color: '#8B8FA8', fontSize: '13px', marginBottom: '20px', lineHeight: 1.5 }}>
              Type the word <strong style={{ color: '#EF4444' }}>DELETE</strong> in capital letters to permanently delete your account.
            </p>
            <input
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder="Type DELETE here"
              style={{ width: '100%', background: 'rgba(255,255,255,0.04)', border: confirmText === 'DELETE' ? '1px solid #EF4444' : '1px solid rgba(255,255,255,0.1)', borderRadius: '12px', padding: '14px', color: '#F0F0FF', fontSize: '16px', fontWeight: 700, outline: 'none', boxSizing: 'border-box', letterSpacing: '2px', fontFamily: 'inherit', marginBottom: '16px' }}
            />
            {error && <p style={{ color: '#EF4444', fontSize: '13px', marginBottom: '12px' }}>{error}</p>}
            <button
              onClick={handleDelete}
              disabled={confirmText !== 'DELETE' || loading}
              style={{ width: '100%', background: confirmText === 'DELETE' ? '#DC2626' : 'rgba(239,68,68,0.15)', border: 'none', borderRadius: '14px', padding: '14px', color: '#fff', fontSize: '15px', fontWeight: 700, cursor: confirmText === 'DELETE' ? 'pointer' : 'not-allowed', opacity: loading ? 0.7 : 1, marginBottom: '8px' }}
            >
              {loading ? 'Deleting...' : 'Permanently Delete My Account'}
            </button>
            <button onClick={() => setStep('warn')} style={{ width: '100%', background: 'none', border: 'none', color: '#8B8FA8', fontSize: '14px', cursor: 'pointer', padding: '10px' }}>
              Go back
            </button>
          </>
        )}
      </div>
    </div>
  );
}
