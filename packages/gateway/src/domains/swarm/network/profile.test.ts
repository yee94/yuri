import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveDirectoryProfile } from './profile.ts';

const VALID_ISSUER_A = 'a'.repeat(64);
const VALID_ISSUER_B = 'b'.repeat(64);
const VALID_ISSUER_C = 'c'.repeat(64);

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-profile-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('resolveDirectoryProfile (production directory bootstrap & trust isolation)', () => {
  it('loads a locally installed profile only when the destination has no configured trust root', async () => {
    const dataDir = await makeTempDir();
    const dir = path.join(dataDir,'tandem-deployment');
    await mkdir(dir);
    await writeFile(path.join(dir,'profile.json'), JSON.stringify({directoryUrl:'https://directory.example',issuerId:VALID_ISSUER_A}));
    const options = { dataDir, trustedVendorDir: path.join(dataDir,'vendor'), env:{} };
    expect(resolveDirectoryProfile(options)).toMatchObject({ok:true,profile:{issuerId:VALID_ISSUER_A,source:'deployment'}});
    expect(resolveDirectoryProfile({...options,env:{YURI_TANDEM_ISSUER_ID:VALID_ISSUER_B}})).toMatchObject({ok:false});
    await mkdir(options.trustedVendorDir);
    await writeFile(path.join(options.trustedVendorDir,'profile.json'), JSON.stringify({directoryUrl:'https://vendor.example',issuerId:VALID_ISSUER_C}));
    expect(resolveDirectoryProfile(options)).toMatchObject({ok:true,profile:{issuerId:VALID_ISSUER_C}});
  });
  it('loads directoryUrl/issuerId/relayUrl from trusted packaged vendor/tandem/profile.json when env and explicit profile have no directory fields', async () => {
    const root = await makeTempDir();
    const vendorDir = path.join(root, 'vendor', 'tandem');
    await mkdir(vendorDir, { recursive: true });
    await writeFile(
      path.join(vendorDir, 'profile.json'),
      JSON.stringify({
        directoryUrl: 'https://dir.tandem.example',
        issuerId: VALID_ISSUER_A,
        relayUrl: 'wss://relay.tandem.example/v1/relay/service-v1',
      }),
    );

    const explicitProfileOnlyInstance: { directoryUrl?: string; issuerId?: string; relayUrl?: string; instanceId?: string } = {
      instanceId: 'inst_only_no_dir_fields',
    };
    const res = resolveDirectoryProfile({
      profile: explicitProfileOnlyInstance,
      env: {},
      trustedVendorDir: vendorDir,
    });

    expect(res).toEqual({
      ok: true,
      profile: {
        directoryUrl: 'https://dir.tandem.example',
        issuerId: VALID_ISSUER_A,
        relayUrl: 'wss://relay.tandem.example/v1/relay/service-v1',
        source: 'packaged_vendor',
      },
    });
  });

  it('preserves explicit profile and env overrides with strict source precedence', async () => {
    const root = await makeTempDir();
    const vendorDir = path.join(root, 'vendor', 'tandem');
    await mkdir(vendorDir, { recursive: true });
    await writeFile(
      path.join(vendorDir, 'profile.json'),
      JSON.stringify({
        directoryUrl: 'https://pkg.tandem.example',
        issuerId: VALID_ISSUER_A,
        relayUrl: 'wss://pkg.tandem.example/v1/relay/service-v1',
      }),
    );

    // Env overrides packaged vendor
    const fromEnv = resolveDirectoryProfile({
      env: {
        YURI_TANDEM_DIRECTORY_URL: 'https://env.tandem.example',
        YURI_TANDEM_ISSUER_ID: VALID_ISSUER_B,
      },
      trustedVendorDir: vendorDir,
    });
    expect(fromEnv).toEqual({
      ok: true,
      profile: {
        directoryUrl: 'https://env.tandem.example',
        issuerId: VALID_ISSUER_B,
        source: 'env',
      },
    });

    // Explicit profile overrides both env and packaged vendor, and NEVER borrows relayUrl from env/packaged
    const fromExplicit = resolveDirectoryProfile({
      profile: {
        directoryUrl: 'http://127.0.0.1:8780',
        issuerId: VALID_ISSUER_C,
      },
      env: {
        YURI_TANDEM_DIRECTORY_URL: 'https://env.tandem.example',
        YURI_TANDEM_ISSUER_ID: VALID_ISSUER_B,
        YURI_TANDEM_RELAY_URL: 'wss://env.tandem.example/relay',
      },
      trustedVendorDir: vendorDir,
    });
    expect(fromExplicit).toEqual({
      ok: true,
      profile: {
        directoryUrl: 'http://127.0.0.1:8780',
        issuerId: VALID_ISSUER_C,
        source: 'explicit_profile',
      },
    });
  });

  it('strictly refuses to mix issuerId or directoryUrl across different sources', async () => {
    const root = await makeTempDir();
    const vendorDir = path.join(root, 'vendor', 'tandem');
    await mkdir(vendorDir, { recursive: true });
    await writeFile(
      path.join(vendorDir, 'profile.json'),
      JSON.stringify({
        directoryUrl: 'https://pkg.tandem.example',
        issuerId: VALID_ISSUER_A,
      }),
    );

    // Explicit directoryUrl without explicit issuerId MUST NOT borrow env/packaged issuerId
    const mixedProfile = resolveDirectoryProfile({
      profile: { directoryUrl: 'https://custom.tandem.example' },
      env: { YURI_TANDEM_ISSUER_ID: VALID_ISSUER_B },
      trustedVendorDir: vendorDir,
    });
    expect(mixedProfile.ok).toBe(false);
    if (!mixedProfile.ok) expect(mixedProfile.reason).toBe('invalid_profile');

    // Env directoryUrl without env issuerId MUST NOT borrow packaged issuerId
    const mixedEnvDir = resolveDirectoryProfile({
      env: { YURI_TANDEM_DIRECTORY_URL: 'https://staging.tandem.example' },
      trustedVendorDir: vendorDir,
    });
    expect(mixedEnvDir.ok).toBe(false);
    if (!mixedEnvDir.ok) expect(mixedEnvDir.reason).toBe('invalid_profile');

    // Env issuerId without env directoryUrl MUST NOT borrow packaged directoryUrl
    const mixedEnvIssuer = resolveDirectoryProfile({
      env: { YURI_TANDEM_ISSUER_ID: VALID_ISSUER_B },
      trustedVendorDir: vendorDir,
    });
    expect(mixedEnvIssuer.ok).toBe(false);
    if (!mixedEnvIssuer.ok) expect(mixedEnvIssuer.reason).toBe('invalid_profile');
  });

  it('enforces HTTPS/WSS or loopback URLs, rejects plaintext remote endpoints, embedded credentials, invalid issuers, and symlink escapes', async () => {
    // Valid loopback variants
    for (const [directoryUrl, relayUrl] of [
      ['http://127.0.0.1:8780', 'ws://127.0.0.1:8780/v1/relay/service-v1'],
      ['http://localhost:8780', 'ws://localhost:8780/v1/relay/service-v1'],
      ['http://[::1]:8780', 'ws://[::1]:8780/v1/relay/service-v1'],
    ] as const) {
      const ok = resolveDirectoryProfile({
        profile: { directoryUrl, relayUrl, issuerId: VALID_ISSUER_A },
        env: {},
      });
      expect(ok.ok).toBe(true);
    }

    // Invalid plaintext remote URLs, credentials, bad schemes, bad issuer
    const badCases = [
      { directoryUrl: 'http://dir.tandem.example', issuerId: VALID_ISSUER_A },
      { directoryUrl: 'http://192.168.1.50:8780', issuerId: VALID_ISSUER_A },
      { directoryUrl: 'http://0.0.0.0:8780', issuerId: VALID_ISSUER_A },
      { directoryUrl: 'https://user:pass@dir.tandem.example', issuerId: VALID_ISSUER_A },
      { directoryUrl: 'file:///etc/passwd', issuerId: VALID_ISSUER_A },
      { directoryUrl: 'https://dir.tandem.example', relayUrl: 'ws://relay.tandem.example/v1/relay/service-v1', issuerId: VALID_ISSUER_A },
      { directoryUrl: 'https://dir.tandem.example', relayUrl: 'ws://10.0.0.8:8780/relay', issuerId: VALID_ISSUER_A },
      { directoryUrl: 'https://dir.tandem.example', issuerId: 'not-a-valid-64-hex-issuer' },
    ];
    for (const profile of badCases) {
      const res = resolveDirectoryProfile({ profile, env: {} });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('invalid_profile');
    }

    // Symlink escape outside trusted vendor/tandem dir MUST be rejected
    const root = await makeTempDir();
    const untrustedFile = path.join(root, 'outside.json');
    await writeFile(
      untrustedFile,
      JSON.stringify({ directoryUrl: 'https://evil.example', issuerId: VALID_ISSUER_A }),
    );
    const vendorDir = path.join(root, 'vendor', 'tandem');
    await mkdir(vendorDir, { recursive: true });
    await symlink(untrustedFile, path.join(vendorDir, 'profile.json'));

    const escaped = resolveDirectoryProfile({ env: {}, trustedVendorDir: vendorDir });
    expect(escaped.ok).toBe(false);
    if (!escaped.ok) expect(escaped.reason).toBe('invalid_profile');

    // Disallowed extra fields (e.g. embedded secrets) in packaged profile.json MUST be rejected
    const badFieldsDir = path.join(root, 'bad-fields', 'vendor', 'tandem');
    await mkdir(badFieldsDir, { recursive: true });
    await writeFile(
      path.join(badFieldsDir, 'profile.json'),
      JSON.stringify({
        directoryUrl: 'https://dir.tandem.example',
        issuerId: VALID_ISSUER_A,
        secretToken: 'should-never-exist',
      }),
    );
    const badFields = resolveDirectoryProfile({ env: {}, trustedVendorDir: badFieldsDir });
    expect(badFields.ok).toBe(false);
    if (!badFields.ok) expect(badFields.reason).toBe('invalid_profile');

    // Missing profile across all sources -> profile_unconfigured
    const emptyDir = await makeTempDir();
    const unconfigured = resolveDirectoryProfile({ env: {}, trustedVendorDir: path.join(emptyDir, 'vendor', 'tandem') });
    expect(unconfigured.ok).toBe(false);
    if (!unconfigured.ok) expect(unconfigured.reason).toBe('profile_unconfigured');
  });
});
