"""Deploy the prebuilt Worker and prepare the reader from the same setup."""
import getpass
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

BASE = Path(__file__).resolve().parent
CF_VERSION = "1.0.0-rc.7"
KEY = re.compile(r"[A-Za-z0-9_-]{43}")
NAME = re.compile(r"matter-x3-[a-f0-9]{12}")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def private_json(path, value):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as f:
        json.dump(value, f)
    os.replace(f.name, path)


def get_json(url, key):
    request = Request(url, headers={"Authorization": "Bearer " + key, "Accept": "application/json",
                                    "User-Agent": "Matter-for-CrossPoint/0.2 (personal setup)"})
    with build_opener(NoRedirect()).open(request, timeout=20) as response:
        return json.load(response)


def config_home():
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support"
    if os.name == "nt":
        return Path(os.environ["APPDATA"])
    return Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))


def identity(directory):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = directory / "worker.json"
    if not path.exists():
        value = {"name": "matter-x3-" + secrets.token_hex(6), "reader_key": secrets.token_urlsafe(32)}
        # Exclusive creation also keeps a simultaneous setup from replacing a working key.
        try:
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as f:
                json.dump(value, f)
        except FileExistsError:
            pass
    value = json.loads(path.read_text())
    if not NAME.fullmatch(value["name"]) or not KEY.fullmatch(value["reader_key"]):
        raise ValueError("The saved Worker setup is damaged. Restore worker.json from a backup.")
    return value


def cf_command():
    if shutil.which("cf"):
        return [shutil.which("cf")]
    if shutil.which("npx"):
        return [shutil.which("npx"), "--yes", "cf@" + CF_VERSION]
    raise ValueError("Install Node.js LTS from https://nodejs.org and reopen setup.")


def cf_environment(account=None):
    env = {**os.environ, "CI": "true", "WRANGLER_LOG_SANITIZE": "true", "npm_config_logs_max": "0"}
    # Inherited debug or output-file settings must not redirect a deployment diff to a log.
    for key in ("DEBUG", "NODE_DEBUG", "NODE_DEBUG_NATIVE", "WRANGLER_LOG",
                "WRANGLER_OUTPUT_FILE_DIRECTORY", "WRANGLER_OUTPUT_FILE_PATH"):
        env.pop(key, None)
    if account:
        env["CLOUDFLARE_ACCOUNT_ID"] = account
    return env


def run_deployment(cf, args, *, directory=None, account=None):
    # Even a rejected upload can print OLD remote plaintext which the installer never saw.
    # Discard both streams at the process boundary, including on failure or interruption.
    detached = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
    result = subprocess.run(cf + args, cwd=directory, env=cf_environment(account),
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, **detached)
    if result.returncode:
        raise ValueError(f"Cloudflare exited with code {result.returncode}. "
                         "Check your account, workers.dev subdomain, and Worker settings in Workers & Pages, then retry.")


def cf_metadata(cf, args, account=None):
    # Worker metadata can contain legacy plaintext too. Use only the specific fields needed by setup.
    result = subprocess.run(cf + args, env=cf_environment(account), stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if result.returncode == 0:
        try:
            data = json.loads(result.stdout)
            if isinstance(data, dict):
                return data
        except (ValueError, UnicodeError):
            pass
    return {}


def select_account(accounts):
    if os.environ.get("CLOUDFLARE_ACCOUNT_ID") or not accounts:
        return None
    if len(accounts) > 1:
        print("Choose the Cloudflare account to host your Worker.")
        for i, account in enumerate(accounts, 1):
            print(f"{i}. {account['name']}")
        choice = input("Account number: ").strip()
        if not choice.isdecimal() or not 1 <= int(choice) <= len(accounts):
            raise ValueError("Choose one of the listed Cloudflare accounts and run setup again.")
        return accounts[int(choice) - 1]["id"]
    return accounts[0]["id"]


def worker_origin(cf, name, account):
    pattern = re.compile(r"https://" + re.escape(name) + r"\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev")
    worker = cf_metadata(cf, ["workers", "get", name], account)
    subdomain = worker.get("subdomain") or {}
    origin = subdomain.get("url") if isinstance(subdomain, dict) else None
    if isinstance(origin, str) and pattern.fullmatch(origin):
        return origin
    print("In Workers & Pages, open " + name + " → Settings → Domains & Routes.")
    origin = input("Paste its production workers.dev address: ").strip().rstrip("/")
    if not pattern.fullmatch(origin):
        raise ValueError("Copy the production HTTPS address for " + name + " and run setup again.")
    return origin


def deploy(cf, source, name, token, key, account=None):
    # Keep the named production bundle and transient secrets outside the distributable.
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        dest = root / ".cloudflare" / "output" / "v1"
        shutil.copytree(source, dest)
        config = dest / "workers" / "default" / "worker.config.json"
        data = json.loads(config.read_text())
        for binding in ("MATTER_API_TOKEN", "READER_KEY"):
            if data.get("env", {}).get(binding, {}).get("type") != "secret":
                raise ValueError("The Worker build must declare both credentials as secrets. Rebuild the Worker.")
        data["name"] = name
        config.write_text(json.dumps(data))
        secret_file = root / "secrets.json"
        private_json(secret_file, {"MATTER_API_TOKEN": token, "READER_KEY": key})
        command = ["deploy", "--prebuilt", "--mode", "production", "--no-provision", "--secrets-file", str(secret_file)]
        print("Deploying " + name + " to your Cloudflare account.", flush=True)
        run_deployment(cf, command, directory=root, account=account)


def reader_request(host, timeout=15):
    host = host.strip().removeprefix("http://").rstrip("/")
    if host != "crosspoint.local":
        try:
            addr = ipaddress.IPv4Address(host)
        except ipaddress.AddressValueError:
            raise ValueError("Enter the private Wi-Fi address shown on the reader.") from None
        if not any(addr in ipaddress.ip_network(cidr) for cidr in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")):
            raise ValueError("Enter the private Wi-Fi address shown on the reader.")
    opener = build_opener(ProxyHandler({}), NoRedirect())

    def request(path, body=None, headers=None, limit=128 * 1024):
        req = Request("http://" + host + path, data=body, headers=headers or {})
        with opener.open(req, timeout=timeout) as res:
            data = res.read(limit + 1)
            if len(data) > limit:
                raise ValueError("The reader returned more data than expected.")
            length = getattr(res, "headers", {}).get("Content-Length")
            if length is not None and len(data) != int(length):
                raise ValueError("The transfer was interrupted. Reopen File Transfer and try again.")
            return data
    return request


def probe_reader(host="crosspoint.local"):
    try:
        request = reader_request(host, timeout=2)
        device = json.loads(request("/api/status"))
        return device.get("firmwareFamily") == "crosspoint"
    except (OSError, ValueError, KeyError):
        return False


def plugin_source_dir():
    plugin = BASE / "matter"
    if not plugin.is_dir():
        plugin = BASE.parent / "matter.crosspoint-plugin"
    return plugin


def upload_plugin_files(host, source_dir, names):
    request = reader_request(host)

    device = json.loads(request("/api/status"))
    manifest = json.loads((source_dir / "manifest.json").read_text())
    caps = device.get("pluginCapabilities", "").split(",")
    if device.get("firmwareFamily") != "crosspoint" or not set(manifest["compatibility"]["requires"]).issubset(caps):
        raise ValueError("The device is missing a required CrossPoint catalog feature. Check its firmware.")
    # Hidden roots can be missing from /api/files. Ask the firmware which
    # installation it actually loads, then allow only its three known roots.
    plugins = json.loads(request("/api/plugins"))
    if not isinstance(plugins, list):
        raise ValueError("Could not check installed plugins. Reopen File Transfer.")
    installed = next((entry for entry in plugins if entry.get("name", "").lower() == "matter"), None)
    directory = "/plugins/matter"
    if installed is not None:
        directory = installed.get("dir", "")
        if directory.lower() not in ("/.crosspoint/plugins/matter", "/plugins/matter", "/.plugins/matter"):
            raise ValueError("Unexpected Matter folder. Check the installation on the SD card.")
    else:
        for parent, name in (("/", "plugins"), ("/plugins", "matter")):
            entries = json.loads(request("/api/files?" + urlencode({"path": parent})))
            found = next((f for f in entries if f["name"].lower() == name), None)
            if found and not found["isDirectory"]:
                raise ValueError("A file is in the way of the plugin folder. Open the reader’s file manager.")
            if not found:
                request("/mkdir", urlencode({"path": parent, "name": name}).encode())
    # CrossPoint stages overwrite uploads. Switch pairing only after the payload is present.
    for name in names:
        boundary = "matter-" + secrets.token_hex(16)
        header = ('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="' +
                  name + '"\r\nContent-Type: application/octet-stream\r\n\r\n').encode()
        body = (source_dir / name).read_bytes()
        request("/upload?" + urlencode({"path": directory, "overwrite": 1}), header + body + ("\r\n--" + boundary + "--\r\n").encode(),
                {"Content-Type": "multipart/form-data; boundary=" + boundary})
        if request("/download?" + urlencode({"path": directory + "/" + name})) != body:
            raise ValueError("The reader could not verify " + name + ". Use the prepared Card Setup folder.")


def pair_wifi(host, card):
    files = ["README.md", "DETAILS.md", "plugin.js", "device.json", "manifest.json"]
    if (card / "server.json").is_file():
        files.append("server.json")
    files.append("config.json")
    upload_plugin_files(host, card, tuple(files))
    print("Paired over Wi-Fi. Exit File Transfer now.")


def update_plugin(host=None):
    plugin = plugin_source_dir()
    if not host:
        print("On your X3, open Home → File Transfer → Join Network.")
        if probe_reader("crosspoint.local"):
            choice = input("Found reader at crosspoint.local. Press Enter to update plugin files, or type another IP: ").strip()
            host = choice or "crosspoint.local"
        else:
            host = input("Enter the Wi-Fi address shown on the reader: ").strip()
    if not host:
        raise ValueError("Enter the private Wi-Fi address shown on the reader.")
    # Never read or write config.json over HTTP so SD-card-paired reader keys never cross Wi-Fi.
    upload_plugin_files(host, plugin, ("README.md", "DETAILS.md", "plugin.js", "device.json", "manifest.json"))
    print("Updated plugin files on the reader. Update your Worker or local companion too.")
    print("Exit File Transfer now.")


def prompt_pairing(card, origin, key):
    print("Worker connected. For SD setup, copy this folder into the existing plugin location or use /plugins for a new install.")
    print(card)
    if probe_reader("crosspoint.local"):
        print("Found reader at crosspoint.local. Wi-Fi pairing sends the reader key over unencrypted HTTP.")
        choice = input("Type 'y' to pair at crosspoint.local, another IP, or press Return for SD card setup: ").strip()
        host = "crosspoint.local" if choice.lower() == "y" else choice
    else:
        print("To pair over trusted home Wi-Fi (unencrypted HTTP), open File Transfer on the X3 now.")
        host = input("Reader address (press Return for SD card setup): ").strip()
    if host:
        pair_wifi(host, card)
    else:
        print("For later manual pairing in web settings → Plugins → Matter, use this private code:")
        print(origin + "#" + key)
    print("Exit File Transfer. Open Home → Plugins → Matter, choose an article, and select Fetch.")
    print("After downloading, return to Home and open the saved article in your library.")
    if not host and sys.platform == "darwin":
        subprocess.run(["open", str(card.parent)], check=False)


def prepare_card(directory, origin, key):
    card = directory / "Card Setup" / "matter"
    plugin = plugin_source_dir()
    card.mkdir(mode=0o700, parents=True, exist_ok=True)
    for filename in json.loads((plugin / "manifest.json").read_text())["files"]:
        shutil.copyfile(plugin / filename, card / filename)
    private_json(card / "config.json", {"server": origin, "reader_key": key})
    private_json(card / "server.json", {"server": origin})
    return card


def authenticate_setup():
    source = BASE / ".cloudflare" / "output" / "v1"
    if not source.is_dir():
        raise ValueError("Open the extracted Cloudflare setup ZIP, or run npm run build in the source worker folder.")
    cf = cf_command()
    auth = cf_metadata(cf, ["auth", "whoami"])
    if not auth.get("authenticated"):
        subprocess.run(cf + ["auth", "login"], check=True)
        auth = cf_metadata(cf, ["auth", "whoami"])
        if not auth.get("authenticated"):
            raise ValueError("Sign in to your Cloudflare account and reopen setup.")
    account = select_account(auth.get("accounts", []))
    print("Copy your existing Matter Pro token from https://web.getmatter.com/settings.")
    if not sys.stdin.isatty():
        raise ValueError("Run setup in a terminal so your Matter token can be entered privately.")
    token = getpass.getpass("Matter API token (hidden): ").strip()
    if not token.startswith("mat_") or any(c.isspace() for c in token):
        raise ValueError("Copy the token beginning with mat_ from Matter settings.")
    account_id = get_json("https://api.getmatter.com/public/v1/me", token).get("id")
    if not isinstance(account_id, str) or not account_id:
        raise ValueError("Matter did not return your account. Check your token.")
    owner = hashlib.sha256(account_id.encode()).hexdigest()[:16]
    directory = config_home() / "Matter for CrossPoint" / owner / "Worker"
    return source, cf, account, token, directory


def main():
    print("Set Up Matter on Cloudflare")
    source, cf, account, token, directory = authenticate_setup()
    saved = identity(directory)
    name, key = saved["name"], saved["reader_key"]
    deploy(cf, source, name, token, key, account)
    origin = worker_origin(cf, name, account)
    if get_json(origin + "/pair", key).get("service") != "matter-crosspoint":
        raise ValueError("Pairing did not reach the Matter Worker. Check its address and rerun setup.")
    card = prepare_card(directory, origin, key)
    prompt_pairing(card, origin, key)


def upgrade(host=None):
    print("Upgrade Matter Worker and Reader Plugin")
    source, cf, account, token, directory = authenticate_setup()
    if not (directory / "worker.json").is_file():
        raise ValueError("No saved Worker setup found on this computer. Run option 1 (Set Up Cloudflare) first.")
    saved = identity(directory)
    name, key = saved["name"], saved["reader_key"]
    deploy(cf, source, name, token, key, account)
    origin = worker_origin(cf, name, account)
    if get_json(origin + "/pair", key).get("service") != "matter-crosspoint":
        raise ValueError("Upgrade did not reach the Matter Worker. Check its address and retry.")
    prepare_card(directory, origin, key)
    print("Cloudflare Worker upgraded.")
    update_plugin(host)


def rotate_key():
    print("Rotate Matter Reader Key")
    source, cf, account, token, directory = authenticate_setup()
    saved = identity(directory)
    name = saved["name"]
    new_key = secrets.token_urlsafe(32)
    deploy(cf, source, name, token, new_key, account)
    # Persist immediately once Cloudflare accepts the new key so a later failure cannot restore the revoked key.
    private_json(directory / "worker.json", {"name": name, "reader_key": new_key})
    origin = worker_origin(cf, name, account)
    if get_json(origin + "/pair", new_key).get("service") != "matter-crosspoint":
        raise ValueError("Pairing did not reach the Matter Worker with the new key. Check its address and retry.")
    print("Reader key rotated. The previous key is now revoked.")
    card = prepare_card(directory, origin, new_key)
    prompt_pairing(card, origin, new_key)


if __name__ == "__main__":
    try:
        if len(sys.argv) == 1:
            print("1. Set Up Cloudflare\n2. Rename Existing Matter Articles\n3. Rotate Reader Key\n4. Update Plugin on Reader\n5. Upgrade Worker and Reader Plugin")
            action = input("Choose an action [1]: ").strip()
            if action in ("", "1"):
                main()
            elif action == "2":
                from rename_articles import run
                run()
            elif action == "3":
                rotate_key()
            elif action == "4":
                update_plugin()
            elif action == "5":
                upgrade()
            else:
                sys.exit("Choose 1, 2, 3, 4, or 5 when you reopen setup.")
        elif sys.argv[1] == "rename" and len(sys.argv) <= 3:
            from rename_articles import run
            run(sys.argv[2] if len(sys.argv) == 3 else None)
        elif sys.argv[1] == "rotate-key" and len(sys.argv) == 2:
            rotate_key()
        elif sys.argv[1] == "update-plugin" and len(sys.argv) <= 3:
            update_plugin(sys.argv[2] if len(sys.argv) == 3 else None)
        elif sys.argv[1] == "upgrade" and len(sys.argv) <= 3:
            upgrade(sys.argv[2] if len(sys.argv) == 3 else None)
        elif sys.argv[1] in ("deploy", "upload-version"):
            command = ["deploy"] if sys.argv[1] == "deploy" else ["workers", "versions", "create"]
            run_deployment(cf_command(), command + sys.argv[2:])
            print("Cloudflare command completed.")
        else:
            sys.exit("Use setup.py for personal setup, or choose rename, rotate-key, update-plugin, upgrade, deploy, or upload-version.")
    except HTTPError as error:
        sys.exit("Setup received HTTP " + str(error.code) + ". Check the account token or deployed Worker, then rerun setup.")
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError, KeyboardInterrupt) as error:
        sys.exit("Setup stopped. " + str(error))
