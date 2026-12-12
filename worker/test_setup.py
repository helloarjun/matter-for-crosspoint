import io
import json
import os
import subprocess
import sys
import textwrap
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

import setup


class DeploymentOutput(unittest.TestCase):
    def test_installer_discards_raw_output_on_success_and_failure(self):
        # Run a real subprocess. In-process stdout mocks would miss a child inheriting fd 1 or 2.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = root / "source/workers/default/worker.config.json"
            config.parent.mkdir(parents=True)
            config.write_text(json.dumps({"env": {k: {"type": "secret"} for k in ("MATTER_API_TOKEN", "READER_KEY")}}))
            fake = root / "fake_cf.py"
            fake.write_text(textwrap.dedent("""
                import json, os, pathlib, sys
                path = pathlib.Path(sys.argv[sys.argv.index("--secrets-file") + 1])
                bindings = json.loads(path.read_text())
                assert sys.stdin.read() == ""
                assert os.environ.get("WRANGLER_LOG_SANITIZE") == "true"
                assert "DEBUG" not in os.environ and "WRANGLER_OUTPUT_FILE_PATH" not in os.environ
                if os.name != "nt":
                    assert path.stat().st_mode & 0o077 == 0
                print("old dashboard value: mat_OLD_REMOTE_CANARY", flush=True)
                os.write(2, b"error: remote reader credential without a token prefix")
                for value in bindings.values():
                    assert value not in sys.argv
                    os.write(1, value.encode()[:4])
                    os.write(1, value.encode()[4:])
                    os.write(2, value.encode())
                pathlib.Path(os.environ["TEST_RECEIPT"]).write_text(str(path))
                sys.exit(int(os.environ["TEST_EXIT"]))
            """))
            program = textwrap.dedent("""
                from pathlib import Path
                import setup, sys
                try:
                    setup.deploy([sys.executable, sys.argv[1]], Path(sys.argv[2]), "matter-x3-123456789abc",
                                 "mat_CURRENT_CANARY", "reader-CANARY")
                except ValueError as exc:
                    sys.exit(str(exc))
            """)
            for code in (0, 17):
                receipt = root / "receipt"
                env = {**os.environ, "TEST_EXIT": str(code), "TEST_RECEIPT": str(receipt),
                       "WRANGLER_LOG_SANITIZE": "false", "DEBUG": "*", "WRANGLER_OUTPUT_FILE_PATH": str(root/"log")}
                result = subprocess.run([sys.executable, "-B", "-c", program, str(fake), str(root/"source")],
                                        cwd=Path(setup.__file__).parent, env=env, capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, code == 0)
                self.assertEqual(result.stdout, "Deploying matter-x3-123456789abc to your Cloudflare account.\n")
                self.assertEqual(result.stderr, "" if code == 0 else
                                 "Cloudflare exited with code 17. Check your account, workers.dev subdomain, "
                                 "and Worker settings in Workers & Pages, then retry.\n")
                self.assertFalse(Path(receipt.read_text()).exists())
                self.assertFalse((root/"log").exists())

    def test_maintainer_entry_points_hide_failed_version_and_deploy_diffs(self):
        worker = Path(setup.__file__).parent
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            if os.name == "nt":
                cli = root / "cf.cmd"
                cli.write_text("@echo off\necho mat_REMOTE_ONLY\necho mat_REMOTE_ONLY 1>&2\nexit /b 23\n")
            else:
                cli = root / "cf"
                cli.write_text("#!/bin/sh\necho mat_REMOTE_ONLY\necho mat_REMOTE_ONLY >&2\nexit 23\n")
                cli.chmod(0o755)
            env = {**os.environ, "PATH": str(root) + os.pathsep + os.environ["PATH"]}
            commands = [[sys.executable, "-B", "setup.py", "upload-version", "--dry-run"],
                        ["node", "deploy.cjs", "--dry-run"]]
            self.assertEqual(json.loads((worker / "package.json").read_text())["scripts"]["deploy"], "node deploy.cjs")
            for command in commands:
                result = subprocess.run(command, cwd=worker, env=env, capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("code 23", result.stderr)
                self.assertNotIn("mat_REMOTE_ONLY", result.stdout + result.stderr)

    def test_refuses_a_plaintext_build_before_starting_the_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = root / "workers/default/worker.config.json"
            config.parent.mkdir(parents=True)
            config.write_text(json.dumps({"env":{"MATTER_API_TOKEN":{"type":"plain_text"},"READER_KEY":{"type":"secret"}}}))
            with patch("setup.run_deployment") as run:
                with self.assertRaisesRegex(ValueError, "declare both credentials as secrets"):
                    setup.deploy(["cf"], root, "matter-x3-123456789abc", "mat_fake", "key")
                run.assert_not_called()

    def test_worker_url_comes_only_from_the_expected_metadata_field(self):
        name = "matter-x3-123456789abc"
        url = f"https://{name}.example.workers.dev"
        with patch("setup.cf_metadata", return_value={"subdomain":{"url":url},"secret":"mat_OTHER"}):
            self.assertEqual(setup.worker_origin(["cf"], name, None), url)
        with patch("setup.cf_metadata", return_value={"subdomain":{"url":url+"/?token=mat_OTHER"}}), \
                patch("builtins.input", return_value=url), patch("builtins.print") as output:
            self.assertEqual(setup.worker_origin(["cf"], name, None), url)
            self.assertNotIn("mat_OTHER", str(output.call_args_list))


class WifiSetup(unittest.TestCase):
    def test_verifies_files_and_switches_pairing_last(self):
        with tempfile.TemporaryDirectory() as tmp:
            card = Path(tmp) / "matter"
            shutil.copytree(Path(__file__).resolve().parents[1] / "matter.crosspoint-plugin", card)
            (card / "config.json").write_text('{"reader_key":"local-test"}')
            requires = json.loads((card / "manifest.json").read_text())["compatibility"]["requires"]
            uploads = []
            def response(req, timeout):
                url = urlparse(req.full_url)
                self.assertEqual(url.hostname, "192.168.1.8")
                if url.path == "/api/status":
                    return io.BytesIO(json.dumps({"firmwareFamily":"crosspoint","pluginCapabilities":",".join(requires)}).encode())
                if url.path in ("/api/plugins", "/api/files"):
                    return io.BytesIO(b"[]")
                if url.path == "/mkdir":
                    return io.BytesIO(b"ok")
                if url.path == "/upload":
                    self.assertIn("overwrite=1", url.query)
                    name = req.data.split(b'filename="', 1)[1].split(b'"')[0].decode()
                    self.assertIn((card/name).read_bytes(), req.data)
                    uploads.append(name)
                    return io.BytesIO(b"ok")
                self.assertEqual(url.path,"/download")
                dest = parse_qs(url.query)["path"][0]
                self.assertEqual(dest, "/plugins/matter/" + uploads[-1])
                return io.BytesIO((card/uploads[-1]).read_bytes())
            with patch("setup.build_opener") as opener:
                opener.return_value.open.side_effect = response
                setup.pair_wifi("http://192.168.1.8/", card)
            self.assertEqual(uploads, ["README.md","DETAILS.md","plugin.js","device.json","manifest.json","config.json"])

    def test_hub_install_uses_active_folder_and_rejects_paths_outside_plugin_roots(self):
        plugin = Path(__file__).resolve().parents[1] / "matter.crosspoint-plugin"
        requires = json.loads((plugin / "manifest.json").read_text())["compatibility"]["requires"]
        def request(path, *args):
            url = urlparse(path)
            if url.path == "/api/status":
                return json.dumps({"firmwareFamily": "crosspoint", "pluginCapabilities": ",".join(requires)})
            if url.path == "/api/plugins":
                return json.dumps([{"name": "matter", "dir": directory}])
            dest = parse_qs(url.query)["path"][0]
            if url.path == "/upload":
                self.assertEqual(dest, directory)
                return b"ok"
            self.assertEqual(url.path, "/download")
            self.assertEqual(dest, directory + "/plugin.js")
            return (plugin / "plugin.js").read_bytes()
        with patch("setup.reader_request", return_value=request):
            for directory in ("/.crosspoint/plugins/matter", "/.plugins/matter", "/plugins/matter"):
                setup.upload_plugin_files("crosspoint.local", plugin, ["plugin.js"])
            directory = "/plugins/matter/../../private"
            with self.assertRaisesRegex(ValueError, "Unexpected Matter"):
                setup.upload_plugin_files("crosspoint.local", plugin, ["plugin.js"])

    def test_short_download_cannot_be_mistaken_for_a_valid_smaller_page_record(self):
        partial = io.BytesIO(b"1234")
        partial.headers = {"Content-Length": "10"}
        with patch("setup.build_opener") as opener:
            opener.return_value.open.return_value = partial
            reader = setup.reader_request("crosspoint.local")
            with self.assertRaisesRegex(ValueError, "transfer was interrupted"):
                reader("/download?path=progress.bin", limit=32)

    def test_rejects_public_or_unrecognized_device_before_writing(self):
        with patch("setup.build_opener") as opener:
            for host in ("example.org", "https://reader.example", "8.8.8.8", "192.168.1.1@external.example"):
                with self.assertRaises(ValueError):
                    setup.pair_wifi(host, Path("."))
            opener.assert_not_called()
            opener.return_value.open.return_value = io.BytesIO(b'{"firmwareFamily":"other"}')
            with self.assertRaises(ValueError):
                setup.pair_wifi("crosspoint.local", Path(__file__).resolve().parents[1] / "matter.crosspoint-plugin")
            self.assertEqual(opener.return_value.open.call_count,1)

    def test_update_plugin_uploads_only_payload_files_without_touching_config(self):
        plugin = Path(__file__).resolve().parents[1] / "matter.crosspoint-plugin"
        requires = json.loads((plugin / "manifest.json").read_text())["compatibility"]["requires"]
        uploads = []
        def response(req, timeout):
            url = urlparse(req.full_url)
            if url.path == "/api/status":
                return io.BytesIO(json.dumps({"firmwareFamily":"crosspoint","pluginCapabilities":",".join(requires)}).encode())
            if url.path in ("/api/plugins", "/api/files"):
                return io.BytesIO(b"[]")
            if url.path == "/mkdir":
                return io.BytesIO(b"ok")
            if url.path == "/upload":
                name = req.data.split(b'filename="', 1)[1].split(b'"')[0].decode()
                uploads.append(name)
                return io.BytesIO(b"ok")
            dest = parse_qs(url.query)["path"][0]
            self.assertNotEqual(dest, "/plugins/matter/config.json")
            return io.BytesIO((plugin / uploads[-1]).read_bytes())
        with patch("setup.build_opener") as opener:
            opener.return_value.open.side_effect = response
            setup.update_plugin("192.168.1.9")
        self.assertEqual(uploads, ["README.md", "DETAILS.md", "plugin.js", "device.json", "manifest.json"])

    def test_prompt_pairing_defaults_return_to_sd_and_requires_explicit_wifi_opt_in(self):
        with tempfile.TemporaryDirectory() as tmp:
            card = Path(tmp) / "matter"
            card.mkdir()
            with patch("setup.probe_reader", return_value=True), \
                    patch("builtins.input", return_value=""), \
                    patch("setup.pair_wifi") as pair, \
                    patch("setup.subprocess.run"):
                setup.prompt_pairing(card, "https://matter-x3-123456789abc.example.workers.dev", "k" * 43)
                pair.assert_not_called()
            with patch("setup.probe_reader", return_value=True), \
                    patch("builtins.input", return_value="y"), \
                    patch("setup.pair_wifi") as pair:
                setup.prompt_pairing(card, "https://matter-x3-123456789abc.example.workers.dev", "k" * 43)
                pair.assert_called_once_with("crosspoint.local", card)

    def test_rotate_key_persists_new_key_immediately_after_deploy(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp) / "Worker"
            saved = setup.identity(directory)
            old_key = saved["reader_key"]
            origin = f"https://{saved['name']}.example.workers.dev"
            with patch("setup.authenticate_setup", return_value=(Path(tmp), ["cf"], None, "mat_tok", directory)), \
                    patch("setup.deploy") as dep, \
                    patch("setup.worker_origin", return_value=origin), \
                    patch("setup.get_json", return_value={"service": "wrong"}):
                with self.assertRaises(ValueError):
                    setup.rotate_key()
                new_key = json.loads((directory / "worker.json").read_text())["reader_key"]
                self.assertNotEqual(new_key, old_key)
                self.assertEqual(dep.call_args[0][4], new_key)

    def test_upgrade_redeploys_worker_and_updates_reader_plugin(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp) / "Worker"
            saved = setup.identity(directory)
            origin = f"https://{saved['name']}.example.workers.dev"
            with patch("setup.authenticate_setup", return_value=(Path(tmp), ["cf"], None, "mat_tok", directory)), \
                    patch("setup.deploy") as dep, \
                    patch("setup.worker_origin", return_value=origin), \
                    patch("setup.get_json", return_value={"service": "matter-crosspoint"}), \
                    patch("setup.update_plugin") as upd:
                setup.upgrade("192.168.1.9")
                dep.assert_called_once()
                upd.assert_called_once_with("192.168.1.9")
                card = directory / "Card Setup" / "matter"
                self.assertEqual(json.loads((card / "server.json").read_text()), {"server": origin})
                self.assertNotIn("reader_key", (card / "server.json").read_text())

    def test_upgrade_refuses_when_no_saved_worker_exists(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp) / "Worker"
            with patch("setup.authenticate_setup", return_value=(Path(tmp), ["cf"], None, "mat_tok", directory)), \
                    patch("setup.deploy") as dep:
                with self.assertRaisesRegex(ValueError, "No saved Worker setup"):
                    setup.upgrade("192.168.1.9")
                dep.assert_not_called()


# The project CI invokes this suite by name. Discovery already includes both modules.
def load_tests(loader, tests, pattern):
    if pattern is None:
        tests.addTests(loader.loadTestsFromName("test_rename_articles"))
    return tests


if __name__ == "__main__":
    unittest.main()
