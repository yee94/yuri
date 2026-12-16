// Ordered parameters are the public wire format, not the native widget model.
// Keep compatibility shorthands out of the canonical catalog.
export const displayComponents = {
  Stack: ['children'],
  Row: ['children'],
  Card: ['title', 'children'],
  Details: ['title', 'children'],
  Tabs: ['tabs'],
  Tab: ['label', 'children'],
  Text: ['markdown'],
  Badge: ['label', 'tone?'],
  Callout: ['markdown', 'tone?', 'title?'],
  KeyValue: ['items'],
  Table: ['columns', 'rows'],
  Stat: ['label', 'value', 'delta?', 'tone?'],
  Progress: ['label', 'value', 'max?'],
  Steps: ['items', 'direction?'],
  BarChart: ['labels', 'series', 'unit?', 'whole?'],
  LineChart: ['labels', 'series', 'unit?'],
  Series: ['name', 'values'],
} as const;

export const displayParams = new Map(Object.entries(displayComponents).map(([name, keys]) => [
  name, { params: keys.map(key => ({ name: key.replace(/\?$/, ''), required: !key.endsWith('?') })) },
]));
