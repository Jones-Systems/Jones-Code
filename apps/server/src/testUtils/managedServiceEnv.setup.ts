// Keep setup independent of the launcher and its runtime filesystem probes.
// Agents inside a managed T3 service inherit its home and launcher context; CI has neither.
for (const name of ["T3CODE_HOME", "T3_BOOT_SERVICE_UNIT", "T3_SERVICE_LAUNCHER_CONTEXT"]) {
  delete process.env[name];
}
