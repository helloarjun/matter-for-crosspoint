import contextlib
import io
import json
from pathlib import Path
import posixpath
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit
from xml.sax.saxutils import escape
import zipfile

import rename_articles as tool


def epub(item, title):
    opf = ('<package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
           f'<dc:identifier>urn:matter:{item}</dc:identifier><dc:title>{escape(title)}</dc:title></metadata></package>')
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as book:
        book.writestr("EPUB/package.opf", opf)
    return out.getvalue()


class FileTransfer:
    """Only public file endpoints. Firmware clears the source cache even when rename then fails."""
    def __init__(self):
        self.status = {"firmwareFamily": "crosspoint", "version": "2.0.0", "device": "X3", "deviceId": "reader"}
        self.tree = {"/Matter": None, tool.CACHE: None, tool.BOOKMARKS: None, tool.CLIPPINGS: None}
        self.writes = []
        self.failure = None

    def resolve(self, path):
        # FAT resolves case-insensitively, but the firmware hashes the original
        # request spelling for reading positions and clipping stores.
        return next((k for k in self.tree if k.casefold() == path.casefold()), path)

    def request(self, url, body=None, headers=None, limit=128 * 1024):
        route, query = urlsplit(url).path, parse_qs(urlsplit(url).query)
        path = self.resolve(query.get("path", [""])[0])
        if route == "/api/status":
            return json.dumps(self.status).encode()
        if route == "/api/files":
            rows = [{"name": posixpath.basename(k), "size": len(v or b""), "isDirectory": v is None}
                    for k, v in self.tree.items() if posixpath.dirname(k) == path]
            return json.dumps(rows).encode()
        if route == "/download":
            if path not in self.tree:
                raise HTTPError(url, 404, "Missing", {}, None)
            return self.tree[path]
        self.writes.append(route)
        if route == "/upload":
            header, data = body.split(b"\r\n\r\n", 1)
            name = header.split(b'filename="')[1].split(b'"')[0].decode()
            target = path + "/" + name
            assert (name.startswith("matter-upgrade-") and name.endswith(".tmp")) or (
                (name == "progress.bin" or path == tool.CLIPPINGS) and query.get("overwrite") == ["1"] and target in self.tree)
            if self.failure == "page-overwrite" and name == "progress.bin":
                self.failure = None
                raise ConnectionResetError()
            assert path in self.tree and (target not in self.tree or query.get("overwrite") == ["1"])
            payload = data.rsplit(b"\r\n--", 1)[0]
            if self.failure == "upload":
                self.failure = None
                self.tree[target] = payload[:2]
                raise ConnectionResetError()
            self.tree[target] = payload
            if self.failure == "page-ack" and name == "progress.bin":
                self.failure = None
                raise ConnectionResetError()
            return b"ok"
        fields = parse_qs(body.decode())
        if route == "/delete":
            del self.tree[fields["path"][0]]
            return b"ok"
        parent, name = fields["path"][0], fields["name"][0]
        if route == "/mkdir":
            self.tree[parent + "/" + name] = None
        elif route == "/rename":
            dst = posixpath.dirname(parent) + "/" + name
            assert self.resolve(dst) not in self.tree
            if not parent.endswith(".epub"):
                self.tree[dst] = self.tree.pop(parent)
                if self.failure == "clip-rollback" and parent.startswith(tool.CLIPPINGS + "/epub_"):
                    self.failure = None
                    raise ConnectionResetError()
                return b"ok"
            cache = tool.cache_path(parent)
            for k in list(self.tree):
                if k == cache or k.startswith(cache + "/"):
                    del self.tree[k]
            if self.failure == "http":
                self.failure = None
                raise HTTPError(url, 500, "Move failed", {}, None)
            if self.failure == "before":
                self.failure = None
                raise ConnectionResetError()
            # CrossPoint 2.0.0 moves only the clipping files keyed by the
            # exact request path, including backups and the deletion journal.
            def store(path):
                return tool.CLIPPINGS + "/" + posixpath.basename(tool.cache_path(path)) + ".bin"
            for suffix in ("", ".bak", ".tmp", ".deleted", ".migrate.bak"):
                self.assert_free_store(store(dst) + suffix, url)
            for suffix in ("", ".bak", ".tmp", ".deleted", ".migrate.bak"):
                if store(parent) + suffix in self.tree:
                    self.tree[store(dst) + suffix] = self.tree.pop(store(parent) + suffix)
                    if self.failure == "native-move" + suffix:
                        self.failure = None
                        raise ConnectionResetError()
            actual = self.resolve(parent)
            self.tree[posixpath.dirname(actual) + "/" + name] = self.tree.pop(actual)
            if self.failure == "after":
                self.failure = None
                raise ConnectionResetError()
        else:
            raise AssertionError(route)
        return b"ok"

    def assert_free_store(self, path, url):
        if path in self.tree:
            raise HTTPError(url, 500, "Clipping store exists", {}, None)


class ArticleUpgrade(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.fs = FileTransfer()
        self.reader = tool.Reader(self.fs.request)
        self.old = "/Matter/itm_a.epub"
        self.new = "/Matter/A B Who - 2i.epub"
        self.data = epub("itm_a", "A / B: Who?")
        self.fs.tree[self.old] = self.data
        self.page = bytes(range(10))
        self.marks = b'{"bookmarks":[{"page":2}]}'

    def saved(self):
        progress, bookmarks = tool.state_paths(self.old)
        self.fs.tree[tool.cache_path(self.old)] = None
        self.fs.tree[progress] = self.page
        self.fs.tree[bookmarks] = self.marks

    def migrate(self):
        return tool.migrate(self.reader, self.fs.status, self.root, lambda msg: None)

    def check_result(self):
        self.assertNotIn(self.old, self.fs.tree)
        self.assertEqual(self.fs.tree[self.new], self.data)
        page, marks = tool.state_paths(self.new)
        self.assertEqual((self.fs.tree[page], self.fs.tree[marks]), (self.page, self.marks))

    def test_setup_action_discovery_and_idempotence(self):
        self.saved()
        other = "/Matter/Copy.epub"
        self.fs.tree[other] = b"unrelated"
        with patch.object(tool, "reader_request", return_value=self.fs.request), \
                patch.object(tool, "config_home", return_value=self.root), \
                contextlib.redirect_stdout(io.StringIO()) as output:
            tool.run()
            writes = list(self.fs.writes)
            tool.run()
        self.check_result()
        self.assertEqual(self.fs.tree[other], b"unrelated")
        self.assertEqual(self.fs.writes, writes)
        self.assertIn("No older Matter filenames found", output.getvalue())

    def test_existing_lowercase_folder_and_canonical_cache(self):
        del self.fs.tree["/Matter"]
        self.fs.tree["/matter"] = None
        old = self.old.replace("/Matter", "/matter")
        new = self.new.replace("/Matter", "/matter")
        self.fs.tree[old] = self.fs.tree.pop(self.old)
        self.fs.tree[tool.cache_path(self.old)] = None
        self.fs.tree[tool.state_paths(self.old)[0]] = self.page
        self.assertEqual(self.migrate(), (1, 0))
        self.assertEqual(self.fs.tree[new], self.data)
        for alias in tool.book_paths(new):
            self.assertEqual(self.fs.tree[tool.state_paths(alias)[0]], self.page)

    def test_conflicting_folder_case_positions_are_both_kept(self):
        del self.fs.tree["/Matter"]
        self.fs.tree["/matter"] = None
        book = self.old.replace("/Matter", "/matter")
        self.fs.tree[book] = self.fs.tree.pop(self.old)
        for position, alias in enumerate(tool.book_paths(book)):
            self.fs.tree[tool.cache_path(alias)] = None
            self.fs.tree[tool.state_paths(alias)[0]] = bytes([position] * 10)
        before = self.fs.tree.copy()
        self.assertEqual(self.migrate(), (0, 1))
        self.assertEqual(self.fs.tree, before)

    def test_unread_and_duplicate_titles(self):
        self.fs.tree["/Matter/itm_b.epub"] = epub("itm_b", "A / B: Who?")
        self.assertEqual(self.migrate(), (2, 0))
        self.assertEqual(self.fs.tree[self.new], self.data)
        self.assertIn("/Matter/A B Who - 2j.epub", self.fs.tree)
        self.assertNotIn("/upload", self.fs.writes)

    def test_filename_and_firmware_hash(self):
        self.assertEqual(tool.filename("会う & Café", "itm_x"), "会う & Café - 35.epub")
        self.assertEqual(tool.filename(".. /", "itm_A"), "Article - 1s.epub")
        self.assertLessEqual(len(tool.filename("界"*100, "itm_" + "_"*64).encode()), 100)
        # Precomputed from libstdc++ 32-bit _Hash_bytes (seed 0xc70f6907).
        self.assertEqual(tool.cache_path("/Matter/itm_a.epub"), "/.crosspoint/epub_2571802614")

    def test_collisions_and_impostors_remain_intact(self):
        self.saved()
        self.fs.tree[self.new] = b"different edition"
        self.fs.tree["/Matter/itm_b.epub"] = epub("itm_other", "An article")
        self.fs.tree["/Matter/itm_c.epub"] = b"bad zip"
        before = self.fs.tree.copy()
        self.assertEqual(self.migrate(), (0, 3))
        self.assertEqual(self.fs.tree, before)

    def test_unsupported_firmware_is_read_only(self):
        self.fs.status["version"] = "unknown"
        with self.assertRaisesRegex(ValueError, "CrossPoint 2.0.0"):
            self.migrate()
        self.assertEqual(self.fs.writes, [])

    def test_power_loss_during_state_upload_resumes_without_clobbering(self):
        self.saved()
        self.fs.failure = "upload"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        self.assertIn(self.old, self.fs.tree)
        self.assertEqual(self.fs.tree[tool.state_paths(self.old)[0]], self.page)
        self.assertEqual(self.migrate(), (1, 0))
        self.check_result()
        self.assertFalse(any(k.endswith(".tmp") for k in self.fs.tree))

    def test_http_failure_restores_progress_before_retry(self):
        self.saved()
        self.fs.failure = "http"
        with self.assertRaises(HTTPError):
            self.migrate()
        self.assertEqual(self.fs.tree[tool.state_paths(self.old)[0]], self.page)
        self.assertEqual(self.migrate(), (1, 0))
        self.check_result()

    def test_connection_loss_after_cache_clear_then_resume(self):
        self.saved()
        self.fs.failure = "before"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        self.assertEqual(self.migrate(), (1, 0))
        self.check_result()

    def test_connection_loss_after_rename_keeps_later_progress(self):
        self.saved()
        self.fs.failure = "after"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        self.page = bytes(range(9, -1, -1))
        self.fs.tree[tool.state_paths(self.new)[0]] = self.page
        writes = list(self.fs.writes)
        self.assertEqual(self.migrate(), (1, 0))
        self.check_result()
        self.assertEqual(self.fs.writes, writes)


    def lowercase_folder(self):
        self.fs.tree["/matter"] = self.fs.tree.pop("/Matter")
        old = self.old.replace("/Matter", "/matter")
        self.fs.tree[old] = self.fs.tree.pop(self.old)
        return old, self.new.replace("/Matter", "/matter")

    def put_page(self, book, page):
        self.fs.tree[tool.cache_path(book)] = None
        self.fs.tree[tool.state_paths(book)[0]] = page

    def clips(self, book):
        return tool.CLIPPINGS + "/" + posixpath.basename(tool.cache_path(book)) + ".bin"

    def pending(self):
        with contextlib.closing(sqlite3.connect(next(self.root.glob("*.sqlite3")))) as db:
            return db.execute("SELECT source FROM pending").fetchall()

    def test_clippings_under_plugin_spelling_survive_dropped_rename_response(self):
        old, new = self.lowercase_folder()
        family = {"": b"highlights", ".bak": b"backup", ".tmp": b"pending write",
                  ".deleted": b"deleted IDs", ".migrate.bak": b"legacy backup"}
        for suffix, data in family.items():
            self.fs.tree[self.clips(self.old) + suffix] = data
        self.fs.failure = "after"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        self.assertNotIn(old, self.fs.tree)
        # The entire family was already visible through either spelling before retry.
        for alias in (self.new, new):
            for suffix, data in family.items():
                self.assertEqual(self.fs.tree[self.clips(alias) + suffix], data)
        self.fs.tree[self.clips(new)] = b"highlights saved while disconnected"
        del self.fs.tree[self.clips(self.new) + ".deleted"]
        self.assertEqual(self.migrate(), (1, 0))
        self.assertEqual(self.fs.tree[self.clips(new)], b"highlights saved while disconnected")
        self.assertNotIn(self.clips(self.new) + ".deleted", self.fs.tree)
        self.assertEqual(self.pending(), [])

    def test_distinct_clipping_sets_survive_interrupted_copy_and_rename(self):
        old, new = self.lowercase_folder()
        for book, collection in ((old, b"from Browse"), (self.old, b"from Matter")):
            self.fs.tree[self.clips(book)] = collection
            self.fs.tree[self.clips(book) + ".deleted"] = b"IDs " + collection
        for fault in ("upload", "before"):
            self.fs.failure = fault
            with self.assertRaises(ConnectionResetError):
                self.migrate()
            self.assertIn(old, self.fs.tree)
            self.assertEqual(self.fs.tree[self.clips(self.old)], b"from Matter")
            self.assertEqual(self.fs.tree[self.clips(old)], b"from Browse")
        self.assertEqual(self.migrate(), (1, 0))
        for book, collection in ((new, b"from Browse"), (self.new, b"from Matter")):
            self.assertEqual(self.fs.tree[self.clips(book)], collection)
            self.assertEqual(self.fs.tree[self.clips(book) + ".deleted"], b"IDs " + collection)
        self.assertEqual(self.pending(), [])

    def test_destination_clipping_collision_skips_before_writes_on_every_run(self):
        old, new = self.lowercase_folder()
        self.fs.tree[self.clips(old)] = b"original"
        self.fs.tree[self.clips(self.new) + ".deleted"] = b"another book"
        before = self.fs.tree.copy()
        for _ in range(2):
            self.assertEqual(self.migrate(), (0, 1))
            self.assertEqual(self.fs.tree, before)
            self.assertEqual(self.fs.writes, [])
            self.assertEqual(self.pending(), [])

    def test_later_position_reaches_both_paths_across_a_second_drop(self):
        old, new = self.lowercase_folder()
        self.put_page(old, self.page)
        self.fs.failure = "after"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        # Turning back is a real edit too. The numerically greatest page loses.
        latest = bytes(10)
        self.put_page(self.new, latest)
        for fault in ("page-overwrite", "page-ack"):
            self.fs.failure = fault
            with self.assertRaises(ConnectionResetError):
                self.migrate()
            self.assertTrue(self.pending())
            self.assertEqual(self.fs.tree[tool.state_paths(self.new)[0]], latest)
        # The last response was lost after both paths reached that page. Reading
        # again before the next retry must not look like two independent edits.
        latest = b"1234"
        self.put_page(new, latest)
        self.assertEqual(self.migrate(), (1, 0))
        for alias in (new, self.new):
            self.assertEqual(self.fs.tree[tool.state_paths(alias)[0]], latest)
        self.assertEqual(self.pending(), [])

    def test_first_read_after_disconnect_is_kept_for_both_paths(self):
        _, new = self.lowercase_folder()
        self.fs.failure = "after"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        self.put_page(new, self.page)
        self.assertEqual(self.migrate(), (1, 0))
        self.assertEqual(self.fs.tree[tool.state_paths(self.new)[0]], self.page)

    def test_two_independent_page_edits_keep_both_positions_and_the_journal(self):
        old, new = self.lowercase_folder()
        self.put_page(old, self.page)
        self.fs.failure = "after"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        self.put_page(new, b"1234")
        self.put_page(self.new, b"5678")
        before = self.fs.tree.copy()
        self.assertEqual(self.migrate(), (0, 1))
        self.assertEqual(self.fs.tree, before)
        self.assertTrue(self.pending())
        self.put_page(new, b"5678")
        self.assertEqual(self.migrate(), (1, 0))
        self.assertEqual(self.pending(), [])

    def test_reading_old_name_before_retry_survives_a_second_disconnect(self):
        old, new = self.lowercase_folder()
        self.put_page(old, self.page)
        self.fs.failure = "before"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        self.put_page(old, b"1234")
        self.put_page(self.old, self.page)
        self.fs.failure = "before"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        self.assertEqual(self.migrate(), (1, 0))
        for alias in (new, self.new):
            self.assertEqual(self.fs.tree[tool.state_paths(alias)[0]], b"1234")

    def test_resumes_old_journal_with_orphaned_clipping_store(self):
        old, new = self.lowercase_folder()
        self.fs.tree[new] = self.fs.tree.pop(old)
        self.fs.tree[self.clips(self.old)] = b"orphaned highlights"
        self.fs.tree[self.clips(new)] = b"native highlights"
        self.put_page(new, b"1234")
        self.put_page(self.new, self.page)
        with contextlib.closing(sqlite3.connect(self.root / (tool.checksum(b"reader") + ".sqlite3"))) as db:
            db.execute("CREATE TABLE pending(source TEXT PRIMARY KEY, target TEXT, digest TEXT, page BLOB, marks BLOB)")
            db.execute("INSERT INTO pending VALUES (?, ?, ?, ?, ?)", (
                posixpath.basename(old), posixpath.basename(new), tool.checksum(self.data), self.page, None))
            db.commit()
        self.assertEqual(self.migrate(), (1, 0))
        self.assertEqual(self.fs.tree[self.clips(new)], b"native highlights")
        self.assertEqual(self.fs.tree[self.clips(self.new)], b"orphaned highlights")
        self.assertEqual(self.fs.tree[tool.state_paths(self.new)[0]], b"1234")
        self.assertEqual(self.pending(), [])

    def test_repeated_old_name_reading_after_lost_staged_page_ack(self):
        self.put_page(self.old, self.page)
        self.fs.failure = "before"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        self.put_page(self.old, b"1234")
        self.fs.failure = "page-ack"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        self.put_page(self.old, b"2345")
        self.assertEqual(self.migrate(), (1, 0))
        self.assertEqual(self.fs.tree[tool.state_paths(self.new)[0]], b"2345")

    def test_firmware_power_loss_mid_clipping_move_and_mid_rollback(self):
        old, new = self.lowercase_folder()
        for suffix, data in (("", b"clippings"), (".deleted", b"deletions")):
            self.fs.tree[self.clips(self.old) + suffix] = data
        for fault in ("native-move", "clip-rollback", "native-move.deleted"):
            self.fs.failure = fault
            with self.assertRaises(ConnectionResetError):
                self.migrate()
            self.assertIn(old, self.fs.tree)
        self.assertEqual(self.migrate(), (1, 0))
        for book in (new, self.new):
            self.assertEqual(self.fs.tree[self.clips(book)], b"clippings")
            self.assertEqual(self.fs.tree[self.clips(book) + ".deleted"], b"deletions")

    def test_unrecognized_native_clipping_is_never_rolled_back(self):
        self.fs.tree[self.clips(self.old)] = b"original"
        self.fs.failure = "native-move"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        self.fs.tree[self.clips(self.new)] = b"independent edits"
        before = self.fs.tree.copy()
        self.assertEqual(self.migrate(), (0, 1))
        self.assertEqual(self.fs.tree, before)
        self.assertTrue(self.pending())

    def test_staged_clippings_follow_added_edited_and_removed_siblings(self):
        old, new = self.lowercase_folder()
        self.fs.tree[self.clips(old)] = b"highlight one"
        self.fs.tree[self.clips(old) + ".deleted"] = b"deleted IDs"
        self.fs.failure = "before"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        self.fs.tree[self.clips(old)] = b"two highlights"
        del self.fs.tree[self.clips(old) + ".deleted"]
        self.fs.tree[self.clips(old) + ".bak"] = b"new backup"
        self.assertEqual(self.migrate(), (1, 0))
        for book in (self.new, new):
            self.assertEqual(self.fs.tree[self.clips(book)], b"two highlights")
            self.assertEqual(self.fs.tree[self.clips(book) + ".bak"], b"new backup")
            self.assertNotIn(self.clips(book) + ".deleted", self.fs.tree)

    def test_independently_changed_staged_clippings_are_kept(self):
        old, new = self.lowercase_folder()
        self.fs.tree[self.clips(old)] = b"initial clippings"
        self.fs.failure = "before"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        self.fs.tree[self.clips(old)] = b"source edit"
        self.fs.tree[self.clips(self.new)] = b"unrecognized target edit"
        self.assertEqual(self.migrate(), (0, 1))
        self.assertIn(old, self.fs.tree)
        self.assertNotIn(new, self.fs.tree)
        self.assertEqual(self.fs.tree[self.clips(old)], b"source edit")
        self.assertEqual(self.fs.tree[self.clips(self.new)], b"unrecognized target edit")

    def test_first_clipping_added_in_matter_during_disconnect_is_visible_in_browse(self):
        _, new = self.lowercase_folder()
        self.fs.failure = "before"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        self.fs.tree[self.clips(self.old)] = b"first highlight from Matter"
        self.assertEqual(self.migrate(), (1, 0))
        for book in (new, self.new):
            self.assertEqual(self.fs.tree[self.clips(book)], b"first highlight from Matter")

    def test_switching_the_native_spelling_retires_only_verified_staging_copies(self):
        old, new = self.lowercase_folder()
        self.fs.tree[self.clips(old)] = b"first highlight"
        self.fs.failure = "before"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        del self.fs.tree[self.clips(old)]
        self.fs.tree[self.clips(self.old)] = b"highlight from Matter"
        self.fs.tree[self.clips(self.new)] = b"independent destination edit"
        self.assertEqual(self.migrate(), (0, 1))
        self.assertEqual(self.fs.tree[self.clips(self.new)], b"independent destination edit")
        self.fs.tree[self.clips(self.new)] = b"first highlight"
        self.fs.failure = "native-move"
        with self.assertRaises(ConnectionResetError):
            self.migrate()
        self.assertEqual(self.migrate(), (1, 0))
        for book in (new, self.new):
            self.assertEqual(self.fs.tree[self.clips(book)], b"highlight from Matter")
