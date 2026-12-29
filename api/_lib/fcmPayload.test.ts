import { describe, it, expect } from 'vitest';
import { classifyFcmFailure, isReservedFcmDataKey, toFcmData } from './fcmPayload';

describe('classifyFcmFailure', () => {
  const err = (status: string, details: unknown[] = [], message = '') => ({ error: { status, message, details } });
  it.each([
    [404, err('NOT_FOUND', [{ errorCode: 'UNREGISTERED' }]), 'drop_and_prune'],
    [403, err('PERMISSION_DENIED', [{ errorCode: 'SENDER_ID_MISMATCH' }]), 'drop_and_prune'],
    [404, null, 'drop_and_prune'],
    [400, err('INVALID_ARGUMENT', [{ errorCode: 'INVALID_ARGUMENT' }, { fieldViolations: [{ field: 'message.token' }] }]), 'drop_and_prune'],
    [400, err('INVALID_ARGUMENT', [{ errorCode: 'INVALID_ARGUMENT' }], 'The registration token is not a valid FCM registration token'), 'drop_and_prune'],
    [400, err('INVALID_ARGUMENT', [{ errorCode: 'INVALID_ARGUMENT' }, { fieldViolations: [{ field: 'message.data[0].key' }] }]), 'drop'],
    [400, err('INVALID_ARGUMENT', [{ errorCode: 'INVALID_ARGUMENT' }], 'Message is too big'), 'drop'],
    [429, err('RESOURCE_EXHAUSTED', [{ errorCode: 'QUOTA_EXCEEDED' }]), 'retry'],
    [500, err('INTERNAL'), 'retry'],
    [503, null, 'retry'],
    [401, err('UNAUTHENTICATED', [{ errorCode: 'THIRD_PARTY_AUTH_ERROR' }]), 'retry'],
  ])('%i %j -> %s', (status, body, action) => {
    expect(classifyFcmFailure(status as number, body).action).toBe(action);
  });
});

describe('toFcmData', () => {
  it('drops null/undefined and reserved keys, stringifies the rest', () => {
    expect(toFcmData({ a: 'x', b: 2, c: true, d: null, e: undefined, from: 'f', 'GCM.x': 1, 'google.y': 2, message_type: 'm', o: { k: 1 } }))
      .toEqual({ a: 'x', b: '2', c: 'true', o: '{"k":1}' });
  });
  it('handles null push_data', () => { expect(toFcmData(null)).toEqual({}); });
  it('reserved key check is case-insensitive', () => {
    expect(isReservedFcmDataKey('From')).toBe(true);
    expect(isReservedFcmDataKey('fromUserId')).toBe(false);
  });
});

import { buildFcmMessage, chatCollapseKey } from './fcmPayload';
describe('chat pushes collapse per sender', () => {
  const U = '0000000a-0000-0000-0000-00000000000A';
  it('chat push carries an Android tag and APNs collapse id for the sender', () => {
    const m = buildFcmMessage({ token: 't', title: 'Ada', body: 'hi', push_data: { screen: 'chat', userId: U } });
    expect(m.android.notification).toMatchObject({ tag: `chat-${U.toLowerCase()}`, sound: 'default' });
    expect(m.apns.headers).toMatchObject({ 'apns-collapse-id': `chat-${U.toLowerCase()}`, 'apns-priority': '10' });
    expect(m.data).toEqual({ screen: 'chat', userId: U });
  });
  it('other pushes do not collapse', () => {
    const m = buildFcmMessage({ token: 't', title: 'Sale', body: null, push_data: { screen: 'sales-analytics', eventId: 'e' } });
    expect(m.android.notification).not.toHaveProperty('tag');
    expect(m.apns.headers).not.toHaveProperty('apns-collapse-id');
    expect(m.notification.body).toBe('');
  });
  it('a malformed userId never becomes a collapse key', () => {
    expect(chatCollapseKey({ screen: 'chat', userId: 'x'.repeat(200) })).toBeNull();
  });
});
