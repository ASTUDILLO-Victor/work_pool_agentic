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

/** Hashed piece by piece: a video or a trace is not read into memory whole. */
function hashFile(file: string): string {
  const hash = crypto.createHash('sha256');
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    for (let read = fs.readSync(fd, chunk, 0, chunk.length, null); read > 0; read = fs.readSync(fd, chunk, 0, chunk.length, null)) hash.update(chunk.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** A file of the package: its text or bytes, or a file to copy as it is. */
export type PackageFile = { name: string; kind: string } & ({ content: string | Buffer } | { source: string });

export function writeEvidence(dir: string, workItemId: string, files: PackageFile[]): EvidencePackage {
  fs.mkdirSync(dir, { recursive: true });
  const root = path.resolve(dir);
  const entries: EvidenceEntry[] = files.map((file) => {
    const target = path.resolve(root, file.name);
    // A name comes from what a run or a CI wrote: it stays inside the package.
    if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`The evidence file "${file.name}" would be written outside its package.`);
    // A name may sit in a folder of the package, as the artifacts of the CI do.
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if ('source' in file) fs.copyFileSync(file.source, target);
    else fs.writeFileSync(target, file.content);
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
