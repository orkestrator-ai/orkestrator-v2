/** A write may have succeeded, but this tab could not confirm the resulting settings. */
export class UnconfirmedComposerControlsError extends Error {
  constructor() {
    super("Could not confirm the updated settings. Review the settings and send again.");
    this.name = "UnconfirmedComposerControlsError";
  }
}
