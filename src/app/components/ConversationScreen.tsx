import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { ventsColors } from '../../lib/ventsDesignTokens';
import BadgeChip from './BadgeChip';
import { ArrowLeft, Send, Image, Trash2, Check, CheckCheck, X, Search, Reply } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { uploadAllowanceError } from '../../lib/uploadAllowance';
import { PRIVATE_CHANNEL_OPTIONS, dmTopic } from '../../lib/realtimeTopics';
import { onUserRealtime } from '../../lib/userRealtime';
import { compressImage } from '../../lib/compressImage';
import { withTimeoutFallback } from '../../lib/withTimeoutFallback';
import { haptics } from '../../lib/haptics';
import { pickImage } from '../../lib/pickImage';
import { isOnline as isDeviceOnline } from '../../lib/isOnline';
import {
  type OutboxItem, loadOutbox, saveOutbox, removeFromOutbox, newClientMessageId,
  sendDirectMessageOnce, isTransientSendError, isBlockedSendError,
} from '../../lib/dmOutbox';
import { Sentry } from '../../lib/sentry';

interface ConversationScreenProps {
  currentUser: { id: string };
  otherUser: { id: string; name: string; avatarUrl?: string; vc_badge?: string };
  eventId?: string;
  eventTitle?: string;
  onBack: () => void;
  onNavigateToProfile?: (userId: string) => void;
}

interface DM {
  id: string;
  sender_id: string;
  recipient_id: string;
  body: string;
  image_url?: string | null;
  media_type?: string | null;
  reply_to_id?: string | null;
  deleted_by_sender?: boolean;
  created_at: string;
  read_at?: string | null;
  /** Client-only: set on optimistic messages not yet confirmed by the server. */
  _pending?: 'sending' | 'queued' | 'failed';
}

type RequestStatus = 'loading' | 'accepted' | 'pending_incoming' | 'pending_outgoing' | 'declined';

const REACTION_EMOJI = ['❤️', '😂', '😮', '😢', '👍', '🙏'];

// The direct_messages storage bucket is private (0195_direct_messages_storage_private_access.sql)
// -- stored image_url values are getPublicUrl()-shaped strings used only
// as a stable key reference (and as the join target for the storage
// policy's participant check), not a directly-fetchable URL. Rendering an
// existing image requires re-deriving the object key and requesting a
// fresh short-lived signed URL.
const DM_IMAGE_SIGNED_URL_TTL_SECONDS = 3600; // 1 hour -- long enough to cover a normal viewing/scroll session without re-signing on every render

function getDmImageKey(storedUrl: string): string {
  return storedUrl.slice(storedUrl.lastIndexOf('/') + 1);
}

// Merges freshly-resolved signed URLs into the existing map. Returns the
// SAME `prev` reference (not a new object) when nothing actually resolved,
// so React's reference-equality bailout stops the resolution effect below
// from re-firing -- without this, a message whose signing permanently
// fails (deleted object, network error) would retry createSignedUrl
// forever on every render, since its id never leaves the effect's
// "still unresolved" set.
export function mergeSignedImageUrls(
  prev: Record<string, string>,
  entries: readonly (readonly [string, string | null])[]
): Record<string, string> {
  let changed = false;
  const next = { ...prev };
  entries.forEach(([id, url]) => {
    if (url && next[id] !== url) { next[id] = url; changed = true; }
  });
  return changed ? next : prev;
}

export function ConversationScreen({ currentUser, otherUser, eventId, eventTitle, onBack, onNavigateToProfile }: ConversationScreenProps) {
  const [messages, setMessages] = useState<DM[]>([]);
  // Unsent messages (see lib/dmOutbox.ts): persisted per conversation so a
  // queued message survives leaving the chat or the app closing, and each
  // keeps one client_message_id so a retry can never create a duplicate.
  const [pendingMessages, setPendingMessages] = useState<OutboxItem[]>(() => loadOutbox(currentUser.id, otherUser.id));
  const pendingRef = useRef<OutboxItem[]>(pendingMessages);
  pendingRef.current = pendingMessages;
  const inFlightRef = useRef<Set<string>>(new Set());
  useEffect(() => { saveOutbox(currentUser.id, otherUser.id, pendingMessages); }, [currentUser.id, otherUser.id, pendingMessages]);
  const [reactions, setReactions] = useState<Record<string, { emoji: string; user_id: string }[]>>({});
  const [body, setBody] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [requestStatus, setRequestStatus] = useState<RequestStatus>('loading');
  const [respondingRequest, setRespondingRequest] = useState(false);
  const [actionMsg, setActionMsg] = useState<DM | null>(null); // long-press context menu target
  const [replyTo, setReplyTo] = useState<DM | null>(null);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [uploadingImg, setUploadingImg] = useState(false);
  const [swipeStartX, setSwipeStartX] = useState<number | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [imageSharingEnabled, setImageSharingEnabled] = useState(true);
  const [otherTyping, setOtherTyping] = useState(false);
  const [otherLastActiveAt, setOtherLastActiveAt] = useState<string | null>(null);
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<DM[]>([]);
  const [searching, setSearching] = useState(false);
  const [signedImageUrls, setSignedImageUrls] = useState<Record<string, string>>({});

  const bottomRef = useRef<HTMLDivElement>(null);
  const imgInputRef = useRef<HTMLInputElement>(null);
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTypingSentRef = useRef(0);
  // Dedicated send-only channel targeting the OTHER user's own topic
  // (user:<otherUser.id>) — kept separate from the receive channel below
  // (which subscribes to MY OWN topic, user:<currentUser.id>) since
  // Supabase requires a subscribed channel instance to call .send() on,
  // and "send typing to them" / "receive on my own topic" are two
  // different topics, not the same channel used both ways.
  const typingSendChannelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const messageRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const isMountedRef = useRef(true);
  useEffect(() => () => { isMountedRef.current = false; }, []);

  function flash(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(null), 3000);
  }

  // Immediately mark all unread incoming messages as read on mount — fire and forget.
  useEffect(() => {
    if (!currentUser?.id || !otherUser?.id) return;
    supabase
      .from('direct_messages')
      .update({ read_at: new Date().toISOString() })
      .eq('recipient_id', currentUser.id)
      .eq('sender_id', otherUser.id)
      .is('read_at', null)
      .then(() => {}, () => {});
  }, [currentUser?.id, otherUser?.id]);

  useEffect(() => {
    supabase
      .from('app_config')
      .select('image_sharing_enabled')
      .maybeSingle()
      .then(
        ({ data }: any) => { if (typeof data?.image_sharing_enabled === 'boolean') setImageSharingEnabled(data.image_sharing_enabled); },
        () => {}
      );
  }, []);

  // Request status — who started this conversation and whether it's been
  // accepted yet. Loaded independently of message history so a pending
  // request still opens (you can read/reconsider) without any messages
  // having loaded first.
  const loadRequestStatus = useCallback(async () => {
    if (!currentUser?.id || !otherUser?.id) return;
    const { data } = await supabase
      .from('conversation_requests')
      .select('requester_id, recipient_id, status')
      .or(`and(requester_id.eq.${currentUser.id},recipient_id.eq.${otherUser.id}),and(requester_id.eq.${otherUser.id},recipient_id.eq.${currentUser.id})`)
      .maybeSingle();
    const row = data as any;
    if (!row) { setRequestStatus('accepted'); return; } // no row yet = brand new thread, first send creates it
    if (row.status === 'accepted') setRequestStatus('accepted');
    else if (row.status === 'declined') setRequestStatus('declined');
    else setRequestStatus(row.requester_id === currentUser.id ? 'pending_outgoing' : 'pending_incoming');
  }, [currentUser?.id, otherUser?.id]);

  useEffect(() => { loadRequestStatus(); }, [loadRequestStatus]);

  useEffect(() => {
    if (!otherUser?.id) return;
    supabase
      .from('public_profiles')
      .select('last_active_at')
      .eq('id', otherUser.id)
      .maybeSingle()
      .then(({ data }: any) => setOtherLastActiveAt(data?.last_active_at || null), () => {});
  }, [otherUser?.id]);

  const isOnline = useMemo(() => {
    if (!otherLastActiveAt) return false;
    return Date.now() - new Date(otherLastActiveAt).getTime() < 60_000;
  }, [otherLastActiveAt]);

  async function loadReactions(messageIds: string[]) {
    if (messageIds.length === 0) return;
    const { data } = await supabase
      .from('message_reactions')
      .select('message_id, emoji, user_id')
      .in('message_id', messageIds);
    const grouped: Record<string, { emoji: string; user_id: string }[]> = {};
    (data || []).forEach((r: any) => {
      (grouped[r.message_id] ||= []).push({ emoji: r.emoji, user_id: r.user_id });
    });
    setReactions(grouped);
  }

  async function load() {
    setLoadError(false);
    try {
      const { data: clearRow } = await supabase
        .from('conversation_clears')
        .select('cleared_at')
        .eq('user_id', currentUser.id)
        .eq('other_user_id', otherUser.id)
        .maybeSingle();

      let query = supabase
        .from('direct_messages')
        .select('id, sender_id, recipient_id, body, image_url, media_type, reply_to_id, deleted_by_sender, created_at, read_at')
        .or(
          `and(sender_id.eq.${currentUser.id},recipient_id.eq.${otherUser.id}),and(sender_id.eq.${otherUser.id},recipient_id.eq.${currentUser.id})`
        );
      if ((clearRow as any)?.cleared_at) query = query.gt('created_at', (clearRow as any).cleared_at);

      const { data, error } = await query.order('created_at', { ascending: true }).limit(100);
      // supabase-js returns { data: null, error } rather than throwing on a
      // query-level failure. This used to go unchecked, so a failed load
      // rendered identically to a genuinely empty "No messages yet" thread
      // -- indistinguishable from the user's message history having
      // silently vanished. Now surfaced as a distinct error+retry state,
      // matching InboxScreen.tsx's existing correct pattern.
      if (error) throw error;
      const rows = (data as DM[]) || [];
      setMessages(rows);
      loadReactions(rows.map((m) => m.id));

      const unread = rows.filter((m) => m.recipient_id === currentUser.id && !m.read_at);
      if (unread.length > 0) {
        await supabase
          .from('direct_messages')
          .update({ read_at: new Date().toISOString() })
          .in('id', unread.map((m) => m.id));
      }
    } catch (e) {
      console.error('ConversationScreen load error', e);
      Sentry.captureException(e);
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!currentUser?.id || !otherUser?.id) return;
    load();

    // My own private topic -- the server-side notify_new_direct_message()
    // trigger signals new_message here (no body; the thread reloads through
    // direct_messages' own RLS). Only I can join it (migration 0199). The
    // channel is shared with App's badge listener (userRealtime): closing
    // this conversation only drops this handler, never the channel.
    const offNewMessage = onUserRealtime(currentUser.id, 'new_message', (msg) => {
      const payload = msg.payload as any;
      if (payload?.sender_id === otherUser.id || payload?.recipient_id === otherUser.id) {
        load();
        loadRequestStatus();
      }
    });

    // Typing indicators: this conversation's private topic, which only the
    // two of us can join (never the other user's personal topic).
    const typingChannel = supabase.channel(dmTopic(currentUser.id, otherUser.id), PRIVATE_CHANNEL_OPTIONS);
    typingChannel.on('broadcast', { event: 'typing' }, (msg) => {
      const payload = msg.payload as any;
      if (payload?.from !== otherUser.id) return;
      setOtherTyping(true);
      if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
      typingTimeoutRef.current = setTimeout(() => setOtherTyping(false), 3000);
    });
    typingChannel.subscribe();
    typingSendChannelRef.current = typingChannel;

    const interval = setInterval(load, 8000);
    return () => {
      clearInterval(interval);
      if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
      offNewMessage();
      // The dm:<a>:<b> typing channel belongs to this screen alone.
      supabase.removeChannel(typingChannel);
      typingSendChannelRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser?.id, otherUser?.id]);

  // Resolve a fresh short-lived signed URL for every image message whose
  // key we haven't already signed -- the stored image_url itself is not
  // fetchable now that the bucket is private (see getDmImageKey above).
  useEffect(() => {
    const toResolve = messages.filter(m => m.image_url && !m.deleted_by_sender && !signedImageUrls[m.id]);
    if (toResolve.length === 0) return;
    let cancelled = false;
    (async () => {
      const entries = await Promise.all(toResolve.map(async (m) => {
        const key = getDmImageKey(m.image_url!);
        const { data, error } = await supabase.storage.from('direct_messages').createSignedUrl(key, DM_IMAGE_SIGNED_URL_TTL_SECONDS);
        return [m.id, error ? null : data?.signedUrl || null] as const;
      }));
      if (cancelled) return;
      setSignedImageUrls(prev => mergeSignedImageUrls(prev, entries));
    })();
    return () => { cancelled = true; };
  }, [messages, signedImageUrls]);

  const sendTyping = useCallback(() => {
    const now = Date.now();
    if (now - lastTypingSentRef.current < 2000) return; // throttle
    lastTypingSentRef.current = now;
    typingSendChannelRef.current?.send({ type: 'broadcast', event: 'typing', payload: { from: currentUser.id } }).catch(() => {});
  }, [currentUser.id, otherUser.id]);

  const sendImageMessage = useCallback(async (file: File) => {
    if (!imageSharingEnabled) { flash('Image sharing is temporarily unavailable.'); return; }
    // Cost-hardening pass, round 2: this path uploads directly to
    // Storage and never went through src/lib/mediaPipeline.ts's
    // uploadImage() -- so it had none of that file's protections at all:
    // no file-size cap (compressImage's own 3s-timeout fallback can still
    // upload the ORIGINAL, uncompressed file, same residual risk already
    // accepted for every other upload path), no check_media_upload_rate_limit
    // call, no long-lived Cache-Control. Matches the 15MB convention used
    // at every other upload call site (SettingsScreen, CreateEventScreen,
    // ServiceProviderSetupScreen, etc).
    if (file.size > 15 * 1024 * 1024) { flash('Image is too large (max 15MB).'); return; }
    try {
      const { error: limitError } = await supabase.rpc('check_media_upload_rate_limit');
      if (limitError) {
        flash(uploadAllowanceError(limitError).message);
        return;
      }
    } catch (thrown) {
      // Financial-hardening: fails CLOSED now -- same policy as
      // mediaPipeline.ts's enforceUploadRateLimit. An unexpected error
      // (thrown, not just an RPC error field) must still block the send.
      flash(uploadAllowanceError(thrown).message);
      return;
    }
    setUploadingImg(true);
    try {
      const { blob: compressedBlob, mimeType, extension } = await compressImage(file);
      const key = `dm-${Date.now()}-${crypto.randomUUID()}.${extension}`;
      const uploadRes = await withTimeoutFallback(
        supabase.storage.from('direct_messages').upload(key, compressedBlob, { contentType: mimeType, upsert: false, cacheControl: '31536000' }),
        { timeoutMs: 8000, timeoutMessage: 'Image upload is taking too long.' }
      );
      if (uploadRes.error) throw new Error('Upload failed');
      const { data: urlData } = supabase.storage.from('direct_messages').getPublicUrl(key);
      const url = urlData?.publicUrl;
      if (!url) throw new Error('No URL');
      const { error } = await sendDirectMessageOnce({
        recipientId: otherUser.id, body: '', eventId: eventId || null,
        imageUrl: url, mediaType: 'image', replyToId: null, clientMessageId: newClientMessageId(),
      });
      if (error) throw error;
      await load();
      loadRequestStatus();
    } catch (e: any) {
      console.error('Image send failed', e);
      Sentry.captureException(e);
      flash(e?.message || 'Failed to send image');
    } finally { setUploadingImg(false); }
  }, [currentUser.id, otherUser.id, eventId, imageSharingEnabled]);

  const deleteMessage = useCallback(async (id: string) => {
    await supabase.from('direct_messages').update({ deleted_by_sender: true }).eq('id', id).eq('sender_id', currentUser.id);
    setMessages(prev => prev.map(m => m.id === id ? { ...m, deleted_by_sender: true, body: '' } : m));
    setActionMsg(null);
  }, [currentUser.id]);

  const toggleReaction = useCallback(async (messageId: string, emoji: string) => {
    haptics.light();
    setActionMsg(null);
    // Optimistic toggle.
    setReactions(prev => {
      const list = prev[messageId] || [];
      const mine = list.some(r => r.user_id === currentUser.id && r.emoji === emoji);
      const next = mine
        ? list.filter(r => !(r.user_id === currentUser.id && r.emoji === emoji))
        : [...list, { emoji, user_id: currentUser.id }];
      return { ...prev, [messageId]: next };
    });
    const { error } = await supabase.rpc('toggle_message_reaction', { p_message_id: messageId, p_emoji: emoji });
    if (error) { loadReactions(messages.map(m => m.id)); flash('Could not update reaction'); }
  }, [currentUser.id, messages]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const setPendingState = (localId: string, patch: Partial<OutboxItem>) => {
    if (isMountedRef.current) setPendingMessages(prev => prev.map(m => m.id === localId ? { ...m, ...patch } : m));
  };

  async function attemptSend(localId: string, attempt: number) {
    const item = pendingRef.current.find(m => m.id === localId);
    // Gone (already sent), failed (waits for a tap), or already being sent by
    // another trigger (retry timer vs. the 'online' event): never send twice.
    if (!item || item._pending === 'failed' || inFlightRef.current.has(localId)) return;
    if (!(await isDeviceOnline())) { setPendingState(localId, { _pending: 'queued' }); return; }
    if (inFlightRef.current.has(localId)) return;
    inFlightRef.current.add(localId);
    setPendingState(localId, { _pending: 'sending', error: undefined });
    try {
      const { error } = await sendDirectMessageOnce({
        recipientId: item.recipient_id, body: item.body, eventId: item.event_id,
        replyToId: item.reply_to_id, clientMessageId: item.id,
      });
      if (error) throw error;
      // Sent: drop it from storage directly too, so a send that completes
      // after this screen closed is not re-sent from the outbox next time.
      removeFromOutbox(currentUser.id, otherUser.id, localId);
      if (!isMountedRef.current) return;
      setPendingMessages(prev => prev.filter(m => m.id !== localId));
      await load();
      loadRequestStatus();
    } catch (e: any) {
      if (isBlockedSendError(e)) {
        removeFromOutbox(currentUser.id, otherUser.id, localId);
        if (isMountedRef.current) {
          setPendingMessages(prev => prev.filter(m => m.id !== localId));
          flash(e?.message || 'This message could not be delivered.');
        }
        return;
      }
      if (!isTransientSendError(e)) {
        // Retrying cannot help (rate limit, validation, auth): stop and let
        // the user decide, instead of retrying forever.
        setPendingState(localId, { _pending: 'failed', error: String(e?.message || 'Not sent') });
        return;
      }
      const delay = Math.min(30000, 1000 * 2 ** attempt);
      setPendingState(localId, { _pending: 'queued' });
      setTimeout(() => { if (isMountedRef.current) attemptSend(localId, attempt + 1); }, delay);
    } finally {
      inFlightRef.current.delete(localId);
    }
  }

  // Resume whatever was left in this conversation's outbox.
  useEffect(() => {
    pendingRef.current.filter(m => m._pending !== 'failed').forEach(m => attemptSend(m.id, 0));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    function flushQueueOnReconnect() {
      pendingRef.current.filter(m => m._pending === 'queued').forEach(m => attemptSend(m.id, 0));
    }
    window.addEventListener('online', flushQueueOnReconnect);
    return () => window.removeEventListener('online', flushQueueOnReconnect);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function retryFailed(localId: string) {
    const item = pendingRef.current.find(m => m.id === localId);
    if (!item) return;
    const next = pendingRef.current.map(m => m.id === localId ? { ...m, _pending: 'queued' as const, error: undefined } : m);
    pendingRef.current = next;
    setPendingMessages(next);
    attemptSend(localId, 0);
  }

  function discardFailed(localId: string) {
    removeFromOutbox(currentUser.id, otherUser.id, localId);
    setPendingMessages(prev => prev.filter(m => m.id !== localId));
  }

  async function sendMessage() {
    const text = body.trim();
    if (!text) return;
    if (requestStatus === 'declined') { flash("This user isn't accepting messages from you right now."); return; }
    haptics.light();
    setBody('');
    const replyToId = replyTo?.id || null;
    setReplyTo(null);
    const item: OutboxItem = {
      id: newClientMessageId(), sender_id: currentUser.id, recipient_id: otherUser.id,
      body: text, reply_to_id: replyToId, event_id: eventId || null,
      created_at: new Date().toISOString(), _pending: 'sending',
    };
    const next = [...pendingRef.current, item];
    pendingRef.current = next;
    setPendingMessages(next);
    attemptSend(item.id, 0);
  }

  async function respondToRequest(action: 'accept' | 'decline') {
    setRespondingRequest(true);
    try {
      const { error } = await supabase.rpc('respond_to_message_request', { p_requester_id: otherUser.id, p_action: action });
      if (error) throw error;
      if (action === 'accept') { setRequestStatus('accepted'); flash('Messaging enabled — say hello!'); }
      else { setRequestStatus('declined'); flash(`Declined ${otherUser.name}'s request.`); }
    } catch (e: any) {
      flash(e?.message || 'Could not update this request.');
    } finally {
      setRespondingRequest(false);
    }
  }

  async function runSearch(q: string) {
    setSearchQuery(q);
    if (!q.trim()) { setSearchResults([]); return; }
    setSearching(true);
    try {
      const { data } = await supabase.rpc('search_direct_messages', { p_query: q.trim(), p_other_user_id: otherUser.id });
      setSearchResults((data as DM[]) || []);
    } finally {
      setSearching(false);
    }
  }

  function jumpToMessage(id: string) {
    setShowSearch(false);
    setSearchQuery('');
    setSearchResults([]);
    setTimeout(() => {
      const el = messageRefs.current[id];
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.style.transition = 'background 0.3s';
        el.style.background = 'rgba(167,139,250,0.18)';
        setTimeout(() => { el.style.background = ''; }, 900);
      }
    }, 100);
  }

  function formatTime(iso: string) {
    return new Date(iso).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit', hour12: true });
  }

  const byId = useMemo(() => {
    const map: Record<string, DM> = {};
    messages.forEach(m => { map[m.id] = m; });
    return map;
  }, [messages]);

  return (
    <div
      style={{ background: ventsColors.bg, width: '100%', height: '100%', display: 'flex', flexDirection: 'column' }}
      onTouchStart={e => setSwipeStartX(e.touches[0].clientX)}
      onTouchEnd={e => {
        if (swipeStartX !== null && e.changedTouches[0].clientX - swipeStartX > 60) onBack();
        setSwipeStartX(null);
      }}
    >
      <style>{`
        @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
        @keyframes bubbleIn { from { opacity: 0; transform: translateY(8px) scale(0.97); } to { opacity: 1; transform: translateY(0) scale(1); } }
        @keyframes typingDot { 0%, 60%, 100% { transform: translateY(0); opacity: 0.5; } 30% { transform: translateY(-3px); opacity: 1; } }
        @keyframes sheetSlideUp { from { transform: translateY(100%); } to { transform: translateY(0); } }
      `}</style>

      {toast && (
        <div style={{ position: 'fixed', bottom: '90px', left: '50%', transform: 'translateX(-50%)', background: ventsColors.surface, border: '1px solid rgba(167,139,250,0.3)', borderRadius: '12px', padding: '10px 16px', zIndex: 9999, maxWidth: '320px', textAlign: 'center', animation: 'bubbleIn 0.2s ease' }}>
          <p style={{ color: ventsColors.ink1, fontSize: '13px', margin: 0 }}>{toast}</p>
        </div>
      )}

      {lightboxUrl && (
        <div onClick={() => setLightboxUrl(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.97)', zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          {/* lightboxUrl holds a resolved signed URL (set from signedImageUrls[m.id]), never the raw stored image_url. */}
          <img src={lightboxUrl} alt="" style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} />
        </div>
      )}

      {/* Long-press context menu: react / reply / delete */}
      {actionMsg && (
        <div onClick={() => setActionMsg(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 999, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div onClick={e => e.stopPropagation()} style={{ background: ventsColors.surface, borderRadius: '20px', padding: '14px', minWidth: '220px', border: '1px solid rgba(255,255,255,0.08)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '10px', padding: '0 4px' }}>
              {REACTION_EMOJI.map(e => (
                <button key={e} onClick={() => toggleReaction(actionMsg.id, e)} style={{ background: 'none', border: 'none', fontSize: '22px', cursor: 'pointer', padding: '4px' }}>{e}</button>
              ))}
            </div>
            <button
              onClick={() => { setReplyTo(actionMsg); setActionMsg(null); }}
              style={{ display: 'flex', alignItems: 'center', gap: '10px', width: '100%', padding: '12px 16px', background: 'none', border: 'none', color: ventsColors.ink1, fontSize: '14px', cursor: 'pointer', borderRadius: '12px' }}
            >
              <Reply size={16} color={ventsColors.accentSoft} /> Reply
            </button>
            {actionMsg.sender_id === currentUser.id && !actionMsg.deleted_by_sender && (
              <button
                onClick={() => deleteMessage(actionMsg.id)}
                style={{ display: 'flex', alignItems: 'center', gap: '10px', width: '100%', padding: '12px 16px', background: 'none', border: 'none', color: ventsColors.error, fontSize: '14px', cursor: 'pointer', borderRadius: '12px' }}
              >
                <Trash2 size={16} /> Delete message
              </button>
            )}
          </div>
        </div>
      )}

      {/* Search overlay */}
      {showSearch && (
        <div style={{ position: 'fixed', inset: 0, background: ventsColors.bg, zIndex: 9500, display: 'flex', flexDirection: 'column', padding: 'calc(16px + env(safe-area-inset-top)) 16px 16px', animation: 'sheetSlideUp 0.25s cubic-bezier(0.16, 1, 0.3, 1)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '16px' }}>
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', gap: '10px', background: ventsColors.surface, border: '1px solid rgba(255,255,255,0.08)', borderRadius: '14px', padding: '10px 14px' }}>
              <Search size={16} color={ventsColors.ink2} />
              <input
                autoFocus
                value={searchQuery}
                onChange={e => runSearch(e.target.value)}
                placeholder={`Search in chat with ${otherUser.name}`}
                style={{ flex: 1, background: 'none', border: 'none', outline: 'none', color: ventsColors.ink1, fontSize: '14px' }}
              />
            </div>
            <button onClick={() => { setShowSearch(false); setSearchQuery(''); setSearchResults([]); }} style={{ background: 'none', border: 'none', color: ventsColors.accentSoft, fontSize: '14px', cursor: 'pointer' }}>Cancel</button>
          </div>
          <div style={{ flex: 1, overflowY: 'auto', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain' }}>
            {searching ? (
              <p style={{ color: ventsColors.ink2, textAlign: 'center', marginTop: '24px', fontSize: '13px' }}>Searching…</p>
            ) : searchQuery && searchResults.length === 0 ? (
              <p style={{ color: ventsColors.ink2, textAlign: 'center', marginTop: '24px', fontSize: '13px' }}>No messages found.</p>
            ) : (
              searchResults.map(m => (
                <button
                  key={m.id}
                  onClick={() => jumpToMessage(m.id)}
                  style={{ display: 'block', width: '100%', textAlign: 'left', background: ventsColors.elevated, border: '1px solid rgba(255,255,255,0.06)', borderRadius: '12px', padding: '12px 14px', marginBottom: '8px', cursor: 'pointer' }}
                >
                  <p style={{ color: ventsColors.ink1, fontSize: '13px', margin: 0, lineHeight: 1.4 }}>{m.body}</p>
                  <p style={{ color: ventsColors.ink2, fontSize: '11px', margin: '4px 0 0' }}>{formatTime(m.created_at)}</p>
                </button>
              ))
            )}
          </div>
        </div>
      )}

      <input ref={imgInputRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={e => { const f = e.target.files?.[0]; if (f) sendImageMessage(f); e.target.value = ''; }} />

      {/* Header */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: '12px',
        padding: 'calc(14px + env(safe-area-inset-top)) 16px 12px',
        borderBottom: '1px solid rgba(255,255,255,0.05)',
        flexShrink: 0, background: 'rgba(9,5,20,0.85)', backdropFilter: 'blur(16px)',
      }}>
        <button onClick={onBack} style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, flexShrink: 0 }}>
          <ArrowLeft size={22} color={ventsColors.accentSoft} />
        </button>
        <div
          onClick={() => onNavigateToProfile?.(otherUser.id)}
          style={{ width: '36px', height: '36px', borderRadius: '50%', background: 'rgba(167,139,250,0.2)', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', flexShrink: 0, cursor: onNavigateToProfile ? 'pointer' : 'default', position: 'relative' }}
        >
          {otherUser.avatarUrl
            ? <img src={otherUser.avatarUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            : <span style={{ color: ventsColors.accentSoft, fontSize: '15px', fontWeight: 700 }}>{otherUser.name[0]?.toUpperCase()}</span>
          }
          {isOnline && (
            <div style={{ position: 'absolute', bottom: '-1px', right: '-1px', width: '11px', height: '11px', borderRadius: '50%', background: ventsColors.success, border: '2px solid #090514' }} />
          )}
        </div>
        <div onClick={() => onNavigateToProfile?.(otherUser.id)} style={{ cursor: onNavigateToProfile ? 'pointer' : 'default', flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <p style={{ color: ventsColors.ink1, fontSize: '15px', fontWeight: 700, margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{otherUser.name}</p>
            <BadgeChip tier={otherUser.vc_badge} />
          </div>
          <p style={{ color: otherTyping ? ventsColors.accentSoft : ventsColors.ink2, fontSize: '11px', margin: 0, fontWeight: otherTyping ? 600 : 400 }}>
            {otherTyping ? 'typing…' : eventTitle ? `Re: ${eventTitle}` : isOnline ? 'Online' : ''}
          </p>
        </div>
        <button onClick={() => setShowSearch(true)} style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '4px', flexShrink: 0 }}>
          <Search size={18} color={ventsColors.ink2} />
        </button>
      </div>

      {/* Pending request banner — only shown to the RECIPIENT of an
          unanswered request; the requester just sees their messages sitting
          there (iMessage/IG both let the sender keep composing while it's
          pending). */}
      {requestStatus === 'pending_incoming' && (
        <div style={{ padding: '12px 16px', background: 'rgba(167,139,250,0.08)', borderBottom: '1px solid rgba(167,139,250,0.15)', flexShrink: 0 }}>
          <p style={{ color: ventsColors.ink1, fontSize: '13px', margin: '0 0 10px', textAlign: 'center' }}>
            <b>{otherUser.name}</b> wants to message you.
          </p>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button onClick={() => respondToRequest('decline')} disabled={respondingRequest} style={{ flex: 1, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '12px', padding: '10px', color: ventsColors.ink2, fontSize: '13px', fontWeight: 600, cursor: 'pointer' }}>Decline</button>
            <button onClick={() => respondToRequest('accept')} disabled={respondingRequest} style={{ flex: 1, background: '#7B2FBE', border: 'none', borderRadius: '12px', padding: '10px', color: ventsColors.white, fontSize: '13px', fontWeight: 700, cursor: 'pointer' }}>Accept</button>
          </div>
        </div>
      )}
      {requestStatus === 'pending_outgoing' && (
        <div style={{ padding: '8px 16px', background: 'rgba(255,255,255,0.03)', borderBottom: '1px solid rgba(255,255,255,0.05)', flexShrink: 0 }}>
          <p style={{ color: ventsColors.ink2, fontSize: '12px', margin: 0, textAlign: 'center' }}>Message request sent — you'll be notified when {otherUser.name} accepts.</p>
        </div>
      )}
      {requestStatus === 'declined' && (
        <div style={{ padding: '8px 16px', background: 'rgba(239,68,68,0.08)', borderBottom: '1px solid rgba(239,68,68,0.15)', flexShrink: 0 }}>
          <p style={{ color: ventsColors.error, fontSize: '12px', margin: 0, textAlign: 'center' }}>This conversation isn't open — {otherUser.name} isn't accepting messages from you right now.</p>
        </div>
      )}

      {/* Messages */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '16px', display: 'flex', flexDirection: 'column', gap: '10px', scrollbarWidth: 'none', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain' }}>
        {loading ? (
          <p style={{ color: ventsColors.ink2, textAlign: 'center', padding: '20px' }}>Loading…</p>
        ) : loadError ? (
          <div style={{ textAlign: 'center', padding: '20px' }}>
            <p style={{ color: ventsColors.error, fontSize: '13px', margin: '0 0 10px' }}>Couldn't load your messages.</p>
            <button
              onClick={() => { setLoading(true); load(); }}
              style={{ background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.15)', borderRadius: '10px', padding: '8px 16px', color: ventsColors.white, fontSize: '13px', fontWeight: 600, cursor: 'pointer' }}
            >
              Retry
            </button>
          </div>
        ) : messages.length === 0 && pendingMessages.length === 0 ? (
          <p style={{ color: ventsColors.ink2, textAlign: 'center', padding: '20px', fontSize: '13px' }}>No messages yet. Say hello!</p>
        ) : [...messages, ...(pendingMessages as DM[])].map((m) => {
          const isMine = m.sender_id === currentUser.id;
          const isDeleted = m.deleted_by_sender;
          const msgReactions = reactions[m.id] || [];
          const reactionCounts = msgReactions.reduce<Record<string, number>>((acc, r) => { acc[r.emoji] = (acc[r.emoji] || 0) + 1; return acc; }, {});
          const quoted = m.reply_to_id ? byId[m.reply_to_id] : null;
          return (
            <div
              key={m.id}
              ref={el => { messageRefs.current[m.id] = el; }}
              style={{ display: 'flex', flexDirection: 'column', alignItems: isMine ? 'flex-end' : 'flex-start', animation: 'bubbleIn 0.22s cubic-bezier(0.16, 1, 0.3, 1)' }}
              onTouchStart={() => { longPressTimer.current = setTimeout(() => { if (!isDeleted) { haptics.light(); setActionMsg(m); } }, 500); }}
              onTouchEnd={() => { if (longPressTimer.current) clearTimeout(longPressTimer.current); }}
              onContextMenu={e => { e.preventDefault(); if (!isDeleted) setActionMsg(m); }}
            >
              <div style={{
                maxWidth: '75%',
                background: isDeleted ? 'rgba(255,255,255,0.04)' : isMine ? '#7B2FBE' : ventsColors.elevated,
                borderRadius: isMine ? '18px 18px 4px 18px' : '18px 18px 18px 4px',
                padding: (m.image_url && !isDeleted) ? '8px' : '10px 14px',
                border: isMine && !isDeleted ? 'none' : '1px solid rgba(255,255,255,0.06)',
              }}>
                {quoted && !isDeleted && (
                  <div style={{ borderLeft: `2px solid ${isMine ? 'rgba(255,255,255,0.5)' : ventsColors.accentSoft}`, paddingLeft: '8px', marginBottom: '6px', opacity: 0.75 }}>
                    <p style={{ fontSize: '11px', color: isMine ? 'rgba(255,255,255,0.85)' : ventsColors.accentSoft, margin: 0, fontWeight: 600 }}>
                      {quoted.sender_id === currentUser.id ? 'You' : otherUser.name}
                    </p>
                    <p style={{ fontSize: '12px', color: isMine ? 'rgba(255,255,255,0.7)' : ventsColors.ink2, margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {quoted.deleted_by_sender ? 'Message deleted' : quoted.image_url ? '📷 Photo' : quoted.body}
                    </p>
                  </div>
                )}
                {isDeleted ? (
                  <p style={{ color: ventsColors.ink2, fontSize: '13px', margin: 0, fontStyle: 'italic' }}>This message was deleted</p>
                ) : m.image_url ? (
                  signedImageUrls[m.id] ? (
                    <img
                      src={signedImageUrls[m.id]} alt="Sent image" loading="lazy" decoding="async"
                      onClick={() => setLightboxUrl(signedImageUrls[m.id])}
                      style={{ maxWidth: '200px', maxHeight: '200px', borderRadius: '14px', objectFit: 'cover', cursor: 'zoom-in', display: 'block' }}
                    />
                  ) : (
                    <div style={{ width: '200px', height: '140px', borderRadius: '14px', background: 'rgba(255,255,255,0.04)' }} />
                  )
                ) : (
                  <p style={{ color: ventsColors.ink1, fontSize: '14px', margin: 0, lineHeight: 1.45, wordBreak: 'break-word' }}>{m.body}</p>
                )}
                {!isDeleted && (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '3px', marginTop: '4px' }}>
                    <span style={{ color: isMine ? 'rgba(255,255,255,0.55)' : ventsColors.ink2, fontSize: '10px' }}>
                      {m._pending === 'queued' ? 'Waiting for connection…' : m._pending === 'sending' ? 'Sending…' : m._pending === 'failed' ? 'Not sent' : formatTime(m.created_at)}
                    </span>
                    {m._pending === 'failed' && (
                      <>
                        <button type="button" data-testid="dm-retry" onClick={() => retryFailed(m.id)} style={{ background: 'none', border: 'none', color: ventsColors.accentSoft, fontSize: '10px', fontWeight: 700, cursor: 'pointer', padding: '0 0 0 4px' }}>Retry</button>
                        <button type="button" data-testid="dm-discard" onClick={() => discardFailed(m.id)} style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.55)', fontSize: '10px', cursor: 'pointer', padding: '0 0 0 4px' }}>Remove</button>
                      </>
                    )}
                    {isMine && !m._pending && (m.read_at
                      ? <CheckCheck size={12} color={ventsColors.accentSoft} />
                      : <Check size={12} color="rgba(255,255,255,0.4)" />
                    )}
                  </div>
                )}
              </div>
              {Object.keys(reactionCounts).length > 0 && (
                <div style={{ display: 'flex', gap: '3px', marginTop: '3px', flexWrap: 'wrap', justifyContent: isMine ? 'flex-end' : 'flex-start' }}>
                  {Object.entries(reactionCounts).map(([emoji, count]) => {
                    const mine = msgReactions.some(r => r.emoji === emoji && r.user_id === currentUser.id);
                    return (
                      <button
                        key={emoji}
                        onClick={() => toggleReaction(m.id, emoji)}
                        style={{ display: 'flex', alignItems: 'center', gap: '3px', background: mine ? 'rgba(167,139,250,0.2)' : ventsColors.elevated, border: `1px solid ${mine ? 'rgba(167,139,250,0.4)' : 'rgba(255,255,255,0.08)'}`, borderRadius: '10px', padding: '2px 6px', cursor: 'pointer', width: 'fit-content' }}
                      >
                        <span style={{ fontSize: '11px' }}>{emoji}</span>
                        {count > 1 && <span style={{ fontSize: '10px', color: ventsColors.ink2, fontWeight: 600 }}>{count}</span>}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        {otherTyping && (
          <div style={{ display: 'flex', justifyContent: 'flex-start' }}>
            <div style={{ background: ventsColors.elevated, border: '1px solid rgba(255,255,255,0.06)', borderRadius: '18px 18px 18px 4px', padding: '12px 16px', display: 'flex', gap: '4px', animation: 'bubbleIn 0.2s ease' }}>
              {[0, 1, 2].map(i => (
                <span key={i} style={{ width: '6px', height: '6px', borderRadius: '50%', background: ventsColors.ink2, display: 'inline-block', animation: `typingDot 1.1s ${i * 0.15}s infinite ease-in-out` }} />
              ))}
            </div>
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      {/* Reply preview */}
      {replyTo && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '8px 16px', background: ventsColors.surface, borderTop: '1px solid rgba(255,255,255,0.06)', flexShrink: 0 }}>
          <Reply size={14} color={ventsColors.accentSoft} style={{ flexShrink: 0 }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <p style={{ fontSize: '11px', color: ventsColors.accentSoft, margin: 0, fontWeight: 600 }}>Replying to {replyTo.sender_id === currentUser.id ? 'yourself' : otherUser.name}</p>
            <p style={{ fontSize: '12px', color: ventsColors.ink2, margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{replyTo.image_url ? '📷 Photo' : replyTo.body}</p>
          </div>
          <button onClick={() => setReplyTo(null)} style={{ background: 'none', border: 'none', cursor: 'pointer', flexShrink: 0 }}>
            <X size={16} color={ventsColors.ink2} />
          </button>
        </div>
      )}

      {/* Input */}
      <div style={{
        padding: '10px 16px', paddingBottom: 'calc(10px + env(safe-area-inset-bottom))',
        background: ventsColors.surface, borderTop: replyTo ? 'none' : '1px solid rgba(255,255,255,0.06)',
        display: 'flex', gap: '8px', alignItems: 'flex-end', flexShrink: 0,
        transform: 'translateZ(0)', position: 'relative', zIndex: 10,
      }}>
        {imageSharingEnabled && (
          <button onClick={async () => { const native = await pickImage(); if (native) { sendImageMessage(native); return; } imgInputRef.current?.click(); }} disabled={uploadingImg} style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '0 0 2px', flexShrink: 0 }}>
            <Image size={20} color={uploadingImg ? ventsColors.ink3 : ventsColors.ink2} />
          </button>
        )}
        <textarea
          value={body}
          onChange={e => { setBody(e.target.value); if (e.target.value) sendTyping(); }}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } }}
          placeholder="Type a message…"
          rows={1}
          style={{
            flex: 1, background: ventsColors.elevated, border: '1px solid rgba(255,255,255,0.08)',
            borderRadius: '20px', padding: '10px 14px', color: ventsColors.ink1, fontSize: '14px',
            resize: 'none', outline: 'none', fontFamily: 'inherit', lineHeight: 1.4,
            maxHeight: '120px', overflowY: 'auto', scrollbarWidth: 'none',
          }}
        />
        <button
          onClick={sendMessage}
          disabled={!body.trim()}
          style={{
            width: '40px', height: '40px', borderRadius: '50%', flexShrink: 0,
            background: body.trim() ? '#8E5CF7' : ventsColors.elevated,
            border: 'none', cursor: body.trim() ? 'pointer' : 'not-allowed',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}
        >
          <Send size={16} color={body.trim() ? ventsColors.white : ventsColors.ink3} />
        </button>
      </div>
    </div>
  );
}
