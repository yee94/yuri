import React from 'react';
import { useEvent, useInterval } from '@reactuses/core';
import QRCode from 'qrcode';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import type { RemoteClientRecord } from '@/lib/api/types';
import {
  buildPairingConnectionPayload,
  encodePairingConnectionPayload,
  type PairingEndpointCandidate,
} from '@/lib/connectionPayload';
import {
  DEFAULT_PAIRING_RELAY_URL,
  normalizePairingRelayUrl,
  readPairingRelayUrlPreference,
} from '@/lib/pairingRelayPreference';
import {
  getRuntimeGeneration,
  getRuntimeKey,
  getRuntimeTransportIdentity,
  subscribeRuntimeEndpointChanged,
} from '@/lib/runtime-switch';

const POLL_INTERVAL_MS = 2_500;

type UsePairingQrSessionOptions = {
  active: boolean;
};

export type UsePairingQrSessionResult = {
  supported: boolean;
  includeRelay: boolean;
  setIncludeRelay: (next: boolean) => void;
  relayAvailable: boolean;
  qrDataUrl: string | null;
  fingerprint: string | null;
  pairingCode: string | null;
  loading: boolean;
  error: string | null;
  pairedDeviceName: string | null;
  refresh: () => void;
};

type ActiveFlightContext = {
  flightId: number;
  pairingId: string;
  generation: number;
  transport: string;
};

const readRuntimeStamp = (): string =>
  `${getRuntimeGeneration()}:${getRuntimeTransportIdentity()}`;

const resolvePairedDeviceName = (client: RemoteClientRecord): string =>
  client.deviceName?.trim()
  || client.label?.trim()
  || client.devicePlatform?.trim()
  || client.id;

export const usePairingQrSession = ({ active }: UsePairingQrSessionOptions): UsePairingQrSessionResult => {
  const { clientAuth } = useRuntimeAPIs();
  const supported = Boolean(clientAuth?.getPairingTransports && clientAuth?.createPairingSession);

  const [includeRelayPref, setIncludeRelayPref] = React.useState(true);
  const [relayAvailable, setRelayAvailable] = React.useState(false);
  const [qrDataUrl, setQrDataUrl] = React.useState<string | null>(null);
  const [fingerprint, setFingerprint] = React.useState<string | null>(null);
  const [pairingCode, setPairingCode] = React.useState<string | null>(null);
  const [pairingId, setPairingId] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [pairedDeviceName, setPairedDeviceName] = React.useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = React.useState(0);
  const [runtimeStamp, setRuntimeStamp] = React.useState(readRuntimeStamp);

  const flightIdRef = React.useRef(0);
  const pollInFlightRef = React.useRef(false);
  const activeFlightRef = React.useRef<ActiveFlightContext | null>(null);

  React.useEffect(() => subscribeRuntimeEndpointChanged(() => {
    const next = readRuntimeStamp();
    setRuntimeStamp((prev) => (prev === next ? prev : next));
  }), []);

  React.useEffect(() => {
    if (!active || !supported || !clientAuth?.getPairingTransports || !clientAuth?.createPairingSession) {
      flightIdRef.current += 1;
      activeFlightRef.current = null;
      pollInFlightRef.current = false;
      setLoading(false);
      setError(null);
      setQrDataUrl(null);
      setFingerprint(null);
      setPairingCode(null);
      setPairingId(null);
      setPairedDeviceName(null);
      if (!supported) setRelayAvailable(false);
      return;
    }

    let cancelled = false;
    const flightId = ++flightIdRef.current;
    const capturedGeneration = getRuntimeGeneration();
    const capturedTransport = getRuntimeTransportIdentity();
    const isStale = () =>
      cancelled
      || flightIdRef.current !== flightId
      || getRuntimeGeneration() !== capturedGeneration
      || getRuntimeTransportIdentity() !== capturedTransport;

    activeFlightRef.current = null;
    pollInFlightRef.current = false;
    setLoading(true);
    setError(null);
    setQrDataUrl(null);
    setFingerprint(null);
    setPairingCode(null);
    setPairingId(null);
    setPairedDeviceName(null);

    void (async () => {
      try {
        const remoteHost = getRuntimeKey() !== 'local';
        const transports = await clientAuth.getPairingTransports();
        if (isStale()) return;

        const isRelayAvailable = Boolean(transports.relayAvailable);
        setRelayAvailable(isRelayAvailable);

        const effectiveIncludeRelay = includeRelayPref && isRelayAvailable;
        const primaryRelayUrl = normalizePairingRelayUrl(transports.relayUrl);
        const locallySavedRelayUrl = remoteHost ? null : readPairingRelayUrlPreference();
        const effectiveRelayUrl = effectiveIncludeRelay
          ? (
              (transports.relayUrlLocked || remoteHost
                ? primaryRelayUrl
                : locallySavedRelayUrl || primaryRelayUrl)
              || DEFAULT_PAIRING_RELAY_URL
            )
          : null;

        let serverUrl: string | undefined;
        let includeDirect = true;
        if (effectiveIncludeRelay) {
          if (transports.lan) {
            serverUrl = transports.lan;
            includeDirect = true;
          } else {
            serverUrl = undefined;
            includeDirect = false;
          }
        } else {
          serverUrl = transports.lan ?? transports.local ?? undefined;
          includeDirect = true;
        }

        const label = transports.serverName?.trim() || undefined;
        const { pairing, server } = await clientAuth.createPairingSession({
          label,
          allowedClientKinds: ['mobile', 'desktop'],
          serverUrl,
          includeRelay: effectiveIncludeRelay,
          includeDirect,
          ...(effectiveRelayUrl ? { relayUrl: effectiveRelayUrl } : {}),
        });
        if (isStale()) return;

        const payload = buildPairingConnectionPayload({
          pairingId: pairing.id,
          secret: pairing.secret,
          label: label || server.label,
          fingerprint: pairing.fingerprint ?? undefined,
          expiresAt: pairing.expiresAt,
          candidates: server.candidates as unknown as PairingEndpointCandidate[],
        });
        const encoded = encodePairingConnectionPayload(payload);
        const dataUrl = await QRCode.toDataURL(encoded, {
          width: 1024,
          margin: 2,
          errorCorrectionLevel: 'L',
        });
        if (isStale()) return;

        activeFlightRef.current = {
          flightId,
          pairingId: pairing.id,
          generation: capturedGeneration,
          transport: capturedTransport,
        };
        setPairingId(pairing.id);
        setFingerprint(pairing.fingerprint?.trim() || null);
        setPairingCode(encoded);
        setQrDataUrl(dataUrl);
        setLoading(false);
      } catch (err) {
        if (isStale()) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      flightIdRef.current += 1;
      activeFlightRef.current = null;
      pollInFlightRef.current = false;
    };
  }, [active, supported, clientAuth, includeRelayPref, refreshNonce, runtimeStamp]);

  const pollRedemption = useEvent(async () => {
    const ctx = activeFlightRef.current;
    if (!active || !ctx || !clientAuth?.listClients || pollInFlightRef.current) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (
      flightIdRef.current !== ctx.flightId
      || getRuntimeGeneration() !== ctx.generation
      || getRuntimeTransportIdentity() !== ctx.transport
    ) {
      return;
    }

    pollInFlightRef.current = true;
    try {
      const clients = await clientAuth.listClients();
      if (
        activeFlightRef.current !== ctx
        || flightIdRef.current !== ctx.flightId
        || getRuntimeGeneration() !== ctx.generation
        || getRuntimeTransportIdentity() !== ctx.transport
      ) {
        return;
      }
      const redeemed = clients.find(
        (client) => client.pairingId === ctx.pairingId && !client.revokedAt,
      );
      if (redeemed) {
        setPairedDeviceName(resolvePairedDeviceName(redeemed));
      }
    } catch {
      // Silent polling must not clear the live QR or surface transient errors.
    } finally {
      if (activeFlightRef.current === ctx) pollInFlightRef.current = false;
    }
  });

  const shouldPoll = active
    && supported
    && Boolean(clientAuth?.listClients)
    && Boolean(pairingId)
    && !pairedDeviceName
    && !loading;

  useInterval(pollRedemption, shouldPoll ? POLL_INTERVAL_MS : null);

  const setIncludeRelay = useEvent((next: boolean) => {
    setIncludeRelayPref((prev) => (prev === next ? prev : next));
  });

  const refresh = useEvent(() => {
    if (!active || !supported) return;
    setRefreshNonce((prev) => prev + 1);
  });

  return {
    supported,
    includeRelay: relayAvailable && includeRelayPref,
    setIncludeRelay,
    relayAvailable,
    qrDataUrl,
    fingerprint,
    pairingCode,
    loading,
    error,
    pairedDeviceName,
    refresh,
  };
};
