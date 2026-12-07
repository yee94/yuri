import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { httpError } from './http.ts';
import { requestOrigin } from './security.ts';

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

interface Passkey {
  id: string;
  publicKey: string;
  counter: number;
  transports: string[];
  deviceType: string;
  backedUp: boolean;
  createdAt: number;
  lastUsedAt: number | null;
  label: string;
  rpID: string;
}

interface Store {
  version: 1;
  userID: string;
  passwordBinding: string;
  passkeys: Passkey[];
}

interface Challenge {
  readonly challenge: string;
  readonly expectedOrigins: string[];
  readonly rpID: string;
  readonly label: string;
  readonly expiresAt: number;
}

type Transports = NonNullable<
  NonNullable<Parameters<typeof generateAuthenticationOptions>[0]['allowCredentials']>[number]['transports']
>;

const rpIdOf = (request: Request): string => {
  try {
    return new URL(requestOrigin(request)).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
};

export function createPasskeys(options: {
  readonly storeFile: string;
  readonly passwordBinding: string;
  readonly getPublicOrigin: () => Promise<unknown>;
}) {
  const { storeFile, passwordBinding } = options;
  const registrations = new Map<string, Challenge>();
  const authentications = new Map<string, Challenge>();

  const persist = (store: Store) => {
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    fs.writeFileSync(storeFile, JSON.stringify(store, null, 2), { mode: 0o600 });
  };

  // Passkeys are bound to the password: a changed password discards them.
  const load = (): Store => {
    let parsed: Partial<Store> = {};
    try {
      if (fs.existsSync(storeFile)) parsed = JSON.parse(fs.readFileSync(storeFile, 'utf8')) as Partial<Store>;
    } catch {
      console.warn('[passkeys] failed to read the passkey store');
    }
    const userID = typeof parsed.userID === 'string' && parsed.userID ? parsed.userID : crypto.randomBytes(32).toString('base64url');
    const bound = parsed.passwordBinding === passwordBinding;
    const store: Store = {
      version: 1,
      userID,
      passwordBinding,
      passkeys: bound && Array.isArray(parsed.passkeys) ? parsed.passkeys : [],
    };
    if (!bound || !fs.existsSync(storeFile)) persist(store);
    return store;
  };

  const forHost = (store: Store, rpID: string) => store.passkeys.filter((p) => p.rpID === rpID);

  const remember = async (map: Map<string, Challenge>, request: Request, challenge: string, label: string) => {
    const now = Date.now();
    for (const [id, record] of map) if (now >= record.expiresAt) map.delete(id);
    const origins = new Set([requestOrigin(request)]);
    try {
      const configured = await options.getPublicOrigin();
      if (typeof configured === 'string' && configured.trim()) origins.add(new URL(configured.trim()).origin);
    } catch {
      // the request origin remains the only candidate
    }
    const requestId = crypto.randomBytes(16).toString('base64url');
    map.set(requestId, { challenge, expectedOrigins: [...origins], rpID: rpIdOf(request), label, expiresAt: now + CHALLENGE_TTL_MS });
    return requestId;
  };

  const take = (map: Map<string, Challenge>, requestId: unknown, message: string): Challenge => {
    const record = typeof requestId === 'string' ? map.get(requestId) : undefined;
    if (!record || Date.now() >= record.expiresAt) throw httpError(400, message);
    map.delete(requestId as string);
    return record;
  };

  return {
    status(request: Request) {
      const rpID = rpIdOf(request);
      const count = rpID ? forHost(load(), rpID).length : 0;
      return { enabled: true, hasPasskeys: count > 0, passkeyCount: count, rpID };
    },
    list(request: Request) {
      return forHost(load(), rpIdOf(request)).map(({ id, label, createdAt, lastUsedAt, deviceType, backedUp }) => ({
        id, label, createdAt, lastUsedAt, deviceType, backedUp,
      }));
    },
    revoke(request: Request, id: string) {
      const store = load();
      const rpID = rpIdOf(request);
      const next = store.passkeys.filter((p) => !(p.id === id && p.rpID === rpID));
      if (next.length === store.passkeys.length) throw httpError(404, 'Passkey not found for this host');
      persist({ ...store, passkeys: next });
      return { revoked: true, passkeyCount: next.filter((p) => p.rpID === rpID).length };
    },
    clearAll() {
      const store = load();
      persist({ ...store, userID: crypto.randomBytes(32).toString('base64url'), passkeys: [] });
      return store.passkeys.length;
    },
    async beginRegistration(request: Request, label: unknown) {
      const rpID = rpIdOf(request);
      if (!rpID) throw httpError(400, 'Unable to resolve a valid passkey host for this request');
      const store = load();
      const optionsJSON = await generateRegistrationOptions({
        rpName: 'Yuri',
        rpID,
        userID: new Uint8Array(Buffer.from(store.userID, 'base64url')),
        userName: 'yuri-ui',
        userDisplayName: 'Yuri UI',
        attestationType: 'none',
        excludeCredentials: forHost(store, rpID).map((p) => ({ id: p.id, transports: p.transports as Transports })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });
      const name = typeof label === 'string' && label.trim() ? label.trim().slice(0, 120) : 'This device';
      return { requestId: await remember(registrations, request, optionsJSON.challenge, name), optionsJSON };
    },
    async finishRegistration(payload: Record<string, unknown>) {
      const record = take(registrations, payload.requestId, 'Passkey setup has expired. Please try again.');
      const verification = await verifyRegistrationResponse({
        response: payload.response as Parameters<typeof verifyRegistrationResponse>[0]['response'],
        expectedChallenge: record.challenge,
        expectedOrigin: record.expectedOrigins,
        expectedRPID: [record.rpID],
        requireUserVerification: true,
      }).catch(() => null);
      if (!verification?.verified || !verification.registrationInfo) throw httpError(400, 'Passkey registration could not be verified');
      const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
      const store = load();
      const next = store.passkeys.filter((p) => p.id !== credential.id);
      next.push({
        id: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString('base64url'),
        counter: credential.counter,
        transports: credential.transports ?? [],
        deviceType: credentialDeviceType,
        backedUp: credentialBackedUp,
        createdAt: Date.now(),
        lastUsedAt: null,
        label: record.label,
        rpID: record.rpID,
      });
      persist({ ...store, passkeys: next });
      return { verified: true, passkeyCount: next.filter((p) => p.rpID === record.rpID).length };
    },
    async beginAuthentication(request: Request) {
      const rpID = rpIdOf(request);
      const passkeys = forHost(load(), rpID);
      if (!rpID || passkeys.length === 0) throw httpError(404, 'No passkeys are registered for this host yet');
      const optionsJSON = await generateAuthenticationOptions({
        rpID,
        userVerification: 'required',
        allowCredentials: passkeys.map((p) => ({ id: p.id, transports: p.transports as Transports })),
      });
      return { requestId: await remember(authentications, request, optionsJSON.challenge, ''), optionsJSON };
    },
    async finishAuthentication(payload: Record<string, unknown>) {
      const response = payload.response as Parameters<typeof verifyAuthenticationResponse>[0]['response'] | undefined;
      const store = load();
      const passkey = store.passkeys.find((p) => p.id === response?.id);
      if (!passkey || !response) throw httpError(404, 'That passkey is not registered for this Yuri instance');
      const record = take(authentications, payload.requestId, 'Passkey sign-in has expired. Please try again.');
      const verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: record.challenge,
        expectedOrigin: record.expectedOrigins,
        expectedRPID: [record.rpID],
        credential: {
          id: passkey.id,
          publicKey: new Uint8Array(Buffer.from(passkey.publicKey, 'base64url')),
          counter: passkey.counter,
          transports: passkey.transports as Transports,
        },
        requireUserVerification: true,
      }).catch(() => null);
      if (!verification?.verified) throw httpError(400, 'Passkey sign-in could not be verified');
      passkey.counter = verification.authenticationInfo.newCounter;
      passkey.lastUsedAt = Date.now();
      persist(store);
      return { verified: true };
    },
    dispose() {
      registrations.clear();
      authentications.clear();
    },
  };
}
