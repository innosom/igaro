export const name = '@igaro/verify-cli';
export {
  verifyCredentialFile,
  parseKeysDocument,
  KeysDocumentError,
  type OfflineOutcome,
  type OfflineResult,
  type OfflineReason,
  type PublishedKey,
  type CheckLine,
  type CredentialSummary,
} from './offline-verify.js';
export {
  checkCredentialIntegrity,
  type IntegrityCheck,
  type IntegrityPassed,
} from './offline-verify.js';
export {
  verifyAgainstSnapshot,
  SNAPSHOT_EXIT,
  SNAPSHOT_RESULT_EXIT,
  type SnapshotOutcome,
  type SnapshotResult,
  type SnapshotReasonCode,
  type SnapshotFacts,
  type SnapshotCheckLine,
  type SnapshotVerifyInput,
} from './snapshot-verify.js';
export {
  main,
  formatHuman,
  formatSnapshotHuman,
  defaultSignaturePath,
  EXIT,
  USAGE,
  NOT_TIED_LABEL,
  EXPECT_SHA256_REQUIRED,
  type CliIo,
  type SnapshotSources,
} from './cli.js';
export { InputError, NotFoundError, MAX_DOCUMENT_BYTES, MAX_SNAPSHOT_BYTES } from './sources.js';
