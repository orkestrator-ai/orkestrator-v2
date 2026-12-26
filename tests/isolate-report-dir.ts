// The validation worker names a folder for this command's JUnit reports, and
// whoever starts the runner has read it by now. A test that runs a throwaway
// suite of its own, some of them made to fail, must not hand the folder on:
// its reports would be counted with this run's.
delete process.env.ORKESTRATOR_TEST_REPORT_DIR;
