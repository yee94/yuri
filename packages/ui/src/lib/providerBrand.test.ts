import { describe, expect, test } from 'vitest';
import { getProviderLogoCandidates } from './providerBrand';

const available = new Set(['openai', 'opencode', 'anthropic', 'magpie', 'wafer.ai', 'cursor', 'google', 'qoder', 'trae']);
const resolve = (id: string) => getProviderLogoCandidates(id, available).find(candidate => available.has(candidate));
describe('shared Web/native Provider artwork candidates', () => {
    test('normalizes aliases and prefixes without confusing models with provider brands', () => {
        expect(resolve('provider.codex')).toBe('openai'); expect(resolve('opencode-go')).toBe('opencode');
        expect(resolve('Models.Claude')).toBe('anthropic'); expect(resolve('wafer')).toBe('wafer.ai');
        expect(resolve('unknown')).toBeUndefined();
    });
    test('decodes actual Magpie brand before the Magpie fallback and handles malformed IDs', () => {
        expect(resolve('magpie:account:openai%2Fcustom')).toBe('openai');
        expect(resolve('magpie:account:unknown')).toBe('magpie');
        expect(resolve('magpie:account:%invalid')).toBe('magpie');
    });
    test.each([
        ['magpie-remote-magpie%2Fcursor', 'cursor'],
        ['magpie-remote-magpie%2Fclaude-code%2Fvps-us', 'anthropic'],
        ['magpie:gateway:remote-magpie%252Fagy', 'google'],
        ['magpie-remote-magpie%2Fqoder-cn', 'qoder'],
        ['magpie-remote-magpie%2Ftrae', 'trae'],
        ['magpie:cursor:unknown', 'magpie'],
    ])('matches %s to %s using the shared resolver', (id, brand) => {
        expect(resolve(id)).toBe(brand);
    });
});
