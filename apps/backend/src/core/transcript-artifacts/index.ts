// The transcript-artifacts domain's public surface: the only module other
// backend code imports. Re-export by name (never `export *`) so the surface
// stays reviewable. The storage layer imports store-layout.js directly:
// routing it through here would close a runtime import cycle with storage.
export { imageThumbnail, isThumbnailSource } from "./image-thumbnail.js";
export { sniffServedMediaMime } from "./media-stream-sniff.js";
export { registerTranscriptArtifactCommands } from "./commands.js";
export {
  containerRelativePath,
  registerTranscriptArtifactPdfCommands,
  type CommandLookup,
} from "./commands-pdf.js";
export type { TranscriptArtifactRuntime } from "./runtime.js";
export {
  attachTranscriptArtifactRuntime,
  createTranscriptArtifactService,
} from "./runtime-wiring.js";
export type { TranscriptArtifactService } from "./service.js";
export {
  ARTIFACT_ONLY_SERVER_INSTRUCTIONS,
  ARTIFACT_TOOL_INSTRUCTIONS,
  artifactAuthoringNotice,
  registerTranscriptArtifactTools,
  type TranscriptArtifactToolHost,
} from "./tools.js";
export type { ArtifactContentServer } from "./contracts.js";
export {
  MEDIA_CAPABILITY_MAX_ENTRIES,
  MEDIA_CAPABILITY_MAX_LIFETIME_MS,
  MEDIA_CAPABILITY_PATTERN,
  MEDIA_CONTENT_SECURITY_POLICY,
  MEDIA_RANGE_RESPONSE_MAX_BYTES,
  MEDIA_MAX_CONCURRENT_RESPONSES,
  MEDIA_MAX_RESPONSES_PER_CAPABILITY,
} from "./media-stream-route.js";
