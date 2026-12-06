function trimTrailingZero(formatted: string): string {
  return formatted.replace(/\.0+$/, '').replace(/(\.\d*?[1-9])0+$/, '$1');
}

function compactAmount(value: number): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (abs >= 1_000_000_000) return `${sign}${trimTrailingZero((abs / 1_000_000_000).toFixed(2))}B`;
  if (abs >= 1_000_000) return `${sign}${trimTrailingZero((abs / 1_000_000).toFixed(abs >= 100_000_000 ? 0 : 1))}M`;
  if (abs >= 1_000) return `${sign}${trimTrailingZero((abs / 1_000).toFixed(abs >= 100_000 ? 0 : 1))}K`;
  return String(value);
}

/**
 * Compacts large numeric amounts (>= 1,000) inside quota/credit value labels
 * (e.g. `44077.55 credits` -> `44.1K credits`, `5440.18 / 200000` -> `5.4K / 200K`)
 * while leaving small figures, currencies, dates, and text statuses untouched.
 */
export function formatCompactQuotaValueLabel(raw: string): string {
  if (!raw || raw === '-' || raw === '—' || raw === '∞') return raw;
  return raw.replace(
    /(?<![A-Za-z0-9_.:-])(\d{1,3}(?:,\d{3})+|\d{4,})(?:\.\d+)?(?![A-Za-z0-9_.:-])/g,
    (match) => {
      const normalized = Number(match.replace(/,/g, ''));
      if (!Number.isFinite(normalized) || Math.abs(normalized) < 1_000) return match;
      return compactAmount(normalized);
    },
  );
}
