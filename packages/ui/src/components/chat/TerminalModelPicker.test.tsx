import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, test, vi } from 'vitest';
import { I18nProvider } from '@/lib/i18n';
import { queryClient } from '@/lib/queryRuntime';
import { configureRuntimeUrlResolver, getRuntimeUrlResolver, setRuntimeUrlResolver } from '@/lib/runtime-url';
import { TerminalModelPicker, type TerminalModelPickerProps } from './TerminalModelPicker';

const previous = getRuntimeUrlResolver();
afterEach(() => {
  vi.unstubAllGlobals();
  setRuntimeUrlResolver(previous);
  queryClient.clear();
});

test('keeps OpenCode roles separate from terminals and scopes the model menu to the accepted terminal', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  configureRuntimeUrlResolver({ apiBaseUrl: 'https://picker.example' });
  const network = vi.fn(async (input: Request | URL | string) => {
    const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
    const reply = (data: unknown) => Response.json({ data, location: { directory: '/work' } });
    if (path === '/api/engines') return reply([
      { id: 'acp-lab', name: 'Lab ACP', available: true, models: [{ id: 'vendor/native', name: 'Native' }] },
      { id: 'codex', name: 'Codex', available: true, models: [{ id: 'native', name: 'Native Codex' }, { id: '__default__', name: 'Default' }] },
      { id: 'offline', name: 'Offline', available: false, models: [{ id: 'hidden', name: 'Hidden' }] },
    ]);
    if (path === '/api/provider') return reply([{ id: 'provider', name: 'Provider' }]);
    if (path === '/api/model') return reply([{ providerID: 'provider', modelID: 'second', name: 'Second' }, { providerID: 'provider', modelID: 'first', name: 'First' }]);
    return reply(null);
  });
  vi.stubGlobal('fetch', network);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const onChange = vi.fn();
  const onAgentChange = vi.fn();
  const original = { providerID: 'provider', modelID: 'first', name: 'First' };
  const agents = [{ name: 'codex', displayName: 'Codex role' }, { name: 'build' }, { name: 'internal', hidden: true }, { name: 'helper', mode: 'subagent' }] as const;
  const props: TerminalModelPickerProps = { directory: '/work', value: original, openCodeValue: original, agent: 'build', agents: [...agents], onChange, onAgentChange,
    terminalIcons: { codex: <svg data-brand="codex" /> } };
  const render = (tick: number) => root.render(<QueryClientProvider client={queryClient}><I18nProvider>
    <div data-tick={tick}><TerminalModelPicker {...props} /></div>
  </I18nProvider></QueryClientProvider>);
  const button = (text: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('[role=dialog] button')).find(node => node.querySelector('span')?.textContent?.startsWith(text));
  const open = async (index: number) => act(async () => container.querySelectorAll('button')[index].click());
  try {
    await act(async () => render(0));
    expect(network).not.toHaveBeenCalled();
    await open(1);
    await vi.waitFor(() => expect(button('First')).toBeDefined());
    expect(network.mock.calls.some(([input]) => String(input).includes('/api/engines'))).toBe(false);
    expect(button('Codex')).toBeUndefined();
    await act(async () => button('Second')!.click());
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ providerID: 'provider', modelID: 'second' }));
    onChange.mockClear();
    await open(0);
    await vi.waitFor(() => expect(button('Lab ACP')).toBeDefined());
    expect(button('Offline')?.disabled).toBe(true);
    expect(button('First')).toBeUndefined();
    expect(button('Internal')).toBeUndefined();
    expect(button('Helper')).toBeUndefined();
    const count = network.mock.calls.length;
    for (let tick = 1; tick <= 50; tick++) await act(async () => render(tick));
    expect(network).toHaveBeenCalledTimes(count);
    await act(async () => button('Codex role')!.click());
    expect(onAgentChange).toHaveBeenCalledWith('codex');
    expect(onChange).not.toHaveBeenCalled();
    await open(0);
    await act(async () => document.querySelector<HTMLButtonElement>('[role=group] button[title="Codex"]')!.click());
    expect(onChange).toHaveBeenLastCalledWith({ providerID: 'yuri-cli-codex', modelID: '__default__', providerName: 'Codex', name: 'Default' });
    props.value = onChange.mock.calls.at(-1)![0];
    await act(async () => render(51));
    expect(container.querySelector('button [data-brand=codex]')).toBeTruthy();
    expect(container.querySelectorAll('button')[1].textContent).not.toContain('Codex');
    await open(1);
    expect(button('Native Codex')).toBeDefined();
    expect(button('First')).toBeUndefined();
    const input = document.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'First');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(button('First')).toBeUndefined();
    expect(button('Native Codex')).toBeUndefined();
    await act(async () => document.querySelector<HTMLButtonElement>('.ytp-search button')!.click());
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ providerID: 'yuri-cli-codex', modelID: 'native' }));
    await open(0);
    expect(button('Codex role')).toBeUndefined();
    await act(async () => button('OpenCode')!.click());
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining(original));
    await open(0);
    await act(async () => button('Lab ACP')!.click());
    expect(onChange).toHaveBeenCalledWith({ providerID: 'yuri-cli-acp-lab', modelID: 'vendor/native', providerName: 'Lab ACP', name: 'Native' });
    expect(document.querySelector('[role=dialog]')).toBeNull();
    props.value = { providerID: 'yuri-cli-offline', modelID: 'hidden' };
    await act(async () => render(52));
    await open(1);
    expect(button('Hidden')).toBeUndefined();
    expect(button('First')).toBeUndefined();
    expect(onAgentChange).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
