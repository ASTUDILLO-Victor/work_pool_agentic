// Evidence package of a QA item (QA.txt section 12): files plus a manifest with the SHA-256 of
// each one, registered in the artifacts table so it can be checked later against the disk.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Queryable } from '../db/pool.ts';
import { emit, tx, type Actor } from '../events.ts';

export interface EvidenceEntry {
  path: string;
  kind: string;
  sha256: string;
  sizeBytes: number;
}

export interface EvidencePackage {
  dir: string;
  manifestPath: string;
  manifestSha256: string;
  entries: EvidenceEntry[];
}

const hashFile = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export function writeEvidence(dir: string, workItemId: string, files: Array<{ name: string; kind: string; content: string | Buffer }>): EvidencePackage {
  fs.mkdirSync(dir, { recursive: true });
  const entries: EvidenceEntry[] = files.map((file) => {
    const target = path.join(dir, file.name);
    // A name may sit in a folder of the package, as the artifacts of the CI do.
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content);
    return { path: file.name, kind: file.kind, sha256: hashFile(target), sizeBytes: fs.statSync(target).size };
  });
  const manifestPath = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ workItemId, createdAt: new Date().toISOString(), files: entries }, null, 2));
  return { dir, manifestPath, manifestSha256: hashFile(manifestPath), entries };
}

/** Recomputes every hash of a package: returns the files that are missing or no longer match. */
export function verifyEvidence(dir: string): string[] {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as { files: EvidenceEntry[] };
  return manifest.files.filter((entry) => {
    const file = path.join(dir, entry.path);
    return !fs.existsSync(file) || hashFile(file) !== entry.sha256;
  }).map((entry) => entry.path);
}

export async function recordEvidence(db: Queryable, workItemId: string, evidence: EvidencePackage, now: Date, actor: Actor): Promise<void> {
  await tx(db, async (client) => {
    const rows = [...evidence.entries, { path: 'manifest.json', kind: 'manifest', sha256: evidence.manifestSha256, sizeBytes: fs.statSync(evidence.manifestPath).size }];
    for (const entry of rows) {
      await client.query(
        'INSERT INTO artifacts (work_item_id, kind, path, sha256, size_bytes, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [workItemId, entry.kind, path.join(evidence.dir, entry.path), entry.sha256, entry.sizeBytes, now],
      );
    }
    emit(client, { type: 'evidence.recorded', actor, occurredAt: now, workItemId, payload: { dir: evidence.dir, manifestSha256: evidence.manifestSha256, files: evidence.entries.length } });
  });
}
