import { expect, it } from 'vitest';
import { chooseHostRelease } from './cli-update.ts';

it('only offers a newer complete release for the installed architecture and selected channel', () => {
  const row = (version: string) => {
    const name = `yuri-${version}-linux-arm64.tar.gz`;
    return { tag_name: `v${version}`, prerelease: version.includes('-'), assets: [{name},{name:name+'.sha256'}] };
  };
  const releases = [row('1.3.0-beta.2'),row('1.2.0'),row('1.3.0-beta.12'),{...row('2.0.0'), draft:true}, {...row('1.9.0'),assets:[]}];
  expect(chooseHostRelease(releases,'stable','1.0.0','arm64')).toBe('1.2.0');
  expect(chooseHostRelease(releases,'beta','1.0.0','arm64')).toBe('1.3.0-beta.12');
  expect(chooseHostRelease(releases,'stable','1.2.0','arm64')).toBeNull();
  expect(chooseHostRelease(releases,'stable','1.0.0','x64')).toBeNull();
});
