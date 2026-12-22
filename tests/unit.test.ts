import { describe, expect, it } from 'vitest';
import { computeSign, signingString, verifySign } from '../src/integrations/provider/signature';
import { classifyError } from '../src/integrations/provider/client';
import { signShopeePush, verifyShopeePush } from '../src/integrations/shopee/client';
import { lazadaSign, signLazadaPush, verifyLazadaPush } from '../src/integrations/lazada/client';
import { defaultPriceSen, formatSen, parseMoneyToMinor, usdCentsToSen } from '../src/pricing/money';
import { allocate, suggestedBuyerRefundSen } from '../src/refunds/service';
import { deriveOrderStatus } from '../src/orders/status';
import { createHash } from 'node:crypto';

describe('money', () => {
  it('converts and marks up without floating point errors', () => {
    expect(defaultPriceSen(588, '4.00', '1.5')).toBe(3528);
    expect(defaultPriceSen(101, '4.37', '1.35')).toBe(596); // 1.01 * 4.37 * 1.35 = 5.958 -> 5.96
    expect(usdCentsToSen(140, '4.00')).toBe(560);
    expect(parseMoneyToMinor('17.2')).toBe(1720);
    expect(parseMoneyToMinor('-3.05')).toBe(-305);
    expect(formatSen(-305)).toBe('-3.05');
    expect(() => parseMoneyToMinor('1.234')).toThrow();
  });

  it('allocates a total over lines exactly', () => {
    expect(allocate(1000, [1, 1, 1])).toEqual([334, 333, 333]);
    expect(allocate(999, [100, 200])).toEqual([333, 666]);
    expect(allocate(0, [5])).toEqual([0]);
  });

  it('suggests buyer refunds: full before activation, pro-rata unused days in use, 0 when used up', () => {
    expect(suggestedBuyerRefundSen(3000, 'NOT_ACTIVATED', 10, 0)).toBe(3000);
    expect(suggestedBuyerRefundSen(3000, 'IN_USE', 10, 3)).toBe(2100);
    expect(suggestedBuyerRefundSen(3000, 'USED_UP', 10, 3)).toBe(0);
  });
});

describe('provider webhook signature (§7.5)', () => {
  it('matches the example of the spec', () => {
    expect(signingString({ foo: 1, bar: 2, foo_bar: 3, foobar: 4, sign: 'x' })).toBe('bar2foo1foo_bar3foobar4');
    const expected = createHash('md5').update('s3cretbar2foo1foo_bar3foobar4s3cret').digest('hex');
    expect(computeSign({ foo: 1, bar: 2, foo_bar: 3, foobar: 4 }, 's3cret')).toBe(expected);
  });

  it('flattens nested objects with dot paths, arrays with [index], skips null/empty', () => {
    const s = signingString({ code: '0000', msg: '', x: null, data: { eventType: 4, data: [{ iccid: '89', list: ['PV1'] }] } } as any);
    expect(s).toBe(['code0000', 'data.data[0].iccid89', 'data.data[0].list[0]PV1', 'data.eventType4'].join(''));
  });

  it('accepts a correct sign and rejects a tampered body', () => {
    const body = { code: '0000', msg: 'success', data: { eventType: 1, orderInfo: { iccid: '8997', qrCode: 'LPA:1$a$b' } } };
    const sign = computeSign(body, 'k');
    expect(verifySign({ ...body, sign }, 'k')).toBe(true);
    expect(verifySign({ ...body, sign: sign.toUpperCase() }, 'k')).toBe(true);
    expect(verifySign({ ...body, data: { ...body.data, orderInfo: { iccid: '0000', qrCode: 'LPA:1$a$b' } }, sign }, 'k')).toBe(false);
    expect(verifySign({ ...body, sign }, 'other')).toBe(false);
  });
});

describe('provider error classification', () => {
  it('never assumes "nothing happened" unless the provider says so', () => {
    expect(classifyError('2000').kind).toBe('RETRY_SAME_KEY');
    expect(classifyError('0429').kind).toBe('RETRY_SAME_KEY');
    expect(classifyError('9999').kind).toBe('RETRY_SAME_KEY');
    expect(classifyError('5000', '5000').kind).toBe('RETRY_SAME_KEY');
    expect(classifyError('5000', '4001')).toMatchObject({ kind: 'REJECTED', retryable: false });
    expect(classifyError('5000', '4010')).toMatchObject({ kind: 'REJECTED', retryable: true });
  });
});

describe('marketplace signatures', () => {
  it('Shopee push: HMAC over url|body', () => {
    const sig = signShopeePush('https://x/webhooks/shopee', '{"code":3}', 'key');
    expect(verifyShopeePush('https://x/webhooks/shopee', '{"code":3}', sig, 'key')).toBe(true);
    expect(verifyShopeePush('https://x/webhooks/shopee', '{"code":4}', sig, 'key')).toBe(false);
  });
  it('Lazada push and API sign', () => {
    const sig = signLazadaPush('app', '{"message_type":0}', 'sec');
    expect(verifyLazadaPush('app', '{"message_type":0}', sig, 'sec')).toBe(true);
    expect(verifyLazadaPush('app', '{"message_type":1}', sig, 'sec')).toBe(false);
    // Sorted key+value after the path, uppercase hex
    expect(lazadaSign('/order/get', { b: '2', a: '1' }, 'sec')).toMatch(/^[0-9A-F]{64}$/);
    expect(lazadaSign('/order/get', { b: '2', a: '1' }, 'sec')).toBe(lazadaSign('/order/get', { a: '1', b: '2' }, 'sec'));
  });
});

describe('order status', () => {
  const u = (status: any, issuedAt: Date | null = null) => ({ status, issuedAt });
  it('derives from units', () => {
    expect(deriveOrderStatus('PROCESSING', [u('DELIVERED'), u('AWAITING_ISSUE')])).toBe('PROCESSING');
    expect(deriveOrderStatus('PROCESSING', [u('DELIVERED'), u('DELIVERED')])).toBe('COMPLETED');
    expect(deriveOrderStatus('PROCESSING', [u('DELIVERED'), u('FAILED')])).toBe('PARTIALLY_FAILED');
    expect(deriveOrderStatus('PROCESSING', [u('FAILED')])).toBe('FAILED');
    expect(deriveOrderStatus('PROCESSING', [u('CANCELLED'), u('REVOKED')])).toBe('CANCELLED');
    expect(deriveOrderStatus('COMPLETED', [u('REVOKED', new Date()), u('DELIVERED')])).toBe('COMPLETED');
  });
});
