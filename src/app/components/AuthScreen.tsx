import { useState, useRef, useEffect } from 'react';
import { RepresentativeInviteBanner } from './work/RepresentativeInviteBanner';
import { ArrowLeft, Eye, EyeOff, Mail, Lock, User, AlertCircle, MapPin, X, ChevronRight, ChevronDown, Check, ShieldCheck } from 'lucide-react';
import { PhoneInput } from './PhoneInput';
import { resolveUsernameToLoginEmail, getLoginAccountStatus, LoginLookupError, LOGIN_MESSAGES } from '../../lib/loginLookup';
import { AuthMode } from './types';
import { VentsLogo } from './VentsLogo';
import { supabase } from '../../lib/supabase';
import { uploadAllowanceError } from '../../lib/uploadAllowance';
import { openExternalUrl } from '../../lib/externalLink';
import { subdivisionsForCountry } from '../../lib/countrySubdivisions';
import { pickImage } from '../../lib/pickImage';
import { ImageCropperModal } from './ImageCropperModal';
import { verifyTOTP } from '../../lib/totp';
import { analytics } from '../../lib/analyticsEvents';
import { validateUsername, validatePassword, MIN_PASSWORD_LENGTH } from '../../lib/sanitize';
import { signupSchema, loginSchema, firstValidationError } from '../../lib/schemas';
import { REGION } from '../../lib/regionConfig';
import { COUNTRY_CODES, DEFAULT_COUNTRY, countryByIso, isPlausibleNationalNumber, buildE164 } from '../../lib/countries';
import { savePendingVerification, getPendingVerification, clearPendingVerification, PendingSignupProfile } from '../../lib/pendingVerification';
import { Sentry } from '../../lib/sentry';
import { isConfirmedDuplicateEmailError, isUnconfirmedDuplicateSignupError } from '../../lib/duplicateSignupEmail';
import { withTimeoutFallback, TimeoutFallbackError } from '../../lib/withTimeoutFallback';
import { ventsColors, ventsTypography } from '../../lib/ventsDesignTokens';
import { DobPicker } from './DobPicker';
import { OtpCodeBoxes } from './OtpCodeBoxes';
import { APP_VERSION } from '../../lib/appVersion';

// Must match Supabase Auth's mailer_otp_length project setting (currently 8,
// not the library default of 6) -- confirmed via the Management API before
// this change. A mismatch here means the email always shows more digits
// than the input can ever hold, so verification can never succeed.
const EMAIL_OTP_LENGTH = 8;

// Best-effort abuse guard for traffic going through this screen — Supabase
// Auth's own endpoints run outside our schema, so this can't stop a scripted
// attacker who skips our UI and calls them directly. It does stop the
// overwhelmingly common case: a script or bot hammering our actual
// login/signup/reset form. Dual-keyed server-side (per-identifier and
// per-IP) inside check_auth_rate_limit(); throws a friendly message rather
// than letting the raw 'rate_limited' RPC error reach the user.
async function checkAuthRateLimit(action: 'login' | 'signup' | 'password_reset', identifier: string) {
  const { error } = await supabase.rpc('check_auth_rate_limit', { p_action: action, p_identifier: identifier });
  if (error) {
    if (String((error as any)?.message || error).includes('rate_limited')) {
      throw new Error('Too many attempts. Please wait a few minutes and try again.');
    }
    // Fail open — a rate-limit check failing for an unrelated reason (e.g.
    // a transient network blip) shouldn't block a legitimate login.
  }
}

interface AuthScreenProps {
  initialMode: AuthMode;
  userRole?: string;
  selectedState?: string;
  // Account/home country, ISO 3166-1 alpha-2, chosen via CountrySelectScreen
  // before this screen -- persisted on the profile (users.country) and used
  // here only to pre-fill the phone-country picker below. Never restricts
  // which events the account can see or buy tickets for.
  selectedCountryIso?: string;
  onBack: () => void;
  onSuccess: (userProfile: { id: string; email: string; full_name: string | null; role: string; username?: string; phone_number?: string; state?: string; avatar_url?: string; cover_url?: string; isOrganizer?: boolean; is_verified?: boolean; vc_badge?: string; is_service_provider?: boolean; country?: string; profileWarning?: string }) => void;
  // Used instead of calling supabase.auth.signOut() directly when a
  // suspended/deleted account is caught right after a successful
  // signInWithPassword. A direct signOut() call here fires Supabase's own
  // SIGNED_OUT event, which App.tsx's global onAuthStateChange listener
  // reacts to by forcing setScreen('welcome') -- unmounting this screen
  // (and wiping its local banInfo state) and sending the user to the
  // landing page instead of leaving them here to see the ban message.
  // silentSignOut (App.tsx) sets the same explicitSignOutRef that
  // handleSignOut uses to suppress that listener, so this screen stays
  // mounted and in control of its own navigation.
  silentSignOut: () => Promise<void>;
  resetToken?: string;
  // Set when the user arrived via the "Verify Account" link in the
  // verification email (?verify_email=) or is resuming a signup that was
  // left mid-verification on a previous visit — jumps straight to the OTP
  // screen instead of the sign-up form.
  pendingVerificationEmail?: string;
  // Called once pendingVerificationEmail has been consumed (resumed into
  // the OTP screen, or resolved as already-verified) — the parent must
  // clear its own state in response. Without this, the prop stays set for
  // the rest of the app session and hijacks every future mount of this
  // screen (e.g. a normal "please sign in" prompt from something
  // unrelated) back into signup/OTP mode.
  onPendingVerificationConsumed?: () => void;
  // Same idea as pendingVerificationEmail, for the "Reset Password" link in
  // the recovery email (?reset_email=) — jumps straight to the forgot-
  // password OTP screen with the email pre-filled. Never triggers a new
  // resetPasswordForEmail call itself; the code was already sent by the
  // email carrying this link.
  pendingResetEmail?: string;
  // Same reasoning as onPendingVerificationConsumed, for pendingResetEmail
  // — this one is more disruptive if left stale, since it forces the
  // forgot-password screen open (not just a redirect-with-message) on
  // every subsequent Auth visit until cleared.
  onPendingResetConsumed?: () => void;
  // Kill switch (app_config.disable_signups) — the server-side signup path
  // itself can't be gated (Supabase Auth's own signup endpoint runs outside
  // our schema), so this blocks the client's own signup attempt and the
  // check_signups_enabled() pre-flight RPC blocks it again server-side for
  // any caller that goes through our RPC layer at all.
  signupsDisabled?: boolean;
}

const INPUT_STYLE: React.CSSProperties = {
  flex: 1,
  background: 'none',
  border: 'none',
  outline: 'none',
  color: ventsColors.white,
  fontSize: '16px',
  fontFamily: ventsTypography.fontBody,
};

// Fields sit on the redesign's canvas (#08070C). Per the design artifact's
// §02 input spec: raised "elevated" surface, glass border, 14px radius --
// these constants keep every field (text rows, date input, state picker) on
// one consistent raised surface with a readable edge, matching every other
// input across the redesigned screens.
const FIELD_BG = ventsColors.elevated;
const FIELD_BORDER = ventsColors.glassBorder;
const FIELD_RADIUS = '14px';

const BTN_PRIMARY: React.CSSProperties = {
  width: '100%',
  height: '52px',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  background: ventsColors.accentStrong,
  border: 'none',
  borderRadius: FIELD_RADIUS,
  padding: '0 24px',
  color: ventsColors.white,
  fontSize: '16px',
  fontWeight: 700,
  fontFamily: ventsTypography.fontBody,
  cursor: 'pointer',
  boxShadow: '0 10px 30px -12px rgba(142,92,247,0.9)',
};

// Profile photo limits. The file is cropped and re-encoded to JPEG before
// upload, so this cap is about refusing absurd inputs early (and not burning a
// mobile data plan decoding a 40MB RAW) rather than about the final object size.
const MAX_AVATAR_BYTES = 8 * 1024 * 1024;
const ALLOWED_AVATAR_TYPES = [
  'image/jpeg', 'image/pjpeg', 'image/png', 'image/webp', 'image/gif',
  'image/heic', 'image/heif',
];

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  return `${Math.max(1, Math.round(bytes / 1024))}KB`;
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());
}

function InputRow({
  icon: Icon,
  placeholder,
  value,
  onChange,
  type = 'text',
  right,
  error,
  onEnter,
}: {
  icon: React.ElementType;
  placeholder: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  right?: React.ReactNode;
  error?: string;
  /** Submit the surrounding form when Enter is pressed in this field. */
  onEnter?: () => void;
}) {
  return (
    <div>
      <div
        className="auth-input-row"
        style={{
          display: 'flex',
          alignItems: 'center',
          background: FIELD_BG,
          border: `1px solid ${error ? 'rgba(239,68,68,0.6)' : FIELD_BORDER}`,
          borderRadius: FIELD_RADIUS,
          height: '52px',
          padding: '0 16px',
          gap: '12px',
        }}
      >
        <Icon size={18} color={error ? '#EF4444' : '#94A3B8'} />
        <input
          type={type}
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onEnter ? (e) => { if (e.key === 'Enter') { e.preventDefault(); onEnter(); } } : undefined}
          style={INPUT_STYLE}
        />
        {right}
      </div>
      {error && (
        <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: '5px', marginTop: '5px', paddingLeft: '4px' }}>
          <AlertCircle size={12} color="#EF4444" />
          <span style={{ color: '#EF4444', fontSize: '11px' }}>{error}</span>
        </div>
      )}
    </div>
  );
}

// Handoff A3/LG1 anatomy: a mono uppercase label ABOVE a plain field, no
// leading icon -- distinct from InputRow's icon+placeholder-only style,
// which stays as-is for the flows this pass didn't touch (forgot/reset).
function LabeledField({
  label,
  placeholder,
  value,
  onChange,
  type = 'text',
  error,
  onEnter,
  right,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  error?: string;
  onEnter?: () => void;
  right?: React.ReactNode;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      <span style={{ fontFamily: ventsTypography.fontMono, fontSize: '11px', fontWeight: 600, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'rgba(237,234,245,0.55)' }}>
        {label}
      </span>
      <div
        className="auth-input-row"
        style={{
          display: 'flex',
          alignItems: 'center',
          background: FIELD_BG,
          border: `1px solid ${error ? 'rgba(239,68,68,0.6)' : FIELD_BORDER}`,
          borderRadius: FIELD_RADIUS,
          height: '52px',
          padding: '0 16px',
          gap: '12px',
        }}
      >
        <input
          type={type}
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onEnter ? (e) => { if (e.key === 'Enter') { e.preventDefault(); onEnter(); } } : undefined}
          style={INPUT_STYLE}
        />
        {right}
      </div>
      {error && (
        <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: '5px', paddingLeft: '4px' }}>
          <AlertCircle size={12} color="#EF4444" />
          <span style={{ color: '#EF4444', fontSize: '11px' }}>{error}</span>
        </div>
      )}
    </div>
  );
}

export function AuthScreen({ initialMode, userRole, selectedState, selectedCountryIso, onBack, onSuccess, silentSignOut, resetToken, pendingVerificationEmail, onPendingVerificationConsumed, pendingResetEmail, onPendingResetConsumed, signupsDisabled = false }: AuthScreenProps) {
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const otpInputRef = useRef<HTMLInputElement>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [signupState, setSignupState] = useState('');
  const [role, setRole] = useState<'attendee' | 'organizer' | null>(
    userRole === 'organizer' || userRole === 'organiser' ? 'organizer'
    : userRole === 'attendee' ? 'attendee'
    : null
  );
  const [showStateDropdown, setShowStateDropdown] = useState(false);
  const [stateDropdownQuery, setStateDropdownQuery] = useState('');
  const stateDropdownRef = useRef<HTMLDivElement>(null);
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  // Raw national-number digits only — the country dial code is tracked
  // separately so the selector can change without re-parsing the input.
  const [phone, setPhone] = useState<string>('');
  const [phoneCountryCode, setPhoneCountryCode] = useState<string>(
    (selectedCountryIso && countryByIso(selectedCountryIso)?.code) || REGION.phoneCountryCode
  );
  // A curated state/province/region picker only exists for a handful of
  // countries (see countrySubdivisions.ts) -- every other country falls
  // back to a free-text region field rather than a fabricated or
  // incorrect subdivision list. Driven by selectedCountryIso (the
  // account/home country chosen in CountrySelectScreen), NOT
  // phoneCountryCode -- a phone number's dial code is not the same signal
  // as the account's country (e.g. a Rwandan account previously got the
  // Nigerian state picker if phoneCountryCode still happened to read
  // Nigeria's +234, which is exactly the bug this fixes), and falls back
  // to the phone country only when no account country is available yet
  // (e.g. very early in the form, or a mode where selectedCountryIso
  // isn't meaningful).
  const signupCountryIso = selectedCountryIso
    || (COUNTRY_CODES.find((c) => c.code === phoneCountryCode) || DEFAULT_COUNTRY).iso;
  const signupSubdivisions = subdivisionsForCountry(signupCountryIso);
  const handlePhoneCountryChange = (code: string) => {
    // Switching country must not leave a stale Nigerian state (or a
    // free-text value typed for a different country) behind.
    setPhoneCountryCode(code);
    setSignupState('');
  };
  const [loading, setLoading] = useState(false);
  const [forgotSent, setForgotSent] = useState(false);
  const [emailTouched, setEmailTouched] = useState(false);

  const [isVerifying, setIsVerifying] = useState(false);
  const [verificationCode, setVerificationCode] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [resending, setResending] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);
  // Sign-in a11y: the visible countdown ticks every second, but screen
  // readers get one stable name for the whole cooldown and ONE polite
  // announcement when resending becomes possible again.
  const [cooldownStartSeconds, setCooldownStartSeconds] = useState(0);
  const [resendReadyNotice, setResendReadyNotice] = useState('');
  const prevCooldownRef = useRef(0);
  useEffect(() => {
    const prev = prevCooldownRef.current;
    if (prev <= 0 && resendCooldown > 0) { setCooldownStartSeconds(resendCooldown); setResendReadyNotice(''); }
    if (prev > 0 && resendCooldown <= 0) setResendReadyNotice('You can resend the code now.');
    prevCooldownRef.current = resendCooldown;
  }, [resendCooldown]);
  // Set only for the "Email already exists" case thrown by our own
  // check_user_exists pre-check (line ~917 below), which -- unlike
  // Supabase's own signUp() duplicate-email error -- only ever fires for an
  // already-CONFIRMED account (check_user_exists only flags verified
  // accounts). Drives the "Log in instead" prompt on the signup form
  // instead of the plain dead-end error text it used to show.
  const [duplicateConfirmedEmail, setDuplicateConfirmedEmail] = useState(false);

  // Diagnostics for the live, unreproduced-locally "OTP screen frozen"
  // report -- see AnalyticsEvent.OtpStepShown's doc comment. Fires once per
  // mount of the real Step-3 screen (not the isolated OtpCodeBoxes harness),
  // and once more the first time a keystroke actually reaches
  // verificationCode's state, with the elapsed time between them. If the
  // freeze is real, affected sessions will show OtpStepShown with no
  // matching OtpFirstKeystroke ever recorded.
  const otpShownAtRef = useRef<number | null>(null);
  const otpFirstKeystrokeSentRef = useRef(false);
  useEffect(() => {
    if (!isVerifying) { otpShownAtRef.current = null; otpFirstKeystrokeSentRef.current = false; return; }
    otpShownAtRef.current = Date.now();
    otpFirstKeystrokeSentRef.current = false;
    analytics.otpStepShown({
      appVersion: APP_VERSION,
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
      isTouch: typeof window !== 'undefined' && ('ontouchstart' in window || navigator.maxTouchPoints > 0),
    });
  }, [isVerifying]);

  // Close the state dropdown (the small anchored panel, not a full-screen
  // sheet) when tapping anywhere outside it -- same behavior as PhoneInput's
  // country dropdown.
  useEffect(() => {
    if (!showStateDropdown) { setStateDropdownQuery(''); return; }
    const handleClick = (e: MouseEvent) => {
      if (stateDropdownRef.current && !stateDropdownRef.current.contains(e.target as Node)) setShowStateDropdown(false);
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [showStateDropdown]);

  // Resume a signup left mid-verification: either the caller told us
  // exactly which email (arrived via the "Verify Account" email link), or
  // there's a still-fresh pending verification saved locally from a prior
  // visit (app closed/backgrounded before the OTP was entered).
  useEffect(() => {
    if (isVerifying) return;
    const existingPending = getPendingVerification();
    const resumeEmail = pendingVerificationEmail || existingPending?.email;
    if (!resumeEmail) return;

    // Tell the parent this prop has been seen, regardless of which branch
    // below actually runs — otherwise it stays set in App.tsx forever (it's
    // never cleared there on its own) and this effect re-fires the exact
    // same way on every future mount of this screen, including a plain
    // "please sign in" prompt from something completely unrelated.
    if (pendingVerificationEmail) onPendingVerificationConsumed?.();

    // Safety net for a pendingVerification flag left stale by a pre-fix
    // build (see handleVerifyOtp: this used to be cleared only after
    // profile-completion steps that could fail/be interrupted, leaving an
    // already-verified user's flag set forever). Before forcing this
    // already-confirmed user back onto a code-entry screen for a code
    // that's long since been consumed, confirm with the server whether the
    // account is actually still unverified. check_user_exists only ever
    // flags a CONFIRMED account, so email_taken === true here means
    // verification already succeeded — clear the stale flag and send them
    // to login instead of trapping them on a dead-end OTP screen.
    let cancelled = false;
    (async () => {
      try {
        const { data } = await supabase.rpc('check_user_exists', { p_email: resumeEmail });
        if (cancelled) return;
        if (data?.email_taken) {
          clearPendingVerification();
          setSuccessMessage('Your email is already verified — please sign in.');
          setMode('login');
          return;
        }
      } catch {
        // Lookup failure isn't proof either way — fall through to the
        // normal resume behavior rather than silently dropping the user's
        // in-progress verification on a transient network hiccup.
      }
      if (cancelled) return;
      setEmail(resumeEmail);
      setIsVerifying(true);
      // Carries the existing `profile` payload forward instead of dropping
      // it — this exact re-save (triggered by arriving via the "Verify
      // Account" email link) used to call savePendingVerification with only
      // the email, which wiped the signup form data this same resume path
      // depends on to complete the profile once verification succeeds.
      if (pendingVerificationEmail) savePendingVerification(pendingVerificationEmail, existingPending?.profile);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingVerificationEmail]);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const t = setInterval(() => setResendCooldown((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, [resendCooldown]);

  // Forgot-password flow: Step 1 (verification code) → Step 2 (new password),
  // two discrete screens instead of one combined form.
  const [forgotOtpStep, setForgotOtpStep] = useState(false);
  const [forgotOtpCode, setForgotOtpCode] = useState('');
  const [forgotVerifying, setForgotVerifying] = useState(false);
  const [forgotPasswordStep, setForgotPasswordStep] = useState(false);
  const [forgotExchangedToken, setForgotExchangedToken] = useState<string | null>(null);
  const [forgotNewPassword, setForgotNewPassword] = useState('');
  const [forgotConfirmPassword, setForgotConfirmPassword] = useState('');
  const [showForgotPassword, setShowForgotPassword] = useState(false);
  const [forgotResending, setForgotResending] = useState(false);
  const [forgotResendCooldown, setForgotResendCooldown] = useState(0);
  const forgotOtpRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (forgotResendCooldown <= 0) return;
    const t = setInterval(() => setForgotResendCooldown((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, [forgotResendCooldown]);

  const resetForgotFlow = () => {
    setForgotSent(false);
    setForgotOtpStep(false);
    setForgotPasswordStep(false);
    setForgotOtpCode('');
    setForgotExchangedToken(null);
    setForgotNewPassword('');
    setForgotConfirmPassword('');
    setErrorMessage(null);
  };

  // Resume the forgot-password flow straight to Step 1 (OTP entry) when the
  // user arrived via the "Reset Password" email link (?reset_email= on web,
  // vents://reset?email= on native) — mirrors the signup pendingVerification
  // resume effect above, but deliberately does NOT call
  // resetPasswordForEmail: the code was already sent by the email carrying
  // this link, and requesting a new one here would silently invalidate it
  // out from under the user before they even get to type it in.
  useEffect(() => {
    if (!pendingResetEmail) return;
    setEmail(pendingResetEmail);
    setMode('forgot');
    setForgotSent(true);
    setForgotOtpStep(true);
    setForgotPasswordStep(false);
    // Tell the parent this prop has been seen — App.tsx never clears it on
    // its own, so without this every future mount of this screen (e.g. a
    // plain login prompt from something unrelated) would force the
    // forgot-password OTP screen open again with this same stale email,
    // for the rest of the app session.
    onPendingResetConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingResetEmail]);

  // TOTP 2FA prompt (shown after successful password auth when totp_enabled=true)
  const [totpPending, setTotpPending] = useState<null | { secret: string; profilePayload: Parameters<typeof onSuccess>[0] }>(null);
  const [totpCode, setTotpCode] = useState('');
  const [totpError, setTotpError] = useState<string | null>(null);
  const totpInputRef = useRef<HTMLInputElement>(null);

  // Ban screen (shown when status = suspended or deleted)
  const [banInfo, setBanInfo] = useState<null | { status: 'suspended' | 'deleted'; until: string | null }>(null);


  const [dob, setDob] = useState('');
  const [dobError, setDobError] = useState<string | null>(null);
  const [tosAccepted, setTosAccepted] = useState(false);

  const signupFileInputRef = useRef<HTMLInputElement>(null);
  const [signupAvatarUrl, setSignupAvatarUrl] = useState('');
  const [signupAvatarKey, setSignupAvatarKey] = useState('');
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [signupAvatarFile, setSignupAvatarFile] = useState<File | null>(null);
  const [signupAvatarPreview, setSignupAvatarPreview] = useState('');
  const [cropImageSrc, setCropImageSrc] = useState<string | null>(null);
  const [avatarError, setAvatarError] = useState<string | null>(null);

  // Revoke whichever blob URLs are still outstanding when this screen finally
  // unmounts (signup/login normally happens once per session, but a user
  // backing out of signup entirely would otherwise leak these for the rest
  // of the tab's lifetime). Tracked via refs, not the state values directly,
  // so the cleanup below always sees the latest URL rather than a stale
  // closure over whatever was current on first render.
  const cropImageSrcRef = useRef(cropImageSrc);
  cropImageSrcRef.current = cropImageSrc;
  const signupAvatarPreviewRef = useRef(signupAvatarPreview);
  signupAvatarPreviewRef.current = signupAvatarPreview;
  useEffect(() => {
    return () => {
      if (cropImageSrcRef.current) URL.revokeObjectURL(cropImageSrcRef.current);
      if (signupAvatarPreviewRef.current) URL.revokeObjectURL(signupAvatarPreviewRef.current);
    };
  }, []);

  const processSignupAvatarFile = (file: File) => {
    setErrorMessage(null);

    // accept="image/*" is only a picker hint — the user can switch the dialog
    // to "All files" and choose anything, so the type must be checked here.
    // Match on the real MIME type rather than the extension.
    if (!ALLOWED_AVATAR_TYPES.includes(file.type)) {
      setAvatarError('Please choose an image file (JPG, PNG, WebP, GIF or HEIC).');
      return;
    }
    if (file.size > MAX_AVATAR_BYTES) {
      setAvatarError(`Image is ${formatBytes(file.size)} — the maximum is ${formatBytes(MAX_AVATAR_BYTES)}.`);
      return;
    }

    setAvatarError(null);
    setCropImageSrc((prev) => { if (prev) URL.revokeObjectURL(prev); return URL.createObjectURL(file); });
  };
  const handleUploadSignupAvatar = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Reset the input so picking the same file twice still fires onChange
    // (otherwise a rejected file can't be re-selected after fixing nothing).
    e.target.value = '';
    if (file) processSignupAvatarFile(file);
  };
  const openSignupAvatarPicker = async () => {
    const native = await pickImage();
    if (native) { processSignupAvatarFile(native); return; }
    signupFileInputRef.current?.click();
  };

  const handleCropComplete = (croppedBlob: Blob) => {
    const croppedFile = new File([croppedBlob], 'avatar.jpg', { type: 'image/jpeg' });
    setSignupAvatarFile(croppedFile);
    setSignupAvatarPreview((prev) => { if (prev) URL.revokeObjectURL(prev); return URL.createObjectURL(croppedBlob); });
    setCropImageSrc((prev) => { if (prev) URL.revokeObjectURL(prev); return null; });
  };

  const uploadAvatarIfPending = async (): Promise<string> => {
    if (!signupAvatarFile) return signupAvatarUrl;
    setAvatarUploading(true);
    try {
      // Financial-hardening: same check_media_upload_rate_limit RPC every
      // other upload path uses (30/hr/user) -- safe here because this is
      // only ever called once the signup call above has returned a real
      // session (data?.session && data?.user), so auth.uid() is valid.
      const { error: limitError } = await supabase.rpc('check_media_upload_rate_limit');
      if (limitError) throw uploadAllowanceError(limitError);
      // Supabase's storage client has no InsForge-style uploadAuto() that
      // generates its own key — the object path/key must be supplied
      // explicitly. signupAvatarFile is always a freshly cropped JPEG (see
      // handleCropComplete), so a random key with a fixed extension is
      // sufficient; there's no pre-existing naming convention to match
      // since this was the only avatars-bucket upload call in the codebase.
      const key = `${crypto.randomUUID()}.jpg`;
      const { error } = await supabase.storage.from('avatars').upload(key, signupAvatarFile, {
        contentType: 'image/jpeg',
        upsert: false,
      });
      if (error) throw error;
      const { data: urlData } = supabase.storage.from('avatars').getPublicUrl(key);
      if (urlData?.publicUrl) {
        setSignupAvatarUrl(urlData.publicUrl);
        setSignupAvatarKey(key);
        return urlData.publicUrl;
      }
    } catch (err: any) {
      console.error("Failed to upload avatar:", err);
      Sentry.captureException(err);
      setErrorMessage(err.message || "Failed to upload photo. Proceeding without avatar.");
    } finally {
      setAvatarUploading(false);
    }
    return '';
  };

  // Single source of truth for password strength, shared by the live checklist
  // and the inline field error so the two can never disagree.
  const passwordRules = [
    { met: password.length >= MIN_PASSWORD_LENGTH, label: `At least ${MIN_PASSWORD_LENGTH} characters` },
    { met: /[a-z]/.test(password) && /[A-Z]/.test(password), label: 'Upper and lower case letters' },
    { met: /\d/.test(password), label: 'At least one number' },
  ];
  const isSettingPassword = mode === 'signup' || mode === 'reset';
  const unmetRuleCount = passwordRules.filter(r => !r.met).length;
  // Only surface errors once the user has actually typed — an empty field on a
  // freshly opened form is not a mistake yet.
  const passwordError = isSettingPassword && password.length > 0 && unmetRuleCount > 0
    ? `Password is missing ${unmetRuleCount} requirement${unmetRuleCount > 1 ? 's' : ''} below.`
    : undefined;
  const confirmPasswordError = isSettingPassword && confirmPassword.length > 0 && password !== confirmPassword
    ? 'Passwords do not match.'
    : undefined;

  const isEmailOrUsernameValid = (val: string) => {
    if (mode === 'login') {
      return val.trim().length >= 3;
    }
    return isValidEmail(val);
  };

  const emailError = emailTouched && email.length > 0 && !isEmailOrUsernameValid(email)
    ? (mode === 'login' ? 'Please enter a valid username or email' : 'Please enter a valid email address (e.g. name@gmail.com)')
    : undefined;

  const canSubmit = !emailError && (
    mode === 'forgot'
      ? email.length > 0
      : mode === 'signup'
      ? (!signupsDisabled &&
         email.length > 0 &&
         password.length > 0 &&
         confirmPassword.length > 0 &&
         password === confirmPassword &&
         username.trim().length > 0 &&
         phone.trim().length > 0 &&
         name.trim().length > 0 &&
         !!signupState &&
         !!role &&
         !!dob && !dobError &&
         tosAccepted)
      : mode === 'reset'
      ? (password.length > 0 && confirmPassword.length > 0 && password === confirmPassword)
      : (email.length > 0 && password.length > 0)
  );

  // Signup's Create Account button is disabled behind ~10 combined
  // conditions, but only the email-format and password-mismatch cases ever
  // got a visible inline error -- every other unmet condition (missing
  // name/username/phone/state/role/dob, or an unchecked ToS box) just left
  // the button permanently greyed out with no indication which field was
  // the blocker. This computes the first such unexplained reason so it can
  // be shown as a small hint near the button; it deliberately excludes
  // conditions that already render their own message elsewhere (emailError,
  // password mismatch, dobError, the signupsDisabled banner).
  const signupMissingFieldHint = mode === 'signup' && !signupsDisabled && !emailError
    ? (email.length === 0 ? null
      : password.length === 0 ? null
      : confirmPassword.length === 0 || password !== confirmPassword ? null
      : name.trim().length === 0 ? 'Enter your full name to continue.'
      : username.trim().length === 0 ? 'Choose a username to continue.'
      : phone.trim().length === 0 ? 'Enter your phone number to continue.'
      : !signupState ? 'Select your state to continue.'
      : !role ? 'Choose whether you\'re attending or organizing events to continue.'
      : !dob ? 'Enter your date of birth to continue.'
      : dobError ? null
      : !tosAccepted ? 'Accept the Terms & Privacy Policy to continue.'
      : null)
    : null;

  const handleEmailBlur = () => setEmailTouched(true);

  // Pressing Enter in any auth field should do exactly what tapping the primary
  // button does — including doing nothing when that button is disabled, so a
  // stray Enter can't bypass validation the button already enforces.
  const submitOnEnter = () => {
    if (loading || !canSubmit) return;
    handleSubmit();
  };

  const fetchProfileAndSucceed = async (userId: string, userEmail: string, avatarUrl?: string, pendingProfileOverride?: PendingSignupProfile) => {
    for (let i = 0; i < 20; i++) {
      const { data: profile } = await supabase
        .from('users')
        .select('*')
        .eq('id', userId)
        .maybeSingle();

      if (profile) {
        const strictRole = role === 'organizer' ? 'organizer' : 'user';

        // Role changes must go through this SECURITY DEFINER RPC —
        // check_user_role_update() rejects a plain UPDATE/upsert touching
        // `role` from an authenticated-role caller. Awaited and checked so
        // a rejected role change is visible instead of silently reverting
        // to the trigger-assigned default on next login.
        const { error: roleError } = await supabase.rpc('set_signup_role' as any, { p_role: strictRole });
        if (roleError) console.error('Signup Failure Trace — role set:', roleError);

        // Component state (name/username/phone/dob/signupState) is blank
        // whenever this screen was reached via a fresh mount rather than a
        // continuous fill-form-then-verify session — e.g. the user resumed
        // from the "Verify Account" email link (?verify_email=...), which
        // only pre-fills the email. Fall back to what was persisted at
        // signup time so a fresh mount doesn't overwrite already-entered
        // data with blanks.
        // pendingProfileOverride (captured by the caller before it cleared
        // pendingVerification) takes precedence when supplied — falls back to
        // reading it live for call sites (e.g. the non-OTP signup path) that
        // haven't already consumed/cleared it.
        const pending = pendingProfileOverride ? undefined : getPendingVerification();
        const pendingProfile = pendingProfileOverride
          ?? (pending?.email === userEmail.toLowerCase() ? pending.profile : undefined);
        const payload: Record<string, any> = {
          full_name: name.trim() || pendingProfile?.full_name || '',
          username: (username.trim() || pendingProfile?.username || '').toLowerCase(),
          phone_number: phone ? buildE164(phone, phoneCountryCode) : (pendingProfile?.phone_number || ''),
          state: (signupState || selectedState || pendingProfile?.state || '').trim(),
          country: selectedCountryIso || pendingProfile?.country || undefined,
          avatar_url: avatarUrl || signupAvatarUrl || pendingProfile?.avatar_url,
        };
        const effectiveDob = dob || pendingProfile?.date_of_birth;
        if (effectiveDob) payload.date_of_birth = effectiveDob;

        // Only write fields that actually have a value — an update payload
        // of all-blank strings (e.g. this ran with neither live state nor a
        // pending fallback available) would clobber a profile that a prior,
        // successful write already completed correctly.
        const writablePayload = Object.fromEntries(
          Object.entries(payload).filter(([, v]) => v !== '' && v != null)
        );
        if (Object.keys(writablePayload).length > 0) {
          // Scoped to this exact user's own row (.eq('id', userId), plus
          // RLS's own auth.uid() = id check underneath) -- this can only
          // ever touch the account that just signed up, never another
          // user's data.
          let { error: updateError } = await supabase.from('users').update(writablePayload).eq('id', userId);
          // One bounded retry, transient failures only. A 23505 (unique
          // constraint violation on username/phone_number) is a genuine,
          // permanent collision -- retrying can't change that outcome, so
          // it's never retried; only a real network/connection hiccup gets
          // a second, brief attempt before this gives up and lets the
          // usernameSaveFailed/phoneSaveFailed check below report it
          // honestly. Never throws either way -- a still-failing optional
          // profile-field write must never turn an otherwise-successful
          // signup into a failure.
          if (updateError && updateError.code !== '23505') {
            await new Promise((resolve) => setTimeout(resolve, 800));
            ({ error: updateError } = await supabase.from('users').update(writablePayload).eq('id', userId));
          }
          if (updateError) { console.error('Signup Failure Trace — profile completion update:', updateError); Sentry.captureException(updateError); }
        }

        const { data: verifiedProfile } = await supabase
          .from('users')
          .select('*')
          .eq('id', userId)
          .maybeSingle();

        const finalProfile = verifiedProfile || profile;
        // Reflect whatever role actually landed in the DB, not the client's
        // pre-write guess — if set_signup_role failed above, this correctly
        // shows the trigger-assigned 'user' rather than masking it.
        const verifiedRole = finalProfile.role;
        const verifiedIsOrganizer = finalProfile.is_organizer === true || finalProfile.role === 'admin';

        // ROOT-CAUSE FIX (Admin Console "incomplete users" follow-up): the
        // onSuccess payload below used to fall back to the client's own
        // typed value (`payload.username`/`payload.phone_number`) whenever
        // the verified DB row came back without one -- e.g. because the
        // corrective update above hit a genuine unique-constraint collision
        // (someone else has that exact username/phone). That made the
        // user's own session display a username/phone that was NEVER
        // actually saved, with zero indication anything went wrong --
        // exactly the same silent-mismatch shape as the admin-console bug,
        // just surfacing in the user's own client instead of the DB. Only
        // username/phone need this treatment (they're the only two
        // unique-constrained, collision-prone fields here); full_name/
        // state/country have no such constraint and can't silently fail to
        // persist, so their existing `|| payload.x` fallback (a defensive
        // read-after-write safety net, not a masking risk) is unchanged.
        const usernameSaveFailed = !!payload.username && !finalProfile.username;
        const phoneSaveFailed = !!payload.phone_number && !finalProfile.phone_number;
        let profileWarning: string | undefined;
        if (usernameSaveFailed && phoneSaveFailed) {
          profileWarning = "Your username and phone number couldn't be saved — both were already taken by another account. Please set new ones in Settings.";
        } else if (usernameSaveFailed) {
          profileWarning = "Your username couldn't be saved — it was already taken by another account. Please set one in Settings.";
        } else if (phoneSaveFailed) {
          profileWarning = "Your phone number couldn't be saved — it was already registered to another account. Please set one in Settings.";
        }

        // Apply referral code if user signed up via ?ref= link. Awaited and
        // only cleared from sessionStorage once we get a definitive
        // response — a transient failure now leaves the code in place to
        // retry on the next load, instead of being silently lost forever.
        const pendingRef = sessionStorage.getItem('vents_ref_code');
        if (pendingRef) {
          try {
            const { error: refError } = await supabase.rpc('complete_referral' as any, { p_referrer_code: pendingRef });
            if (refError) console.error('Referral completion failed:', refError);
            else sessionStorage.removeItem('vents_ref_code');
          } catch (e) {
            console.error('Referral completion threw:', e);
            Sentry.captureException(e);
          }
        }

        onSuccess({
          id: userId,
          email: userEmail,
          full_name: finalProfile.full_name || payload.full_name,
          role: verifiedRole,
          // Trust the verified DB row alone for these two — no fallback to
          // the unsaved local value (see profileWarning above).
          username: finalProfile.username || undefined,
          phone_number: finalProfile.phone_number || undefined,
          state: finalProfile.state || payload.state,
          avatar_url: finalProfile.avatar_url || payload.avatar_url,
          cover_url: finalProfile.cover_url,
          isOrganizer: verifiedIsOrganizer,
          is_verified: finalProfile.is_verified === true,
          vc_badge: finalProfile.vc_badge,
          is_service_provider: finalProfile.is_service_provider === true,
          country: finalProfile.country || payload.country || undefined,
          profileWarning,
        });
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw new Error("User profile creation is taking longer than expected. Please try signing in.");
  };

  const MAX_AUTH_ATTEMPTS = 5;
  const AUTH_LOCKOUT_MS = 5 * 60 * 1000;

  const handleSubmit = async () => {
    setEmailTouched(true);
    setErrorMessage(null);
    setDuplicateConfirmedEmail(false);
    // reset mode doesn't use the email field — skip the email validation gate
    if (mode !== 'reset' && !isEmailOrUsernameValid(email)) return;

    // Client-side rate limiting for login and signup
    if (mode === 'login' || mode === 'signup') {
      const stored = JSON.parse(localStorage.getItem('auth_attempts') || '{"count":0,"timestamp":0}');
      const now = Date.now();
      if (stored.count >= MAX_AUTH_ATTEMPTS && now - stored.timestamp < AUTH_LOCKOUT_MS) {
        const minutesLeft = Math.ceil((AUTH_LOCKOUT_MS - (now - stored.timestamp)) / 60000);
        setErrorMessage(`Too many attempts. Please wait ${minutesLeft} minute(s) before trying again.`);
        return;
      }
    }

    setLoading(true);

    try {
      if (mode === 'forgot') {
        if (!email.trim() || !isValidEmail(email)) throw new Error('Please enter a valid email address.');
        // Wrapped in withTimeoutFallback (same as the login profile fetch)
        // so a stalled connection throws a friendly, catchable error instead
        // of leaving the "Sending..." spinner stuck forever with no way
        // out — this try block's finally still always runs, but without a
        // timeout the awaited call itself could simply never resolve.
        await withTimeoutFallback(
          checkAuthRateLimit('password_reset', email.trim().toLowerCase()),
          { timeoutMs: 10000, timeoutMessage: 'This is taking longer than expected. Please check your connection and try again.' }
        );
        const { error } = await withTimeoutFallback(
          supabase.auth.resetPasswordForEmail(email.trim().toLowerCase()),
          { timeoutMs: 10000, timeoutMessage: 'This is taking longer than expected. Please check your connection and try again.' }
        );
        if (error) throw error;
        analytics.passwordResetRequested();
        setForgotSent(true);
        setForgotOtpStep(true);
        // Same reasoning as the signup OTP screen: resetPasswordForEmail
        // just sent the code, so start the cooldown immediately rather
        // than leaving "Resend Code" tappable the instant this screen
        // appears.
        setForgotResendCooldown(30);

      } else if (mode === 'reset') {
        // Legacy InsForge deep-link recovery — superseded by the in-app OTP
        // flow above (mode === 'forgot': verifyOtp + updateUser). Supabase's
        // recovery email now sends a 6-digit code, not a link carrying a
        // token these params could consume, so this mode is unreachable via
        // any link Supabase's own email templates actually produce.
        setMode('forgot');
        setPassword('');
        setConfirmPassword('');
      } else if (mode === 'signup') {
        if (signupsDisabled) throw new Error('New sign-ups are temporarily paused. Please check back shortly.');
        if (!name.trim()) throw new Error('Full name is required.');
        if (!username.trim()) throw new Error('Username is required.');
        if (!validateUsername(username.trim())) throw new Error('Username must be 3-30 characters, letters numbers and underscores only.');
        if (!email.trim() || !isValidEmail(email)) throw new Error('Please enter a valid email address.');
        if (!phone.trim()) throw new Error('Phone number is required.');
        const normalizedPhone = buildE164(phone, phoneCountryCode);
        const isNigerianPhone = phoneCountryCode === REGION.phoneCountryCode;
        if (isNigerianPhone && !REGION.phoneRegex.test(normalizedPhone)) {
          throw new Error('Phone number must be in +234XXXXXXXXXX format, e.g., +2348012345678');
        }
        // Every other country: no hand-authored exact pattern (VENTS
        // supports all ~195 countries in src/lib/countries.ts, not just
        // Nigeria — SMS delivery and CAC business verification remain
        // genuinely Nigeria-only features, but they're best-effort/opt-in,
        // not signup requirements), so validate against a plausible
        // digit-count range for the selected country instead.
        if (!isNigerianPhone) {
          const selectedCountry = COUNTRY_CODES.find((c) => c.code === phoneCountryCode) || DEFAULT_COUNTRY;
          if (!isPlausibleNationalNumber(phone.replace(/\D/g, ''), selectedCountry)) {
            throw new Error(`Please enter a valid ${selectedCountry.name} phone number.`);
          }
        }
        if (!password) throw new Error('Password is required.');
        if (!validatePassword(password)) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters and include an uppercase letter, a lowercase letter, and a number.`);
        if (password !== confirmPassword) throw new Error('Passwords do not match.');
        if (!signupState && !selectedState) throw new Error('State is required.');
        if (!role) throw new Error('Role is required.');
        if (!dob) throw new Error('Date of birth is required.');
        const dobDate = new Date(dob);
        const ageDiff = Date.now() - dobDate.getTime();
        const ageYears = Math.floor(ageDiff / (365.25 * 24 * 60 * 60 * 1000));
        if (ageYears < 13) throw new Error('You must be at least 13 years old to create an account.');

        // Boundary-layer schema validation — rejects malformed/malicious
        // payloads before any DB call is made.
        const signupCheck = signupSchema.safeParse({
          name: name.trim(),
          username: username.trim(),
          email: email.trim(),
          phone: normalizedPhone,
          password,
          state: (signupState || selectedState || '').trim(),
        });
        if (!signupCheck.success) throw new Error(firstValidationError(signupCheck));

        // Block re-signup with a previously deleted email
        const { data: deletedRow } = await supabase
          .from('deleted_emails')
          .select('email')
          .eq('email', email.trim().toLowerCase())
          .maybeSingle();
        if (deletedRow) {
          throw new Error('This email address was used on a deleted account and cannot be re-registered. Contact support@getvents.com if you believe this is an error.');
        }

        // Block re-signup with a previously deleted phone number
        if (normalizedPhone) {
          const { data: deletedPhoneRow } = await supabase
            .from('deleted_phones')
            .select('phone')
            .eq('phone', normalizedPhone)
            .maybeSingle();
          if (deletedPhoneRow) {
            throw new Error('This phone number was used on a deleted account and cannot be re-registered. Contact support@getvents.com if you believe this is an error.');
          }
        }

        const strictRole = role === 'organizer' ? 'organizer' : 'user';
        const userMetaPayload = {
          full_name: name.trim(),
          username: username.trim().toLowerCase(),
          phone_number: normalizedPhone,
          state: (signupState || selectedState || '').trim(),
          role: strictRole,
          avatar_url: signupAvatarUrl,
          // Account/home country from CountrySelectScreen -- metadata only,
          // never an access restriction (see select_events RLS policy).
          country: selectedCountryIso || undefined,
        };

        const normalizedEmail = email.trim().toLowerCase();
        const normalizedUsername = username.trim().toLowerCase();

        const { data: existsResult, error: lookupError } = await supabase.rpc('check_user_exists', {
          p_email: normalizedEmail,
          p_phone: normalizedPhone,
          p_username: normalizedUsername,
        });
        if (lookupError) throw lookupError;
        if (existsResult?.email_taken) throw new Error('Email already exists');
        if (existsResult?.phone_taken) throw new Error('Phone number already exists');
        if (existsResult?.username_taken) throw new Error('Username already exists');

        // check_user_exists only flags VERIFIED accounts, so an abandoned,
        // unverified signup sharing this email/phone/username can still be
        // sitting in the database — which would make the signUp() call below
        // fail on the platform's own uniqueness constraint. Reclaim (delete)
        // any such stale, unconfirmed row first so this signup can proceed.
        // No-op if nothing matches; never touches a verified account.
        try {
          await supabase.rpc('reclaim_unverified_signup', {
            p_email: normalizedEmail,
            p_phone: normalizedPhone,
            p_username: normalizedUsername,
          });
        } catch { /* best-effort — a real collision still surfaces via signUp()'s own error below */ }

        await checkAuthRateLimit('signup', normalizedEmail);
        // Server-side re-check, not just the client-side signupsDisabled
        // gate above — catches any caller hitting this RPC layer directly.
        const { error: flagError } = await supabase.rpc('check_signups_enabled');
        if (flagError && String((flagError as any)?.message || flagError).includes('signups_disabled')) {
          throw new Error('New sign-ups are temporarily paused. Please check back shortly.');
        }
        // Passed as signUp()'s own options.data (-> auth.users.raw_user_meta_data)
        // rather than relying solely on the follow-up client-side write
        // below: this is captured atomically as part of signUp() itself,
        // before any session exists and regardless of which browser/device
        // the user later confirms their email in. handle_new_user() (the
        // auth.users insert trigger, supabase/migrations/0025) reads this
        // to populate the profile row at creation time, so the data isn't
        // lost even if a confirmation link is opened somewhere the original
        // signup form's state/localStorage was never present.
        const { data, error } = await supabase.auth.signUp({
          email: normalizedEmail,
          password,
          options: {
            data: {
              full_name: userMetaPayload.full_name,
              username: userMetaPayload.username,
              phone_number: userMetaPayload.phone_number,
              state: userMetaPayload.state,
              country: userMetaPayload.country,
              date_of_birth: dob || undefined,
            },
          },
        });
        if (error) {
          // check_user_exists above already ruled out a CONFIRMED account
          // for this email (it throws its own 'Email already exists' first
          // in that case -- see above). So if Supabase's signUp() *itself*
          // now reports a duplicate ("User already registered" / "already
          // exists" / "already in use" -- exact wording varies by Supabase
          // project config), the only account this can be is an UNCONFIRMED
          // one for this email that's too recent (<3 minutes old) for
          // reclaim_unverified_signup() above to have deleted as stale --
          // exactly the "signed up, never saw the OTP email, tried again"
          // scenario from Sentry issue JAVASCRIPT-REACT-12. Route straight
          // into the same OTP screen a fresh signup lands on (reusing
          // handleResendCode's exact supabase.auth.resend() call) instead
          // of surfacing this as a raw, unhandled dead-end error.
          if (isUnconfirmedDuplicateSignupError(error)) {
            analytics.signedUp(strictRole);
            savePendingVerification(normalizedEmail, {
              full_name: userMetaPayload.full_name,
              username: userMetaPayload.username,
              phone_number: userMetaPayload.phone_number,
              state: userMetaPayload.state,
              country: userMetaPayload.country,
              date_of_birth: dob || undefined,
              avatar_url: userMetaPayload.avatar_url || undefined,
            });
            setEmail(normalizedEmail);
            setIsVerifying(true);
            setVerificationCode('');
            setErrorMessage(null);
            // Reuses the exact same supabase.auth.resend() call
            // handleResendCode uses below -- same OTP length, same 30s
            // cooldown, same email-redirect option -- no new resend/rate
            // limit logic introduced.
            const { error: resendError } = await supabase.auth.resend({
              type: 'signup',
              email: normalizedEmail,
              options: { emailRedirectTo: `${window.location.origin}/` },
            });
            if (resendError) {
              setResendCooldown(0);
              setErrorMessage('If an account exists for this email, check your inbox for a code or sign in.');
            } else {
              setResendCooldown(30);
              setSuccessMessage('If an account exists for this email, check your inbox for a code or sign in.');
            }
            return;
          }
          throw error;
        }

        // No manual token rehydration needed here (unlike the old InsForge
        // path) — supabase.auth.signUp() sets the client's session
        // internally, and every supabase.from()/rpc() call below
        // automatically carries that session's JWT, so the profile upsert
        // (gated by auth.uid() = id under RLS) just works.

        // Write profile fields directly to the users table after the auth
        // record is created. `role` is deliberately NOT included here —
        // check_user_role_update() rejects any direct role write from an
        // authenticated caller; the actual role change happens via the
        // set_signup_role() RPC in fetchProfileAndSucceed below, which runs
        // as SECURITY DEFINER.
        if (data?.user?.id) {
          await supabase.from('users').upsert({
            id: data.user.id,
            email: normalizedEmail,
            full_name: userMetaPayload.full_name,
            username: userMetaPayload.username,
            phone_number: userMetaPayload.phone_number,
            state: userMetaPayload.state,
            avatar_url: userMetaPayload.avatar_url || null,
            date_of_birth: dob || null,
          }, { onConflict: 'id' }).then(() => {}, (e: any) => { console.error('Signup Failure Trace — profile upsert:', e); Sentry.captureException(e); });
        }

        // Session persistence across reloads is handled automatically by
        // the Supabase client's storage adapter (see src/lib/supabase.ts) —
        // no manual refresh-token save needed here (unlike the old InsForge
        // path, which had to persist it by hand).

        // Supabase's signUp() returns session === null when email
        // confirmation is required (mailer_autoconfirm is off on this
        // project) — the direct equivalent of InsForge's
        // requireEmailVerification flag. A non-null session means
        // confirmation isn't required and the user is already signed in.
        if (data?.user && !data.session) {
          analytics.signedUp(strictRole);
          setIsVerifying(true);
          // A code was just emailed by signUp() itself -- start the same
          // 30s resend cooldown a manual resend uses, so "Resend code" isn't
          // immediately tappable on arrival (matches the export's A4, which
          // shows the cooldown already counting down the moment this screen
          // is reached, not a bare "Resend code" link).
          setResendCooldown(30);
          // Persist the full form, not just the email — the immediate
          // upsert above has no session yet (email confirmation pending)
          // and is RLS-rejected, so this is the only place this data
          // survives a reload or a fresh page load reached via the
          // confirmation link, for the completion write in
          // fetchProfileAndSucceed / hydrateAuth to pick back up.
          savePendingVerification(normalizedEmail, {
            full_name: userMetaPayload.full_name,
            username: userMetaPayload.username,
            phone_number: userMetaPayload.phone_number,
            state: userMetaPayload.state,
            country: userMetaPayload.country,
            date_of_birth: dob || undefined,
            avatar_url: userMetaPayload.avatar_url || undefined,
          });
          // Supabase's own "Confirm signup" email (mailer_templates_confirmation_content)
          // is now the single, fully VENTS-branded email for this step -- it
          // already contains both the OTP code and a "Verify Account" button
          // pointing back at this app. sendVerifyAccountEmail() used to send
          // a second, separate email here with no code at all, which is what
          // caused the "two emails" / "where's my code" confusion.
        } else if (data?.session && data?.user) {
          analytics.signedUp(strictRole);
          const avatarUrl = await uploadAvatarIfPending();
          await fetchProfileAndSucceed(data.user.id, data.user.email!, avatarUrl);
        }

      } else if (mode === 'login') {
        // Boundary-layer schema validation — rejects malformed/malicious
        // payloads before any DB call is made.
        const loginCheck = loginSchema.safeParse({ identifier: email.trim(), password });
        if (!loginCheck.success) throw new Error(firstValidationError(loginCheck));

        await checkAuthRateLimit('login', email.trim().toLowerCase());

        let loginEmail = email.trim();
        if (!isValidEmail(loginEmail)) {
          // No manual token-clearing needed here (unlike the old InsForge
          // path) — this RPC runs before signInWithPassword below, so the
          // Supabase client is already unauthenticated (anon) at this point;
          // it only carries a session once one has actually been
          // established.
          //
          // ROOT-CAUSE FIX: a network/RPC failure here (timeout, connection
          // reset, a cold Postgres connection) used to fall through to the
          // exact same generic "Incorrect email or password" message as an
          // actual wrong password below -- a transient lookup failure and a
          // genuinely wrong password were indistinguishable to the user.
          // That's what made retrying "fix" it: attempt 1 hit a transient
          // RPC hiccup and got told the password was wrong; attempt 2/3
          // succeeded once the connection was warm, with the SAME
          // credentials the whole time. Tagged with a distinct marker
          // (LOGIN_LOOKUP_FAILED, checked in the catch block below) so this
          // now surfaces an honest "couldn't verify your login" message
          // instead of accusing the user of a wrong password.
          //
          // 0227 (H2): resolve_login_email returns the account's login email
          // ONLY when the password is also correct, so it never reveals
          // anyone's email (the old resolve_username_to_email did, to
          // anyone). No account and wrong password both return null and
          // reach the same generic "Incorrect" message.
          //
          // P0 2026-11-27: production does not have 0227 yet, so this RPC
          // answered 404 and every username login failed. The lookup now
          // falls back to the pre-0227 function only when the server says
          // the 0227 one does not exist (src/lib/loginLookup.ts).
          const resolvedEmail = await resolveUsernameToLoginEmail(supabase as any, loginEmail, password);
          if (!resolvedEmail) throw new Error('Invalid login credentials');
          loginEmail = resolvedEmail;
        }

        // supabase.auth.signInWithPassword() replaces the old raw fetch to
        // InsForge's /api/auth/sessions?client_type=mobile endpoint (that
        // manual call existed only to get a refresh token back in the
        // response body for cross-origin localhost use — Supabase's client
        // persists its own session via the storage adapter in
        // src/lib/supabase.ts, so none of that manual plumbing is needed).
        const { data, error } = await supabase.auth.signInWithPassword({ email: loginEmail, password });
        if (error) throw error;

        if (data?.user) {
          // Explicit column list, NOT select('*') -- deliberately excludes
          // totp_secret. The TOTP 2FA prompt below used to read the raw
          // secret straight into client state and verify it entirely
          // client-side (src/lib/totp.ts's verifyTOTP()), which means the
          // permanent secret was shipped to the browser on every login for
          // any 2FA-enabled account, before the 2FA challenge was even
          // shown -- password alone would have been enough to also receive
          // the secret. No account currently has totp_enabled=true (no
          // enrollment UI exists to turn it on), so this had zero live
          // exposure, but it's a real defect if the column is ever set.
          // Fixed at the source: the secret is never fetched here at all.
          // A safe re-enable of 2FA needs a SECURITY DEFINER RPC that
          // verifies the code server-side and returns only a boolean --
          // not attempted here since shipping unverified crypto is worse
          // than leaving the feature (currently unused by anyone) inert.
          //
          // Also wrapped in withTimeoutFallback, matching every other
          // network call in this file -- previously the only one that
          // could hang the "Signing in..." button forever on a stalled
          // connection, with no timeout to recover from it.
          // ROOT-CAUSE FIX: this profile read runs AFTER signInWithPassword
          // has already succeeded -- Supabase Auth has verified the password
          // and a real session now exists. A timeout here used to throw
          // (via withTimeoutFallback's default no-fallback behavior), which
          // propagated to the outer catch and showed "Incorrect email or
          // password" for a login that had already been proven correct --
          // the user was left silently signed-in-but-stuck-on-the-login-
          // screen, and a retry "worked" only because the profile query
          // happened to be faster/cached the second time, not because the
          // password was ever wrong. Now degrades to `profile = null`
          // instead of throwing; every field below already has a
          // user_metadata fallback for exactly this case, so login still
          // completes with a (possibly incomplete) profile rather than
          // falsely rejecting valid credentials. App.tsx's own role-sync
          // poll (see syncRole) corrects role/capability fields moments
          // later if this fallback path ever under-reports them.
          const { data: profile } = await withTimeoutFallback(
            Promise.resolve(
              supabase
                .from('users')
                .select('status, banned_until, full_name, username, phone_number, state, avatar_url, cover_url, role, is_organizer, is_verified, vc_badge')
                .eq('id', data.user.id)
                .maybeSingle()
            ),
            {
              timeoutMs: 10000,
              timeoutMessage: 'This is taking longer than expected. Please check your connection and try again.',
              fallback: () => ({ data: null, error: null, count: null, status: 0, statusText: 'timeout' } as any),
            }
          );

          // 3.5: Block banned / deleted accounts immediately after auth.
          // Uses silentSignOut (not supabase.auth.signOut() directly) so
          // App.tsx's global SIGNED_OUT listener doesn't force the user to
          // the welcome/landing screen out from under this ban message --
          // see silentSignOut's own doc comment in AuthScreenProps.
          if (profile?.status === 'suspended' || profile?.status === 'deleted') {
            await silentSignOut().catch(() => {});
            setBanInfo({ status: profile.status, until: profile.banned_until ?? null });
            setLoading(false);
            return;
          }

          // Reflect the real role from the DB as-is — narrowing this to only
          // 'admin'/'organizer'/'attendee' silently demoted every other real
          // role (e.g. 'sub-admin', or the legacy 'user' default) to
          // 'attendee' on every single login.
          const dbRole = profile?.role || 'attendee';
          const profilePayload = {
            id: data.user.id,
            email: data.user.email || '',
            full_name: profile?.full_name || data.user.user_metadata?.full_name || (data.user.email || '').split('@')[0],
            role: dbRole,
            username: profile?.username || data.user.user_metadata?.username,
            phone_number: profile?.phone_number || data.user.user_metadata?.phone_number,
            state: profile?.state || data.user.user_metadata?.state,
            avatar_url: profile?.avatar_url || data.user.user_metadata?.avatar_url,
            cover_url: profile?.cover_url,
            isOrganizer: profile?.is_organizer === true || dbRole === 'admin',
            is_verified: profile?.is_verified === true,
            vc_badge: profile?.vc_badge,
          };

          // 3.1: TOTP 2FA prompt removed from here -- it used to read
          // profile.totp_secret straight into client state and verify it
          // entirely client-side (src/lib/totp.ts's verifyTOTP()), meaning
          // the permanent secret was shipped to the browser on every login
          // for any 2FA-enabled account, before the challenge was even
          // shown. The users.select() above deliberately no longer fetches
          // totp_secret at all, closing that leak at the source. No
          // account currently has totp_enabled=true (there's no enrollment
          // UI to turn it on), so this had zero live exposure -- but
          // re-enabling 2FA needs a SECURITY DEFINER RPC that verifies the
          // code server-side and returns only a boolean, not a client-side
          // secret round-trip. See totpPending/verifyTOTP/generateTOTPSecret
          // in src/lib/totp.ts, still present but now unused from here.

          localStorage.removeItem('auth_attempts');
          analytics.loggedIn('password');
          onSuccess(profilePayload);
        }
      }
    } catch (err: any) {
      // Increment rate-limit counter on auth failure
      if (mode === 'login' || mode === 'signup') {
        const stored = JSON.parse(localStorage.getItem('auth_attempts') || '{"count":0,"timestamp":0}');
        localStorage.setItem('auth_attempts', JSON.stringify({ count: stored.count + 1, timestamp: Date.now() }));
      }
      // Always log the raw error — the friendly-message mapping below can
      // otherwise swallow the real cause with zero diagnostic trail.
      console.error(`${mode === 'signup' ? 'Signup' : mode === 'login' ? 'Login' : 'Auth'} Failure Trace:`, err);
      const msg = (typeof err?.message === 'string' ? err.message : '') + ' ' +
        (typeof err?.error_description === 'string' ? err.error_description : '');
      const msgL = msg.toLowerCase();
      // Expected, user-caused auth outcomes (duplicate signup, unknown
      // username, wrong password) are normal form validation, not bugs --
      // reporting them unconditionally buried genuine auth bugs in a stream
      // of routine "Invalid login credentials" / "Email already exists"
      // noise (Sentry issues JAVASCRIPT-REACT-X/V/W/T). Still logged locally
      // above for debugging; anything not matching one of these known
      // shapes still reports to Sentry exactly as before.
      const isExpectedAuthOutcome =
        msgL.includes('email already') || msgL.includes('email exists') || msgL.includes('already registered') ||
        msgL.includes('already in use') || (msgL.includes('duplicate') && msgL.includes('email')) ||
        msgL.includes('username already') || msgL.includes('username exists') || msgL.includes('username taken') ||
        (msgL.includes('duplicate') && msgL.includes('username')) ||
        (msgL.includes('phone') && (msgL.includes('already') || msgL.includes('exists') || msgL.includes('taken'))) ||
        msgL.includes('no account found') ||
        msgL.includes('invalid login credentials') ||
        msgL.includes('incorrect email') || msgL.includes('incorrect password');
      if (!isExpectedAuthOutcome) Sentry.captureException(err);

      if (mode === 'signup') {
        // Distinguishes this from the "unconfirmed existing account"
        // duplicate-email case, which is handled separately right where
        // signUp() is called above (and never reaches this catch block at
        // all -- it returns early). This exact string is the one WE throw,
        // right above, from check_user_exists's email_taken result --
        // which only ever flags an already-CONFIRMED account. So reaching
        // this branch means the email genuinely belongs to a verified
        // account already; routing that case to the OTP/resend flow would
        // be wrong (it would re-send a signup code to a verified account),
        // so it gets a "log in instead" prompt rather than resend.
        setDuplicateConfirmedEmail(isConfirmedDuplicateEmailError(err));
        // Signup-specific error messages — never show login-focused text during signup
        const safe = (msgL.includes('email already') || msgL.includes('email exists') || msgL.includes('already registered') || msgL.includes('already in use') || (msgL.includes('duplicate') && msgL.includes('email')))
          ? 'If an account exists for this email, check your inbox for a code or sign in.'
          : (msgL.includes('username already') || msgL.includes('username exists') || msgL.includes('username taken') || (msgL.includes('duplicate') && msgL.includes('username')))
          ? 'Username already taken. Please choose another.'
          : (msgL.includes('phone') && (msgL.includes('already') || msgL.includes('exists') || msgL.includes('taken')))
          ? 'Phone number already registered. Try logging in instead.'
          : (msgL.includes('password') && (msgL.includes('weak') || msgL.includes('short') || msgL.includes('simple') || msgL.includes('strength')))
          ? `Password is too weak. Use at least ${MIN_PASSWORD_LENGTH} characters with uppercase, lowercase, and a number.`
          : msgL.includes('rate limit') || msgL.includes('too many')
          ? 'Too many attempts. Please wait a few minutes and try again.'
          : msgL.includes('network') || msgL.includes('fetch')
          ? 'Network error. Check your connection and try again.'
          // Fall back to the real backend message instead of a dead-end
          // generic string — this is what made the last outage undiagnosable.
          // But never show a raw DB-shaped error (constraint names, column
          // names, SQL keywords) straight to the user — those are still
          // fully captured above via console.error/Sentry for diagnosis;
          // the user just needs an honest "something went wrong", not
          // `duplicate key value violates unique constraint "users_username_key"`.
          : /constraint|duplicate key|violates|relation "|column "|syntax error|null value in column/i.test(msg)
          ? 'Signup failed. Please check your details and try again.'
          : (msg.trim() || 'Signup failed. Please check your details and try again.');
        setErrorMessage(safe);
        return;
      }

      // On login failure, check if the account is suspended/deleted so we can
      // show the ban screen instead of a generic "Invalid credentials" message.
      if (mode === 'login') {
        // checkAuthRateLimit() (called before signInWithPassword above)
        // throws its own clear "Too many attempts" message on an actual
        // rate-limit hit -- previously that was unconditionally discarded
        // below in favor of "Incorrect email or password", which could
        // make a correctly-rate-limited user think their password was
        // wrong and keep retrying (or reset a password that was never the
        // problem) instead of just waiting.
        if (msgL.includes('too many attempts')) {
          setErrorMessage(msg.trim());
          return;
        }
        // ROOT-CAUSE FIX: a username-lookup failure (network/RPC error, not
        // "this username doesn't exist") is NOT the same thing as a wrong
        // password -- Supabase's own password check never even ran. Tagged
        // above (LOGIN_LOOKUP_FAILED) so it gets an honest, distinct
        // message instead of falling through to "Incorrect email or
        // password" below, which previously made a transient lookup
        // failure indistinguishable from a genuinely wrong password.
        if (err instanceof LoginLookupError || msg.includes('LOGIN_LOOKUP_FAILED')) {
          // Network failure vs. the lookup service failing: different advice.
          setErrorMessage(err instanceof LoginLookupError && err.kind === 'unavailable' ? LOGIN_MESSAGES.unavailable : LOGIN_MESSAGES.network);
          return;
        }
        // ROOT-CAUSE FIX (found on retest after the lookup/profile-read
        // fixes above still didn't fully resolve the intermittent report):
        // signInWithPassword() ITSELF can fail with a transient, non-
        // credential error -- a dropped connection, a Supabase Auth 5xx, a
        // DNS blip -- and supabase-js surfaces that as a thrown error same
        // as it does for a genuinely wrong password (both just reach this
        // catch block as `err`). Every other check above only handles a
        // failure from OUR OWN code around the call (the username lookup,
        // the rate-limit check); this is the first check that looks at
        // what signInWithPassword's OWN error actually says before
        // defaulting to "Incorrect email or password" -- previously ANY
        // unrecognized error, including a plain network failure, fell
        // through to that same wrong-password message. Supabase's genuine
        // wrong-credentials error is a stable, specific string ("Invalid
        // login credentials"); a network/infra failure looks nothing like
        // that, so this only ever intercepts errors that could NOT have
        // been a real password rejection -- it never masks an actual wrong
        // password as a network issue.
        const isNetworkOrInfraError =
          err?.name === 'AuthRetryableFetchError' ||
          msgL.includes('failed to fetch') || msgL.includes('load failed') ||
          msgL.includes('network') || msgL.includes('timeout') || msgL.includes('timed out') ||
          msgL.includes('econnreset') || msgL.includes('econnrefused') ||
          msgL.includes('internal server error') || msgL.includes('unexpected_failure') ||
          msgL.includes('502') || msgL.includes('503') || msgL.includes('504') || msgL.includes('gateway');
        if (isNetworkOrInfraError && !msgL.includes('invalid login credentials')) {
          setErrorMessage("We couldn't reach the server. Please check your connection and try again.");
          return;
        }
        try {
          // 0227 (L4): get_login_account_status answers only for the
          // account's owner (correct password), by email or username, and
          // only says suspended/deleted -- nobody else learns an account's
          // status (the old get_account_status told anyone, by email).
          const checkIdentifier = email.trim();
          if (checkIdentifier && password) {
            const row: any = await getLoginAccountStatus(supabase as any, checkIdentifier, password);
            if (row?.status === 'suspended' || row?.status === 'deleted') {
              setBanInfo({ status: row.status, until: row.banned_until ?? null });
              return;
            }
          }
        } catch { /* ignore status check failure — fall through to normal error */ }
        // Login always shows generic message — never reveal whether email/password is the issue
        setErrorMessage('Incorrect email or password.');
        return;
      }
      // Specific, user-friendly error messages for the forgot-password
      // request step (mode 'forgot': checkAuthRateLimit + resetPasswordForEmail
      // above). This used to fall back to 'Incorrect email/username or
      // password.' — a login-flow message that made no sense here, since
      // there's no password being checked at this step at all.
      const safe = err instanceof TimeoutFallbackError
        ? msg.trim()
        : msgL.includes('email not confirmed') || msgL.includes('not confirmed')
        ? 'Please verify your email address first, then request a password reset.'
        : msgL.includes('rate limit') || msgL.includes('too many')
        ? 'Too many attempts. Please wait a few minutes and try again.'
        : msgL.includes('network') || msgL.includes('fetch')
        ? 'Network error. Check your connection and try again.'
        // Never show a raw Supabase/Postgres error (constraint names, column
        // names, SQL keywords) straight to the user — still fully captured
        // above via Sentry for diagnosis.
        : /constraint|duplicate key|violates|relation "|column "|syntax error|null value in column/i.test(msg)
        ? 'Could not process your request. Please try again.'
        : (msg.trim() || 'Could not send the reset email. Please try again.');
      setErrorMessage(safe);
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyOtp = async () => {
    if (verificationCode.length !== EMAIL_OTP_LENGTH) return;
    setLoading(true);
    setErrorMessage(null);
    try {
      const { data, error } = await supabase.auth.verifyOtp({
        email: email.trim().toLowerCase(),
        token: verificationCode,
        type: 'signup',
      });
      if (error) throw error;

      if (data?.user) {
        // Captured before clearing — fetchProfileAndSucceed below still
        // needs this as a fallback when this screen's own component state is
        // blank (a fresh mount reached via the "Verify Account" email link).
        const pending = getPendingVerification();
        const pendingProfile = pending?.email === data.user.email!.toLowerCase() ? pending.profile : undefined;

        // Cleared immediately once verifyOtp() succeeds — the account IS
        // verified at this point regardless of what happens in the
        // profile-completion steps below. Clearing only after those steps
        // used to leave this flag set if avatar upload or profile fetch
        // failed/was interrupted (app backgrounded, network drop), which
        // trapped an already-verified user back on the OTP screen on next
        // launch — re-entering a code that had already been consumed and
        // was now "expired or invalid".
        clearPendingVerification();

        const avatarUrl = await uploadAvatarIfPending();
        await fetchProfileAndSucceed(data.user.id, data.user.email!, avatarUrl, pendingProfile);
      }
    } catch (err: any) {
      const msg = String(err?.message || '');
      const msgL = msg.toLowerCase();
      // Never show a raw Supabase/Postgres error (constraint names, column
      // names, SQL keywords) straight to the user — those still reach
      // Sentry/console via fetchProfileAndSucceed's own internal error
      // handling for diagnosis. The user just needs an honest, actionable
      // message: expired/invalid code, rate limit, network, or a safe
      // generic fallback — same pattern already used in the signup catch
      // block above.
      const safe = msgL.includes('expired') || msgL.includes('invalid')
        ? 'That code is incorrect or has expired. Please check the code or request a new one.'
        : msgL.includes('rate limit') || msgL.includes('too many')
        ? 'Too many attempts. Please wait a few minutes and try again.'
        : msgL.includes('network') || msgL.includes('fetch')
        ? 'Network error. Check your connection and try again.'
        : /constraint|duplicate key|violates|relation "|column "|syntax error|null value in column/i.test(msg)
        ? 'Verification failed. Please try again, or request a new code.'
        : (msg.trim() || 'Verification failed. Please check the code and try again.');
      setErrorMessage(safe);
    } finally {
      setLoading(false);
    }
  };

  const handleResendCode = async () => {
    if (resending || resendCooldown > 0) return;
    setResending(true);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const { error: resendError } = await supabase.auth.resend({
        type: 'signup',
        email: email.trim().toLowerCase(),
        options: { emailRedirectTo: `${window.location.origin}/` },
      });
      if (resendError) throw resendError;
      // The old code is invalidated server-side the moment a new one is
      // issued — clearing it here (rather than leaving a stale value the
      // user might re-submit) makes that visible instead of surprising:
      // Verify stays disabled (it requires EMAIL_OTP_LENGTH digits) until
      // the newly received code is actually typed in.
      setVerificationCode('');
      setSuccessMessage('Your previous code no longer works. A new code is on its way — check your inbox.');
      setResendCooldown(30);
    } catch (err: any) {
      setErrorMessage(err.message || 'Could not resend the code. Please try again shortly.');
    } finally {
      setResending(false);
    }
  };

  const handleChangeEmail = () => {
    clearPendingVerification();
    setIsVerifying(false);
    setVerificationCode('');
    setErrorMessage(null);
    setSuccessMessage(null);
    // Leave name/username/phone/etc. filled in — only the email needs to change.
    setEmail('');
  };

  // 3.5: Ban screen
  if (banInfo) {
    const isSuspended = banInfo.status === 'suspended';
    const untilStr = banInfo.until ? new Date(banInfo.until).toLocaleDateString('en-NG', { dateStyle: 'long' }) : null;
    return (
      <div style={{ background: ventsColors.bg, width: '100%', height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '32px 24px', textAlign: 'center' }}>
        <div style={{ width: '72px', height: '72px', borderRadius: '50%', background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.3)', display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: '24px' }}>
          <AlertCircle size={32} color="#EF4444" />
        </div>
        <h2 style={{ color: '#F0F0FF', fontSize: '20px', fontWeight: 800, marginBottom: '12px', fontFamily: 'Manrope, sans-serif' }}>
          {isSuspended ? 'Account Suspended' : 'Account Deleted'}
        </h2>
        <p style={{ color: '#C4C9E0', fontSize: '14px', lineHeight: 1.6, marginBottom: '8px' }}>
          {isSuspended
            ? untilStr
              ? `Your account has been suspended until ${untilStr}.`
              : 'Your account has been permanently suspended.'
            : 'Your account has been removed from VENTS.'}
        </p>
        <p style={{ color: '#8B8FA8', fontSize: '13px', lineHeight: 1.6, marginBottom: '28px' }}>
          If you believe this is a mistake, please reach out to us to appeal.
        </p>
        <div style={{ background: '#090514', border: '1px solid rgba(255,255,255,0.07)', borderRadius: '16px', padding: '18px 20px', width: '100%', maxWidth: '320px', display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '24px' }}>
          <a href="https://wa.me/2349030737368" style={{ display: 'flex', alignItems: 'center', gap: '12px', textDecoration: 'none' }}>
            <div style={{ width: '36px', height: '36px', borderRadius: '10px', background: 'rgba(37,211,102,0.12)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <span style={{ fontSize: '18px' }}>💬</span>
            </div>
            <div style={{ textAlign: 'left' }}>
              <p style={{ color: '#F0F0FF', fontSize: '13px', fontWeight: 600, margin: 0 }}>WhatsApp</p>
              <p style={{ color: '#8B8FA8', fontSize: '12px', margin: 0 }}>+234 903 073 7368</p>
            </div>
          </a>
          <div style={{ height: '1px', background: 'rgba(255,255,255,0.05)' }} />
          <a href="mailto:support@getvents.com" style={{ display: 'flex', alignItems: 'center', gap: '12px', textDecoration: 'none' }}>
            <div style={{ width: '36px', height: '36px', borderRadius: '10px', background: 'rgba(79,70,229,0.12)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <span style={{ fontSize: '18px' }}>✉️</span>
            </div>
            <div style={{ textAlign: 'left' }}>
              <p style={{ color: '#F0F0FF', fontSize: '13px', fontWeight: 600, margin: 0 }}>Email</p>
              <p style={{ color: '#8B8FA8', fontSize: '12px', margin: 0 }}>support@getvents.com</p>
            </div>
          </a>
        </div>
        <button onClick={() => setBanInfo(null)} style={{ background: 'none', border: 'none', color: '#A78BFA', fontSize: '13px', cursor: 'pointer' }}>
          ← Back to login
        </button>
      </div>
    );
  }

  // 3.1: TOTP 2FA prompt
  if (totpPending) {
    const handleTotpVerify = async () => {
      setTotpError(null);
      if (totpCode.length !== 6) { setTotpError('Enter the 6-digit code from your authenticator.'); return; }
      const valid = await verifyTOTP(totpPending.secret, totpCode);
      if (valid) {
        setTotpPending(null);
        setTotpCode('');
        analytics.loggedIn('2fa');
        onSuccess(totpPending.profilePayload);
      } else {
        setTotpError('Incorrect code. Try again — codes refresh every 30 seconds.');
        setTotpCode('');
        setTimeout(() => totpInputRef.current?.focus(), 50);
      }
    };
    return (
      <div style={{ background: ventsColors.bg, width: '100%', height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '32px 24px' }}>
        {/* Themed to the app's purple, not the stock indigo it shipped with. */}
        <div style={{ width: '72px', height: '72px', borderRadius: '50%', background: 'rgba(167,139,250,0.12)', border: '1px solid rgba(167,139,250,0.3)', display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: '24px' }}>
          <ShieldCheck size={32} color="#A78BFA" />
        </div>
        <h2 style={{ color: '#F0F0FF', fontSize: '20px', fontWeight: 800, marginBottom: '8px', fontFamily: 'Manrope, sans-serif', textAlign: 'center' }}>
          Two-Factor Authentication
        </h2>
        <p style={{ color: '#8B8FA8', fontSize: '13px', textAlign: 'center', marginBottom: '28px', lineHeight: 1.5 }}>
          Enter the 6-digit code from your authenticator app.
        </p>
        <div style={{ position: 'relative', marginBottom: '8px' }}>
          <div style={{ display: 'flex', gap: '10px', cursor: 'text' }}>
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} style={{ width: '44px', height: '54px', background: '#090514', border: `1px solid ${totpCode.length > i ? 'rgba(167,139,250,0.6)' : 'rgba(255,255,255,0.08)'}`, borderRadius: '12px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <span style={{ color: '#F0F0FF', fontSize: '22px', fontWeight: 700 }}>{totpCode[i] ?? ''}</span>
              </div>
            ))}
          </div>
          <input
            ref={totpInputRef}
            type="text"
            inputMode="numeric"
            pattern="\d*"
            autoComplete="one-time-code"
            maxLength={6}
            value={totpCode}
            onChange={e => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            onKeyDown={e => e.key === 'Enter' && handleTotpVerify()}
            autoFocus
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', opacity: 0, background: 'transparent', border: 'none', outline: 'none', fontSize: '16px', cursor: 'text', caretColor: 'transparent' }}
          />
        </div>
        {totpError && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '12px', marginBottom: '4px' }}>
            <AlertCircle size={14} color="#EF4444" />
            <span style={{ color: '#EF4444', fontSize: '12px' }}>{totpError}</span>
          </div>
        )}
        <button
          onClick={handleTotpVerify}
          style={{ marginTop: '20px', width: '100%', maxWidth: '320px', background: totpCode.length === 6 ? '#7B2FBE' : '#1A1D2E', border: 'none', borderRadius: '14px', padding: '14px', color: totpCode.length === 6 ? '#fff' : '#8B8FA8', fontSize: '15px', fontWeight: 700, cursor: totpCode.length === 6 ? 'pointer' : 'not-allowed' }}
        >
          Verify
        </button>
        <button onClick={() => { setTotpPending(null); setTotpCode(''); }} style={{ marginTop: '14px', background: 'none', border: 'none', color: '#8B8FA8', fontSize: '13px', cursor: 'pointer' }}>
          ← Back
        </button>
      </div>
    );
  }

  return (
    <div
      style={{
        background: ventsColors.bg,
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: '100%',
        height: '100%',
        overflow: 'hidden',
        overscrollBehavior: 'none',
        touchAction: 'pan-y',
      }}
    >
      <style>{`
        ::-webkit-scrollbar { display: none; }
        input::placeholder { color: #94A3B8; }
        input:-webkit-autofill { -webkit-box-shadow: 0 0 0 1000px ${FIELD_BG} inset !important; -webkit-text-fill-color: #FFFFFF !important; }
        .auth-input-row:focus-within { border-color: #7B2FBE !important; }
        .auth-input-field:focus { border-color: #7B2FBE !important; outline: none; }
      `}</style>
      {/* Inner scroll wrapper — keyboard cannot push this screen */}
      <div style={{ height: '100%', overflowY: 'auto', WebkitOverflowScrolling: 'touch' as any, scrollbarWidth: 'none' as any, display: 'flex', flexDirection: 'column' }}>

      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', padding: 'calc(20px + env(safe-area-inset-top)) 20px 0' }}>
        <button
          onClick={() => {
            if (mode === 'forgot') {
              setMode('login');
              resetForgotFlow();
            } else {
              onBack();
            }
          }}
          style={{
            background: '#090514',
            border: '1px solid rgba(255,255,255,0.08)',
            borderRadius: '50%',
            width: '36px',
            height: '36px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
          }}
        >
          <ArrowLeft size={16} color="#C4C9E0" />
        </button>
      </div>

      <div style={{ flex: 1, padding: '20px 24px 48px' }}>
        {/* Handoff A3/LG1: Sign Up has no logo at all (just the step
            indicator + headline); Login centers a larger logo above its
            headline instead of this small top-left mark. Every other mode
            (forgot/reset/OTP) keeps the original placement unchanged. */}
        {mode !== 'signup' && mode !== 'login' && (
          <div style={{ marginBottom: '22px' }}>
            <VentsLogo size={34} />
          </div>
        )}
        {mode === 'login' && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '16px', marginTop: '36px', marginBottom: '8px' }}>
            <VentsLogo size={86} />
          </div>
        )}

        {mode === 'forgot' && forgotSent && forgotOtpStep && !forgotPasswordStep ? (
          /* ── Step 1: Verification Code -- same anatomy as the signup OTP
              screen below (A4/A5-derived): big headline, equal-width boxes
              where only the next one glows purple, all-red on a wrong code,
              "Didn't get it?/Resend code" row. No "Step X of 3" eyebrow --
              password reset isn't part of the numbered onboarding flow. ── */
          <div>
            <div style={{ marginBottom: '32px' }}>
              <h1 style={{ margin: '0 0 8px', color: '#fff', fontSize: '30px', lineHeight: 1.12, letterSpacing: '-0.03em', fontWeight: 800, fontFamily: 'Manrope, sans-serif' }}>
                Enter verification code
              </h1>
              <p style={{ margin: 0, fontSize: '15px', lineHeight: 1.55, color: 'rgba(237,234,245,0.66)', maxWidth: '300px' }}>
                We sent a {EMAIL_OTP_LENGTH}-digit code to <span style={{ color: '#EDEAF5', fontWeight: 700 }}>{email}</span>.
              </p>
              <p style={{ margin: '8px 0 0', fontSize: '13px', lineHeight: 1.5, color: 'rgba(237,234,245,0.45)', maxWidth: '300px' }}>
                Don't see it? Check your spam or junk folder — first emails from us sometimes land there.
              </p>
            </div>

            {errorMessage && (
              <div role="alert" style={{ display: 'flex', alignItems: 'flex-start', gap: '12px', background: 'rgba(248,113,113,0.09)', border: '1px solid rgba(248,113,113,0.3)', borderRadius: '14px', padding: '16px', marginBottom: '20px' }}>
                <span style={{ width: '20px', height: '20px', borderRadius: '50%', background: '#F87171', color: '#1a0808', fontSize: '13px', fontWeight: 800, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>!</span>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <span style={{ fontSize: '15px', fontWeight: 700, color: '#FCA5A5' }}>That code isn't right</span>
                  <span style={{ fontSize: '14px', lineHeight: 1.5, color: 'rgba(237,234,245,0.66)' }}>{errorMessage}</span>
                </div>
              </div>
            )}

            {successMessage && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', background: 'rgba(34,197,94,0.1)', border: '1px solid rgba(34,197,94,0.3)', borderRadius: '12px', padding: '12px 16px', marginBottom: '20px' }}>
                <Check size={18} color="#22C55E" style={{ flexShrink: 0 }} />
                <span style={{ color: '#22C55E', fontSize: '13px', lineHeight: 1.4 }}>{successMessage}</span>
              </div>
            )}

            {/* Real per-box tap-to-focus + blinking caret via the input-otp
                library (see OtpCodeBoxes.tsx) — same fix as the signup OTP
                screen below. */}
            <div style={{ marginBottom: '24px' }}>
              <OtpCodeBoxes
                inputRef={forgotOtpRef}
                length={EMAIL_OTP_LENGTH}
                value={forgotOtpCode}
                onChange={(val) => setForgotOtpCode(val.slice(0, EMAIL_OTP_LENGTH))}
                hasError={!!errorMessage}
                autoFocus
              />
            </div>

            <button
              onClick={async () => {
                if (forgotOtpCode.length !== EMAIL_OTP_LENGTH) { setErrorMessage(`Please enter the ${EMAIL_OTP_LENGTH}-digit code.`); return; }
                setForgotVerifying(true);
                setErrorMessage(null);
                try {
                  // Validate the code against the backend — this is the ONLY
                  // thing Step 1 does. Unlike InsForge's separate "exchange
                  // code for a reset token" call, Supabase's verifyOtp() IS
                  // the verification step: on success it establishes a
                  // short-lived recovery session on the client directly, and
                  // Step 2's updateUser() call below uses that session
                  // rather than needing an explicit token argument.
                  const { data: verifyData, error: exchangeErr } = await withTimeoutFallback(
                    supabase.auth.verifyOtp({
                      email: email.trim().toLowerCase(),
                      token: forgotOtpCode,
                      type: 'recovery',
                    }),
                    { timeoutMs: 10000, timeoutMessage: 'This is taking longer than expected. Please check your connection and try again.' }
                  );
                  if (exchangeErr) throw exchangeErr;
                  if (!verifyData?.session) throw new Error('Incorrect or expired code. Please try again.');
                  setForgotExchangedToken('verified');
                  setForgotPasswordStep(true);
                } catch (err: any) {
                  const msg = String(err?.message || '');
                  const msgL = msg.toLowerCase();
                  // Same sanitization as handleVerifyOtp's signup-OTP catch
                  // block — never show a raw Supabase/Postgres error, and
                  // give an honest message for the expired/invalid case that
                  // a stale or already-superseded code (e.g. after Resend)
                  // actually produces.
                  const safe = err instanceof TimeoutFallbackError
                    ? msg.trim()
                    : msgL.includes('expired') || msgL.includes('invalid')
                    ? 'That code is incorrect or has expired. Please check the code or request a new one.'
                    : msgL.includes('rate limit') || msgL.includes('too many')
                    ? 'Too many attempts. Please wait a few minutes and try again.'
                    : msgL.includes('network') || msgL.includes('fetch')
                    ? 'Network error. Check your connection and try again.'
                    : /constraint|duplicate key|violates|relation "|column "|syntax error|null value in column/i.test(msg)
                    ? 'Verification failed. Please try again, or request a new code.'
                    : (msg.trim() || 'Incorrect or expired code. Please try again.');
                  setErrorMessage(safe);
                } finally {
                  setForgotVerifying(false);
                }
              }}
              disabled={forgotVerifying || forgotOtpCode.length !== EMAIL_OTP_LENGTH}
              style={{
                ...BTN_PRIMARY,
                opacity: (forgotVerifying || forgotOtpCode.length !== EMAIL_OTP_LENGTH) ? 0.6 : 1,
                cursor: (forgotVerifying || forgotOtpCode.length !== EMAIL_OTP_LENGTH) ? 'not-allowed' : 'pointer',
                marginBottom: '16px',
              }}
            >
              {forgotVerifying ? 'Verifying...' : 'Verify Code'}
            </button>
            <button
              onClick={async () => {
                if (forgotResending || forgotResendCooldown > 0) return;
                setForgotResending(true);
                setErrorMessage(null);
                setSuccessMessage(null);
                try {
                  await withTimeoutFallback(
                    checkAuthRateLimit('password_reset', email.trim().toLowerCase()),
                    { timeoutMs: 10000, timeoutMessage: 'This is taking longer than expected. Please check your connection and try again.' }
                  );
                  const { error: resendErr } = await withTimeoutFallback(
                    supabase.auth.resetPasswordForEmail(email.trim().toLowerCase()),
                    { timeoutMs: 10000, timeoutMessage: 'This is taking longer than expected. Please check your connection and try again.' }
                  );
                  if (resendErr) throw resendErr;
                  // The old code is invalidated server-side the instant a new
                  // one is issued — same reasoning as signup's Resend Code:
                  // clear it here and require the new one before Verify is
                  // enabled again, rather than leaving a dead code sitting in
                  // the input for the user to resubmit and hit "expired".
                  setForgotOtpCode('');
                  setSuccessMessage('Your previous code no longer works. A new code is on its way — check your inbox.');
                  setForgotResendCooldown(30);
                } catch (err: any) {
                  const msg = String(err?.message || '');
                  setErrorMessage(err instanceof TimeoutFallbackError ? msg.trim() : (msg.trim() || 'Could not resend the code. Please try again shortly.'));
                } finally {
                  setForgotResending(false);
                }
              }}
              disabled={forgotResending || forgotResendCooldown > 0}
              style={{
                background: 'none', border: 'none',
                color: (forgotResending || forgotResendCooldown > 0) ? '#555C7A' : '#A78BFA',
                fontSize: '14px', cursor: (forgotResending || forgotResendCooldown > 0) ? 'not-allowed' : 'pointer',
                display: 'block', margin: '0 auto 12px',
              }}
            >
              {forgotResending ? 'Sending…' : forgotResendCooldown > 0 ? `Resend Code (${forgotResendCooldown}s)` : 'Resend Code'}
            </button>
            <button
              onClick={() => { setMode('login'); resetForgotFlow(); }}
              style={{ background: 'none', border: 'none', color: '#8B8FA8', fontSize: '14px', cursor: 'pointer', display: 'block', margin: '0 auto' }}
            >
              Back to Sign In
            </button>
          </div>
        ) : mode === 'forgot' && forgotPasswordStep ? (
          /* ── Step 2: New Password (only reachable after a valid code) ── */
          <div style={{ paddingTop: '20px' }}>
            <div style={{ textAlign: 'center', marginBottom: '24px' }}>
              <div style={{ fontSize: '52px', marginBottom: '16px' }}>🔑</div>
              <h2
                style={{
                  color: '#F0F0FF',
                  fontSize: '22px',
                  fontWeight: 700,
                  fontFamily: 'Manrope, sans-serif',
                  marginBottom: '10px',
                }}
              >
                Set New Password
              </h2>
              <p style={{ color: '#8B8FA8', fontSize: '14px', lineHeight: 1.65 }}>
                Code verified. Choose a new password for your account.
              </p>
            </div>

            {errorMessage && (
              <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: '8px', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: '12px', padding: '12px 16px', marginBottom: '20px' }}>
                <AlertCircle size={18} color="#EF4444" style={{ flexShrink: 0 }} />
                <span style={{ color: '#EF4444', fontSize: '13px', lineHeight: 1.4 }}>{errorMessage}</span>
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '20px' }}>
              <InputRow
                icon={Lock}
                placeholder="New password"
                value={forgotNewPassword}
                onChange={setForgotNewPassword}
                type={showForgotPassword ? 'text' : 'password'}
                right={
                  <button onClick={() => setShowForgotPassword(!showForgotPassword)} style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}>
                    {showForgotPassword ? <EyeOff size={16} color="#8B8FA8" /> : <Eye size={16} color="#8B8FA8" />}
                  </button>
                }
              />
              <InputRow
                icon={Lock}
                placeholder="Confirm new password"
                value={forgotConfirmPassword}
                onChange={setForgotConfirmPassword}
                type={showForgotPassword ? 'text' : 'password'}
                error={forgotConfirmPassword.length > 0 && forgotNewPassword !== forgotConfirmPassword ? 'Passwords do not match.' : undefined}
              />
            </div>

            <button
              onClick={async () => {
                if (!forgotExchangedToken) { setErrorMessage('Your session expired. Please request a new code.'); return; }
                if (!forgotNewPassword) { setErrorMessage('Password is required.'); return; }
                if (!validatePassword(forgotNewPassword)) { setErrorMessage(`Password must be at least ${MIN_PASSWORD_LENGTH} characters and include an uppercase letter, a lowercase letter, and a number.`); return; }
                if (forgotNewPassword !== forgotConfirmPassword) { setErrorMessage('Passwords do not match.'); return; }
                setLoading(true);
                setErrorMessage(null);
                try {
                  // Uses the recovery session verifyOtp() established in Step
                  // 1 — no explicit token needed, unlike InsForge's
                  // token-carrying resetPassword() call.
                  const { error } = await withTimeoutFallback(
                    supabase.auth.updateUser({ password: forgotNewPassword }),
                    { timeoutMs: 10000, timeoutMessage: 'This is taking longer than expected. Please check your connection and try again.' }
                  );
                  if (error) throw error;
                  // The recovery session must not linger as a "signed in"
                  // state after a password reset — the user is about to be
                  // sent to the normal login screen and should authenticate
                  // there like anyone else, not be silently left signed in
                  // under the temporary recovery session. (Deliberately not
                  // weakened to auto-sign-in: that would mean staying
                  // authenticated under a short-lived recovery session
                  // instead of a real login.)
                  await supabase.auth.signOut().catch(() => {});
                  setSuccessMessage('Password reset successfully! Please sign in.');
                  setMode('login');
                  resetForgotFlow();
                  setPassword('');
                } catch (err: any) {
                  const msg = String(err?.message || '');
                  const msgL = msg.toLowerCase();
                  // Same sanitization pattern as the rest of this file's auth
                  // catch blocks — never show a raw Supabase/Postgres error.
                  const safe = err instanceof TimeoutFallbackError
                    ? msg.trim()
                    : msgL.includes('expired') || msgL.includes('invalid') || msgL.includes('session')
                    ? 'Your session expired. Please request a new code.'
                    : msgL.includes('rate limit') || msgL.includes('too many')
                    ? 'Too many attempts. Please wait a few minutes and try again.'
                    : msgL.includes('network') || msgL.includes('fetch')
                    ? 'Network error. Check your connection and try again.'
                    : msgL.includes('password') && (msgL.includes('weak') || msgL.includes('short') || msgL.includes('simple') || msgL.includes('strength'))
                    ? `Password is too weak. Use at least ${MIN_PASSWORD_LENGTH} characters with uppercase, lowercase, and a number.`
                    : /constraint|duplicate key|violates|relation "|column "|syntax error|null value in column/i.test(msg)
                    ? 'Could not reset your password. Please try again.'
                    : (msg.trim() || 'Reset failed. Please try again.');
                  setErrorMessage(safe);
                } finally {
                  setLoading(false);
                }
              }}
              disabled={loading || !forgotNewPassword || forgotNewPassword !== forgotConfirmPassword}
              style={{
                ...BTN_PRIMARY,
                opacity: (loading || !forgotNewPassword || forgotNewPassword !== forgotConfirmPassword) ? 0.6 : 1,
                cursor: (loading || !forgotNewPassword || forgotNewPassword !== forgotConfirmPassword) ? 'not-allowed' : 'pointer',
                marginBottom: '16px',
              }}
            >
              {loading ? 'Resetting...' : 'Reset Password'}
            </button>
            <button
              onClick={() => { setMode('login'); resetForgotFlow(); }}
              style={{ background: 'none', border: 'none', color: '#8B8FA8', fontSize: '14px', cursor: 'pointer', display: 'block', margin: '0 auto' }}
            >
              Back to Sign In
            </button>
          </div>
        ) : isVerifying ? (
          <div>
            {/* Handoff A4/A5: step eyebrow + big headline (matches the
                Sign Up step pattern), not a centered envelope-emoji intro. */}
            <div style={{ marginBottom: '32px' }}>
              <p style={{ margin: '0 0 8px', fontFamily: ventsTypography.fontMono, fontSize: '11px', fontWeight: 700, letterSpacing: '0.18em', textTransform: 'uppercase', color: '#B79BFF' }}>
                Step 3 of 3
              </p>
              <h1 style={{ margin: '0 0 8px', color: '#fff', fontSize: '30px', lineHeight: 1.12, letterSpacing: '-0.03em', fontWeight: 800, fontFamily: 'Manrope, sans-serif' }}>
                Confirm your email
              </h1>
              <p style={{ margin: 0, fontSize: '15px', lineHeight: 1.55, color: 'rgba(237,234,245,0.66)', maxWidth: '300px' }}>
                We sent a {EMAIL_OTP_LENGTH}-digit code to <span style={{ color: '#EDEAF5', fontWeight: 700 }}>{email}</span>.
              </p>
              <p style={{ margin: '8px 0 0', fontSize: '13px', lineHeight: 1.5, color: 'rgba(237,234,245,0.45)', maxWidth: '300px' }}>
                Don't see it? Check your spam or junk folder — first emails from us sometimes land there.
              </p>
            </div>

            {errorMessage && (
              <div role="alert"
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '12px',
                  background: 'rgba(248,113,113,0.09)',
                  border: '1px solid rgba(248,113,113,0.3)',
                  borderRadius: '14px',
                  padding: '16px',
                  marginBottom: '20px',
                  textAlign: 'left',
                }}
              >
                <span style={{ width: '20px', height: '20px', borderRadius: '50%', background: '#F87171', color: '#1a0808', fontSize: '13px', fontWeight: 800, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>!</span>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <span style={{ fontSize: '15px', fontWeight: 700, color: '#FCA5A5' }}>That code isn't right</span>
                  <span style={{ fontSize: '14px', lineHeight: 1.5, color: 'rgba(237,234,245,0.66)' }}>{errorMessage}</span>
                </div>
              </div>
            )}

            {successMessage && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  background: 'rgba(34, 197, 94, 0.1)',
                  border: '1px solid rgba(34, 197, 94, 0.3)',
                  borderRadius: '12px',
                  padding: '12px 16px',
                  marginBottom: '20px',
                  textAlign: 'left',
                }}
              >
                <Check size={18} color="#22C55E" style={{ flexShrink: 0 }} />
                <span style={{ color: '#22C55E', fontSize: '13px', lineHeight: 1.4 }}>{successMessage}</span>
              </div>
            )}

            {/* Real per-box tap-to-focus + blinking caret via the input-otp
                library (see OtpCodeBoxes.tsx) — replaces a single
                transparent overlay input that could only ever place the
                caret at the end of the value, never at a tapped box. */}
            {/* touchAction:'manipulation' overrides the screen root's
                touchAction:'pan-y' (set for vertical-scroll-only gesture
                handling) specifically over the tappable OTP boxes -- a
                'pan-y' ancestor is a known cause of a mobile WebView
                delaying or swallowing a tap that lands on a nested
                absolutely-positioned input (the real input-otp <input> is
                exactly that), since the browser has to wait to see if the
                gesture is a vertical scroll before committing to a tap.
                'manipulation' tells it immediately that this region is
                tap/pinch-only, not scrollable, removing that ambiguity. */}
            <div style={{ marginBottom: '24px', touchAction: 'manipulation' }}>
              <OtpCodeBoxes
                inputRef={otpInputRef}
                length={EMAIL_OTP_LENGTH}
                value={verificationCode}
                onChange={(val) => {
                  if (!otpFirstKeystrokeSentRef.current && val.length > 0) {
                    otpFirstKeystrokeSentRef.current = true;
                    analytics.otpFirstKeystroke(otpShownAtRef.current ? Date.now() - otpShownAtRef.current : -1);
                  }
                  setVerificationCode(val.slice(0, EMAIL_OTP_LENGTH));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && verificationCode.length === EMAIL_OTP_LENGTH) handleVerifyOtp();
                }}
                hasError={!!errorMessage}
                autoFocus
              />
            </div>

            {/* Handoff A4/A5: "Didn't get it? / Resend code" as one row,
                not a separate centered button below Verify. */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: '20px', marginBottom: '28px' }}>
              <span style={{ fontSize: '15px', fontWeight: 600, color: 'rgba(237,234,245,0.66)' }}>Didn't get it?</span>
              <button
                onClick={handleResendCode}
                disabled={resending || resendCooldown > 0}
                aria-label={resending ? 'Sending code' : resendCooldown > 0 ? `Resend code, available in ${cooldownStartSeconds} seconds` : 'Resend code'}
                style={{
                  background: 'none',
                  border: 'none',
                  color: (resending || resendCooldown > 0) ? 'rgba(237,234,245,0.55)' : '#B79BFF',
                  fontSize: '15px',
                  cursor: (resending || resendCooldown > 0) ? 'not-allowed' : 'pointer',
                  fontWeight: 700,
                  padding: '0 4px',
                  minHeight: '44px',
                  minWidth: '44px',
                }}
              >
                {resending ? 'Sending…' : resendCooldown > 0 ? `Resend in 0:${resendCooldown.toString().padStart(2, '0')}` : 'Resend code'}
              </button>
              <span className="sr-only" aria-live="polite" data-testid="resend-ready-notice">{resendReadyNotice}</span>
            </div>

            <button
              onClick={handleVerifyOtp}
              disabled={loading || verificationCode.length !== EMAIL_OTP_LENGTH}
              style={{
                ...BTN_PRIMARY,
                opacity: (loading || verificationCode.length !== EMAIL_OTP_LENGTH) ? 0.6 : 1,
                cursor: loading || verificationCode.length !== EMAIL_OTP_LENGTH ? 'not-allowed' : 'pointer',
                marginBottom: '10px',
              }}
            >
              {loading ? 'Verifying...' : 'Verify'}
            </button>

            <button
              onClick={handleChangeEmail}
              style={{
                background: 'none',
                border: 'none',
                color: '#B79BFF',
                fontSize: '16px',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'block',
                margin: '0 auto',
                height: '52px',
              }}
            >
              Change email address
            </button>
          </div>
        ) : (
          <>
            {/* Handoff A3/LG1: no segmented Sign Up/Log In tab -- each is
                its own screen, switched via the plain text links at the
                bottom of the form ("New to VENTS? Create an account" /
                "Already have an account? Log in"), not a tab control. */}
            {mode === 'signup' ? (
              <div style={{ marginBottom: '28px' }}>
                <p style={{ margin: '0 0 8px', fontFamily: ventsTypography.fontMono, fontSize: '11px', fontWeight: 700, letterSpacing: '0.18em', textTransform: 'uppercase', color: '#B79BFF' }}>
                  Step 2 of 3
                </p>
                <h1 style={{ margin: 0, color: '#fff', fontSize: '30px', lineHeight: 1.12, letterSpacing: '-0.03em', fontWeight: 800, fontFamily: 'Manrope, sans-serif' }}>
                  Create your account
                </h1>
                {/* Opened a VENTS Representative's referral link: show who invited them (server-verified). */}
                <div style={{ marginTop: '14px' }}><RepresentativeInviteBanner /></div>
              </div>
            ) : mode === 'login' ? (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px', marginBottom: '40px', textAlign: 'center' }}>
                <h1 style={{ margin: 0, color: '#fff', fontSize: '26px', fontWeight: 800, letterSpacing: '-0.02em', fontFamily: 'Manrope, sans-serif' }}>
                  Welcome back
                </h1>
                <span style={{ fontSize: '14px', color: 'rgba(237,234,245,0.6)' }}>Log in to your VENTS account</span>
              </div>
            ) : (
              <>
                <h2
                  style={{
                    color: '#FFFFFF',
                    fontSize: '24px',
                    fontWeight: 700,
                    fontFamily: 'Manrope, sans-serif',
                    marginBottom: '6px',
                  }}
                >
                  {mode === 'forgot' ? 'Forgot Password' : 'Reset Password'}
                </h2>
                <p style={{ color: '#94A3B8', fontSize: '14px', marginBottom: '28px' }}>
                  {mode === 'forgot'
                    ? 'Enter your email to receive a verification code'
                    : 'Enter your new password below'}
                </p>
              </>
            )}

            {mode === 'signup' && signupsDisabled && (
              <div style={{ background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.25)', borderRadius: '12px', padding: '12px 14px', marginBottom: '16px' }}>
                <p style={{ margin: 0, color: '#F59E0B', fontSize: '13px', fontWeight: 600 }}>New sign-ups are temporarily paused. Please check back shortly.</p>
              </div>
            )}

            {errorMessage && (
              <div role="alert"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  background: 'rgba(239, 68, 68, 0.1)',
                  border: '1px solid rgba(239, 68, 68, 0.3)',
                  borderRadius: '12px',
                  padding: '12px 16px',
                  marginBottom: '20px',
                }}
              >
                <AlertCircle size={18} color="#EF4444" style={{ flexShrink: 0 }} />
                <span style={{ color: '#EF4444', fontSize: '13px', lineHeight: 1.4 }}>{errorMessage}</span>
              </div>
            )}

            {mode === 'signup' && duplicateConfirmedEmail && (
              <button
                onClick={() => {
                  setMode('login');
                  setErrorMessage(null);
                  setSuccessMessage(null);
                  setDuplicateConfirmedEmail(false);
                }}
                style={{
                  ...BTN_PRIMARY,
                  marginBottom: '20px',
                }}
              >
                Log in instead
              </button>
            )}

            {successMessage && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  background: 'rgba(16, 185, 129, 0.1)',
                  border: '1px solid rgba(16, 185, 129, 0.25)',
                  borderRadius: '12px',
                  padding: '12px 14px',
                  marginBottom: '20px',
                }}
              >
                <Check size={18} color="#10B981" style={{ flexShrink: 0 }} />
                <span style={{ color: '#10B981', fontSize: '13px', lineHeight: 1.4 }}>{successMessage}</span>
              </div>
            )}



            {/* Form fields */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '20px' }}>
              {mode === 'signup' && (
                <>
                  {/* Profile Picture Upload */}
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', marginBottom: '16px' }}>
                    <div style={{ width: '70px', height: '70px', borderRadius: '20px', background: '#7B2FBE', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', marginBottom: '8px', boxShadow: '0 6px 20px rgba(123,47,190,0.3)' }}>
                      {signupAvatarPreview || signupAvatarUrl ? (
                        <img src={signupAvatarPreview || signupAvatarUrl} alt="Avatar" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                      ) : (
                        <span style={{ color: '#fff', fontSize: '24px', fontWeight: 800 }}>
                          {name ? name.charAt(0).toUpperCase() : '?'}
                        </span>
                      )}
                    </div>
                    <input
                      type="file"
                      ref={signupFileInputRef}
                      onChange={handleUploadSignupAvatar}
                      style={{ display: 'none' }}
                      accept={ALLOWED_AVATAR_TYPES.join(',')}
                    />
                    <button
                      type="button"
                      onClick={openSignupAvatarPicker}
                      disabled={avatarUploading}
                      style={{ background: 'rgba(167,139,250,0.1)', border: '1px solid rgba(167,139,250,0.2)', borderRadius: '10px', padding: '6px 12px', color: '#A78BFA', fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}
                    >
                      {avatarUploading ? 'Uploading...' : 'Upload Photo'}
                    </button>
                    {avatarError ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '5px', marginTop: '6px', maxWidth: '260px' }}>
                        <AlertCircle size={12} color="#EF4444" style={{ flexShrink: 0 }} />
                        <span style={{ color: '#EF4444', fontSize: '11px', textAlign: 'center' }}>{avatarError}</span>
                      </div>
                    ) : (
                      <span style={{ color: '#8B8FA8', fontSize: '10px', marginTop: '6px' }}>
                        JPG, PNG, WebP or GIF · max {formatBytes(MAX_AVATAR_BYTES)}
                      </span>
                    )}
                  </div>

                  <LabeledField label="Full name" placeholder="Your full name" value={name} onChange={setName} onEnter={submitOnEnter} />
                  <LabeledField label="Username" placeholder="Pick a username" value={username} onChange={setUsername} onEnter={submitOnEnter} />
                </>
              )}
              {mode !== 'reset' && (
                <div onBlur={handleEmailBlur}>
                  <LabeledField
                    label={mode === 'login' ? 'Email or username' : 'Email'}
                    placeholder={mode === 'login' ? "ada@example.com or @username" : "ada@example.com"}
                    value={email}
                    onChange={(v) => { setEmail(v); if (emailTouched) setEmailTouched(true); setSuccessMessage(null); }}
                    type={mode === 'login' ? 'text' : 'email'}
                    error={emailError}
                    onEnter={submitOnEnter}
                  />
                </div>
              )}
              {mode === 'signup' && (
                <PhoneInput
                  countryCode={phoneCountryCode}
                  onCountryCodeChange={handlePhoneCountryChange}
                  value={phone}
                  onChange={setPhone}
                  height={52}
                  background={FIELD_BG}
                  borderColor={FIELD_BORDER}
                  radius={FIELD_RADIUS}
                />
              )}
              {mode === 'signup' && (
                <div style={{ width: '100%', maxWidth: '100%' }}>
                  <label id="signup-dob-label" style={{ display: 'block', color: '#94A3B8', fontSize: '12px', fontWeight: 600, marginBottom: '6px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                    DATE OF BIRTH
                  </label>
                  <DobPicker
                    labelledBy="signup-dob-label"
                    describedBy="signup-dob-error"
                    value={dob}
                    hasError={!!dobError}
                    background={FIELD_BG}
                    borderColor={FIELD_BORDER}
                    radius={FIELD_RADIUS}
                    onChange={(v) => {
                      setDob(v);
                      if (v) {
                        const age = Math.floor((Date.now() - new Date(v).getTime()) / (365.25 * 24 * 60 * 60 * 1000));
                        setDobError(age < 13 ? 'You must be at least 13 years old.' : age > 120 ? 'Please enter a valid date of birth.' : null);
                      } else {
                        setDobError(null);
                      }
                    }}
                  />
                  {dobError && <p id="signup-dob-error" role="alert" style={{ color: '#EF4444', fontSize: '11px', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>{dobError}</p>}
                </div>
              )}
              {mode === 'login' ? (
                <LabeledField
                  label="Password"
                  placeholder="••••••••"
                  value={password}
                  onChange={setPassword}
                  type={showPassword ? 'text' : 'password'}
                  error={passwordError}
                  onEnter={submitOnEnter}
                  right={
                    <button onClick={() => setShowPassword(!showPassword)} style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, color: '#B79BFF', fontSize: '13px', fontWeight: 700 }}>
                      {showPassword ? 'Hide' : 'Show'}
                    </button>
                  }
                />
              ) : mode !== 'forgot' && (
                <InputRow
                  icon={Lock}
                  placeholder={mode === 'signup' ? "Create password" : "New password"}
                  value={password}
                  onChange={setPassword}
                  type={showPassword ? 'text' : 'password'}
                  error={passwordError}
                  onEnter={submitOnEnter}
                  right={
                    <button
                      onClick={() => setShowPassword(!showPassword)}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
                    >
                      {showPassword ? <EyeOff size={16} color="#8B8FA8" /> : <Eye size={16} color="#8B8FA8" />}
                    </button>
                  }
                />
              )}
              {/* Handoff A3: a segmented strength bar (one segment per met
                  rule) above the existing rule-by-rule checklist -- kept
                  the checklist itself since it's more useful than the
                  mockup's single summary line and reflects the real,
                  already-enforced password rules rather than an invented
                  generic label. */}
              {(mode === 'signup' || mode === 'reset') && password.length > 0 && (
                <div style={{ display: 'flex', gap: '5px', marginTop: '-6px' }}>
                  {passwordRules.map(({ met }, i) => (
                    <span key={i} style={{ flex: 1, height: '3px', borderRadius: '2px', background: met ? '#34D399' : 'rgba(255,255,255,0.12)' }} />
                  ))}
                </div>
              )}
              {(mode === 'signup' || mode === 'reset') && password.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', padding: '2px 4px' }}>
                  {passwordRules.map(({ met, label }) => (
                    <div key={label} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      {met ? <Check size={12} color="#10B981" /> : <X size={12} color="#EF4444" />}
                      {/* Unmet rules read as errors, not as neutral hints — grey
                          made a blocking requirement look optional. */}
                      <span style={{ fontSize: '11px', color: met ? '#10B981' : '#EF4444' }}>{label}</span>
                    </div>
                  ))}
                </div>
              )}
              {(mode === 'signup' || mode === 'reset') && (
                <InputRow
                  icon={Lock}
                  placeholder={mode === 'reset' ? "Confirm new password" : "Confirm password"}
                  value={confirmPassword}
                  onChange={setConfirmPassword}
                  type={showPassword ? 'text' : 'password'}
                  error={confirmPasswordError}
                  onEnter={submitOnEnter}
                />
              )}
              {mode === 'signup' && (
                <>
                  
                  {/* State selector — a country with a curated subdivision
                      list (countrySubdivisions.ts) gets a picker over that
                      list; every other country falls back to a free-text
                      State/Region/Province field. */}
                  {signupSubdivisions ? (
                    <div ref={stateDropdownRef} style={{ position: 'relative' }}>
                      <div
                        onClick={() => setShowStateDropdown((v) => !v)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          background: FIELD_BG,
                          border: `1px solid ${FIELD_BORDER}`,
                          borderRadius: FIELD_RADIUS,
                          padding: '14px 16px',
                          gap: '12px',
                          position: 'relative',
                          cursor: 'pointer',
                        }}
                      >
                        <MapPin size={18} color="#8B8FA8" />
                        <div
                          style={{
                            flex: 1,
                            color: signupState ? '#F0F0FF' : '#8B8FA8',
                            fontSize: '14px',
                            fontFamily: 'Manrope, sans-serif',
                            textAlign: 'left',
                          }}
                        >
                          {signupState || `Select ${signupSubdivisions.label}`}
                        </div>
                        <ChevronDown
                          size={16}
                          color="#8B8FA8"
                          style={{
                            pointerEvents: 'none',
                            position: 'absolute',
                            right: '16px',
                          }}
                        />
                      </div>

                      {/* Small anchored dropdown, same pattern as PhoneInput's
                          country picker -- not the full-screen PickerSheet. */}
                      {showStateDropdown && (
                        <div
                          style={{
                            position: 'absolute',
                            top: 'calc(100% + 8px)',
                            left: 0,
                            right: 0,
                            maxHeight: '280px',
                            zIndex: 1000,
                            background: 'rgba(18,16,25,0.98)',
                            backdropFilter: 'blur(24px)',
                            WebkitBackdropFilter: 'blur(24px)',
                            border: '1px solid rgba(255,255,255,0.12)',
                            borderRadius: '16px',
                            boxShadow: '0 20px 50px rgba(0,0,0,0.45)',
                            display: 'flex',
                            flexDirection: 'column',
                            padding: '10px',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex', alignItems: 'center', gap: '8px',
                              background: '#1A1724', border: '1px solid rgba(255,255,255,0.1)',
                              borderRadius: '10px', height: '38px', padding: '0 10px', marginBottom: '8px', flexShrink: 0,
                            }}
                          >
                            <span style={{ width: '13px', height: '13px', borderRadius: '99px', border: '2px solid rgba(237,234,245,0.5)', flexShrink: 0 }} />
                            <input
                              autoFocus
                              value={stateDropdownQuery}
                              onChange={(e) => setStateDropdownQuery(e.target.value)}
                              placeholder={`Search ${signupSubdivisions.label.toLowerCase()}...`}
                              style={{ flex: 1, minWidth: 0, background: 'none', border: 'none', outline: 'none', color: '#fff', fontSize: '13px' }}
                            />
                          </div>
                          <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
                            {(() => {
                              const filteredStates = stateDropdownQuery.trim()
                                ? signupSubdivisions.options.filter((n) => n.toLowerCase().includes(stateDropdownQuery.trim().toLowerCase()))
                                : signupSubdivisions.options;
                              if (filteredStates.length === 0) {
                                return <p style={{ color: 'rgba(237,234,245,0.5)', fontSize: '12px', textAlign: 'center', margin: '16px 0' }}>No results found.</p>;
                              }
                              return filteredStates.map((name, i) => (
                                <div
                                  key={name}
                                  onClick={() => {
                                    setSignupState(name);
                                    setShowStateDropdown(false);
                                    setStateDropdownQuery('');
                                  }}
                                  style={{
                                    padding: '11px 4px',
                                    borderBottom: i < filteredStates.length - 1 ? '1px solid rgba(255,255,255,0.05)' : 'none',
                                    cursor: 'pointer',
                                    fontSize: '14px',
                                    color: name === signupState ? '#fff' : '#EDEAF5',
                                    fontWeight: name === signupState ? 700 : 500,
                                  }}
                                >
                                  {name}
                                </div>
                              ));
                            })()}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <InputRow
                      icon={MapPin}
                      placeholder="State / Region / Province"
                      value={signupState}
                      onChange={setSignupState}
                      onEnter={submitOnEnter}
                    />
                  )}

                </>
              )}
            </div>

            {mode === 'login' && (
              <div style={{ textAlign: 'right', marginBottom: '24px' }}>
                <button
                  onClick={() => setMode('forgot')}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: '#B79BFF',
                    fontSize: '13px',
                    fontWeight: 700,
                    cursor: 'pointer',
                    padding: 0,
                  }}
                >
                  Forgot password?
                </button>
              </div>
            )}

            {signupMissingFieldHint && (
              <p style={{ color: 'rgba(237,234,245,0.5)', fontSize: '12px', textAlign: 'center', margin: '-8px 0 12px' }}>
                {signupMissingFieldHint}
              </p>
            )}

            <button
              onClick={handleSubmit}
              disabled={loading || !canSubmit}
              style={{
                ...BTN_PRIMARY,
                opacity: (loading || !canSubmit) ? 0.6 : 1,
                cursor: loading || !canSubmit ? 'not-allowed' : 'pointer',
                marginBottom: '20px',
              }}
            >
              {loading
                ? 'Please wait...'
                : mode === 'login'
                ? 'Log in'
                : mode === 'signup'
                ? 'Create account'
                : mode === 'forgot'
                ? 'Send Verification Code'
                : 'Reset Password'}
            </button>

            {/* Handoff A3/LG1: the mode switch lives here as a plain text
                link (matching each mockup's own footer line), replacing
                the segmented tab control removed above. */}
            {(mode === 'login' || mode === 'signup') && (
              <p style={{ textAlign: 'center', fontSize: '15px', fontWeight: 600, color: 'rgba(237,234,245,0.66)', marginBottom: '20px' }}>
                {mode === 'login' ? "New to VENTS? " : 'Already have an account? '}
                <span
                  onClick={() => { setMode(mode === 'login' ? 'signup' : 'login'); setErrorMessage(null); setSuccessMessage(null); }}
                  style={{ color: '#B79BFF', fontWeight: 700, cursor: 'pointer' }}
                >
                  {mode === 'login' ? 'Create an account' : 'Log in'}
                </span>
              </p>
            )}

            {mode === 'signup' && (
              <div style={{ marginTop: '-8px', marginBottom: '14px' }}>
                <label style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', cursor: 'pointer' }}>
                  <div
                    onClick={() => setTosAccepted(v => !v)}
                    style={{
                      width: '18px', height: '18px', borderRadius: '5px', flexShrink: 0, marginTop: '1px',
                      border: tosAccepted ? 'none' : '2px solid rgba(123,47,190,0.5)',
                      background: tosAccepted ? '#7B2FBE' : 'transparent',
                      display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
                    }}
                  >
                    {tosAccepted && <span style={{ color: '#fff', fontSize: '11px', fontWeight: 800, lineHeight: 1 }}>✓</span>}
                  </div>
                  <span style={{ color: '#94A3B8', fontSize: '12px', lineHeight: 1.55 }}>
                    I agree to the{' '}
                    <a href="https://getvents.com/terms" onClick={(e) => { e.preventDefault(); openExternalUrl('https://getvents.com/terms'); }} style={{ color: '#C084FC', textDecoration: 'underline' }}>Terms of Service</a>
                    {' '}and{' '}
                    <a href="https://getvents.com/privacy" onClick={(e) => { e.preventDefault(); openExternalUrl('https://getvents.com/privacy'); }} style={{ color: '#C084FC', textDecoration: 'underline' }}>Privacy Policy</a>.
                    {' '}You must be at least 13 years old to use Vents.
                  </span>
                </label>
              </div>
            )}


            {mode === 'reset' && (
              <p style={{ textAlign: 'center', color: '#8B8FA8', fontSize: '14px' }}>
                <button
                  onClick={() => { setMode('login'); setSuccessMessage(null); }}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: '#C084FC',
                    fontWeight: 600,
                    cursor: 'pointer',
                    fontSize: '14px',
                    fontFamily: 'Manrope, sans-serif',
                  }}
                >
                  Back to Sign In
                </button>
              </p>
            )}

          </>
        )}
      </div>
      
      {cropImageSrc && (
        <ImageCropperModal
          imageSrc={cropImageSrc}
          onCropComplete={handleCropComplete}
          onClose={() => setCropImageSrc((prev) => { if (prev) URL.revokeObjectURL(prev); return null; })}
        />
      )}
      </div>{/* end inner scroll wrapper */}
    </div>
  );
}
