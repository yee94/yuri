import type { SettingsPalette } from './settings-controls';

export function swarmCover({ accent, canvas, label }: SettingsPalette) {
  const gradient = (id: string, colors: string[], direction = 'x2="0" y2="1"') =>
    `<linearGradient id="${id}" ${direction}>${colors.map((color, i) => `<stop offset="${i / (colors.length - 1)}" stop-color="${color}"/>`).join('')}</linearGradient>`;
  const shadow = (x: number, y: number, width: number) =>
    `<ellipse cx="${x}" cy="${y}" rx="${width}" ry="11" fill="url(#shadow)"/>`;
  const lock = (x: number, y: number) => `<g transform="translate(${x} ${y})">
    <circle r="14" fill="${canvas}" stroke="${accent}" stroke-opacity=".4"/>
    <circle r="13" fill="${accent}" opacity=".08"/>
    <path d="M-4-1v-3a4 4 0 0 1 8 0v3" stroke="${accent}" stroke-width="2"/>
    <rect x="-6.5" y="-2.5" width="13" height="10" rx="3" fill="${accent}"/>
    <path d="M0 1v3" stroke="${canvas}" stroke-width="1.8"/>
  </g>`;
  const rack = (y: number, linux = false) => `<g transform="translate(0 ${y})">
    <rect width="128" height="30" rx="7" fill="url(#graphite)" stroke="#818B99"/>
    <rect x="5" y="4" width="118" height="22" rx="4" fill="#1C222D"/>
    <path d="M13 10l5 5-5 5m9 0h7" stroke="#8DE9C8" stroke-width="2.2"/>
    ${linux
      ? '<path d="M44 10v10h6M55 10h6m-3 0v10m-3 0h6M66 20V10l7 10V10M79 10v7q0 3 3.5 3t3.5-3v-7M92 10l7 10m0-10-7 10" stroke="#DCE5F1" stroke-width="1.8"/>'
      : '<path d="M39 10h57M39 15h57M39 20h57" stroke="#596370" stroke-width="2.2" stroke-dasharray="1 4"/>'}
    <circle cx="112" cy="15" r="5" fill="#304D4C"/><circle cx="112" cy="15" r="2.5" fill="#8FF9C1"/>
  </g>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="520" viewBox="0 0 600 260" fill="none" stroke-linecap="round" stroke-linejoin="round">
    <defs>
      ${gradient('silver', ['#9CA5B1', '#EFF2F7', '#C1C8D2', '#DDE2E8', '#929BA7'], 'x2="1" y2="0"')}
      ${gradient('top', ['#FAFCFF', '#D2D9E2'], 'x2=".6" y2="1"')}
      ${gradient('graphite', ['#586270', '#343C48', '#252C38'])}
      ${gradient('ocean', ['#152764', '#3667E9', '#71DBFB'], 'x2=".8" y2="1"')}
      ${gradient('wave', ['#D6FCFF', '#73C3FF', '#515BEC', '#29217C'], 'x2=".25" y2="1"')}
      ${gradient('dusk', ['#433794', '#9B85FF', '#FFD2BD'], 'x2=".4" y2="1"')}
      ${gradient('iris', ['#FFE7C8', '#FF9FA9', '#A565E3', '#37308D'], 'x2=".1" y2="1"')}
      <radialGradient id="shadow"><stop stop-color="${label}" stop-opacity=".18"/><stop offset="1" stop-color="${label}" stop-opacity="0"/></radialGradient>
      <radialGradient id="glow"><stop stop-color="${accent}" stop-opacity=".14"/><stop offset="1" stop-color="${accent}" stop-opacity="0"/></radialGradient>
      <clipPath id="display"><rect x="44" y="80" width="124" height="78" rx="6"/></clipPath>
      <clipPath id="phone"><rect x="465" y="59" width="60" height="124" rx="14"/></clipPath>
    </defs>
    <ellipse cx="300" cy="128" rx="300" ry="130" fill="url(#glow)"/>
    <g stroke="${accent}" stroke-width="2" stroke-opacity=".55">
      <path d="M106 112Q126 52 300 52T495 112M106 143Q143 212 300 212T495 143"/>
      <path d="M300 70V190M150 127H480" stroke-dasharray="3 7"/>
    </g>
    <g fill="${accent}">
      <circle cx="221" cy="56" r="3.5"/><circle cx="381" cy="56" r="3.5"/>
      <circle cx="213" cy="205" r="3.5"/><circle cx="391" cy="205" r="3.5"/>
      <rect x="229" y="124.5" width="14" height="5" rx="2.5"/><rect x="358" y="124.5" width="14" height="5" rx="2.5"/>
    </g>
    ${lock(183,63)}${lock(424,194)}

    <!-- Mac mini -->
    ${shadow(300,93,69)}
    <rect x="256" y="77" width="88" height="15" rx="7" fill="#343943"/>
    <path d="M241 49h118v23q0 16-20 16h-78q-20 0-20-16Z" fill="url(#silver)" stroke="#909BAA"/>
    <path d="M256 22q3-7 16-7h56q13 0 16 7l14 24q6 14-16 14h-84q-22 0-16-14Z" fill="url(#top)" stroke="#A3ACB9"/>
    <path d="M243 54q4 6 15 6h84q11 0 15-6" stroke="white" stroke-opacity=".9"/>
    <g fill="#535C6A" transform="translate(300 38) scale(1 .75)">
      <path d="M0-7C-10-13-16-3-10 6Q-6 13-2 10Q0 9 3 10Q8 12 12 4Q5 0 11-6Q7-11 0-7M0-9Q0-15 7-16Q6-10 0-9"/>
    </g>
    <path d="M260 74h8m6 0h8" stroke="#343A46" stroke-width="3.6"/>
    <circle cx="327" cy="74" r="1.7" fill="white"/><circle cx="339" cy="74" r="3.2" fill="#303540"/>

    <!-- MacBook -->
    ${shadow(106,185,97)}
    <rect x="39" y="75" width="134" height="90" rx="10" fill="#121822" stroke="#98A3B2" stroke-width="1.6"/>
    <g clip-path="url(#display)">
      <path fill="url(#ocean)" d="M44 80h124v78H44z"/>
      <path fill="url(#wave)" d="M34 109C97 165 95 65 180 88V170H34Z"/>
      <path fill="url(#ocean)" d="M36 154C98 99 120 169 181 98V170H36Z"/>
      <path fill="url(#wave)" d="M41 158C88 112 103 186 173 118V170H41Z"/>
      <rect x="96" y="76" width="20" height="9" rx="3" fill="#121822"/>
    </g>
    <path d="M39 164h134l16 15q0 6-11 6H34q-11 0-11-6Z" fill="url(#silver)" stroke="#929EAC"/>
    <path d="M39 164h134l16 15H23Z" fill="url(#top)"/>
    <path d="M47 167h118l6 6H41Z" fill="#424C5A"/>
    <path d="M48 170h116" stroke="#B9C0CC" stroke-width="6" stroke-linecap="butt" stroke-dasharray="1 8"/>
    <path d="M88 175h36l3 4H85Z" fill="#B1BACA"/><path d="M92 180h28" stroke="#909AA9" stroke-width="2"/>

    <!-- Linux server -->
    ${shadow(300,243,83)}
    <path d="M237 186l15-16q3-4 10-4h76q7 0 10 4l15 16Z" fill="#707C8C" stroke="#909CAA"/>
    <g transform="translate(236 0)">${rack(211)}${rack(181, true)}</g>

    <!-- Phone -->
    ${shadow(495,191,49)}
    <g transform="rotate(9 495 121)">
      <path d="M460 93v10m0 6v10m70-20v16" stroke="#9699AD" stroke-width="3"/>
      <rect x="461" y="55" width="68" height="132" rx="18" fill="#171B26" stroke="#A6ABBB" stroke-width="2"/>
      <g clip-path="url(#phone)">
        <path fill="url(#dusk)" d="M465 59h60v124h-60z"/>
        <path fill="url(#iris)" d="M455 78C523 86 469 151 540 119V190H455Z"/>
        <path fill="url(#dusk)" d="M459 183C473 126 513 171 532 91V190H459Z"/>
        <path fill="url(#iris)" d="M458 146Q487 151 512 190H458Z"/>
      </g>
      <rect x="484" y="63" width="22" height="6" rx="3" fill="#10121C"/>
      <path d="M485 178h20" stroke="white" stroke-width="2"/>
    </g>
  </svg>`;
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}
