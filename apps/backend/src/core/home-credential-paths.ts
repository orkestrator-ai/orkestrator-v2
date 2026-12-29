/**
 * Well-known credential stores under ~. Refused like the data directory, both
 * at the conventional location and wherever that location resolves to.
 */
export const HOME_CREDENTIAL_PATHS = Object.freeze([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker/config.json",
  ".config/gh",
  ".config/hub",
  ".config/gcloud",
  ".config/op",
  ".git-credentials",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".vault-token",
  ".password-store",
  ".terraform.d/credentials.tfrc.json",
  ".local/share/keyrings",
  "Library/Keychains",
  ".claude/.credentials.json",
  ".codex/auth.json",
  ".pi/agent/auth.json",
  ".grok/auth.json",
]);
