import React from 'react';
import { useDocumentVisibility, useEvent, useInterval, useMediaQuery } from '@reactuses/core';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { YuriLogo } from '@/components/ui/YuriLogo';
import { usePairingQrSession } from '@/hooks/usePairingQrSession';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

type TopologyNodeId = 'phone' | 'channels' | 'local' | 'ssh';

const ROUTE_CYCLE: readonly [TopologyNodeId, TopologyNodeId][] = [
  ['phone', 'local'],
  ['local', 'ssh'],
  ['channels', 'local'],
];

const NODE_PORT: Readonly<Record<TopologyNodeId, { x: number; y: number; side: 'left' | 'right' }>> = {
  phone: { x: 204, y: 66, side: 'left' },
  channels: { x: 204, y: 194, side: 'left' },
  local: { x: 466, y: 66, side: 'right' },
  ssh: { x: 466, y: 194, side: 'right' },
};

const CORE_X = 335;
const CORE_Y = 130;

function buildBranchPath(node: TopologyNodeId, direction: 'toCore' | 'fromCore'): string {
  const { x, y, side } = NODE_PORT[node];
  const c1x = side === 'left' ? x + 56 : x - 56;
  const c2x = side === 'left' ? CORE_X - 72 : CORE_X + 72;
  if (direction === 'toCore') {
    return `M ${x} ${y} C ${c1x} ${y}, ${c2x} ${CORE_Y}, ${CORE_X} ${CORE_Y}`;
  }
  return `M ${CORE_X} ${CORE_Y} C ${c2x} ${CORE_Y}, ${c1x} ${y}, ${x} ${y}`;
}

function buildRoutePath(from: TopologyNodeId, to: TopologyNodeId): string {
  const start = NODE_PORT[from];
  const end = NODE_PORT[to];
  const s1x = start.side === 'left' ? start.x + 56 : start.x - 56;
  const s2x = start.side === 'left' ? CORE_X - 72 : CORE_X + 72;
  const e1x = end.side === 'left' ? CORE_X - 72 : CORE_X + 72;
  const e2x = end.side === 'left' ? end.x + 56 : end.x - 56;
  return `M ${start.x} ${start.y} C ${s1x} ${start.y}, ${s2x} ${CORE_Y}, ${CORE_X} ${CORE_Y} C ${e1x} ${CORE_Y}, ${e2x} ${end.y}, ${end.x} ${end.y}`;
}

const RELEASES_URL = 'https://github.com/yee94/yuri/releases';

function TourPairingPanel({
  onPairedChange,
  pairedDevice,
}: {
  onPairedChange: (deviceName: string | null) => void;
  pairedDevice: string | null;
}): React.ReactElement {
  const { t } = useI18n();
  const session = usePairingQrSession({ active: true });
  const notifyPairedChange = useEvent(onPairedChange);

  React.useEffect(() => {
    if (session.pairedDeviceName) {
      notifyPairedChange(session.pairedDeviceName);
    }
  }, [session.pairedDeviceName, notifyPairedChange]);

  const activeDeviceName = session.pairedDeviceName ?? pairedDevice;
  return (
    <div className="yuri-tour-pair-panel">
      <div className="yuri-tour-pair-head">
        <div>
          <h3>{t('tour.pairDialogTitle')}</h3>
          <p>{t('tour.pairDialogSubtitle')}</p>
        </div>
        {activeDeviceName && (
          <span className="yuri-tour-installed-badge">
            <i className="yuri-tour-live-dot" aria-hidden="true" />
            {activeDeviceName}
          </span>
        )}
      </div>

      {!session.supported ? (
        <div className="yuri-tour-pair-notice" role="status">
          <Icon name="scan-2" className="size-4 shrink-0" />
          <span>{t('tour.pairUnavailable')}</span>
        </div>
      ) : (
        <div className="yuri-tour-pair-body">
          <div className="yuri-tour-qr-box">
            {session.loading ? (
              <div className="yuri-tour-qr-state" role="status" aria-busy="true">
                <Icon name="loader-4" className="size-6 animate-spin" />
                <span>{t('common.loading')}</span>
              </div>
            ) : session.error ? (
              <div className="yuri-tour-qr-state is-error" role="alert">
                <span>{session.error}</span>
                <Button size="xs" variant="secondary" onClick={session.refresh}>
                  <Icon name="refresh" className="size-3.5" />
                  {t('chat.questionDelegate.retry')}
                </Button>
              </div>
            ) : session.qrDataUrl ? (
              <img
                src={session.qrDataUrl}
                alt={t('settings.remoteInstances.clientAuth.qrAlt')}
                className="yuri-tour-qr-img"
              />
            ) : (
              <div className="yuri-tour-qr-state">
                <Icon name="scan-2" className="size-6" />
              </div>
            )}
          </div>

          <div className="yuri-tour-pair-info">
            <div className="yuri-tour-pair-row">
              <span className="yuri-tour-inline-flex">
                <Icon name="connection-relay" className="size-3.5 shrink-0" />
                <span>{t('tour.pairRelayToggle')}</span>
              </span>
              <Switch
                checked={session.includeRelay}
                onCheckedChange={session.setIncludeRelay}
                disabled={!session.relayAvailable || session.loading}
                aria-label={t('tour.pairRelayToggle')}
              />
            </div>

            <p className="yuri-tour-pair-hint">
              {t(
                session.includeRelay
                  ? 'settings.remoteInstances.pairing.anywhere'
                  : 'settings.remoteInstances.pairing.lan',
              )}
            </p>

            {session.fingerprint && (
              <span className="yuri-tour-mono yuri-tour-muted yuri-tour-pair-fingerprint">
                {t('tour.pairFingerprint')} · {session.fingerprint}
              </span>
            )}

            <div className="yuri-tour-pair-actions">
              <a
                className="yuri-tour-ext-link"
                href={RELEASES_URL}
                target="_blank"
                rel="noreferrer"
              >
                {t('tour.pairDownloadApp')}
                <Icon name="external-link" className="size-3" />
              </a>
              {!session.loading && !session.error && (
                <Button size="xs" variant="ghost" onClick={session.refresh}>
                  <Icon name="refresh" className="size-3.5" />
                  {t('session.githubIssuePicker.actions.refresh')}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function TourConnectView({
  pairingOpen,
  onOpenPairing,
  onPairedChange,
  pairedDevice,
}: {
  pairingOpen: boolean;
  onOpenPairing: () => void;
  onPairedChange: (deviceName: string | null) => void;
  pairedDevice: string | null;
}): React.ReactElement {
  const { t } = useI18n();
  const idBase = React.useId();
  const beamGradientId = `${idBase}-beam`;
  const orbitGradientId = `${idBase}-orbit`;
  const coreGlowId = `${idBase}-core-glow`;
  const [routeIdx, setRouteIdx] = React.useState(0);
  const [hoveredRoute, setHoveredRoute] = React.useState<number | null>(null);
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)', false);
  const visible = useDocumentVisibility('visible') !== 'hidden';

  const stepRoute = useEvent(() => {
    setRouteIdx((prev) => (prev + 1) % ROUTE_CYCLE.length);
  });

  const animate = visible && !reducedMotion;
  useInterval(stepRoute, !pairingOpen && animate && hoveredRoute === null ? 3000 : null);

  if (pairingOpen) {
    return <TourPairingPanel onPairedChange={onPairedChange} pairedDevice={pairedDevice} />;
  }

  const activeRouteIndex = hoveredRoute ?? (routeIdx % ROUTE_CYCLE.length);
  const [litFrom, litTo] = ROUTE_CYCLE[activeRouteIndex];
  const isNodeLit = (node: TopologyNodeId) => (animate || hoveredRoute !== null) && (litFrom === node || litTo === node);
  const nodeLabel = (node: TopologyNodeId): string => {
    if (node === 'phone') return pairedDevice ?? t('tour.connectNodePhone');
    if (node === 'channels') return t('tour.connectNodeChannels');
    if (node === 'local') return t('tour.connectNodeLocal');
    return t('tour.connectNodeSsh');
  };

  const forwardPath = buildRoutePath(litFrom, litTo);
  const returnPath = buildRoutePath(litTo, litFrom);
  const allBranches: readonly TopologyNodeId[] = ['phone', 'channels', 'local', 'ssh'];

  return (
    <div className="yuri-tour-connect-wrap">
      <div className="yuri-tour-connect-head">
        <div className="yuri-tour-head">
          <h2 className="yuri-tour-h2">{t(pairedDevice ? 'tour.connectHeadingLinked' : 'tour.connectHeading')}</h2>
          <p className="yuri-tour-desc">{t(pairedDevice ? 'tour.connectSubtitleLinked' : 'tour.connectSubtitle')}</p>
        </div>
        <div key={activeRouteIndex} className="yuri-tour-net-telemetry" aria-hidden="true">
          <i className="yuri-tour-net-pulse-dot" />
          <span>{nodeLabel(litFrom)} ↔ {nodeLabel(litTo)}</span>
        </div>
      </div>

      {/* Spatial Optical E2EE Relay Arena */}
      <div
        className="yuri-tour-relay-arena"
        onMouseLeave={() => setHoveredRoute(null)}
      >
        {/* Precision SVG Orbital Radar & Exact Node-to-Core Waveguides */}
        <svg
          className="yuri-tour-relay-svg"
          viewBox="0 0 670 268"
          preserveAspectRatio="none"
          fill="none"
          aria-hidden="true"
        >
          <defs>
            <radialGradient id={coreGlowId} cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.26" />
              <stop offset="48%" stopColor="#34d399" stopOpacity="0.1" />
              <stop offset="100%" stopColor="#050508" stopOpacity="0" />
            </radialGradient>
            <linearGradient id={beamGradientId} gradientUnits="userSpaceOnUse" x1="204" y1="130" x2="466" y2="130">
              <stop offset="0%" stopColor="#38bdf8" />
              <stop offset="50%" stopColor="#6ee7b7" />
              <stop offset="100%" stopColor="#818cf8" />
            </linearGradient>
            <linearGradient id={orbitGradientId} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.52" />
              <stop offset="50%" stopColor="#34d399" stopOpacity="0.16" />
              <stop offset="100%" stopColor="#a78bfa" stopOpacity="0.46" />
            </linearGradient>
          </defs>

          {/* Ambient spotlight centered on the E2EE Vault Core */}
          <circle cx={CORE_X} cy={CORE_Y} r="138" fill={`url(#${coreGlowId})`} />

          {/* Concentric orbital radar guides & precision crosshair ticks */}
          <ellipse cx={CORE_X} cy={CORE_Y} rx="188" ry="104" className="yuri-tour-radar-ellipse" />
          <circle cx={CORE_X} cy={CORE_Y} r="88" className="yuri-tour-radar-ring is-dashed" />
          <circle
            cx={CORE_X}
            cy={CORE_Y}
            r="60"
            stroke={`url(#${orbitGradientId})`}
            strokeWidth="1"
            className="yuri-tour-radar-ring is-spin"
            strokeDasharray="16 8 4 8"
          />
          <g className="yuri-tour-radar-ticks">
            <line x1={CORE_X} y1="22" x2={CORE_X} y2="34" />
            <line x1={CORE_X} y1="226" x2={CORE_X} y2="238" />
            <line x1="231" y1={CORE_Y} x2="241" y2={CORE_Y} />
            <line x1="429" y1={CORE_Y} x2="439" y2={CORE_Y} />
          </g>

          {/* Persistent dormant fiber conduits from every endpoint into the E2EE Core */}
          {allBranches.map((node) => (
            <path
              key={node}
              d={buildBranchPath(node, 'toCore')}
              className="yuri-tour-conduit-base"
            />
          ))}

          {/* Active illuminated route flowing cleanly through the central E2EE Core */}
          <path
            d={forwardPath}
            stroke={`url(#${beamGradientId})`}
            strokeWidth="7"
            strokeOpacity="0.16"
            strokeLinecap="round"
            fill="none"
          />
          <path
            d={forwardPath}
            stroke={`url(#${beamGradientId})`}
            strokeWidth="1.9"
            strokeLinecap="round"
            fill="none"
            className="yuri-tour-conduit-hot"
          />

          {/* Endpoint port anchors directly on the SVG waveguide tips */}
          {allBranches.map((node) => {
            const pt = NODE_PORT[node];
            const lit = isNodeLit(node);
            return (
              <g key={`pt-${node}`}>
                {lit && (
                  <circle
                    cx={pt.x}
                    cy={pt.y}
                    r="7"
                    fill="none"
                    stroke="#38bdf8"
                    strokeOpacity="0.38"
                    strokeWidth="1"
                  />
                )}
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={lit ? 3.5 : 2.5}
                  fill={lit ? '#7dd3fc' : '#1e2436'}
                  stroke={lit ? '#e0f2fe' : 'rgba(255,255,255,0.22)'}
                  strokeWidth="1"
                />
              </g>
            );
          })}

          {/* Bidirectional encrypted light packets traversing from -> E2EE Core -> to */}
          {animate && (
            <>
              <circle r="3.4" fill="#7dd3fc" className="yuri-tour-fiber-dot">
                <animateMotion key={`fwd-${activeRouteIndex}`} dur="1.75s" repeatCount="indefinite" path={forwardPath} />
              </circle>
              <circle r="2.4" fill="#6ee7b7" className="yuri-tour-fiber-dot">
                <animateMotion key={`ret-${activeRouteIndex}`} dur="2.35s" repeatCount="indefinite" path={returnPath} />
              </circle>
            </>
          )}
        </svg>

        {/* Left Column Endpoints: Phone + Channels */}
        <div className="yuri-tour-relay-col is-left">
          <button
            type="button"
            className={cn(
              'yuri-tour-device-node is-clickable is-node-phone',
              (isNodeLit('phone') || Boolean(pairedDevice)) && 'is-lit',
            )}
            onMouseEnter={() => setHoveredRoute(0)}
            onFocus={() => setHoveredRoute(0)}
            onBlur={() => setHoveredRoute(null)}
            onClick={onOpenPairing}
          >
            <span className="yuri-tour-phone-bezel" aria-hidden="true">
              <i className="yuri-tour-phone-notch" />
              <span className="yuri-tour-phone-screen">
                {pairedDevice ? (
                  <Icon name="check" className="size-3 text-emerald-300" />
                ) : (
                  <Icon name="scan-2" className="size-3 text-sky-300" />
                )}
              </span>
            </span>
            <div className="min-w-0 flex-1">
              <strong className="yuri-tour-trunc">{pairedDevice ?? t('tour.connectNodePhone')}</strong>
              <small className="yuri-tour-trunc">
                {pairedDevice ? t('tour.connectNodePairedSub') : t('tour.connectNodePhoneSub')}
              </small>
            </div>
            <Icon name="arrow-right-s" className="yuri-tour-node-chevron size-3.5 shrink-0" />
          </button>

          <button
            type="button"
            className={cn(
              'yuri-tour-device-node is-node-channels',
              isNodeLit('channels') && 'is-lit',
            )}
            onMouseEnter={() => setHoveredRoute(2)}
            onFocus={() => setHoveredRoute(2)}
            onBlur={() => setHoveredRoute(null)}
            onClick={() => setRouteIdx(2)}
          >
            <span className="yuri-tour-net-ico is-node-channels" aria-hidden="true">
              <Icon name="chat-4" className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <strong className="yuri-tour-trunc">{t('tour.connectNodeChannels')}</strong>
              <small className="yuri-tour-trunc">{t('tour.connectNodeChannelsSub')}</small>
            </div>
            <span className="yuri-tour-signal-bars" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          </button>
        </div>

        {/* Centerpiece: Sculptural E2EE Cryptographic Relay Core */}
        <div className="yuri-tour-relay-center">
          <div className={cn('yuri-tour-e2ee-core', animate && 'is-alive')}>
            <span className="yuri-tour-e2ee-sonar" aria-hidden="true" />
            <span className="yuri-tour-e2ee-vault">
              <Icon name="shield-check" className="size-5 text-emerald-300" />
              <span className="yuri-tour-e2ee-code">E2EE</span>
            </span>
          </div>
          <div className="yuri-tour-e2ee-caption">
            <i className="yuri-tour-live-dot" aria-hidden="true" />
            <span>{t('tour.connectTunnelLabel')}</span>
          </div>
          <div className="yuri-tour-route-dots" role="tablist" aria-label={t('tour.connectTunnelLabel')}>
            {ROUTE_CYCLE.map(([from, to], idx) => {
              const on = activeRouteIndex === idx;
              return (
                <button
                  key={`${from}-${to}`}
                  type="button"
                  role="tab"
                  aria-selected={on}
                  aria-label={`${nodeLabel(from)} - ${nodeLabel(to)}`}
                  className={cn('yuri-tour-route-dot', on && 'is-on')}
                  onClick={() => {
                    setHoveredRoute(null);
                    setRouteIdx(idx);
                  }}
                />
              );
            })}
          </div>
        </div>

        {/* Right Column Endpoints: This Computer (Yuri Host) + SSH Hosts */}
        <div className="yuri-tour-relay-col is-right">
          <button
            type="button"
            className={cn(
              'yuri-tour-device-node is-node-local',
              isNodeLit('local') && 'is-lit',
            )}
            onMouseEnter={() => setHoveredRoute(0)}
            onFocus={() => setHoveredRoute(0)}
            onBlur={() => setHoveredRoute(null)}
            onClick={() => setRouteIdx(0)}
          >
            <span className="yuri-tour-host-badge" aria-hidden="true">
              <YuriLogo width={18} height={18} />
              <i className="yuri-tour-host-led" />
            </span>
            <div className="min-w-0 flex-1">
              <strong className="yuri-tour-trunc">{t('tour.connectNodeLocal')}</strong>
              <small className="yuri-tour-trunc">Yuri + OpenCode</small>
            </div>
          </button>

          <button
            type="button"
            className={cn(
              'yuri-tour-device-node is-node-ssh',
              isNodeLit('ssh') && 'is-lit',
            )}
            onMouseEnter={() => setHoveredRoute(1)}
            onFocus={() => setHoveredRoute(1)}
            onBlur={() => setHoveredRoute(null)}
            onClick={() => setRouteIdx(1)}
          >
            <span className="yuri-tour-net-ico is-node-ssh" aria-hidden="true">
              <Icon name="server" className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <strong className="yuri-tour-trunc">{t('tour.connectNodeSsh')}</strong>
              <small className="yuri-tour-trunc">SSH</small>
            </div>
            <span className="yuri-tour-rack-leds" aria-hidden="true">
              <i />
              <i />
            </span>
          </button>
        </div>
      </div>

      {/* Architectural Hairline-Divided Spec Rail (no boxed-card monotony) */}
      <div className="yuri-tour-spec-rail">
        <div className="yuri-tour-spec-item is-s-e2ee">
          <div className="yuri-tour-spec-head">
            <span className="yuri-tour-spec-ico is-s-e2ee" aria-hidden="true">
              <Icon name="shield-check" className="size-3.5" />
            </span>
            <strong>{t('tour.connectPillarE2eeTitle')}</strong>
            <span className="yuri-tour-spec-idx font-mono" aria-hidden="true">01</span>
          </div>
          <p>{t('tour.connectPillarE2eeDesc')}</p>
        </div>

        <div className="yuri-tour-spec-item is-s-qr">
          <div className="yuri-tour-spec-head">
            <span className="yuri-tour-spec-ico is-s-qr" aria-hidden="true">
              <Icon name="scan-2" className="size-3.5" />
            </span>
            <strong>{t('tour.connectPillarNoAccountTitle')}</strong>
            <span className="yuri-tour-spec-idx font-mono" aria-hidden="true">02</span>
          </div>
          <p>{t('tour.connectPillarNoAccountDesc')}</p>
        </div>

        <div className="yuri-tour-spec-item is-s-sync">
          <div className="yuri-tour-spec-head">
            <span className="yuri-tour-spec-ico is-s-sync" aria-hidden="true">
              <Icon name="devices-connected" className="size-3.5" />
            </span>
            <strong>{t('tour.connectPillarSyncTitle')}</strong>
            <span className="yuri-tour-spec-idx font-mono" aria-hidden="true">03</span>
          </div>
          <p>{t('tour.connectPillarSyncDesc')}</p>
        </div>
      </div>
    </div>
  );
}
