import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { test } from 'node:test';
import { InvalidIdToken, TelegramKeys, TELEGRAM_ISSUER, verifyIdToken } from '../src/oidc.ts';
import { cabinetAllowed, codeHash, codePepper, device, exchangeCode, maskPhone, matchChoices, newCode, newMatch } from '../src/web.ts';
import { createServer } from 'node:http';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function idToken(alg: 'RS256' | 'ES256' | 'EdDSA', key: KeyObject, claims: Record<string, unknown>, kid = 'k1') {
  const head = b64({ alg, kid, typ: 'JWT' });
  const body = b64(claims);
  const data = Buffer.from(`${head}.${body}`);
  const sig = alg === 'EdDSA' ? sign(null, data, key) : alg === 'ES256' ? sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' }) : sign('sha256', data, key);
  return `${head}.${body}.${sig.toString('base64url')}`;
}
const now = Math.floor(Date.now() / 1000);
const good = { iss: TELEGRAM_ISSUER, aud: '7700001111', exp: now + 300, iat: now, sub: 'x', id: 123456789, name: 'Test', nonce: 'n1' };

for (const [alg, type, opts] of [['RS256', 'rsa', { modulusLength: 2048 }], ['ES256', 'ec', { namedCurve: 'P-256' }], ['EdDSA', 'ed25519', {}]] as const) {
  test(`Telegram Login id_token (${alg}) is accepted when signed by Telegram's key`, async () => {
    const { privateKey, publicKey } = generateKeyPairSync(type as 'rsa', opts as { modulusLength: number });
    const keys = new TelegramKeys('http://unused');
    keys.set({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg }] });
    const c = await verifyIdToken(idToken(alg, privateKey, good), keys, { audience: '7700001111', nonce: 'n1' });
    assert.equal(c.telegramId, 123456789);
  });
}

test('Telegram Login id_token is refused on a wrong issuer, audience, expiry, nonce or signature', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519').privateKey;
  const keys = new TelegramKeys('http://unused');
  keys.set({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] });
  const o = { audience: '7700001111', nonce: 'n1' };
  const reason = async (t: string, opt = o) => verifyIdToken(t, keys, opt).then(() => 'ok', (e: InvalidIdToken) => e.message);
  assert.equal(await reason(idToken('EdDSA', privateKey, { ...good, iss: 'https://evil' })), 'issuer');
  assert.equal(await reason(idToken('EdDSA', privateKey, { ...good, aud: '1' })), 'audience');
  assert.equal(await reason(idToken('EdDSA', privateKey, { ...good, exp: now - 3600 })), 'expired');
  assert.equal(await reason(idToken('EdDSA', privateKey, { ...good, nonce: 'other' })), 'nonce');
  assert.equal(await reason(idToken('EdDSA', other, good)), 'signature');
  assert.equal(await reason(idToken('EdDSA', privateKey, { ...good, id: undefined })), 'subject');
  assert.equal(await reason('a.b'), 'format');
  const unsigned = `${b64({ alg: 'none' })}.${b64(good)}.`;
  assert.equal(await reason(unsigned), 'alg');
});

test('login codes are 6 digits and stored keyed by login id', () => {
  for (let i = 0; i < 50; i++) assert.match(newCode(), /^\d{6}$/);
  assert.notEqual(codeHash('pepper', 'a', '123456'), codeHash('pepper', 'b', '123456'));
  assert.equal(codeHash('pepper', 'a', '123456'), codeHash('pepper', 'a', '123456'));
});

test('device names and masked phones for the bot message and sessions list', () => {
  assert.equal(device('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'), 'Chrome · macOS');
  assert.equal(device('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1'), 'Safari · iOS');
  assert.equal(device(''), 'Browser');
  assert.equal(device('Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 YaBrowser/24.1 Safari/537.36'), 'Yandex Browser · Windows');
  assert.doesNotMatch(device('curl/8') + device(null), /[а-яё]/i, 'no Russian in device names (they go into every language)');
  assert.equal(maskPhone('+998901234567'), '+998 90 *** 45 67');
});

test('only active owners and realtors with a confirmed phone may open the cabinet', () => {
  assert.equal(cabinetAllowed({ status: 'active', kind: 'realtor', phone_verified_at: new Date() }), 'ok');
  assert.equal(cabinetAllowed({ status: 'active', kind: 'owner', phone_verified_at: new Date() }), 'ok');
  assert.equal(cabinetAllowed({ status: 'active', kind: 'client', phone_verified_at: new Date() }), 'unregistered');
  assert.equal(cabinetAllowed({ status: 'active', kind: 'realtor', phone_verified_at: null }), 'unregistered');
  assert.equal(cabinetAllowed({ status: 'blocked', kind: 'realtor', phone_verified_at: new Date() }), 'blocked');
});

test('OIDC code exchange sends client_secret_basic and PKCE, returns the id_token', async () => {
  let seen: { auth?: string; body?: string } = {};
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      seen = { auth: req.headers.authorization, body };
      const ok = new URLSearchParams(body).get('code') === 'good';
      res.writeHead(ok ? 200 : 400, { 'content-type': 'application/json' }).end(JSON.stringify(ok ? { id_token: 'x.y.z', access_token: 'a' } : { error: 'invalid_grant' }));
    });
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/token`;
  try {
    assert.equal(await exchangeCode(url, { clientId: '77', clientSecret: 's3' }, 'good', 'v'.repeat(43), 'https://cab.example/auth/telegram'), 'x.y.z');
    assert.equal(seen.auth, 'Basic ' + Buffer.from('77:s3').toString('base64'));
    const form = new URLSearchParams(seen.body);
    assert.equal(form.get('grant_type'), 'authorization_code');
    assert.equal(form.get('code_verifier'), 'v'.repeat(43));
    await assert.rejects(exchangeCode(url, { clientId: '77', clientSecret: 's3' }, 'bad', 'v'.repeat(43), 'https://cab.example/auth/telegram'), /TELEGRAM_INIT_DATA_INVALID/);
  } finally { srv.close(); }
});

test('number matching: the right number and two different decoys, all two-digit, in random order', () => {
  for (let i = 0; i < 200; i++) {
    const m = newMatch();
    assert.ok(m >= 10 && m <= 99);
    const c = matchChoices(m);
    assert.equal(c.length, 3);
    assert.equal(new Set(c).size, 3);
    assert.ok(c.includes(m));
    assert.ok(c.every(n => Number.isInteger(n) && n >= 10 && n <= 99));
  }
  // a generator that keeps proposing the right number still ends with distinct decoys
  let k = 0;
  const seq = [42, 42, 42, 17, 42, 63, 0, 0];
  const c = matchChoices(42, (min, max) => Math.min(max - 1, Math.max(min, seq[k++ % seq.length])));
  assert.deepEqual([...c].sort(), [17, 42, 63]);
  // the right number is not always first
  const firsts = new Set(Array.from({ length: 100 }, () => matchChoices(50)[0]));
  assert.ok(firsts.size > 1);
});

test('code pepper: WEB_CODE_PEPPER wins; otherwise derived from the internal token, never the token itself', () => {
  assert.equal(codePepper('internal-token', 'explicit'), 'explicit');
  const d = codePepper('internal-token');
  assert.notEqual(d, 'internal-token');
  assert.match(d, /^[0-9a-f]{64}$/);
  assert.equal(codePepper('internal-token', ''), d, 'an empty env value means unset');
  assert.notEqual(codePepper('other-token'), d);
});
