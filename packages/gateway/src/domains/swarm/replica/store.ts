import fs from 'node:fs';
import path from 'node:path';
import { openSqliteDb, type SqliteDb } from '../../../core/sqlite.ts';
import { normalizeVector, opsEquivalent, vectorsEqual } from './folio-loader.ts';
import {
  FOLIO_STATUS,
  FolioError,
  type FolioDeltaCandidate,
  type FolioCheckpointManifest,
  type FolioOp,
  type FolioRange,
  type FolioState,
  type FolioVector,
  type LocalIdentityRecord,
  type PeerKeyAttestation,
  type PeerKeyRecord,
  type SignedEnvelope,
} from './types.ts';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS replica_scope (
  scope TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  committed_batches INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS replica_vector (
  scope TEXT NOT NULL,
  actor TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (scope, actor)
);

CREATE TABLE IF NOT EXISTS replica_head (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  heads_json TEXT NOT NULL,
  PRIMARY KEY (scope, key)
);

CREATE TABLE IF NOT EXISTS replica_journal (
  scope TEXT NOT NULL,
  actor TEXT NOT NULL,
  seq INTEGER NOT NULL,
  op_json TEXT NOT NULL,
  envelope_json TEXT NOT NULL DEFAULT '',
  received_at INTEGER NOT NULL,
  PRIMARY KEY (scope, actor, seq)
);

CREATE TABLE IF NOT EXISTS replica_outbox (
  scope TEXT NOT NULL,
  actor TEXT NOT NULL,
  seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope, actor, seq)
);

CREATE TABLE IF NOT EXISTS replica_peer_ack (
  peer_instance_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  actor TEXT NOT NULL,
  acked_seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (peer_instance_id, scope, actor)
);

CREATE TABLE IF NOT EXISTS replica_local_identity (
  binding_key TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  public_key TEXT NOT NULL,
  private_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS replica_trusted_keys (
  device_id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  actor TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL UNIQUE,
  attested_by_device_id TEXT NOT NULL,
  policy_epoch INTEGER NOT NULL,
  verified_at INTEGER NOT NULL,
  attestation_json TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS replica_checkpoints (
  scope TEXT NOT NULL,
  checkpoint_id TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  installed_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (scope, checkpoint_id)
);
CREATE TABLE IF NOT EXISTS replica_checkpoint_parts (
  scope TEXT NOT NULL,
  checkpoint_id TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  part_id TEXT NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY (scope, part_id)
);
CREATE TABLE IF NOT EXISTS replica_checkpoint_staging (
  scope TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  part_id TEXT NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY (scope, part_id)
);
`;

function setOwnProp<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export interface PersistedScopeSnapshot {
  readonly scope: string;
  readonly state: FolioState;
  readonly committedBatches: number;
}

export interface ReadJournalResult {
  readonly ops: readonly FolioOp[];
  readonly envelopes: readonly SignedEnvelope[];
  readonly ranges: readonly FolioRange[];
  readonly missing: readonly FolioRange[];
  readonly more: boolean;
}

export class ReplicaStore {
  private readonly db: SqliteDb;
  private closed = false;

  private constructor(db: SqliteDb) {
    this.db = db;
  }

  static async open(dataDir: string): Promise<ReplicaStore> {
    const dbPath = path.join(dataDir, 'swarm-replica.sqlite');
    const db = await openSqliteDb(dbPath, {
      wal: true,
      foreignKeys: true,
      busyTimeoutMs: 5000,
    });
    db.exec(SCHEMA_SQL);
    // Ensure envelope_json column exists on databases opened from earlier schema revisions
    const cols = db.prepare('PRAGMA table_info(replica_journal)').all<{ name: string }>();
    if (!cols.some((c) => c.name === 'envelope_json')) {
      db.exec("ALTER TABLE replica_journal ADD COLUMN envelope_json TEXT NOT NULL DEFAULT ''");
    }
    try {
      fs.chmodSync(dbPath, 0o600);
    } catch {
      // ignore chmod failures on filesystems without POSIX permissions
    }
    return new ReplicaStore(db);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new Error('ReplicaStore is closed');
    }
  }

  loadScopeState(scope: string): FolioState {
    this.ensureOpen();
    const vecRows = this.db
      .prepare('SELECT actor, seq FROM replica_vector WHERE scope = ? ORDER BY actor ASC')
      .all<{ actor: string; seq: number }>(scope);

    const vector: Record<string, number> = {};
    for (const row of vecRows) {
      if (row.seq > 0) {
        setOwnProp(vector, row.actor, row.seq);
      }
    }

    const headRows = this.db
      .prepare('SELECT key, heads_json FROM replica_head WHERE scope = ? ORDER BY key ASC')
      .all<{ key: string; heads_json: string }>(scope);

    const heads: Record<string, readonly FolioOp[]> = {};
    for (const row of headRows) {
      const parsed = JSON.parse(row.heads_json) as FolioOp[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        setOwnProp(heads, row.key, parsed);
      }
    }

    return { scope, vector, heads };
  }

  loadAllScopes(): readonly PersistedScopeSnapshot[] {
    this.ensureOpen();
    const scopeRows = this.db
      .prepare('SELECT scope, committed_batches FROM replica_scope ORDER BY scope ASC')
      .all<{ scope: string; committed_batches: number }>();

    const out: PersistedScopeSnapshot[] = [];
    for (const row of scopeRows) {
      out.push({
        scope: row.scope,
        state: this.loadScopeState(row.scope),
        committedBatches: row.committed_batches,
      });
    }
    return out;
  }

  listScopes(): readonly string[] {
    this.ensureOpen();
    const rows = this.db.prepare('SELECT scope FROM replica_scope ORDER BY scope ASC').all<{ scope: string }>();
    return rows.map((r) => r.scope);
  }

  readVector(scope: string): FolioVector {
    this.ensureOpen();
    const rows = this.db
      .prepare('SELECT actor, seq FROM replica_vector WHERE scope = ? ORDER BY actor ASC')
      .all<{ actor: string; seq: number }>(scope);
    const vec: Record<string, number> = {};
    for (const row of rows) {
      if (row.seq > 0) setOwnProp(vec, row.actor, row.seq);
    }
    return vec;
  }

  /**
   * Atomically persists staged Folio delta (heads, vector, signed journal envelopes, outbox, scope metadata)
   * inside a single BEGIN IMMEDIATE SQLite transaction (Folio 006 §F2).
   */
  commitDelta(params: {
    readonly scope: string;
    readonly actorId: string;
    readonly candidate: FolioDeltaCandidate;
    readonly envelopes: readonly SignedEnvelope[];
    readonly nowMs: number;
    readonly recordOutbox: boolean;
  }): void {
    this.ensureOpen();
    const { scope, actorId, candidate, envelopes, nowMs, recordOutbox } = params;

    this.db.transaction(() => {
      // 1. Verify expected base vector against durable SQLite vector (prevents stale overwrite)
      const persistedVector = this.readVector(scope);
      if (!vectorsEqual(persistedVector, candidate.baseVector)) {
        throw new FolioError(
          FOLIO_STATUS.ERR_STALE_BASE,
          `stale_base during SQLite commit for scope '${scope}'`,
          { persistedVector, baseVector: candidate.baseVector },
        );
      }

      // 2. Verify duplicate equivalence & append original SignedEnvelopes to journal (+ outbox)
      const selectJournal = this.db.prepare(
        'SELECT op_json FROM replica_journal WHERE scope = ? AND actor = ? AND seq = ?',
      );
      const insertJournal = this.db.prepare(
        'INSERT INTO replica_journal (scope, actor, seq, op_json, envelope_json, received_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insertOutbox = this.db.prepare(
        'INSERT OR IGNORE INTO replica_outbox (scope, actor, seq, created_at) VALUES (?, ?, ?, ?)',
      );

      for (const envelope of envelopes) {
        const op = envelope.op;
        const existing = selectJournal.get<{ op_json: string }>(scope, op.actor, op.seq);
        if (existing) {
          const prev = JSON.parse(existing.op_json) as FolioOp;
          if (!opsEquivalent(prev, op)) {
            throw new FolioError(
              FOLIO_STATUS.ERR_CONFLICT_DUP,
              `conflicting duplicate op in durable journal for actor '${op.actor}' seq ${op.seq}`,
            );
          }
          continue;
        }
        insertJournal.run(scope, op.actor, op.seq, JSON.stringify(op), JSON.stringify(envelope), nowMs);
        if (recordOutbox) {
          insertOutbox.run(scope, op.actor, op.seq, nowMs);
        }
      }

      // 3. Apply incremental changed heads
      const upsertHead = this.db.prepare(
        'INSERT INTO replica_head (scope, key, heads_json) VALUES (?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET heads_json = excluded.heads_json',
      );
      const deleteHead = this.db.prepare('DELETE FROM replica_head WHERE scope = ? AND key = ?');

      for (const item of candidate.changed) {
        if (item.heads.length === 0) {
          deleteHead.run(scope, item.key);
        } else {
          upsertHead.run(scope, item.key, JSON.stringify(item.heads));
        }
      }

      // 4. Advance persisted vector
      const upsertVector = this.db.prepare(
        'INSERT INTO replica_vector (scope, actor, seq) VALUES (?, ?, ?) ON CONFLICT(scope, actor) DO UPDATE SET seq = excluded.seq',
      );
      const nextVec = normalizeVector(candidate.nextVector);
      for (const [actor, seq] of Object.entries(nextVec)) {
        upsertVector.run(scope, actor, seq);
      }

      // 5. Ensure scope metadata & increment committed_batches
      this.db
        .prepare(
          `INSERT INTO replica_scope (scope, actor_id, committed_batches, updated_at)
           VALUES (?, ?, 1, ?)
           ON CONFLICT(scope) DO UPDATE SET
             committed_batches = replica_scope.committed_batches + 1,
             updated_at = excluded.updated_at`,
        )
        .run(scope, actorId, nowMs);
    });
  }

  availableRanges(scope: string): readonly FolioRange[] {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT actor, seq FROM replica_journal WHERE scope = ? AND envelope_json != '' ORDER BY actor ASC, seq ASC")
      .all<{ actor: string; seq: number }>(scope);

    const ranges: FolioRange[] = [];
    let curActor: string | null = null;
    let from = 0;
    let prev = 0;

    for (const row of rows) {
      if (row.actor !== curActor) {
        if (curActor !== null) {
          ranges.push({ actor: curActor, fromInclusive: from, throughInclusive: prev });
        }
        curActor = row.actor;
        from = row.seq;
        prev = row.seq;
      } else if (row.seq === prev + 1) {
        prev = row.seq;
      } else {
        ranges.push({ actor: curActor, fromInclusive: from, throughInclusive: prev });
        from = row.seq;
        prev = row.seq;
      }
    }
    if (curActor !== null) {
      ranges.push({ actor: curActor, fromInclusive: from, throughInclusive: prev });
    }
    return ranges;
  }

  readJournalRanges(
    scope: string,
    ranges: readonly FolioRange[],
    maxOps: number,
    maxBytes: number,
  ): ReadJournalResult {
    this.ensureOpen();
    const validRanges = ranges.filter(
      (r) => r.actor.length > 0 && r.fromInclusive > 0 && r.throughInclusive >= r.fromInclusive,
    );
    if (validRanges.length === 0) {
      return { ops: [], envelopes: [], ranges: [], missing: [], more: false };
    }

    // Collect matching signed journal rows in causal commit order (rowid ASC) so any paginated
    // prefix satisfies causal dependencies even across multiple actors with maxOps=1.
    const selectRange = this.db.prepare(
      "SELECT rowid AS row_id, actor, seq, op_json, envelope_json FROM replica_journal WHERE scope = ? AND actor = ? AND seq >= ? AND seq <= ? AND envelope_json != '' ORDER BY seq ASC",
    );

    const matchedRows: Array<{
      rowId: number;
      actor: string;
      seq: number;
      opJson: string;
      envelopeJson: string;
    }> = [];
    const seenRowIds = new Set<number>();
    const missing: FolioRange[] = [];

    for (const req of validRanges) {
      const rows = selectRange.all<{
        row_id: number;
        actor: string;
        seq: number;
        op_json: string;
        envelope_json: string;
      }>(scope, req.actor, req.fromInclusive, req.throughInclusive);

      let expectedSeq = req.fromInclusive;
      for (const row of rows) {
        if (row.seq > expectedSeq) {
          missing.push({
            actor: req.actor,
            fromInclusive: expectedSeq,
            throughInclusive: row.seq - 1,
          });
        }
        if (!seenRowIds.has(row.row_id)) {
          seenRowIds.add(row.row_id);
          matchedRows.push({
            rowId: row.row_id,
            actor: row.actor,
            seq: row.seq,
            opJson: row.op_json,
            envelopeJson: row.envelope_json,
          });
        }
        expectedSeq = row.seq + 1;
      }

      if (expectedSeq <= req.throughInclusive) {
        missing.push({
          actor: req.actor,
          fromInclusive: expectedSeq,
          throughInclusive: req.throughInclusive,
        });
      }
    }

    matchedRows.sort((a, b) => a.rowId - b.rowId);

    const ops: FolioOp[] = [];
    const envelopes: SignedEnvelope[] = [];
    let usedBytes = 0;
    let more = false;
    const deliveredSeqsByActor = new Map<string, number[]>();

    for (const row of matchedRows) {
      const byteLen = Buffer.byteLength(row.envelopeJson, 'utf8') + 2;
      if (envelopes.length >= maxOps || (envelopes.length > 0 && usedBytes + byteLen > maxBytes)) {
        more = true;
        break;
      }
      const env = JSON.parse(row.envelopeJson) as SignedEnvelope;
      const op = JSON.parse(row.opJson) as FolioOp;
      envelopes.push(env);
      ops.push(op);
      usedBytes += byteLen;
      let seqs = deliveredSeqsByActor.get(row.actor);
      if (!seqs) {
        seqs = [];
        deliveredSeqsByActor.set(row.actor, seqs);
      }
      seqs.push(row.seq);
    }

    const deliveredRanges: FolioRange[] = [];
    for (const actor of [...deliveredSeqsByActor.keys()].sort()) {
      const seqs = deliveredSeqsByActor.get(actor)!.sort((a, b) => a - b);
      let from = seqs[0]!;
      let prev = from;
      for (let i = 1; i < seqs.length; i += 1) {
        const s = seqs[i]!;
        if (s === prev + 1) {
          prev = s;
        } else {
          deliveredRanges.push({ actor, fromInclusive: from, throughInclusive: prev });
          from = s;
          prev = s;
        }
      }
      deliveredRanges.push({ actor, fromInclusive: from, throughInclusive: prev });
    }

    return { ops, envelopes, ranges: deliveredRanges, missing, more };
  }

  recordPeerAck(peerInstanceId: string, scope: string, appliedVector: FolioVector, nowMs: number): void {
    this.ensureOpen();
    const normalized = normalizeVector(appliedVector);
    this.db.transaction(() => {
      const upsert = this.db.prepare(
        `INSERT INTO replica_peer_ack (peer_instance_id, scope, actor, acked_seq, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(peer_instance_id, scope, actor) DO UPDATE SET
           acked_seq = MAX(replica_peer_ack.acked_seq, excluded.acked_seq),
           updated_at = excluded.updated_at`,
      );
      for (const [actor, seq] of Object.entries(normalized)) {
        upsert.run(peerInstanceId, scope, actor, seq, nowMs);
      }
    });
  }

  getPeerAck(peerInstanceId: string, scope: string): FolioVector {
    this.ensureOpen();
    const rows = this.db
      .prepare('SELECT actor, acked_seq FROM replica_peer_ack WHERE peer_instance_id = ? AND scope = ?')
      .all<{ actor: string; acked_seq: number }>(peerInstanceId, scope);
    const vec: Record<string, number> = {};
    for (const row of rows) {
      if (row.acked_seq > 0) setOwnProp(vec, row.actor, row.acked_seq);
    }
    return vec;
  }

  getLocalIdentity(bindingKey: string): LocalIdentityRecord | null {
    this.ensureOpen();
    const row = this.db
      .prepare(
        'SELECT device_id, instance_id, actor, public_key, private_key FROM replica_local_identity WHERE binding_key = ?',
      )
      .get<{
        device_id: string;
        instance_id: string;
        actor: string;
        public_key: string;
        private_key: string;
      }>(bindingKey);
    if (!row) return null;
    return {
      deviceId: row.device_id,
      instanceId: row.instance_id,
      actor: row.actor,
      publicKey: row.public_key,
      privateKey: row.private_key,
    };
  }

  saveLocalIdentity(bindingKey: string, record: LocalIdentityRecord, nowMs: number): void {
    this.ensureOpen();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO replica_local_identity
         (binding_key, device_id, instance_id, actor, public_key, private_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        bindingKey,
        record.deviceId,
        record.instanceId,
        record.actor,
        record.publicKey,
        record.privateKey,
        nowMs,
      );
  }

  loadTrustedPeerKeys(): readonly PeerKeyRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare(
        'SELECT device_id, instance_id, actor, public_key, attested_by_device_id, policy_epoch, verified_at, attestation_json FROM replica_trusted_keys ORDER BY device_id ASC',
      )
      .all<{
        device_id: string;
        instance_id: string;
        actor: string;
        public_key: string;
        attested_by_device_id: string;
        policy_epoch: number;
        verified_at: number;
        attestation_json: string;
      }>();

    return rows.map((r) => ({
      deviceId: r.device_id,
      instanceId: r.instance_id,
      actor: r.actor,
      publicKey: r.public_key,
      attestedByDeviceId: r.attested_by_device_id,
      policyEpoch: r.policy_epoch,
      verifiedAt: r.verified_at,
      ...(r.attestation_json
        ? { attestation: JSON.parse(r.attestation_json) as PeerKeyAttestation }
        : {}),
    }));
  }

  saveTrustedPeerKey(record: PeerKeyRecord): void {
    this.ensureOpen();
    this.db
      .prepare(
        `INSERT INTO replica_trusted_keys
         (device_id, instance_id, actor, public_key, attested_by_device_id, policy_epoch, verified_at, attestation_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           instance_id = excluded.instance_id,
           attested_by_device_id = excluded.attested_by_device_id,
           policy_epoch = excluded.policy_epoch,
           verified_at = excluded.verified_at,
           attestation_json = CASE
             WHEN excluded.attestation_json != '' THEN excluded.attestation_json
             ELSE replica_trusted_keys.attestation_json
           END`,
      )
      .run(
        record.deviceId,
        record.instanceId,
        record.actor,
        record.publicKey,
        record.attestedByDeviceId,
        record.policyEpoch,
        record.verifiedAt,
        record.attestation ? JSON.stringify(record.attestation) : '',
      );
  }

  deleteTrustedPeerKey(deviceId: string): void {
    this.ensureOpen();
    this.db.prepare('DELETE FROM replica_trusted_keys WHERE device_id = ?').run(deviceId);
  }

  checkpointRef(scope: string) {
    return this.db.prepare(`SELECT checkpoint_id AS checkpointId, manifest_digest AS manifestDigest
      FROM replica_checkpoint_parts WHERE scope = ? LIMIT 1`).get<{ checkpointId: string; manifestDigest: string }>(scope);
  }

  checkpointManifest(scope: string, checkpointId: string, digest: string): FolioCheckpointManifest | undefined {
    const ref = this.checkpointRef(scope);
    if (!ref || ref.checkpointId !== checkpointId || ref.manifestDigest !== digest) return;
    const row = this.db.prepare(`SELECT manifest_json FROM replica_checkpoints
      WHERE scope = ? AND checkpoint_id = ? AND active = 1`).get<{ manifest_json: string }>(scope, checkpointId);
    return row ? JSON.parse(row.manifest_json) : undefined;
  }

  checkpointPart(scope: string, digest: string, partId: string): Uint8Array | undefined {
    return this.db.prepare(`SELECT bytes FROM replica_checkpoint_parts WHERE scope = ? AND manifest_digest = ? AND part_id = ?`)
      .get<{ bytes: Uint8Array }>(scope, digest, partId)?.bytes;
  }

  stagedParts(scope: string, digest: string): Map<string, Uint8Array> {
    const rows = this.db.prepare('SELECT part_id, bytes FROM replica_checkpoint_staging WHERE scope = ? AND manifest_digest = ?')
      .all<{ part_id: string; bytes: Uint8Array }>(scope, digest);
    return new Map(rows.map(r => [`${digest}:${r.part_id}`, r.bytes]));
  }

  stagePart(scope: string, digest: string, partId: string, bytes: Uint8Array): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM replica_checkpoint_staging WHERE scope = ? AND manifest_digest != ?').run(scope, digest);
      this.db.prepare('INSERT OR REPLACE INTO replica_checkpoint_staging VALUES (?, ?, ?, ?)').run(scope, digest, partId, bytes);
    });
  }

  /**
   * Atomically replaces persisted scope state with a verified F5 checkpoint inside one
   * BEGIN IMMEDIATE transaction. Verifies `expectedBaseVector` first so concurrent writes
   * are never overwritten silently.
   */
  installCheckpointState(params: {
    readonly scope: string;
    readonly actorId: string;
    readonly expectedBaseVector: FolioVector;
    readonly state: FolioState;
    readonly checkpointId: string;
    readonly manifestJson: string;
    readonly manifestDigest?: string;
    readonly parts?: ReadonlyMap<string, Uint8Array>;
    readonly nowMs: number;
  }): void {
    this.ensureOpen();
    const { scope, actorId, expectedBaseVector, state, checkpointId, manifestJson, nowMs } = params;

    this.db.transaction(() => {
      const persistedVector = this.readVector(scope);
      if (!vectorsEqual(persistedVector, expectedBaseVector)) {
        throw new FolioError(
          FOLIO_STATUS.ERR_STALE_BASE,
          `stale_base during checkpoint install for scope '${scope}'`,
          { persistedVector, expectedBaseVector },
        );
      }

      this.db.prepare('DELETE FROM replica_head WHERE scope = ?').run(scope);
      this.db.prepare('DELETE FROM replica_vector WHERE scope = ?').run(scope);

      const insertHead = this.db.prepare(
        'INSERT INTO replica_head (scope, key, heads_json) VALUES (?, ?, ?)',
      );
      for (const [key, heads] of Object.entries(state.heads)) {
        if (heads.length > 0) {
          insertHead.run(scope, key, JSON.stringify(heads));
        }
      }

      const insertVector = this.db.prepare(
        'INSERT INTO replica_vector (scope, actor, seq) VALUES (?, ?, ?)',
      );
      const nextVec = normalizeVector(state.vector);
      for (const [actor, seq] of Object.entries(nextVec)) {
        insertVector.run(scope, actor, seq);
      }

      this.db
        .prepare(
          `INSERT INTO replica_scope (scope, actor_id, committed_batches, updated_at)
           VALUES (?, ?, 1, ?)
           ON CONFLICT(scope) DO UPDATE SET
             committed_batches = replica_scope.committed_batches + 1,
             updated_at = excluded.updated_at`,
        )
        .run(scope, actorId, nowMs);

      this.db.prepare('UPDATE replica_checkpoints SET active = 0 WHERE scope = ?').run(scope);
      this.db.prepare('DELETE FROM replica_checkpoint_staging WHERE scope = ?').run(scope);
      this.db.prepare('DELETE FROM replica_checkpoint_parts WHERE scope = ?').run(scope);
      if (params.manifestDigest && params.parts) {
        const insert = this.db.prepare('INSERT INTO replica_checkpoint_parts VALUES (?, ?, ?, ?, ?)');
        for (const [id, bytes] of params.parts) insert.run(scope, checkpointId, params.manifestDigest, id, bytes);
      }
      this.db
        .prepare(
          `INSERT INTO replica_checkpoints (scope, checkpoint_id, manifest_json, installed_at, active)
           VALUES (?, ?, ?, ?, 1)
           ON CONFLICT(scope, checkpoint_id) DO UPDATE SET
             manifest_json = excluded.manifest_json,
             installed_at = excluded.installed_at,
             active = 1`,
        )
        .run(scope, checkpointId, manifestJson, nowMs);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
