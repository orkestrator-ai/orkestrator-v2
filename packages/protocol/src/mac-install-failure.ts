/** Why a macOS update did not install, as the desktop app classifies ShipIt's log. */
export const MAC_INSTALL_FAILURE_REASONS = [
  "app-reopened",
  "update-missing",
  "disk-full",
  "not-permitted",
  "not-verified",
  "stopped",
  "unknown",
] as const;
export type MacInstallFailureReason = (typeof MAC_INSTALL_FAILURE_REASONS)[number];

/** The `NSError` domains ShipIt can end an install with; `none` when it gave no error. */
export const MAC_INSTALL_ERROR_DOMAINS: ReadonlySet<string> = new Set([
  "none",
  "NSCocoaErrorDomain",
  "NSOSStatusErrorDomain",
  "NSPOSIXErrorDomain",
  "SQRLCodeSignatureErrorDomain",
  "SQRLInstallerErrorDomain",
  "SQRLShipItRequestErrorDomain",
]);
