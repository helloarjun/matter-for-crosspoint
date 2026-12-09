// npm runs this on every supported desktop. The Python launcher owns the guarded CLI call.
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const windows = process.platform === "win32";
const args = [path.join(__dirname, "setup.py"), "deploy", ...process.argv.slice(2)];
const run = windows
  ? spawnSync("py", ["-3", ...args], { stdio: "inherit" })
  : spawnSync("python3", args, { stdio: "inherit" });
if (run.error) console.error("Install Python 3.9 or newer and retry the deployment.");
process.exitCode = run.status ?? 1;
