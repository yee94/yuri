const effortLevels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const effortRanks = new Map(effortLevels.map((level, index) => [level, index]));

/** Known efforts increase in strength. Stable sorting keeps custom variants in catalog order. */
export function orderModelVariants(variants: readonly string[]): string[] {
  const rank = (id: string) => effortRanks.get(id.toLowerCase()) ?? effortLevels.length;
  return [...variants].sort((left, right) => rank(left) - rank(right));
}
