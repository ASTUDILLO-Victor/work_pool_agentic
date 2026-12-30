// What a suite run leaves behind for a person to look at (QA.txt sections 8 and 12; WP-ADR-057):
// screenshots, traces, videos, the page at the moment of a failure, the runner's own reports. Every
// run gets an empty folder and its path (QA_ARTIFACTS_DIR); whatever the tests write there is taken
// into the evidence package, each file with its hash, up to a size the project sets.
//
// The harness reads that folder as data written by code it does not control: only regular files
// inside it are taken, never a link, and a run cannot fill the disk through it.
import fs from 'node:fs';
import path from 'node:path';

export interface Artifact {
  /** Where it goes in the evidence package: under suite/, as the run laid it out. */
  name: string;
  kind: string;
  /** The file to copy. */
  source: string;
  sizeBytes: number;
}

export interface OmittedArtifact {
  path: string;
  sizeBytes: number;
  reason: string;
}

export interface CollectedArtifacts {
  files: Artifact[];
  omitted: OmittedArtifact[];
}

export const NO_ARTIFACTS: CollectedArtifacts = { files: [], omitted: [] };

export interface ArtifactLimits {
  maxBytes: number;
  maxFileBytes: number;
  maxFiles: number;
}

export const ARTIFACTS_FOLDER = 'suite';
const MB = 1024 * 1024;

/** One file may take a third of what the package takes, and never more than 200 MB. */
export function limitsFor(maxMb: number): ArtifactLimits {
  return { maxBytes: maxMb * MB, maxFileBytes: Math.min(200 * MB, Math.ceil((maxMb * MB) / 3)), maxFiles: 2000 };
}

const EXTENSION_KINDS: Record<string, string> = {
  '.png': 'screenshot', '.jpg': 'screenshot', '.jpeg': 'screenshot', '.gif': 'screenshot',
  '.webm': 'video', '.mp4': 'video',
  '.zip': 'trace',
  '.html': 'report', '.htm': 'report',
  '.json': 'report', '.xml': 'report', '.ndjson': 'report',
  '.txt': 'log', '.log': 'log', '.har': 'log',
};

/** What a file is, by where the run put it and by its extension. */
export function artifactKind(relative: string): string {
  const parts = relative.toLowerCase().split('/');
  const extension = path.posix.extname(parts[parts.length - 1]!);
  if (parts.includes('dom')) return 'page';
  if (parts.includes('traces') || parts.includes('trace')) return extension === '.zip' ? 'trace' : (EXTENSION_KINDS[extension] ?? 'artifact');
  return EXTENSION_KINDS[extension] ?? 'artifact';
}

// When the package cannot take everything, what tells a person the most for its size goes first.
const PRIORITY = ['report', 'log', 'screenshot', 'page', 'artifact', 'trace', 'video'];

/**
 * Lists what a run left in its artifacts folder, within the limits. Files that do not fit are named,
 * with why, so the evidence says what it lacks.
 */
export function collectArtifacts(dir: string, limits: ArtifactLimits): CollectedArtifacts {
  if (!fs.existsSync(dir)) return NO_ARTIFACTS;
  const found: Artifact[] = [];
  const omitted: OmittedArtifact[] = [];
  const root = fs.realpathSync.native(dir);
  /** A symbolic link or a junction: whatever does not resolve to its own place inside the folder. */
  const isLink = (full: string): boolean => {
    try {
      if (fs.lstatSync(full).isSymbolicLink()) return true;
      const expected = path.join(root, path.relative(dir, full));
      return fs.realpathSync.native(full).toLowerCase() !== expected.toLowerCase();
    } catch {
      return true; // Cannot be told: it is not taken.
    }
  };
  const visit = (folder: string): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      // Working folders of the runner (a video still being written) are not evidence.
      if (entry.name.startsWith('.')) continue;
      const full = path.join(folder, entry.name);
      const relative = path.relative(dir, full).split(path.sep).join('/');
      if (isLink(full)) omitted.push({ path: relative, sizeBytes: 0, reason: 'a link, not a file of the run' });
      else if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) found.push({ name: `${ARTIFACTS_FOLDER}/${relative}`, kind: artifactKind(relative), source: full, sizeBytes: fs.statSync(full).size });
    }
  };
  visit(dir);

  const rank = (artifact: Artifact) => PRIORITY.indexOf(artifact.kind);
  found.sort((a, b) => rank(a) - rank(b) || a.sizeBytes - b.sizeBytes || a.name.localeCompare(b.name));
  const files: Artifact[] = [];
  let total = 0;
  const megabytes = (bytes: number) => `${(bytes / MB).toFixed(1)} MB`;
  for (const artifact of found) {
    const relative = artifact.name.slice(ARTIFACTS_FOLDER.length + 1);
    if (artifact.sizeBytes > limits.maxFileBytes) omitted.push({ path: relative, sizeBytes: artifact.sizeBytes, reason: `larger than the ${megabytes(limits.maxFileBytes)} one file may take` });
    else if (files.length >= limits.maxFiles) omitted.push({ path: relative, sizeBytes: artifact.sizeBytes, reason: `the package takes ${limits.maxFiles} files of a run` });
    else if (total + artifact.sizeBytes > limits.maxBytes) omitted.push({ path: relative, sizeBytes: artifact.sizeBytes, reason: `the package takes ${megabytes(limits.maxBytes)} of a run (qa.evidence.maxMb)` });
    else {
      files.push(artifact);
      total += artifact.sizeBytes;
    }
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  omitted.sort((a, b) => a.path.localeCompare(b.path));
  return { files, omitted };
}

/** An empty folder for the artifacts of a run. */
export function prepareArtifactsDir(dir: string): string {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function discardArtifactsDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Held by another process on Windows: the next run of the item starts by emptying it.
  }
}
