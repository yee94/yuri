export type SelectKeyboardItem = { value: string; title: string; disabled?: boolean };

/** Shared keyboard intent; no bindings or catalog work while a picker is closed. */
export function createSelectKeyboard(options: { items: () => readonly SelectKeyboardItem[]; selected: () => string | null | undefined; focus: (value: string | null, index: number) => void; choose: (value: string) => void }, now = Date.now) {
  let source: readonly SelectKeyboardItem[] | undefined, highlighted: string | null = null, prefix = '', typedAt = 0;
  const focus = (rows: readonly SelectKeyboardItem[], index: number) => { highlighted = rows[index]?.value ?? null; options.focus(highlighted, index); };
  const sync = (reset = false) => {
    const rows = options.items();
    if (rows !== source || reset) {
      source = rows;
      const retained = reset ? -1 : rows.findIndex(r => r.value === highlighted && !r.disabled), sel = reset ? -1 : rows.findIndex(r => r.value === options.selected() && !r.disabled);
      focus(rows, retained >= 0 ? retained : sel >= 0 ? sel : rows.findIndex(r => !r.disabled));
    }
    return rows;
  };
  return {
    sync,
    move(key: 'up' | 'down' | 'home' | 'end' | 'pageup' | 'pagedown') {
      const rows = sync(), enabled = rows.map((r, i) => r.disabled ? -1 : i).filter(i => i >= 0);
      if (!enabled.length) return;
      const cur = enabled.findIndex(i => rows[i]!.value === highlighted);
      const next = key === 'home' ? 0 : key === 'end' ? enabled.length - 1 : key === 'pageup' ? Math.max(0, cur - 10) : key === 'pagedown' ? Math.min(enabled.length - 1, cur + 10) : (cur + (key === 'up' ? -1 : 1) + enabled.length) % enabled.length;
      prefix = ''; focus(rows, enabled[next]!);
    },
    type(character: string) {
      const rows = sync(), time = now(), letter = character.toLocaleLowerCase();
      prefix = time - typedAt > 700 ? letter : prefix + letter; typedAt = time;
      const query = [...prefix].every(v => v === letter) ? letter : prefix, cur = rows.findIndex(r => r.value === highlighted);
      for (let off = query.length === 1 ? 1 : 0; off <= rows.length; off++) {
        const idx = (Math.max(cur, 0) + off) % rows.length, row = rows[idx];
        if (row && !row.disabled && row.title.toLocaleLowerCase().startsWith(query)) { focus(rows, idx); return; }
      }
    },
    choose() { const row = sync().find(r => r.value === highlighted); if (row && !row.disabled) options.choose(row.value); },
  };
}
