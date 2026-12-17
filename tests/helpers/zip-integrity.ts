import crypto from 'node:crypto';
import { strFromU8, unzipSync } from 'fflate';

export interface FixtureDocDigest {
  id: string;
  originalFilename: string;
  sha256: string;
  sizeBytes: number;
}

export interface ExpectedZipCoverage {
  coverageStatus: string;
  isCompleteArchive: boolean;
  includedDocumentCount: number;
  totalReadyDocumentCount: number;
  omittedReadyDocumentCount: number;
  unavailableDocumentsCount?: number;
  documentsIntentionallyExcluded?: boolean;
  isPartialSelection?: boolean;
}

interface ParsedManifestEntry {
  path: string;
  sizeBytes: number;
  sha256: string;
  documentId?: string;
  title?: string;
}

interface ParsedManifest {
  archiveType: string;
  matterId: string;
  coverage: Record<string, unknown>;
  entries: ParsedManifestEntry[];
}

export function verifyExtractedArchiveZip(params: {
  zipBytes: Uint8Array | Buffer;
  expectedDocs: FixtureDocDigest[];
  expectedCoverage: ExpectedZipCoverage;
  expectedMatterId?: string;
  requireHearingsCsv?: boolean;
  requireFinanceCsv?: boolean;
}): {
  manifest: ParsedManifest;
  extractedDocIds: string[];
  generatedPaths: string[];
} {
  const bytes = params.zipBytes instanceof Uint8Array ? params.zipBytes : new Uint8Array(params.zipBytes);
  const unzipped = unzipSync(bytes);
  const allPaths = Object.keys(unzipped);

  const manifestRaw = unzipped['manifest.json'];
  if (!manifestRaw) {
    throw new Error('Archive ZIP is missing manifest.json');
  }
  const manifest = JSON.parse(strFromU8(manifestRaw)) as ParsedManifest;

  if (params.expectedMatterId && manifest.matterId !== params.expectedMatterId) {
    throw new Error(
      `Archive manifest matterId mismatch: expected=${params.expectedMatterId}, actual=${manifest.matterId}`
    );
  }

  for (const [key, expectedVal] of Object.entries(params.expectedCoverage)) {
    if (expectedVal !== undefined && manifest.coverage[key] !== expectedVal) {
      throw new Error(
        `Archive manifest.coverage.${key} mismatch: expected=${String(expectedVal)}, actual=${String(manifest.coverage[key])}`
      );
    }
  }

  const allowedGenerated = new Set<string>([
    'matter-summary.pdf',
    'manifest.json',
    'hearings.csv',
    'finance-statement.csv',
  ]);
  if (!unzipped['matter-summary.pdf']) {
    throw new Error('Archive ZIP is missing matter-summary.pdf');
  }
  if (params.requireHearingsCsv && !unzipped['hearings.csv']) {
    throw new Error('Archive ZIP is missing required hearings.csv');
  }
  if (params.requireFinanceCsv && !unzipped['finance-statement.csv']) {
    throw new Error('Archive ZIP is missing required finance-statement.csv');
  }

  const docEntries = manifest.entries.filter((e) => typeof e.documentId === 'string' && e.documentId.length > 0);
  const docEntryPaths = new Set(docEntries.map((e) => e.path));
  const generatedPaths: string[] = [];

  for (const archivePath of allPaths) {
    if (docEntryPaths.has(archivePath)) {
      continue;
    }
    if (!allowedGenerated.has(archivePath)) {
      throw new Error(`Unexpected extra non-document file in archive ZIP: ${archivePath}`);
    }
    generatedPaths.push(archivePath);
  }

  const expectedById = new Map(params.expectedDocs.map((d) => [d.id, d]));
  const extractedDocIds: string[] = [];
  const seenDocIds = new Set<string>();

  for (const entry of docEntries) {
    const docId = entry.documentId!;
    if (seenDocIds.has(docId)) {
      throw new Error(`Duplicate documentId in manifest.entries: ${docId}`);
    }
    seenDocIds.add(docId);

    const extracted = unzipped[entry.path];
    if (!extracted) {
      throw new Error(`Manifest entry path missing from ZIP: ${entry.path} (documentId=${docId})`);
    }

    const actualHash = crypto.createHash('sha256').update(extracted).digest('hex');
    const actualSize = extracted.byteLength;

    if (actualHash !== entry.sha256 || actualSize !== entry.sizeBytes) {
      throw new Error(
        `Extracted bytes do not match manifest entry for ${entry.path} (${docId}): actual=(${actualSize},${actualHash}), manifest=(${entry.sizeBytes},${entry.sha256})`
      );
    }

    const expectedDoc = expectedById.get(docId);
    if (!expectedDoc) {
      throw new Error(`Unexpected documentId in archive ZIP: ${docId}`);
    }
    if (actualHash !== expectedDoc.sha256 || actualSize !== expectedDoc.sizeBytes) {
      throw new Error(
        `Extracted bytes do not match expected fixture for ${docId}: actual=(${actualSize},${actualHash}), expected=(${expectedDoc.sizeBytes},${expectedDoc.sha256})`
      );
    }

    extractedDocIds.push(docId);
  }

  if (docEntries.length !== params.expectedDocs.length) {
    throw new Error(
      `Manifest document count mismatch: manifest=${docEntries.length}, expected=${params.expectedDocs.length}`
    );
  }
  if (seenDocIds.size !== expectedById.size) {
    throw new Error(
      `Extracted document ID set mismatch: actual=${seenDocIds.size}, expected=${expectedById.size}`
    );
  }
  for (const expectedId of expectedById.keys()) {
    if (!seenDocIds.has(expectedId)) {
      throw new Error(`Expected documentId missing from archive ZIP: ${expectedId}`);
    }
  }

  return {
    manifest,
    extractedDocIds,
    generatedPaths,
  };
}

export function verifyMultiBatchArchiveUnions(params: {
  batches: Array<{
    zipBytes: Uint8Array | Buffer;
    expectedDocs: FixtureDocDigest[];
    expectedCoverage: ExpectedZipCoverage;
  }>;
  allMatterReadyDocIds: string[];
  omittedDocIds: string[];
}): void {
  const unionIncluded = new Set<string>();

  for (const batch of params.batches) {
    const res = verifyExtractedArchiveZip({
      zipBytes: batch.zipBytes,
      expectedDocs: batch.expectedDocs,
      expectedCoverage: batch.expectedCoverage,
    });
    for (const id of res.extractedDocIds) {
      if (unionIncluded.has(id)) {
        throw new Error(`Duplicate documentId across multi-batch archives: ${id}`);
      }
      unionIncluded.add(id);
    }
  }

  const combined = new Set([...unionIncluded, ...params.omittedDocIds]);
  const expectedAll = new Set(params.allMatterReadyDocIds);
  if (combined.size !== expectedAll.size || [...expectedAll].some((id) => !combined.has(id))) {
    throw new Error(
      `Multi-batch union + omittedDocIds (${combined.size}) does not equal allMatterReadyDocIds (${expectedAll.size})`
    );
  }
}