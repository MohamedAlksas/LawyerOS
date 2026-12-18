function isInvalidReleaseField(val) {
  if (typeof val !== 'string') return true;
  const trimmed = val.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  return lower === 'dev' || lower === 'unknown';
}

export function assertDistinctReleaseArtifacts(releaseA, releaseB) {
  if (!releaseA || !releaseB) {
    throw new Error('assertDistinctReleaseArtifacts requires both releaseA and releaseB');
  }

  for (const [label, rel] of [
    ['releaseA', releaseA],
    ['releaseB', releaseB],
  ]) {
    for (const field of ['gitRevision', 'sourceTreeHash', 'versionLabel', 'imageId']) {
      if (isInvalidReleaseField(rel[field])) {
        throw new Error(`${label}.${field} is missing or placeholder ("${String(rel[field])}")`);
      }
    }
  }

  if (releaseA.gitRevision === releaseB.gitRevision) {
    throw new Error(`Release artifacts collide on gitRevision: ${releaseA.gitRevision}`);
  }
  if (releaseA.sourceTreeHash === releaseB.sourceTreeHash) {
    throw new Error(`Release artifacts collide on sourceTreeHash: ${releaseA.sourceTreeHash}`);
  }
  if (releaseA.versionLabel === releaseB.versionLabel) {
    throw new Error(`Release artifacts collide on versionLabel: ${releaseA.versionLabel}`);
  }
  if (releaseA.imageId === releaseB.imageId) {
    throw new Error(`Release artifacts collide on imageId: ${releaseA.imageId}`);
  }
}

export function verifySingleExportCompletion({
  exportJobId,
  jobRow,
  jobRunRow,
  completeAuditEvents,
  matchingStorageFiles,
  downloadedSha256,
}) {
  if (!exportJobId) {
    throw new Error('verifySingleExportCompletion requires exportJobId');
  }
  if (!jobRow || jobRow.status !== 'READY') {
    throw new Error(
      `Export ${exportJobId} expected jobRow.status === 'READY', got ${jobRow?.status ?? 'null'}`
    );
  }
  if (!jobRunRow || jobRunRow.status !== 'SUCCEEDED') {
    throw new Error(
      `Export ${exportJobId} expected jobRunRow.status === 'SUCCEEDED', got ${jobRunRow?.status ?? 'null'}`
    );
  }
  if (
    jobRunRow.attemptCount !== undefined &&
    (typeof jobRunRow.attemptCount !== 'number' || jobRunRow.attemptCount < 1)
  ) {
    throw new Error(
      `Export ${exportJobId} expected jobRunRow.attemptCount >= 1, got ${jobRunRow.attemptCount}`
    );
  }

  if (!Array.isArray(completeAuditEvents) || completeAuditEvents.length === 0) {
    throw new Error(`MISSING_COMPLETION_EVENT: Export ${exportJobId} has 0 COMPLETE_EXPORT audit events`);
  }
  if (completeAuditEvents.length > 1) {
    throw new Error(
      `DUPLICATE_COMPLETION_EVENT: Export ${exportJobId} has ${completeAuditEvents.length} COMPLETE_EXPORT audit events`
    );
  }

  if (!Array.isArray(matchingStorageFiles) || matchingStorageFiles.length === 0) {
    throw new Error(`MISSING_EXPORT_ARTIFACT: Export ${exportJobId} has 0 ready storage files`);
  }
  if (matchingStorageFiles.length > 1) {
    throw new Error(
      `DUPLICATE_EXPORT_ARTIFACT: Export ${exportJobId} has ${matchingStorageFiles.length} ready storage files`
    );
  }

  const file = matchingStorageFiles[0];
  if (!jobRow.storageKey || file.relativePath !== jobRow.storageKey) {
    throw new Error(
      `Export ${exportJobId} storage path mismatch: file="${file.relativePath}" vs jobRow.storageKey="${jobRow.storageKey}"`
    );
  }
  if (!jobRow.sha256 || !file.sha256 || !downloadedSha256) {
    throw new Error(`Export ${exportJobId} missing sha256 value(s)`);
  }
  if (file.sha256 !== jobRow.sha256 || jobRow.sha256 !== downloadedSha256) {
    throw new Error(
      `Export ${exportJobId} sha256 mismatch: file=${file.sha256}, jobRow=${jobRow.sha256}, downloaded=${downloadedSha256}`
    );
  }

  return {
    ok: true,
    exportJobId,
    attemptCount: jobRunRow.attemptCount ?? 1,
    storageKey: jobRow.storageKey,
    sha256: jobRow.sha256,
  };
}

function extractTaggedJsonBlock(markdown, tagName) {
  const escapedTag = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<!--\\s*${escapedTag}\\s*-->[\\s\\r\\n]*\`\`\`json[\\r\\n]+([\\s\\S]*?)\`\`\``, 'm');
  const match = re.exec(markdown);
  if (!match) {
    throw new Error(`Runbook missing tagged JSON block: <!-- ${tagName} -->`);
  }
  return JSON.parse(match[1].trim());
}

export function parseRunbookBackupMarkerExamples(runbookMarkdown) {
  if (typeof runbookMarkdown !== 'string' || !runbookMarkdown.trim()) {
    throw new Error('parseRunbookBackupMarkerExamples requires non-empty markdown');
  }
  return {
    success: extractTaggedJsonBlock(runbookMarkdown, 'marker-example:success'),
    failedWithHealthy: extractTaggedJsonBlock(runbookMarkdown, 'marker-example:failed-with-healthy'),
    failedNoHealthy: extractTaggedJsonBlock(runbookMarkdown, 'marker-example:failed-no-healthy'),
  };
}