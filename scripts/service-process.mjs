// Shared by the native smoke test (streamed over stdin) and synthetic procfs tests.
// Docker Compose init:true makes the real Node service a direct child of PID 1.
// Identify its exact argv, parent and UID, never a substring or the init wrapper.
export function findServiceProcess(fs, service, probePid) {
  const uid = {core: 10001, gateway: 10002, admin: 10003}[service];
  if (!Object.hasOwn({core: 10001, gateway: 10002, admin: 10003}, service)) {
    throw new Error("unsupported service for process verification");
  }
  const matches = [];
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^[1-9]\d*$/.test(pid) || pid === "1" || pid === String(probePid)) continue;
    try {
      const proc = "/proc/" + pid;
      const argv = fs.readFileSync(proc + "/cmdline", "utf8").split("\0");
      // Linux cmdline ends in NUL. The Dockerfile specifies exactly these two argv entries.
      if (argv.length !== 3 || argv[2] !== "" ||
          !["node", "/usr/local/bin/node"].includes(argv[0]) ||
          argv[1] !== "dist/" + service + "/src/main.mjs") continue;
      const status = fs.readFileSync(proc + "/status", "utf8");
      if (!/^PPid:[\t ]+1[\t ]*$/m.test(status)) continue;
      const ids = status.match(/^Uid:[\t ]+(\d+)[\t ]+(\d+)[\t ]+(\d+)[\t ]+(\d+)[\t ]*$/m);
      if (!ids || ids.slice(1).some(value => Number(value) !== uid)) continue;
      matches.push(pid);
    } catch (error) {
      // Transient processes may disappear between readdir and readFile.
      // Other read failures must not produce an apparent successful verification.
      if (!["ENOENT", "ESRCH"].includes(error?.code)) {
        throw new Error("process verification could not read procfs");
      }
    }
  }
  // Log only a controlled service name and the number of matches, never argv/env.
  if (matches.length !== 1) {
    throw new Error(`service process not uniquely identified (${service}; matches=${matches.length})`);
  }
  return matches[0];
}
