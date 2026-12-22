/** Another change was saved first; nothing of this one was. */
export class ShellPolicyConflict extends Error {
  constructor() {
    super("Remote access changed. Refresh and try again.");
  }
}
