import { computed, Image, Text, View } from 'nsh';
import { t } from './i18n';
import { settingsPalette, settingsType, type SettingsPalette } from './settings-controls';

function memoryArtwork({ canvas, label, accent, onlineText }: SettingsPalette) {
  const teal = onlineText;
  const strands = [
    { d: 'M172 94 C216 94 236 118 268 122', op: 0.42 },
    { d: 'M172 126 C214 126 238 123 268 123', op: 0.92 },
    { d: 'M172 158 C216 158 236 130 268 125', op: 0.36 },
    { d: 'M332 122 C366 118 384 86 424 84', op: 0.88 },
    { d: 'M332 124 C368 126 386 152 424 156', op: 0.64 },
    { d: 'M324 98 C356 70 390 60 424 72', op: 0.24 },
    { d: 'M324 148 C356 176 390 184 424 172', op: 0.22 },
  ]
    .map(s => `<path d="${s.d}" stroke-opacity="${s.op}"/>`)
    .join('');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 246" width="1200" height="492" fill="none">
    <defs>
      <linearGradient id="mem-flow" x1="0" y1="0" x2="1" y2="0">
        <stop stop-color="${accent}"/>
        <stop offset=".52" stop-color="${teal}"/>
        <stop offset="1" stop-color="${accent}"/>
      </linearGradient>
      <linearGradient id="mem-metal" x2=".25" y2="1">
        <stop stop-color="${label}" stop-opacity=".42"/>
        <stop offset=".55" stop-color="${label}" stop-opacity=".07"/>
        <stop offset="1" stop-color="${label}" stop-opacity=".22"/>
      </linearGradient>
      <linearGradient id="mem-glass" x1=".1" y1="0" x2=".9" y2="1">
        <stop stop-color="${teal}" stop-opacity=".24"/>
        <stop offset="1" stop-color="${accent}" stop-opacity=".04"/>
      </linearGradient>
      <radialGradient id="mem-halo">
        <stop stop-color="${teal}" stop-opacity=".28"/>
        <stop offset=".58" stop-color="${accent}" stop-opacity=".12"/>
        <stop offset="1" stop-color="${accent}" stop-opacity="0"/>
      </radialGradient>
    </defs>

    <ellipse cx="300" cy="124" rx="284" ry="116" fill="url(#mem-halo)"/>
    <ellipse cx="300" cy="196" rx="246" ry="26" stroke="${label}" stroke-opacity=".11" stroke-dasharray="2 6"/>
    <ellipse cx="300" cy="123" rx="108" ry="62" stroke="${teal}" stroke-opacity=".16" stroke-dasharray="3 6" transform="rotate(-14 300 123)"/>
    <ellipse cx="300" cy="123" rx="88" ry="44" stroke="${accent}" stroke-opacity=".14" stroke-dasharray="2 5" transform="rotate(18 300 123)"/>

    <g stroke="url(#mem-flow)" stroke-width="1.5" stroke-linecap="round">${strands}</g>

    <g fill="${teal}">
      <circle cx="222" cy="107" r="3.2"/>
      <circle cx="378" cy="101" r="3.5"/>
      <circle cx="352" cy="166" r="2.4" opacity=".7"/>
    </g>
    <g fill="${accent}">
      <circle cx="236" cy="144" r="2.5" opacity=".75"/>
      <circle cx="372" cy="142" r="3"/>
      <circle cx="256" cy="70" r="2.2" opacity=".6"/>
    </g>

    <!-- Left: Conversation Stream Card -->
    <g stroke="${label}" stroke-linejoin="round">
      <rect x="44" y="60" width="132" height="126" rx="18" fill="${canvas}" stroke-opacity=".56" stroke-width="1.4"/>
      <rect x="44" y="60" width="132" height="126" rx="18" fill="url(#mem-metal)" stroke="none"/>
      <rect x="49" y="65" width="122" height="116" rx="13" fill="${canvas}" stroke="none"/>
      <rect x="49" y="65" width="122" height="116" rx="13" fill="url(#mem-glass)" stroke="none"/>
    </g>
    <g fill="${accent}" opacity=".88">
      <rect x="92" y="80" width="66" height="18" rx="9"/>
    </g>
    <path d="M103 89H146" stroke="${canvas}" stroke-width="2.8" stroke-linecap="round" opacity=".88"/>
    <g fill="${label}" opacity=".11">
      <rect x="61" y="108" width="84" height="28" rx="9"/>
      <rect x="61" y="145" width="72" height="22" rx="8"/>
    </g>
    <g stroke="${label}" stroke-opacity=".58" stroke-width="3" stroke-linecap="round">
      <path d="M71 118H132M71 127H112"/>
      <path d="M71 156H118" stroke-opacity=".42"/>
    </g>

    <!-- Center: Memory Constellation Core -->
    <circle cx="300" cy="123" r="50" fill="url(#mem-halo)" stroke="${teal}" stroke-opacity=".34" stroke-dasharray="2 5"/>
    <circle cx="300" cy="123" r="35" fill="${canvas}" stroke="url(#mem-flow)" stroke-width="2"/>
    <circle cx="300" cy="123" r="34" fill="url(#mem-glass)"/>
    <g stroke="${label}" stroke-width="1.4" stroke-opacity=".48">
      <line x1="286" y1="114" x2="300" y2="123"/>
      <line x1="314" y1="112" x2="300" y2="123"/>
      <line x1="300" y1="123" x2="290" y2="136"/>
      <line x1="300" y1="123" x2="314" y2="134"/>
      <line x1="286" y1="114" x2="314" y2="112" stroke-opacity=".28"/>
    </g>
    <circle cx="300" cy="123" r="6.5" fill="${teal}"/>
    <circle cx="300" cy="123" r="2.6" fill="${canvas}"/>
    <circle cx="286" cy="114" r="3.6" fill="${accent}"/>
    <circle cx="314" cy="112" r="3.2" fill="${label}" opacity=".72"/>
    <circle cx="290" cy="136" r="3" fill="${label}" opacity=".62"/>
    <circle cx="314" cy="134" r="3.6" fill="${accent}"/>

    <!-- Right Top: Structured Memory Card -->
    <g stroke="${label}" stroke-linejoin="round">
      <rect x="422" y="48" width="136" height="68" rx="16" fill="${canvas}" stroke-opacity=".58" stroke-width="1.4"/>
      <rect x="422" y="48" width="136" height="68" rx="16" fill="url(#mem-metal)" stroke="none"/>
      <rect x="426" y="52" width="128" height="60" rx="12" fill="${canvas}" stroke="none"/>
      <rect x="426" y="52" width="128" height="60" rx="12" fill="url(#mem-glass)" stroke="none"/>
    </g>
    <rect x="438" y="64" width="20" height="20" rx="6" fill="${teal}" fill-opacity=".2"/>
    <circle cx="448" cy="74" r="4" fill="${teal}"/>
    <g stroke="${label}" stroke-linecap="round">
      <path d="M466 70H532" stroke-width="3.4" stroke-opacity=".72"/>
      <path d="M466 80H514" stroke-width="2.6" stroke-opacity=".38"/>
      <path d="M438 96H474" stroke-width="2.4" stroke-opacity=".26"/>
      <path d="M484 96H512" stroke-width="2.4" stroke-opacity=".26"/>
    </g>

    <!-- Right Bottom: Tracked Matter Card -->
    <g stroke="${label}" stroke-linejoin="round">
      <rect x="422" y="130" width="136" height="64" rx="16" fill="${canvas}" stroke-opacity=".56" stroke-width="1.4"/>
      <rect x="422" y="130" width="136" height="64" rx="16" fill="url(#mem-metal)" stroke="none"/>
      <rect x="426" y="134" width="128" height="56" rx="12" fill="${canvas}" stroke="none"/>
      <rect x="426" y="134" width="128" height="56" rx="12" fill="url(#mem-glass)" stroke="none"/>
    </g>
    <circle cx="448" cy="156" r="10" fill="${accent}" fill-opacity=".18"/>
    <path d="M443.5 156.2L446.6 159.3L453 153" stroke="${accent}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
    <g stroke="${label}" stroke-linecap="round">
      <path d="M466 152H530" stroke-width="3.4" stroke-opacity=".72"/>
      <path d="M466 162H506" stroke-width="2.6" stroke-opacity=".38"/>
    </g>
    <rect x="438" y="174" width="38" height="8" rx="4" fill="${teal}" fill-opacity=".26"/>
    <rect x="482" y="174" width="28" height="8" rx="4" fill="${accent}" fill-opacity=".22"/>

    <!-- Accent Sparkles -->
    <path d="M214 44v14m-7-7h14M386 38v10m-5-5h10M198 186v10m-5-5h10M568 122v10m-5-5h10" stroke="${teal}" stroke-width="1.8" stroke-linecap="round" opacity=".82"/>
  </svg>`;
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

export function MemoryIntro(props: {
  compact?: boolean;
  testID?: string;
  headline?: string;
  summary?: string;
}) {
  const palette = () => settingsPalette();
  const src = computed(() => memoryArtwork(palette()));
  return (
    <View style={{ width: '100%', alignItems: 'center', gap: props.compact ? 8 : 10 }}>
      <Image
        testID={props.testID ?? 'settings-memory-art'}
        accessible={false}
        src={src()}
        style={{ width: '100%', maxWidth: props.compact ? 360 : 500, aspectRatio: 600 / 246 }}
      />
      <Text
        style={{
          ...settingsType('label'),
          fontSize: props.compact ? 19 : 23,
          lineHeight: props.compact ? 26 : 31,
          fontWeight: '600',
          textAlign: 'center',
          color: palette().label,
        }}
      >
        {props.headline ?? t('settings.memory.onboarding.headline')}
      </Text>
      <Text
        style={{
          ...settingsType('label'),
          fontSize: props.compact ? 13.5 : 14,
          lineHeight: props.compact ? 20 : 21,
          textAlign: 'center',
          color: palette().secondaryLabel,
          maxWidth: 440,
        }}
      >
        {props.summary ?? t('settings.memory.onboarding.summary')}
      </Text>
    </View>
  );
}
