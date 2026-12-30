// Files and directories that tests and their child processes create get the
// same permissions on every host. A portable worker runs its commands under
// umask 077, a developer's shell and CI under 022: a fixture that created a
// file with mode 0440 got 0400 there, and the test then failed on every run on
// that host and on none elsewhere.
//
// 022 is the wider of the two, so it hides nothing: a file the product must
// keep private has to be made private by the product, not by the host.
process.umask(0o022);
