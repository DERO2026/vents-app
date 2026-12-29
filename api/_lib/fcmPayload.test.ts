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
