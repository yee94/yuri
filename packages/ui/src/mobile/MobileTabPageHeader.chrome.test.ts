import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { compileProductionCssAsync, evidenceRoot, keepEvidence, openChromeSession, openPageSession, resolveChrome } from '../components/ui/chromeCdpHarness';

test.skipIf(!resolveChrome())('root tabs keep the same header and content insets throughout collapse', async () => {
  const source = dirname(fileURLToPath(import.meta.url));
  const work = mkdtempSync(join(evidenceRoot(), 'tab-header-'));
  const width = 402, height = 874;
  const browser = await openChromeSession({ width, height });
  try {
    symlinkSync(join(source, '../../../..', 'node_modules'), join(work, 'node_modules'), 'dir');
    const entry = join(work, 'entry.ts');
    writeFileSync(entry, `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MobileTabPageHeader } from ${JSON.stringify(join(source, 'MobileTabPageHeader.tsx'))};
const pages = [ ['Tasks', '0px', false], ['Projects', '0px', false], ['Bots', '20px', false], ['Schedule', '20px', false], ['Settings', '20px', true] ];
createRoot(document.querySelector('#root')).render(pages.map(([title, gap, settings], index) => h('section', {
  key: title, id: 'tab-' + index, role: settings ? undefined : 'tabpanel', className: settings ? 'yuri-mobile-settings-root-surface' : undefined,
  style: { display: index ? 'none' : 'block', height: '100dvh', overflowY: 'auto', paddingInline: 'var(--yuri-mobile-page-inline-inset)' },
}, h('main', { style: { display: 'flex', flexDirection: 'column', gap, '--yuri-tab-header-flow-gap': gap } },
  h(MobileTabPageHeader, { title, trailing: settings ? null : h('button', { style: { width: 40, height: 40 } }, '+') }),
  h('div', { className: 'body', style: { height: 1500 } }, 'Body')))));`);
    const bundled = spawnSync('bun', ['build', entry, '--target=browser', '--outfile', join(work, 'bundle.js')], { encoding: 'utf8', timeout: 30_000 });
    expect(bundled.status, bundled.stderr).toBe(0);
    const css = await compileProductionCssAsync(join(source, '..'));
    const html = join(work, 'index.html');
    writeFileSync(html, `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body class="yuri-mobile-floating-shell" style="margin:0;--yuri-safe-area-top:62px"><div id="root"></div><script src="bundle.js"></script></body></html>`);
    const page = await openPageSession(browser, { width, height, standalone: false });
    await page.navigateFile(html);
    const samples = await page.evaluate<Array<{ expanded: number[]; middle: number[]; compact: number[]; restored: number[]; repeatedWrites: number }>>(`(async () => {
      const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      for (let attempt = 0; !document.querySelector('header') && attempt < 30; attempt++) await frame();
      const result = [];
      for (const tab of document.querySelectorAll('#root section')) {
        tab.style.display = 'block';
        const header = tab.querySelector('header');
        const title = header.querySelector('h1');
        const actions = header.querySelector('.yuri-mobile-collapsing-header-trailing');
        const row = header.querySelector('.yuri-mobile-collapsing-header-inner');
        const sample = async offset => {
          tab.scrollTop = offset;
          await frame();
          return [row.getBoundingClientRect().top, title.getBoundingClientRect().left, header.offsetHeight, tab.querySelector('.body').offsetTop,
            new DOMMatrix(getComputedStyle(title).transform).a, new DOMMatrix(getComputedStyle(actions).transform).a,
            Number(getComputedStyle(header, '::after').opacity)];
        };
        const expanded = await sample(0), middle = await sample(24), compact = await sample(80);
        let repeatedWrites = 0;
        const observer = new MutationObserver(records => { repeatedWrites += records.length; });
        observer.observe(header, { attributes: true, attributeFilter: ['style'] });
        for (let scroll = 81; scroll < 131; scroll++) {
          tab.scrollTop = scroll;
          tab.dispatchEvent(new Event('scroll'));
          await new Promise(requestAnimationFrame);
        }
        await frame();
        observer.disconnect();
        const restored = await sample(0);
        result.push({ expanded, middle, compact, restored, repeatedWrites });
        tab.style.display = 'none';
      }
      return result;
    })()`);
    expect(samples).toHaveLength(5);
    for (const sample of samples) {
      expect(sample.expanded).toEqual([84, 22, 114, 148, 1, 1, 0]);
      expect(sample.middle).toEqual([79, 22, 114, 148, .8125, .9, .5]);
      expect(sample.compact).toEqual([74, 22, 114, 148, .625, .8, 1]);
      expect(sample.restored).toEqual(sample.expanded);
      expect(sample.repeatedWrites).toBe(0);
    }
  } finally {
    await browser.close();
    if (!keepEvidence()) rmSync(work, { recursive: true, force: true });
  }
}, 60_000);
