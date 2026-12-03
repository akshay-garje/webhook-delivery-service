import { Webhook } from 'standardwebhooks';
import { generateSecret, sign } from './signature.js';

describe('sign', () => {
  const id = 'evt_1';
  const body = '{"type":"order.paid","data":{"orderId":42}}';
  const now = Math.floor(Date.now() / 1000);

  it('produces the signature the Standard Webhooks library produces', () => {
    const secret = generateSecret();
    const expected = new Webhook(secret).sign(id, new Date(now * 1000), body);
    expect(sign(secret, id, now, body)).toBe(expected);
  });

  it('is rejected when the body was changed after signing', () => {
    const secret = generateSecret();
    const headers = {
      'webhook-id': id,
      'webhook-timestamp': String(now),
      'webhook-signature': sign(secret, id, now, body),
    };
    expect(() => new Webhook(secret).verify(body, headers)).not.toThrow();
    expect(() =>
      new Webhook(secret).verify(body.replace('42', '43'), headers),
    ).toThrow();
  });

  it('generates a different secret every time', () => {
    expect(generateSecret()).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect(generateSecret()).not.toBe(generateSecret());
  });
});
