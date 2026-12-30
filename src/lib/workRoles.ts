// VENTS Work: one role row component, every state (approved mockup E).
// Pure derivations from the statuses the app already reads, so the hub,
// the Profile card chips and the tests all agree. Nothing here grants a
// capability: every action routes to the existing onboarding flow, and the
// server stays the only source of truth for what a role may do.

export type PillTone = 'on' | 'wait' | 'off' | 'soon';

export type RoleAction =
  | 'organizer-apply'      // opens the organizer application sheet (any state but active)
  | 'organizer-verify'     // CAC verification (no role row uses it any more; kept for callers)
  | 'organizer-studio'     // switch into the organizer view
  | 'provider-verify'      // ServiceProviderVerificationScreen (apply / status)
  | 'provider-setup'       // ServiceProviderSetupScreen (create / edit listing)
  | 'representative'       // Representatives dashboard (join or manage)
  | 'support'              // suspended: contact support
  | 'recheck'              // the status read failed: read it again
  | 'none';                // nothing to open (staff without organizer capability)

export interface RoleRow {
  key: 'organizer' | 'provider' | 'representative';
  title: string;
  subtitle: string;
  pill: { label: string; tone: PillTone };
  // Short label for the Profile card chip ("Provider · in review").
  chip: { label: string; tone: PillTone };
  action: RoleAction;
}

export type RequestStatus = 'none' | 'pending' | 'approved' | 'rejected';

export interface OrganizerInputs {
  isOrganizer: boolean;           // currentUser.isOrganizer
  isStaff: boolean;               // admin / sub-admin / root: never the application CTA
  isVerified: boolean;            // CAC-verified
  request: RequestStatus;         // latest organizer_requests row
}

export function organizerRole({ isOrganizer, isStaff, isVerified, request }: OrganizerInputs): RoleRow {
  const base = { key: 'organizer' as const, title: 'Organizer' };
  // An 'approved' request is trusted immediately, without waiting for the
  // 15s role-sync poll to flip currentUser.isOrganizer.
  // Staff never get the application CTA. The organizer view itself opens
  // only for an organizer or an admin (App.openCreatorStudio; isOrganizer
  // is already true for admins), so a sub-admin without the capability
  // gets an inert row rather than an "Active" one that does nothing.
  if (isStaff && !isOrganizer) {
    return { ...base, subtitle: 'Not needed for staff accounts', pill: { label: 'Staff', tone: 'off' }, chip: { label: 'Organizer', tone: 'off' }, action: 'none' };
  }
  const active = isOrganizer || request === 'approved';
  if (active) {
    if (isVerified || isStaff) {
      return { ...base, subtitle: isStaff ? 'Organizer tools' : 'Verified Organizer', pill: { label: isStaff ? 'Active' : 'Verified', tone: 'on' }, chip: { label: 'Organizer', tone: 'on' }, action: 'organizer-studio' };
    }
    // Still Creator Studio: an existing organizer always opens Studio from
    // here. CAC verification is offered separately (VENTS Work shortcut).
    return { ...base, subtitle: 'Creator Studio · get verified with CAC', pill: { label: 'Active', tone: 'on' }, chip: { label: 'Organizer', tone: 'on' }, action: 'organizer-studio' };
  }
  // D1a (owner, 2026-11-26): choosing Organizer is enough -- no review. A
  // legacy pending or rejected organizer_requests row from before D1a no
  // longer means "in review": everyone who isn't an organizer gets the same
  // one-step "Become an Organizer".
  return { ...base, subtitle: 'Become an Organizer', pill: { label: 'Start', tone: 'off' }, chip: { label: 'Organizer · start', tone: 'off' }, action: 'organizer-apply' };
}

export interface ProviderInputs {
  isProvider: boolean;            // currentUser.is_service_provider
  isStaff: boolean;
  request: RequestStatus;         // latest service_provider_requests row
  profileStatus: string | null;   // service_providers.status, null when no listing
}

export function providerRole({ isProvider, isStaff, request, profileStatus }: ProviderInputs): RoleRow {
  const base = { key: 'provider' as const, title: 'Service Provider' };
  if (profileStatus === 'suspended') {
    return { ...base, subtitle: 'Contact support', pill: { label: 'Paused', tone: 'wait' }, chip: { label: 'Provider · paused', tone: 'wait' }, action: 'support' };
  }
  const canSetUp = isProvider || isStaff || request === 'approved';
  if (canSetUp) {
    return profileStatus
      ? { ...base, subtitle: 'Manage your services', pill: { label: 'Active', tone: 'on' }, chip: { label: 'Provider', tone: 'on' }, action: 'provider-setup' }
      : { ...base, subtitle: 'Set up your service profile', pill: { label: 'Active', tone: 'on' }, chip: { label: 'Provider · set up', tone: 'on' }, action: 'provider-setup' };
  }
  if (request === 'pending') {
    return { ...base, subtitle: 'Application submitted', pill: { label: 'In review', tone: 'wait' }, chip: { label: 'Provider · in review', tone: 'wait' }, action: 'provider-verify' };
  }
  if (request === 'rejected') {
    return { ...base, subtitle: 'Apply again', pill: { label: 'Retry', tone: 'off' }, chip: { label: 'Provider · apply again', tone: 'off' }, action: 'provider-verify' };
  }
  return { ...base, subtitle: 'Become a Service Provider', pill: { label: 'Start', tone: 'off' }, chip: { label: 'Provider · start', tone: 'off' }, action: 'provider-verify' };
}

export function representativeRole(status: 'none' | 'active' | 'suspended'): RoleRow {
  const base = { key: 'representative' as const, title: 'Representative' };
  if (status === 'active') {
    return { ...base, subtitle: 'Your team and rewards', pill: { label: 'Active', tone: 'on' }, chip: { label: 'Representative', tone: 'on' }, action: 'representative' };
  }
  if (status === 'suspended') {
    return { ...base, subtitle: 'Contact support', pill: { label: 'Paused', tone: 'wait' }, chip: { label: 'Representative · paused', tone: 'wait' }, action: 'support' };
  }
  return { ...base, subtitle: 'Bring organizers and providers to VENTS', pill: { label: 'Join', tone: 'off' }, chip: { label: 'Representative · join', tone: 'off' }, action: 'representative' };
}

/** A role whose status could not be read (WORK-01). Shown instead of a
 * guessed "Start" / "Join", which offered a representative the join screen
 * and a provider in review a second application. Tapping reads it again. */
export function unknownRole(key: RoleRow['key'], title: string): RoleRow {
  return {
    key, title,
    subtitle: "Couldn't check this role. Tap to try again.",
    pill: { label: 'Check again', tone: 'wait' },
    chip: { label: `${title} · unknown`, tone: 'wait' },
    action: 'recheck',
  };
}

export function toRequestStatus(s: string | null | undefined): RequestStatus {
  return s === 'pending' || s === 'approved' || s === 'rejected' ? s : 'none';
}

// ---------------------------------------------------------------------------
// Representative reward claims: the seven earning states, in plain words.
// ---------------------------------------------------------------------------
export type ClaimStatus =
  | 'pending_organizer' | 'pending_review' | 'approved' | 'funded' | 'credited' | 'rejected' | 'reversed';

export interface ClaimStateView { label: string; tone: PillTone; detail: string }

export function claimStateView(status: ClaimStatus, opts: { payoutsEnabled: boolean; fundingAvailable: boolean }): ClaimStateView {
  switch (status) {
    case 'pending_organizer':
      return { label: 'Pending', tone: 'wait', detail: 'Waiting for the organizer to confirm' };
    case 'pending_review':
      return { label: 'Awaiting approval', tone: 'wait', detail: 'Organizer confirmed · two VENTS admins are reviewing' };
    case 'approved':
      return opts.fundingAvailable
        ? { label: 'Approved', tone: 'on', detail: 'Ready to claim' }
        : { label: 'Approved', tone: 'on', detail: 'Waiting for VENTS profit to fund it' };
    case 'funded':
      return opts.payoutsEnabled
        ? { label: 'Available', tone: 'on', detail: 'Funded · claim to add it to your earnings wallet' }
        : { label: 'Available', tone: 'on', detail: 'Funded · once payouts start, come back and tap Add to earnings wallet' };
    case 'credited':
      // A credit is a past event: the money may since have been withdrawn,
      // so the earnings wallet, not this row, shows what is available now.
      return { label: 'Paid', tone: 'on', detail: 'Added to your earnings wallet' };
    case 'rejected':
      return { label: 'Rejected', tone: 'off', detail: 'Not approved' };
    case 'reversed':
      return { label: 'Reversed', tone: 'off', detail: 'Reversed by VENTS' };
  }
}

// The reward lifecycle as the representative sees it, in order. Each stage
// is exactly one server status (get_my_representative_performance counts
// them the same way); 'rejected' is shown apart from the lifecycle.
export const REWARD_STAGES: { status: ClaimStatus; label: string; hint: string }[] = [
  { status: 'pending_organizer', label: 'Pending', hint: 'Organizer to confirm' },
  { status: 'pending_review', label: 'Awaiting approval', hint: 'Two VENTS admins review' },
  { status: 'approved', label: 'Approved', hint: 'Waiting to be funded from VENTS profit' },
  { status: 'funded', label: 'Available', hint: 'Funded · add it to your earnings wallet' },
  { status: 'credited', label: 'Paid', hint: 'Added to your earnings wallet' },
  { status: 'reversed', label: 'Reversed', hint: 'Taken back by VENTS' },
];

// How the fixed representative reward is earned, in order -- shown to BOTH
// the representative and the organizer so neither can misunderstand it. A
// link click, a registration, a verification or an event alone earns nothing.
// Rules enforced server-side in 0201/0209 (earn_event_eligibility,
// submit/respond/approve/claim functions).
export const REFERRAL_REWARD_STEPS: { key: string; title: string; detail: string }[] = [
  { key: 'connected', title: 'Connected', detail: 'The organizer registers through the representative\'s link, or accepts their invitation. This connection is permanent and earns nothing by itself.' },
  { key: 'verified', title: 'Organizer verified', detail: 'The organizer completes VENTS organizer verification.' },
  { key: 'event', title: 'Paid event published', detail: 'The organizer creates and publishes a paid event after the connection. Free events never qualify.' },
  { key: 'happened', title: 'Event took place', detail: 'The event is not cancelled, its date has passed and its ticket sales have settled.' },
  { key: 'confirmed', title: 'Confirmed and approved', detail: 'The organizer confirms the referral, then two VENTS admins confirm the event took place and approve the reward.' },
  { key: 'paid', title: 'Reward paid', detail: 'VENTS pays the representative a fixed reward into their earnings wallet. Withdrawals need approval by two VENTS admins.' },
];

/** Plain statement for organizers: being referred never costs them anything. */
export const ORGANIZER_REFERRAL_COST_NOTE =
  'Being referred costs you nothing. VENTS pays the representative\'s fixed reward; nothing is deducted from your ticket sales or earnings for it.';

// A backend function this build calls but the database does not have yet
// (a migration not applied), or one the read-only Preview refuses. Screens
// show an honest "not available yet" state for these, never a fake value.
export function isBackendUnavailable(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const code = error.code ?? '';
  const msg = error.message ?? '';
  return code === 'PGRST202' || code === '42883' || code === 'PREVIEW_READ_ONLY'
    || /could not find the function|does not exist|schema cache/i.test(msg);
}

const ELIGIBILITY_REASON_TEXT: Record<string, string> = {
  event_not_over: 'Event has not ended yet',
  settlement_hold: 'Ticket sales are still settling',
  pending_payments: 'Some ticket payments are still pending',
  pending_purchases: 'Some purchases are still in progress',
  pending_refunds: 'A refund is still being processed',
  event_not_live: 'Event is not published',
  event_deleted: 'Event was deleted',
  event_hidden_by_admin: 'Event was taken down',
  event_not_found: 'Event not found',
  free_event: 'Free events do not qualify for rewards',
};

export function eligibilityReasonText(reason: string): string {
  return ELIGIBILITY_REASON_TEXT[reason] ?? reason.replace(/_/g, ' ');
}

export function formatNaira(kobo: number | null | undefined): string {
  const n = Math.round((kobo ?? 0) / 100);
  return `₦${n.toLocaleString('en-NG')}`;
}

export interface WorkRolesInput {
  isOrganizer: boolean;
  isProvider: boolean;
  isStaff: boolean;
  isVerified: boolean;
  organizerRequest: RequestStatus;
  providerRequest: RequestStatus;
  providerProfileStatus: string | null;
  representative: 'none' | 'active' | 'suspended';
  failed: { organizerRequest: boolean; providerRequest: boolean; providerProfile: boolean; representative: boolean };
}

/** The three role rows, shared by the VENTS Work hub and the Profile card.
 * A row is unknown only when a read its state actually depends on failed:
 * an organizer or staff account is decided by the account itself; a
 * provider account needs its listing; anyone else needs their application. */
export function workRoleRows(i: WorkRolesInput): { organizer: RoleRow; provider: RoleRow; representative: RoleRow } {
  const organizer = !i.isOrganizer && !i.isStaff && i.failed.organizerRequest
    ? unknownRole('organizer', 'Organizer')
    : organizerRole({ isOrganizer: i.isOrganizer, isStaff: i.isStaff, isVerified: i.isVerified, request: i.organizerRequest });
  const providerNeeds = i.failed.providerProfile || (!i.isProvider && !i.isStaff && i.failed.providerRequest);
  const provider = providerNeeds
    ? unknownRole('provider', 'Service Provider')
    : providerRole({ isProvider: i.isProvider, isStaff: i.isStaff, request: i.providerRequest, profileStatus: i.providerProfileStatus });
  const representative = i.failed.representative ? unknownRole('representative', 'Representative') : representativeRole(i.representative);
  return { organizer, provider, representative };
}
