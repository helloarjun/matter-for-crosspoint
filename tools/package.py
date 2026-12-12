"""Build desktop bundles and a clean SD payload. Run from any directory on a Mac, PC, or Linux."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
PAYLOAD = ROOT / "matter.crosspoint-plugin"
MANIFEST = json.loads((PAYLOAD / "manifest.json").read_text())
DIST = ROOT / "dist"
PREFIX = "matter-crosspoint-" + MANIFEST["version"]
MAC_START = '''#!/bin/sh
cd "$(dirname "$0")" || exit 1
case "$(uname -m)" in
  arm64) arch=arm64 ;;
  x86_64) arch=amd64 ;;
  *) echo "This Mac architecture is unsupported."; exit 1 ;;
esac
exec "./bin/matter-$arch" "$@"
'''
MAC_PAIR = '''#!/bin/sh
cd "$(dirname "$0")" || exit 1
exec "./Start Matter.command" -pair
'''


def write_zip(label, entries):
    path = DIST / f"{PREFIX}-{label}.zip"
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, data, executable in entries:
            entry = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = (0o100755 if executable else 0o100644) << 16
            archive.writestr(entry, data, compress_type=zipfile.ZIP_DEFLATED)
    return path


def main():
    DIST.mkdir(exist_ok=True)
    files = [("matter/" + name, (PAYLOAD / name).read_bytes(), False) for name in MANIFEST["files"]]
    archives = [write_zip("plugin", files)]
    notices = [(name, (ROOT / name).read_bytes(), False)
               for name in ("README.md", "LICENSE", "docs/brand/matter-for-crosspoint.webp",
                            "docs/setup/browser-sync.png", "docs/setup/choose-articles.png")]
    worker = ROOT / "worker"
    build = worker / ".cloudflare" / "output" / "v1"
    if not (build / "workers/default/bundle/index.js").is_file():
        raise SystemExit("Build the Worker first with npm ci and npm run build in worker/.")
    setup = [(name, (worker / name).read_bytes(), False) for name in ("README.md", "setup.py", "rename_articles.py")]
    launcher = '#!/bin/sh\ncd "$(dirname "$0")" || exit 1\npython3 setup.py\nresult=$?\nprintf "\\nPress Return to close."\nread -r answer\nexit "$result"\n'
    setup.append(("Set Up Cloudflare.command", launcher, True))
    rename_mac = ("Rename Matter Articles.command", launcher.replace("python3 setup.py", "python3 -B setup.py rename"), True)
    rename_win = ("Rename Matter Articles.cmd", '@echo off\r\ncd /d "%~dp0"\r\npy -3 -B setup.py rename\r\nset "result=%errorlevel%"\r\npause\r\nexit /b %result%\r\n', False)
    rename_linux = ("rename-matter-articles", '#!/bin/sh\ncd "$(dirname "$0")" || exit 1\nexec python3 -B setup.py rename "$@"\n', True)
    rename_files = [(name, (worker / name).read_bytes(), False) for name in ("setup.py", "rename_articles.py")]
    rename_launchers = [rename_mac, rename_win, rename_linux]
    archives.append(write_zip("upgrade", rename_launchers + rename_files + notices))
    setup.extend(rename_launchers)
    for f in sorted(build.rglob("*")):
        if f.is_file() and not f.name.endswith(".map"):
            setup.append((".cloudflare/output/v1/" + f.relative_to(build).as_posix(), f.read_bytes(), False))
    web_licenses = []
    for module in ("fflate", "markdown-it", "entities", "linkify-it", "mdurl", "punycode.js", "uc.micro", "argparse"):
        license_file = next((worker / "node_modules" / module).glob("LICENSE*"))
        web_licenses.append(("licenses/" + module + ".txt", license_file.read_bytes(), False))
    setup.extend(web_licenses)
    browser = DIST / "browser-sync"
    if not (browser / "sync.html").is_file() or not (browser / "manifest.json").is_file():
        raise SystemExit("Build Browser Sync with npm run build:browser in worker/.")
    extension = [(f.relative_to(browser).as_posix(), f.read_bytes(), False) for f in sorted(browser.rglob("*")) if f.is_file()]
    archives.append(write_zip("browser-sync", extension + web_licenses + notices))
    archives.append(write_zip("cloudflare", setup + files + [("LICENSE", (ROOT / "LICENSE").read_bytes(), False)]))
    notices.extend(rename_files)
    notices.append(("worker/README.md", (worker / "README.md").read_bytes(), False))
    subprocess.run(["go", "mod", "download"], cwd=ROOT, check=True)
    for module in ["github.com/yuin/goldmark", "golang.org/x/sys", "golang.org/x/term"]:
        directory = subprocess.check_output(["go", "list", "-m", "-f", "{{.Dir}}", module], cwd=ROOT, text=True).strip()
        license_text = (Path(directory) / "LICENSE").read_bytes()
        notices.append(("licenses/" + module.split("/")[-1] + ".txt", license_text, False))
    for target, archs in [("darwin", ["arm64", "amd64"]), ("windows", ["amd64", "arm64"]), ("linux", ["amd64", "arm64"])]:
        mac = []
        for arch in archs:
            with tempfile.TemporaryDirectory() as temp:
                binary = Path(temp) / "companion"
                env = {**os.environ, "GOOS": target, "GOARCH": arch, "CGO_ENABLED": "0"}
                subprocess.run(["go", "build", "-mod=readonly", "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", str(binary), "."], cwd=ROOT, env=env, check=True)
                data = binary.read_bytes()
            if target == "darwin":
                mac.append(("bin/matter-" + arch, data, True))
            else:
                name = "Matter Companion.exe" if target == "windows" else "matter-companion"
                archives.append(write_zip(f"{target}-{arch}", [(name, data, True), rename_win if target == "windows" else rename_linux] + notices + files))
        if mac:
            launchers = [("Start Matter.command", MAC_START, True), ("Pair Reader.command", MAC_PAIR, True), rename_mac]
            archives.append(write_zip("mac", launchers + mac + notices + files))
    with (DIST / "SHA256SUMS.txt").open("w") as out:
        for archive in sorted(archives):
            print(hashlib.sha256(archive.read_bytes()).hexdigest(), "  ", archive.name, sep="", file=out)
    print("Built", len(archives), "archives in", DIST)


if __name__ == "__main__":
    main()
