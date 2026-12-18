# Orkestrator modification of Moby seccomp/v0.3.0, Apache-2.0.
# Keep capability checks and clone3's ENOSYS fallback. Replace only the
# two architecture-specific clone flag filters for non-SYS_ADMIN callers.
if .defaultAction != "SCMP_ACT_ERRNO" or
   ([.syscalls[] | select(.names == ["clone"] and .args)] | length) != 2
then error("Review the upstream profile before changing the pin") else . end
| .syscalls |= map(select(.names != ["clone"]))
| .syscalls += [{
    # runc treats ENOSYS as an unavailable keyring and EPERM as fatal.
    # Keep keyctl denied. Never give the worker kernel keyring access.
    names: ["keyctl"], action: "SCMP_ACT_ERRNO", errnoRet: 38
  }, {
    comment: "Orkestrator rootless worker: RootlessKit, containerd and runc namespaces and mounts",
    action: "SCMP_ACT_ALLOW",
    excludes: {caps: ["CAP_SYS_ADMIN"]},
    names: [
      "clone", "unshare", "setns", "sethostname",
      "mount", "umount2", "pivot_root",
      "open_tree", "move_mount", "mount_setattr", "fsopen", "fsconfig", "fsmount"
    ]
  }]
