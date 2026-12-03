import type { Agent } from '@/lib/opencode/v2-types';
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { MobileAgentButton } from './MobileAgentButton';

const buildAgent = { name: 'build', description: 'Build' } as Agent;

describe('MobileAgentButton', () => {
  test('locks the composer agent chip to the 26px model-row height', () => {
    const markup = renderToStaticMarkup(
      <MobileAgentButton
        onCycleAgent={() => {}}
        onOpenAgentPanel={() => {}}
        agentName="build"
        agents={[buildAgent]}
      />,
    );

    expect(markup).toContain('height:26px');
    expect(markup).toContain('max-height:26px');
    expect(markup).toContain('min-height:26px');
    expect(markup).toContain('h-[26px] w-6');
    expect(markup).toContain('leading-none');
  });

  test('keeps the Antigravity button icon-only with an accessible name', () => {
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(
      <MobileAgentButton onCycleAgent={() => {}} onOpenAgentPanel={() => {}} agentName="build" antigravity />,
    );

    const button = container.querySelector('button[aria-label="Antigravity"]');
    expect(button?.querySelector('img[alt=""]')?.getAttribute('src')).toContain('antigravity-mark.png');
    expect(button?.textContent).toBe('');
  });
});
