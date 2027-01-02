/**
 * The shell features that load on demand behind their triggers (plan item
 * 3003, LA-7): the files panel, the bug-report sheet, and the host folder,
 * project copy and GitHub sign-in dialogs, joined later by the Add project
 * dialog, the confirmation dialogs behind menu choices (delete project and
 * restart backend, the coordinator's in `LazyConfirmationDialogs.tsx` and an
 * environment row's in `EnvironmentRow.tsx`) and the command node handover.
 * Each `Lazy*` wrapper imports this one module, so they are one dynamic chunk
 * rather than one each.
 *
 * Why one: every dynamic boundary that shares modules with the renderer entry
 * makes the bundler split those shared modules (an icon, the dialog
 * primitives, a store) into chunks of their own, and the entry then requests
 * each of them at startup. Five boundaries took the startup closure from 132
 * to 141 chunks and made a cold load over item 2007's slow link about half a
 * second slower despite carrying fewer bytes; one boundary keeps it at 135
 * and the load time level. On ordinary connections the startup idle list
 * preloads the shared chunk. Reduced-data connections wait for user intent.
 * Since the startup closure ships as a few grouped chunks
 * (`vite-plugin-startup-chunks.ts`), those shared modules join the startup
 * groups instead; one boundary still keeps the features one lazy chunk.
 */
export { BugReportSheetHost } from "@/components/bug-report/BugReportSheet";
export { CommandHandoverDialog } from "@/components/federation/CommandHandoverDialog";
export { FileTransfersDialog } from "@/components/federation/FileTransfersDialog";
export { ProjectCopyDialog } from "@/components/federation/ProjectCopyDialog";
export { AddProjectDialog } from "@/components/projects/AddProjectDialog";
export { FilesPanel } from "@/components/files-panel/FilesPanel";
export { GitHubCliSetup } from "@/components/github/GitHubCliSetup";
export { HostPathPickerDialog } from "@/components/host-path/HostPathPickerDialog";
export { RestartBackendDialog } from "@/components/RestartBackendDialog";
export { DeleteProjectDialog } from "@/components/projects/DeleteProjectDialog";
