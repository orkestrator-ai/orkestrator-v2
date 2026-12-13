// The desktop and the CLI verify the same installed-instance descriptors.
export {
  createProcessStartReader,
  readProcessStartTime,
  readLinuxProcessIdentity,
  parseProcStatStartTicks,
  parseProcStatBootTime,
  parsePsLstart,
  type ProcessStartReader,
  type ProcessStartSources,
} from "@orkestrator/protocol/node/standalone-service";
