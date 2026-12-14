import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockStorage = vi.hoisted(() => {
  const store: Record<string, string> = {};
  return {
    store,
    setItem: vi.fn(async (key: string, value: string) => { store[key] = value; }),
    getItem: vi.fn(async (key: string) => store[key] ?? null),
    removeItem: vi.fn(async (key: string) => { delete store[key]; })
  };
});

const mockNitroCookies = vi.hoisted(() => ({
  get: vi.fn(async () => ({} as Record<string, { name: string; value: string }>)),
  set: vi.fn(async () => {}),
  clearByName: vi.fn(async () => {})
}));

const mockLinking = vi.hoisted(() => ({ addEventListener: vi.fn(() => ({ remove: vi.fn() })) }));

vi.mock('react-native', () => ({ Linking: mockLinking }));
vi.mock('react-native-quick-crypto', () => ({ default: {} }));
vi.mock('react-native-encrypted-storage', () => ({ default: mockStorage }));
vi.mock('react-native-nitro-cookies', () => ({ default: mockNitroCookies }));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import { LoginClient } from '../../src/loginClient.ts';
import authStorageManager from '../../src/authStorageManager.ts';
import fixtures from '../fixtures/pqc-fixtures.json';

vi.setConfig({ testTimeout: 5_000 });

const { tokens } = fixtures;
const smallToken = tokens.validEdDSA.token;
const largeToken = tokens.validMlDsa44.token;
const authenticationRequestId = 'req_size_test';
const redirectUri = 'myapp://callback';
const authressApiUrl = 'https://auth.example.com';

// Cookie backup JSON is `[{"name":"authorization","value":"<token>"}]`, which adds 37 characters around the token
const sizeCases: [string, string, { backupJsonLength: number; deepLinkUrlLength: number }][] = [
  ['small EdDSA', smallToken, { backupJsonLength: 379, deepLinkUrlLength: 402 }],
  ['large ML-DSA-44', largeToken, { backupJsonLength: 3532, deepLinkUrlLength: 3555 }]
];

function makeResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(), text: vi.fn().mockResolvedValue(typeof body === 'string' ? body : JSON.stringify(body)) };
}

function cookieJar(entries: Record<string, string>) {
  mockNitroCookies.get.mockResolvedValue(Object.fromEntries(Object.entries(entries).map(([name, value]) => [name, { name, value }])));
}

function createLoginClient() {
  return new LoginClient({ authressApiUrl, applicationId: 'app_test', redirectUri });
}

function deepLinkHandler(): (_event: { url: string }) => Promise<void> {
  const calls = mockLinking.addEventListener.mock.calls as unknown as [string, (_event: { url: string }) => Promise<void>][];
  return calls[calls.length - 1][1];
}

function startPendingAuthentication() {
  mockStorage.store['authress-pending-auth'] = JSON.stringify({ codeVerifier: 'code-verifier', authenticationRequestId, redirectUrl: redirectUri });
}

function fetchInit(callIndex = 0) {
  return mockFetch.mock.calls[callIndex][1] as { method: string; headers: Record<string, string>; credentials: string; body?: string };
}

beforeEach(() => {
  for (const key of Object.keys(mockStorage.store)) { delete mockStorage.store[key]; }
  vi.clearAllMocks();
  mockStorage.setItem.mockImplementation(async (key: string, value: string) => { mockStorage.store[key] = value; });
  mockStorage.getItem.mockImplementation(async (key: string) => mockStorage.store[key] ?? null);
  mockStorage.removeItem.mockImplementation(async (key: string) => { delete mockStorage.store[key]; });
  mockNitroCookies.get.mockResolvedValue({});
  mockNitroCookies.set.mockResolvedValue(undefined);
  mockNitroCookies.clearByName.mockResolvedValue(undefined);
});

describe('react native SDK token storage and transport, current behavior before PQC changes', () => {
  describe('authorization cookie in the native cookie jar (NitroCookies)', () => {
    it.each(sizeCases)('reads the whole %s token from the native authorization cookie', async (_, token) => {
      cookieJar({ authorization: token });

      expect((await authStorageManager.getAuthorizationCookie(authressApiUrl)).unwrapOr(null)).toEqual(token);
    });

    it.each(sizeCases)('reads the whole %s token from the native user cookie', async (_, token) => {
      cookieJar({ user: token });

      expect((await authStorageManager.getUserCookie(authressApiUrl)).unwrapOr(null)).toEqual(token);
    });

    it('never writes the authorization cookie itself, the server sets it and the SDK only reads it', async () => {
      cookieJar({ authorization: largeToken });
      const client = createLoginClient();

      await client.getToken();

      expect(mockNitroCookies.set).not.toHaveBeenCalled();
    });
  });

  describe('encrypted storage backup of cookies', () => {
    it.each(sizeCases)('[will change in phase 7] backs up the whole %s token as one encrypted storage item of the exact json length', async (_, token, expected) => {
      cookieJar({ authorization: token });

      await authStorageManager.backupCookies(authressApiUrl);

      expect(mockStorage.setItem).toHaveBeenCalledTimes(1);
      expect(JSON.parse(mockStorage.store['authress-cookies'])).toEqual([{ name: 'authorization', value: token }]);
      expect(mockStorage.store['authress-cookies'].length).toEqual(expected.backupJsonLength);
    });

    it('[will change in phase 7] backs up a large authorization cookie and a large user cookie together as a single 7,054 character item', async () => {
      cookieJar({ authorization: largeToken, user: largeToken });

      await authStorageManager.backupCookies(authressApiUrl);

      expect(mockStorage.setItem).toHaveBeenCalledTimes(1);
      expect(JSON.parse(mockStorage.store['authress-cookies'])).toEqual([{ name: 'authorization', value: largeToken }, { name: 'user', value: largeToken }]);
      expect(mockStorage.store['authress-cookies'].length).toEqual(7054);
    });

    it('[will change in phase 7] stores an oversized token whole, because the SDK has no size guard and the mocked storage has no size limit', async () => {
      const oversizedToken = `${largeToken}.${largeToken}`;
      cookieJar({ authorization: oversizedToken });

      await authStorageManager.backupCookies(authressApiUrl);

      expect(JSON.parse(mockStorage.store['authress-cookies'])).toEqual([{ name: 'authorization', value: oversizedToken }]);
    });

    it('stores nothing when the native cookie jar is empty', async () => {
      await authStorageManager.backupCookies(authressApiUrl);

      expect(mockStorage.setItem).not.toHaveBeenCalled();
    });

    it('silently skips the backup when encrypted storage rejects the write, so a storage size failure is invisible', async () => {
      cookieJar({ authorization: largeToken });
      mockStorage.setItem.mockRejectedValue(new Error('value too large'));

      await expect(authStorageManager.backupCookies(authressApiUrl)).resolves.toBeDefined();

      expect(mockStorage.store['authress-cookies']).toBeUndefined();
    });

    it.each(sizeCases)('restores the whole %s token into the native cookie jar as a secure httpOnly session cookie without expiry', async (_, token) => {
      mockStorage.store['authress-cookies'] = JSON.stringify([{ name: 'authorization', value: token }]);

      await authStorageManager.restoreCookies(authressApiUrl);

      expect(mockNitroCookies.set).toHaveBeenCalledWith(authressApiUrl, { name: 'authorization', value: token, path: '/', httpOnly: true, secure: true });
    });

    it('does not restore over a native cookie jar that already has cookies', async () => {
      cookieJar({ authorization: smallToken });
      mockStorage.store['authress-cookies'] = JSON.stringify([{ name: 'authorization', value: largeToken }]);

      await authStorageManager.restoreCookies(authressApiUrl);

      expect(mockNitroCookies.set).not.toHaveBeenCalled();
    });

    it('removes the large token backup and clears native cookies on logout clear', async () => {
      cookieJar({ authorization: largeToken });
      mockStorage.store['authress-cookies'] = JSON.stringify([{ name: 'authorization', value: largeToken }]);

      await authStorageManager.clear(authressApiUrl);

      expect(mockStorage.store['authress-cookies']).toBeUndefined();
      expect(mockNitroCookies.clearByName).toHaveBeenCalledWith(authressApiUrl, 'authorization');
    });
  });

  describe('getToken reads the native authorization cookie', () => {
    it.each(sizeCases)('returns the whole %s token', async (_, token) => {
      cookieJar({ authorization: token });

      const result = await createLoginClient().getToken();

      expect(result.isOk() && result.value).toEqual(token);
    });

    it('returns a token with a tampered signature, because the SDK never verifies signatures', async () => {
      cookieJar({ authorization: tokens.tamperedSignature.token });

      const result = await createLoginClient().getToken();

      expect(result.isOk()).toEqual(true);
    });

    it('returns an alg none token, because the header alg is never read', async () => {
      cookieJar({ authorization: tokens.algNoneUnsigned.token });

      const result = await createLoginClient().getToken();

      expect(result.isOk()).toEqual(true);
    });

    it('returns an expired token, because only the issuer is checked and not the exp claim', async () => {
      cookieJar({ authorization: tokens.expired.token });

      const result = await createLoginClient().getToken();

      expect(result.isOk()).toEqual(true);
    });

    it('returns NotLoggedIn for a token from a different issuer', async () => {
      cookieJar({ authorization: tokens.wrongIssuer.token });

      const result = await createLoginClient().getToken();

      expect(result.isErr() && result.error.name).toEqual('NotLoggedInError');
    });

    it('returns NotLoggedIn for the large token truncated inside its payload', async () => {
      cookieJar({ authorization: largeToken.slice(0, 150) });

      const result = await createLoginClient().getToken();

      expect(result.isErr() && result.error.name).toEqual('NotLoggedInError');
    });

    it('returns a large token truncated in its signature, so a value cut short by storage is not detected', async () => {
      cookieJar({ authorization: largeToken.slice(0, 3000) });

      const result = await createLoginClient().getToken();

      expect(result.isOk()).toEqual(true);
    });
  });

  describe('user identity from the native user cookie', () => {
    it.each(sizeCases)('reads the identity from a %s user cookie', async (_, token) => {
      cookieJar({ user: token });

      const result = await createLoginClient().getUserIdentity();

      expect(result.isOk() && result.value).toMatchObject({ iss: 'https://auth.example.com', sub: 'user_fixture', userId: 'user_fixture' });
    });

    it('returns an identity from an expired user cookie token, because the exp claim is not checked', async () => {
      cookieJar({ user: tokens.expired.token });

      const result = await createLoginClient().getUserIdentity();

      expect(result.isOk() && result.value).toMatchObject({ sub: 'user_fixture' });
    });

    it('[differs from browser SDK] returns NotLoggedIn for a user cookie token of a different issuer, because the issuer check runs on every path', async () => {
      cookieJar({ user: tokens.wrongIssuer.token });

      const result = await createLoginClient().getUserIdentity();

      expect(result.isErr() && result.error.name).toEqual('NotLoggedInError');
    });
  });

  describe('deep link code and query parameters', () => {
    function exchangeBody(): { code: string; codeVerifier: string; redirectUri: string } {
      return JSON.parse(fetchInit().body as string);
    }

    it.each(sizeCases)('forwards a %s sized code query parameter to the token exchange unchanged', async (_, token) => {
      startPendingAuthentication();
      cookieJar({ authorization: smallToken });
      mockFetch.mockResolvedValue(makeResponse(200, {}));
      createLoginClient();

      await deepLinkHandler()({ url: `${redirectUri}?code=${token}&authenticationRequestId=${authenticationRequestId}` });

      expect(mockFetch.mock.calls[0][0]).toEqual(`https://auth.example.com/api/authentication/${authenticationRequestId}/tokens`);
      expect(exchangeBody()).toEqual({ code: token, codeVerifier: 'code-verifier', redirectUri });
    });

    it.each(sizeCases)('[will change in phase 7] receives a %s sized deep link url of the exact length', (_, token, expected) => {
      expect(`${redirectUri}?code=${token}&authenticationRequestId=${authenticationRequestId}`.length).toEqual(expected.deepLinkUrlLength);
    });

    it('percent decodes the code query parameter before the exchange', async () => {
      startPendingAuthentication();
      mockFetch.mockResolvedValue(makeResponse(200, {}));
      createLoginClient();

      await deepLinkHandler()({ url: `${redirectUri}?code=abc%2Bdef%3D&authenticationRequestId=${authenticationRequestId}` });

      expect(exchangeBody().code).toEqual('abc+def=');
    });

    it('exchanges an empty code when the deep link has no code parameter', async () => {
      startPendingAuthentication();
      mockFetch.mockResolvedValue(makeResponse(200, {}));
      createLoginClient();

      await deepLinkHandler()({ url: `${redirectUri}?authenticationRequestId=${authenticationRequestId}` });

      expect(exchangeBody().code).toEqual('');
    });

    it('does not read access_token or id_token from the deep link, tokens only arrive as server set cookies', async () => {
      startPendingAuthentication();
      mockFetch.mockResolvedValue(makeResponse(200, {}));
      createLoginClient();

      await deepLinkHandler()({ url: `${redirectUri}?code=code_value&authenticationRequestId=${authenticationRequestId}&access_token=${largeToken}&id_token=${largeToken}` });

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(exchangeBody().code).toEqual('code_value');
      expect(mockFetch.mock.calls[0][1].body).not.toContain(largeToken);
    });

    it('ignores deep links that do not start with the configured redirectUri', async () => {
      startPendingAuthentication();
      createLoginClient();

      await deepLinkHandler()({ url: `otherapp://callback?code=code_value&authenticationRequestId=${authenticationRequestId}` });

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('does not exchange the code when the authenticationRequestId does not match the pending request', async () => {
      startPendingAuthentication();
      createLoginClient();

      await deepLinkHandler()({ url: `${redirectUri}?code=code_value&authenticationRequestId=req_other` });

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it.each(sizeCases)('[will change in phase 7] backs up the native cookies holding the %s token after a successful exchange', async (_, token, expected) => {
      startPendingAuthentication();
      cookieJar({ authorization: token });
      mockFetch.mockResolvedValue(makeResponse(200, {}));
      createLoginClient();

      await deepLinkHandler()({ url: `${redirectUri}?code=code_value&authenticationRequestId=${authenticationRequestId}` });

      expect(mockStorage.store['authress-cookies'].length).toEqual(expected.backupJsonLength);
    });
  });

  describe('Authorization Bearer header', () => {
    it.each(sizeCases)('sends no Authorization header on getDevices with a %s token, the native cookie jar is the only transport', async (_, token) => {
      cookieJar({ authorization: token });
      mockFetch.mockResolvedValue(makeResponse(200, { devices: [] }));

      const result = await createLoginClient().getDevices();

      expect(result.isOk() && result.value).toEqual([]);
      expect(mockFetch.mock.calls[0][0]).toEqual('https://auth.example.com/api/session/devices');
      expect(fetchInit().credentials).toEqual('include');
      expect(Object.keys(fetchInit().headers).map(name => name.toLowerCase())).not.toContain('authorization');
      expect(JSON.stringify(fetchInit())).not.toContain(token);
    });

    it('sends only the default content type and powered by headers on getUserProfile with a large token', async () => {
      cookieJar({ authorization: largeToken });
      mockFetch.mockResolvedValue(makeResponse(200, { userId: 'user_fixture' }));

      const result = await createLoginClient().getUserProfile();

      expect(result.isOk() && result.value).toEqual({ userId: 'user_fixture' });
      expect(Object.keys(fetchInit().headers).sort()).toEqual(['Content-Type', 'X-Powered-By']);
    });

    it('sends no request at all from getDevices when the token is from a different issuer', async () => {
      cookieJar({ authorization: tokens.wrongIssuer.token });

      const result = await createLoginClient().getDevices();

      expect(result.isErr() && result.error.name).toEqual('NotLoggedInError');
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
});
