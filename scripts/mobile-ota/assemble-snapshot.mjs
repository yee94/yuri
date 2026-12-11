#!/usr/bin/env node
/**
 * Assemble a deployable OTA snapshot directory from a Capgo zip + channel metadata.
 *
 * Writes:
 *   <out>/ota/bundles/<bundleId>.zip
 *   <out>/ota/channels/<channel>.json
 *   <out>/ota/channels/<other>.json   (full-snapshot mirror)
 *   <out>/ota-meta.json
 *
 * Fetches live channel manifests from OTA_BASE_URL (EdgeOne in CI).
 * 404 → start generation 1 with empty rollbacks.
 * Other HTTP errors → abort (never silently reset a live channel).
 *
 * FULL-SNAPSHOT: every deploy replaces static output, so the snapshot always
 * includes BOTH channel manifests and all referenced bundles.
 */
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import { readAssetZipMetadata } from '../zip-assets.mjs'
import { promoteStableToBeta } from './channel-promotion.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../..')

// CI reads the live EdgeOne deployment before preparing the next snapshot.
const DEFAULT_OTA_BASE = ''
const BUNDLE_ID_PATTERN = /^[0-9a-f]{16}$/
const ALLOWED_CHANNELS = new Set(['beta', 'stable'])

const { parseOtaManifest, selectOtaMajor, mergeOtaMajor } = await import(
  pathToFileURL(path.join(ROOT, 'deploy/update-service/lib/ota-manifest.js')).href
)
const { compareReleaseVersions, parseReleaseVersion } = await import(
  pathToFileURL(path.join(ROOT, 'deploy/update-service/lib/semver.js')).href
)
const { otaBundleReleaseUrl } = await import(
  pathToFileURL(path.join(ROOT, 'deploy/update-service/lib/ota-bundle-release.js')).href
)

function parseArgs(argv) {
  const out = {
    distDir: null,
    version: null,
    channel: 'beta',
    zip: null,
    checksum: null,
    sessionKey: null,
    out: null,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      const v = argv[++i]
      if (v === undefined) throw new Error(`${arg} requires a value`)
      return v
    }
    switch (arg) {
      case '--dist-dir':
        out.distDir = next()
        break
      case '--version':
        out.version = next()
        break
      case '--channel':
        out.channel = next()
        break
      case '--zip':
        out.zip = next()
        break
      case '--desktop-zip':
        out.desktopZip = next()
        break
      case '--desktop-ota-only':
        out.desktopOtaOnly = true
        break
      case '--checksum':
        out.checksum = next()
        break
      case '--session-key':
        out.sessionKey = next()
        break
      case '--out':
        out.out = next()
        break
      case '--help':
      case '-h':
        console.log(
          'Usage: node scripts/mobile-ota/assemble-snapshot.mjs --zip <mobile.zip> --desktop-zip <desktop.zip> --version <semver> --checksum <hex> --out <dir> [--desktop-ota-only] [--channel beta|stable] [--session-key <key>] [--dist-dir <dir>]',
        )
        process.exit(0)
        break
      default:
        throw new Error(`Unknown argument: ${arg}`)
    }
  }
  if (!out.zip || !out.version || !out.checksum || !out.out) {
    throw new Error('--zip, --version, --checksum, and --out are required')
  }
  if (!ALLOWED_CHANNELS.has(out.channel)) {
    throw new Error(`--channel must be beta or stable (got "${out.channel}")`)
  }
  // Encrypted bundles carry the opaque encrypted checksum from the Capgo CLI;
  // plain bundles must be 64-char hex (optionally sha256:-prefixed) because the
  // native plugin compares this value verbatim against its own hex digest.
  if (out.sessionKey) {
    if (typeof out.checksum !== 'string' || out.checksum.trim().length === 0) {
      throw new Error('--checksum must be the encrypted checksum string when --session-key is used')
    }
    out.checksum = out.checksum.trim()
  } else {
    const raw = out.checksum.trim().toLowerCase()
    const stripped = raw.startsWith('sha256:') ? raw.slice('sha256:'.length) : raw
    if (!/^[0-9a-f]{64}$/.test(stripped)) {
      throw new Error('--checksum must be 64-char hex (optionally sha256:-prefixed)')
    }
    out.checksum = stripped
  }
  return out
}

function readShellApiVersion() {
  const configPath = path.join(ROOT, 'packages/mobile/capacitor.config.ts')
  if (!existsSync(configPath)) return 2
  const source = readFileSync(configPath, 'utf8')
  const match = source.match(/shellApiVersion\s*[:=]\s*(\d+)/)
  if (!match || Number(match[1]) < 2) throw new Error('Yuri publishing requires native shellApiVersion >= 2')
  return Number(match[1])
}

function sha256FileHex(filePath) {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex')
}

function emptyManifest(channel) {
  return {
    schemaVersion: 1,
    channel,
    generation: 0,
    activeBundle: null,
    nativeTargets: {},
    rollbackBundleIds: [],
  }
}

function otherChannel(channel) {
  return channel === 'beta' ? 'stable' : 'beta'
}

async function fetchProductionManifest(baseUrl, channel) {
  const url = `${baseUrl.replace(/\/$/, '')}/ota/channels/${channel}.json`
  let response
  try {
    response = await fetch(url, { headers: { Accept: 'application/json' } })
  } catch (error) {
    throw new Error(`Failed to fetch ${url}: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (response.status === 404) {
    return { kind: 'missing', manifest: emptyManifest(channel) }
  }
  if (!response.ok) {
    throw new Error(`Aborting: production channel fetch returned HTTP ${response.status} for ${url}`)
  }

  const body = await response.json()
  if (!body || typeof body !== 'object') {
    throw new Error(`Aborting: production channel manifest is not a JSON object (${url})`)
  }
  const parsed = parseOtaManifest(body)
  if (!parsed.ok) {
    throw new Error(`Aborting: production channel manifest invalid (${url}): ${parsed.errors.join('; ')}`)
  }
  if (parsed.manifest.channel !== channel) {
    throw new Error(`Aborting: production channel field mismatch (${url}): expected ${channel}, got ${parsed.manifest.channel}`)
  }
  // Preserve optional minShellReleaseVersion from the raw body when the
  // schema/parser (parallel lane) has not yet echoed it into parsed.manifest.
  const rawGate = body.activeBundle?.minShellReleaseVersion
  if (
    typeof rawGate === 'string'
    && rawGate !== ''
    && parsed.manifest.activeBundle
    && parsed.manifest.activeBundle.minShellReleaseVersion === undefined
  ) {
    parsed.manifest.activeBundle.minShellReleaseVersion = rawGate
  }
  return { kind: 'ok', manifest: parsed.manifest }
}

async function downloadBundle(baseUrl, bundleId, destPath) {
  let response = await fetch(otaBundleReleaseUrl(bundleId, process.env.OTA_BUNDLE_BASE_URL || undefined))
  // Bundles published before the release store existed are still on the origin
  // until the first release-backed snapshot uploads them.
  if (response.status === 404) {
    await response.body?.cancel()
    response = await fetch(`${baseUrl.replace(/\/$/, '')}/ota/bundles/${bundleId}.zip`)
  }
  if (!response.ok) {
    throw new Error(`Failed to download rollback bundle ${bundleId}: HTTP ${response.status}`)
  }
  mkdirSync(path.dirname(destPath), { recursive: true })
  if (!response.body) {
    writeFileSync(destPath, Buffer.from(await response.arrayBuffer()))
    return
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destPath))
}

/** Fetch active + rollback zips for a channel manifest into bundlesDir (skip existing). */
async function ensureChannelBundles(manifest, baseUrl, bundlesDir) {
  for (const release of Object.values(manifest.majorReleases ?? {})) {
    await ensureChannelBundles(release, baseUrl, bundlesDir)
  }
  const ids = []
  if (manifest.activeBundle?.desktop?.bundleId) ids.push(manifest.activeBundle.desktop.bundleId)
  for (const bundle of Object.values(manifest.rollbackBundles ?? {})) {
    if (bundle.desktop?.bundleId) ids.push(bundle.desktop.bundleId)
  }
  if (manifest.activeBundle?.bundleId) ids.push(manifest.activeBundle.bundleId)
  if (Array.isArray(manifest.rollbackBundleIds)) {
    for (const id of manifest.rollbackBundleIds) {
      if (typeof id === 'string' && BUNDLE_ID_PATTERN.test(id)) ids.push(id)
    }
  }
  for (const id of [...new Set(ids)]) {
    const dest = path.join(bundlesDir, `${id}.zip`)
    if (existsSync(dest)) continue
    await downloadBundle(baseUrl, id, dest)
  }
}

/**
 * Mirror the OTHER channel into the snapshot so a full static replace does not
 * delete it. Stable publishes also advance older beta lanes to the stable bundle.
 * 404 → start an empty lane; other errors → abort; success → validate + write.
 */
async function mirrorOtherChannel(baseUrl, targetManifest, otherCatalog, channelsDir, bundlesDir) {
  const other = otherChannel(targetManifest.channel)
  const manifest = targetManifest.channel === 'stable'
    ? promoteStableToBeta(targetManifest, otherCatalog.manifest)
    : otherCatalog.manifest
  const parsed = parseOtaManifest(manifest)
  if (!parsed.ok) throw new Error(parsed.errors.join('; '))
  writeFileSync(
    path.join(channelsDir, `${other}.json`),
    `${JSON.stringify(manifest, null, 2)}\n`,
  )
  await ensureChannelBundles(manifest, baseUrl, bundlesDir)
  return { other, kind: otherCatalog.kind, generation: manifest.generation }
}

/**
 * Carry forward legacy platforms.*.minNativeBuild for schema compatibility.
 * New publishes no longer raise this field; the shell gate is
 * activeBundle.minShellReleaseVersion (see resolveMinShellReleaseVersion).
 */
function carryForwardMinNativeBuild(previousActive, platform) {
  const prev = previousActive?.platforms?.[platform]?.minNativeBuild
  if (Number.isInteger(prev) && prev >= 1) return prev
  return 1
}

/**
 * Optional MIN_SHELL_RELEASE_VERSION env: when set (non-empty), write
 * activeBundle.minShellReleaseVersion. Must be a parseable release version
 * (`X.Y.Z` or `X.Y.Z-beta.N`). Absent/empty → carry forward previous active
 * gate (so mode:ota web publishes do not wipe a native-mode floor); if neither
 * side has a value, omit the field (no shell gate).
 */
function resolveMinShellReleaseVersion(previousActive) {
  const fromEnv = process.env.MIN_SHELL_RELEASE_VERSION
  if (fromEnv !== undefined && fromEnv !== '') {
    const parsed = parseReleaseVersion(fromEnv)
    if (!parsed) {
      throw new Error(
        `MIN_SHELL_RELEASE_VERSION must be a release version (X.Y.Z or X.Y.Z-beta.N), got "${fromEnv}"`,
      )
    }
    return fromEnv.trim().replace(/^v/i, '')
  }
  const prev = previousActive?.minShellReleaseVersion
  if (typeof prev === 'string' && prev !== '' && parseReleaseVersion(prev)) {
    return prev
  }
  return null
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const baseUrl = process.env.OTA_BASE_URL || DEFAULT_OTA_BASE
  if (!baseUrl) throw new Error('Release blocked: configure OTA_BASE_URL with a verified Yuri update origin')
  const rolloutPercent = Number.parseInt(process.env.ROLLOUT_PERCENT ?? '100', 10)
  if (!Number.isInteger(rolloutPercent) || rolloutPercent < 0 || rolloutPercent > 100) {
    throw new Error('ROLLOUT_PERCENT must be an integer from 0 to 100')
  }

  const zipPath = path.resolve(args.zip)
  if (!existsSync(zipPath)) throw new Error(`Zip not found: ${zipPath}`)

  const zipHash = sha256FileHex(zipPath)
  const bundleId = zipHash.slice(0, 16)
  if (!BUNDLE_ID_PATTERN.test(bundleId)) {
    throw new Error(`Computed bundleId is invalid: ${bundleId}`)
  }
  const size = readFileSync(zipPath).byteLength

  const releaseMajor = parseReleaseVersion(args.version)?.major
  if (releaseMajor === undefined) throw new Error('--version must be a release version')
  const { manifest: catalog } = await fetchProductionManifest(baseUrl, args.channel)
  const previous = selectOtaMajor(catalog, releaseMajor) ?? emptyManifest(args.channel)
  const previousGeneration = Number.isInteger(previous.generation) ? previous.generation : 0
  const generation = previousGeneration + 1
  const previousActive = previous.activeBundle ?? null
  if (previousActive?.releaseVersion) {
    const comparison = compareReleaseVersions(args.version, previousActive.releaseVersion)
    if (comparison !== null && comparison < 0) {
      throw new Error(
        `Refusing to publish OTA ${args.version} older than active ${previousActive.releaseVersion}`,
      )
    }
  }

  const rollbackBundleIds = []
  if (previousActive?.bundleId) rollbackBundleIds.push(previousActive.bundleId)
  if (Array.isArray(previous.rollbackBundleIds)) {
    for (const id of previous.rollbackBundleIds) {
      if (typeof id === 'string' && BUNDLE_ID_PATTERN.test(id) && !rollbackBundleIds.includes(id)) {
        rollbackBundleIds.push(id)
      }
    }
  }
  const trimmedRollbacks = rollbackBundleIds.slice(0, 2)

  const minShellApiVersion = readShellApiVersion()
  const activeBundle = {
    applicationId: 'com.yee94.yuri',
    bundleId,
    releaseVersion: args.version,
    url: `/ota/bundles/${bundleId}.zip`,
    size,
    checksum: args.checksum,
    rolloutPercent,
    rolloutSalt: `${args.channel}-${generation}`,
    minShellApiVersion,
    platforms: {
      ios: {
        minNativeBuild: carryForwardMinNativeBuild(previousActive, 'ios'),
      },
      android: {
        minNativeBuild: carryForwardMinNativeBuild(previousActive, 'android'),
      },
    },
  }
  const minShellReleaseVersion = resolveMinShellReleaseVersion(previousActive)
  if (minShellReleaseVersion) {
    activeBundle.minShellReleaseVersion = minShellReleaseVersion
  }
  if (args.sessionKey) {
    activeBundle.sessionKey = args.sessionKey
  }

  if (!args.desktopZip) throw new Error('--desktop-zip is required for shared desktop/mobile OTA publishing')
  const desktopZip = path.resolve(args.desktopZip)
  const desktopChecksum = sha256FileHex(desktopZip)
  const desktopMetadata = readAssetZipMetadata(desktopZip)
  if (desktopMetadata.applicationId !== 'dev.yuri.desktop' || desktopMetadata.shellApiVersion !== 2) {
    throw new Error('Desktop OTA requires dev.yuri.desktop native identity and shellApiVersion 2')
  }
  if (desktopMetadata.releaseVersion !== args.version) throw new Error('Desktop OTA version must match release version')
  const otherCatalog = await fetchProductionManifest(baseUrl, otherChannel(args.channel))
  const otherRelease = selectOtaMajor(otherCatalog.manifest, releaseMajor)
  const matchingDesktops = [previousActive?.desktop, otherRelease?.activeBundle?.desktop]
    .filter((d) => d?.applicationId === desktopMetadata.applicationId
      && d.minShellApiVersion === desktopMetadata.shellApiVersion
      && d.shellFingerprint === desktopMetadata.shellFingerprint
      && compareReleaseVersions(d.minShellReleaseVersion, args.version) <= 0)
    .sort((a, b) => compareReleaseVersions(a.minShellReleaseVersion, b.minShellReleaseVersion))
  const previousDesktop = matchingDesktops[0]
  const sameShell = Boolean(previousDesktop)
  if (args.desktopOtaOnly && !sameShell) throw new Error('Desktop shell/backend changed: publish a v* installer release first')
  activeBundle.desktop = {
    applicationId: desktopMetadata.applicationId,
    minShellApiVersion: desktopMetadata.shellApiVersion,
    bundleId: desktopChecksum.slice(0, 16),
    url: `/ota/bundles/${desktopChecksum.slice(0, 16)}.zip`,
    size: readFileSync(desktopZip).byteLength,
    checksum: desktopChecksum,
    shellFingerprint: desktopMetadata.shellFingerprint,
    minShellReleaseVersion: sameShell ? previousDesktop.minShellReleaseVersion : args.version,
  }
  if (activeBundle.desktop.size > 24 * 1024 * 1024) throw new Error('Desktop OTA exceeds hosting size limit')

  let nextManifest = mergeOtaMajor(catalog, {
    schemaVersion: 1,
    channel: args.channel,
    generation,
    activeBundle,
    nativeTargets: previous.nativeTargets && typeof previous.nativeTargets === 'object'
      ? { ...previous.nativeTargets }
      : {},
    rollbackBundleIds: trimmedRollbacks,
    rollbackBundles: Object.fromEntries(trimmedRollbacks.flatMap((id) => {
      const bundle = id === previousActive?.bundleId ? previousActive : previous.rollbackBundles?.[id]
      return bundle ? [[id, bundle]] : []
    })),
  })
  const validated = parseOtaManifest(nextManifest)
  if (!validated.ok) throw new Error(validated.errors.join('; '))
  nextManifest = validated.manifest

  const outRoot = path.resolve(args.out)
  const bundlesDir = path.join(outRoot, 'ota', 'bundles')
  const channelsDir = path.join(outRoot, 'ota', 'channels')
  mkdirSync(bundlesDir, { recursive: true })
  mkdirSync(channelsDir, { recursive: true })

  copyFileSync(zipPath, path.join(bundlesDir, `${bundleId}.zip`))
  copyFileSync(desktopZip, path.join(bundlesDir, `${activeBundle.desktop.bundleId}.zip`))

  await ensureChannelBundles(
    nextManifest,
    baseUrl,
    bundlesDir,
  )

  writeFileSync(
    path.join(channelsDir, `${args.channel}.json`),
    `${JSON.stringify(nextManifest, null, 2)}\n`,
  )

  const mirrored = await mirrorOtherChannel(baseUrl, nextManifest, otherCatalog, channelsDir, bundlesDir)

  const meta = {
    bundleId,
    generation,
    channel: args.channel,
    releaseVersion: args.version,
    checksum: args.checksum,
    size,
    rollbackBundleIds: trimmedRollbacks,
    previousGeneration,
    sessionKeyPresent: Boolean(args.sessionKey),
    mirroredChannel: mirrored.other,
    mirroredKind: mirrored.kind,
  }
  writeFileSync(path.join(outRoot, 'ota-meta.json'), `${JSON.stringify(meta, null, 2)}\n`)

  console.log(`Assembled OTA snapshot at ${outRoot}`)
  console.log(`  bundleId=${bundleId} generation=${generation} rollbacks=${trimmedRollbacks.join(',') || '(none)'}`)
  console.log(`  mirrored ${mirrored.other} (${mirrored.kind}, generation=${mirrored.generation})`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
