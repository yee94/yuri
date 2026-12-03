import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { describe, expect, test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

import MessageHeader from './MessageHeader';

const mobileCss = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../styles/mobile.css'),
  'utf8',
);

const renderHeader = (isMobile: boolean) =>
  renderToStaticMarkup(
    <MessageHeader
      isUser={false}
      isMobile={isMobile}
      providerID="zai"
      modelID="glm-5.3"
      agentName="orchestrator"
      modelName="GLM-5.3"
      variant="high"
    />,
  );

describe('MessageHeader', () => {
  test('shows non-default thinking intensity on desktop', () => {
    expect(renderHeader(false)).toContain('High');
  });

  test('shows non-default thinking intensity on mobile', () => {
    expect(renderHeader(true)).toContain('High');
  });

  test('mobile model name keeps typography-ui-header so it rides --text-ui-header', () => {
    const html = renderHeader(true);
    expect(html).toContain('GLM-5.3');
    expect(html).toContain('typography-ui-header');
  });

  test('mobile typography utilities are not stripped back to inherited 16px', () => {
    expect(mobileCss).not.toMatch(
      /:root\.mobile-pointer:not\(\.desktop-runtime\) \.typography-(markdown|code|ui-header|ui-label|meta|micro)[\s\S]{0,240}font-size:\s*unset/,
    );
  });

  test('uses a monochrome foreground icon when the model has no bundled logo', () => {
    const html = renderToStaticMarkup(
      <MessageHeader
        isUser={false}
        isMobile
        providerID="unknown-provider"
        modelID="unknown-model"
        agentName="build"
        modelName="Unknown model"
      />,
    );
    const container = document.createElement('div');
    container.innerHTML = html;
    const fallback = container.querySelector('use[href="#yuri-brain-ai-3"]')?.closest('svg');
    expect(fallback?.classList.contains('text-foreground')).toBe(true);
    expect(fallback?.getAttribute('style')).not.toContain('color:');
  });

  test('uses the accessible brand mark only for Antigravity sessions, including history without a model', () => {
    const renderSession = (sessionId: string) => {
      const container = document.createElement('div');
      container.innerHTML = renderToStaticMarkup(
        <MessageHeader isUser={false} isMobile sessionId={sessionId} providerID={null} agentName="Antigravity" modelName={undefined} />,
      );
      return container;
    };

    const antigravity = renderSession(`agy_${'1'.repeat(32)}`);
    expect(antigravity.querySelector('img[alt="Antigravity"]')?.getAttribute('src')).toContain('antigravity-mark.png');
    expect(antigravity.textContent).not.toContain('Antigravity');
    expect(renderSession('ses_opencode').querySelector('.agent-badge')?.textContent).toBe('Antigravity');
  });

  test('keeps the agent badge content-sized next to the model name on the left', () => {
    const html = renderHeader(false);
    expect(html).toContain('GLM-5.3');
    expect(html).toContain('agent-badge');
    expect(html).toContain('Orchestrator');
    expect(html).toContain('text-[10px]');
    expect(html).toContain('flex min-w-0 items-center gap-2');
    expect(html).not.toContain('max-w-[50%]');
    expect(html).not.toContain('max-w-[45%]');
    expect(html).not.toContain('whitespace-nowrap');
    expect(html).not.toMatch(/inline-flex min-w-0 flex-1 items-center gap-1\.5/);
  });
});
