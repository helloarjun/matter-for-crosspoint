"""Rename legacy Matter downloads over CrossPoint File Transfer."""
import hashlib
from http.client import HTTPException
import io
import json
import posixpath
import re
import secrets
import sqlite3
import unicodedata
import zipfile
import zlib
from contextlib import closing
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
import xml.etree.ElementTree as ET

from setup import config_home, reader_request

MATTER = "/Matter"
CACHE = "/.crosspoint"
BOOKMARKS = CACHE + "/bookmarks"
CLIPPINGS = CACHE + "/clippings"
# ClippingStore::moveStoreFiles in CrossPoint 2.0.0 moves this whole family.
CLIP_SUFFIXES = ("", ".bak", ".tmp", ".deleted", ".migrate.bak")
LEGACY = re.compile(r"(itm_[A-Za-z0-9_-]{1,64})\.epub")
DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
MAX_EPUB = 32 * 1024 * 1024


class Skip(ValueError):
    """An individual article needs attention. Other articles can still be renamed."""


def filename(title, item):
    # Renaming preserves the original EPUB layout and its pre-upgrade filename
    # suffix. The new renderers use distinct paths for their new chapter maps.
    value = 1
    for char in item[4:]:
        value = (value << 6) + DIGITS.index(char)
    code = ""
    while value:
        value, digit = divmod(value, 36)
        code = "0123456789abcdefghijklmnopqrstuvwxyz"[digit] + code
    suffix = " - " + code + ".epub"
    label = bytearray()
    space = False
    for char in title:
        if unicodedata.category(char)[0] not in "LMN" and char not in "'-_(),&+!@“”‘’–—":
            space = bool(label)
            continue
        chunk = ((" " if space else "") + char).encode()
        if len(label) + len(chunk) + len(suffix) > 100:
            break
        label.extend(chunk)
        space = False
    return (label.decode() or "Article") + suffix


def article_name(data, item):
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as book:
            opf = book.getinfo("EPUB/package.opf")  # Written by both Matter hosts.
            if opf.file_size > 1024 * 1024:
                raise Skip("The article metadata is too large to verify.")
            content = book.read(opf).decode("utf-8-sig")
            if "<!DOCTYPE" in content.upper():
                raise Skip("The article metadata has an unsupported format.")
            metadata = ET.fromstring(content).find("{http://www.idpf.org/2007/opf}metadata")
            dc = "{http://purl.org/dc/elements/1.1/}"
            if metadata is not None and metadata.findtext(dc + "identifier") == "urn:matter:" + item:
                title = metadata.findtext(dc + "title", "").strip()
                if title:
                    return filename(title, item)
    except (zipfile.BadZipFile, KeyError, ET.ParseError, RuntimeError, NotImplementedError, OSError, UnicodeError, zlib.error):
        pass
    raise Skip("The EPUB title or Matter ID could not be verified.")


def cache_path(book):
    # CrossPoint 2.0.0 keys progress by 32-bit libstdc++ std::hash<string>(absolute path).
    data = book.encode()
    mul, mask = 0x5bd1e995, 0xffffffff
    h = 0xc70f6907 ^ len(data)
    for offset in range(0, len(data) - 3, 4):
        k = int.from_bytes(data[offset:offset + 4], "little") * mul & mask
        k ^= k >> 24
        h = (h * mul & mask) ^ (k * mul & mask)
    tail = len(data) % 4
    if tail:
        h = (h ^ int.from_bytes(data[-tail:], "little")) * mul & mask
    h ^= h >> 13
    h = h * mul & mask
    return CACHE + "/epub_" + str(h ^ (h >> 15))


def book_paths(book):
    # FAT ignores case. The firmware cache hash preserves it. A pre-existing
    # lowercase folder and the plugin's configured /Matter path can both be used.
    canonical = MATTER + "/" + posixpath.basename(book)
    return (book,) if canonical == book else (book, canonical)


def state_paths(book):
    return (cache_path(book) + "/progress.bin",
            BOOKMARKS + "/" + book[1:-5].replace("/", "_") + ".json")


class Reader:
    def __init__(self, request):
        self.request = request

    def files(self, path):
        rows = json.loads(self.request("/api/files?" + urlencode({"path": path}), limit=8 * 1024 * 1024))
        if not isinstance(rows, list):
            raise ValueError("The reader returned an incomplete file list. Reopen File Transfer.")
        return {row["name"]: row for row in rows}

    def read(self, path, limit=MAX_EPUB):
        return self.request("/download?" + urlencode({"path": path}), limit=limit)

    def optional(self, path, limit):
        try:
            return self.read(path, limit)
        except HTTPError as exc:
            if exc.code != 404:
                raise
            exc.close()
            return None

    def form(self, route, **fields):
        return self.request(route, urlencode(fields).encode())

    def upload(self, path, data, overwrite=False):
        directory, name = posixpath.split(path)
        boundary = "matter-" + secrets.token_hex(16)
        part = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
                'Content-Type: application/octet-stream\r\n\r\n').encode()
        fields = {"path": directory}
        if overwrite:
            fields["overwrite"] = "1"
        self.request("/upload?" + urlencode(fields), part + data + f"\r\n--{boundary}--\r\n".encode(),
                     {"Content-Type": "multipart/form-data; boundary=" + boundary})

    def ensure_file(self, path, data):
        directory, name = posixpath.split(path)
        current = self.optional(path, max(len(data), 1024 * 1024))
        if current is None:
            parent, folder = posixpath.split(directory)
            if folder not in self.files(parent):
                self.form("/mkdir", path=parent, name=folder)
            # A power cut can leave a new upload partial. Publish verified bytes by
            # renaming a content-addressed temp file in the same directory.
            temp = "matter-upgrade-" + checksum(path.encode() + b"\0" + data) + ".tmp"
            scratch = directory + "/" + temp
            partial = self.optional(scratch, len(data))
            if partial != data:
                if partial is not None and not data.startswith(partial):
                    raise Skip("A temporary reading-data file already exists with different contents.")
                self.upload(scratch, data, overwrite=partial is not None)
                if self.read(scratch, len(data)) != data:
                    raise ValueError("The reader could not verify the temporary copy of the reading data.")
            self.form("/rename", path=scratch, name=name)
            current = self.read(path, len(data))
        if current != data:
            raise Skip("Saved reading data differs at the new name. Both copies have been kept.")


def saved_pages(reader, book):
    pages = {state_paths(alias)[0]: reader.optional(state_paths(alias)[0], 32)
             for alias in book_paths(book)}
    if any(page is not None and len(page) not in (4, 6, 10) for page in pages.values()):
        raise Skip("This saved reading position uses an unfamiliar format.")
    return pages


def current_page(pages, baseline, observed=None):
    # A reader can turn back as well as forward. Compare bytes to the journal,
    # without interpreting the page number or trusting FAT modification times.
    observed = observed or {}
    changed = {value for path, value in pages.items() if value not in (None, baseline, observed.get(path))}
    if len(changed) > 1:
        raise Skip("Two different reading positions were saved. Both are still on the reader. "
                   "Save the same position from both locations, then run Rename Matter Articles again.")
    return next(iter(changed), baseline)


def stage_pages(reader, pages, wanted, baseline):
    if wanted is None:
        return
    for path, existing in pages.items():
        if existing == wanted:
            continue
        if existing is None:
            reader.ensure_file(path, wanted)
        elif existing == baseline and reader.optional(path, 32) == baseline:
            # File Transfer stages overwrite uploads. Another alias or the original
            # still holds wanted if the connection drops before verification.
            reader.upload(path, wanted, overwrite=True)
            if reader.read(path, 32) != wanted:
                raise ValueError("The reader could not verify the updated reading position.")
        else:
            raise Skip("The saved position changed. Reopen File Transfer and try again.")


def recover_pages(reader, db, old, book, baseline, *, source_page=...):
    pages = saved_pages(reader, book)
    # Before and after an acknowledgement is lost an alias can hold either the
    # observed bytes or the intended ones. Journal each path before writing it.
    rows = db.execute("SELECT path, observed, wanted FROM page_repair WHERE source=?", (old,))
    plan = {path: (observed, wanted) for path, observed, wanted in rows if path in pages}
    observed = {path: before for path, (before, _) in plan.items()}
    planned = next((wanted for _, wanted in plan.values()), baseline)
    if source_page is not ...:
        wanted = source_page  # Only the original EPUB is available for reading.
        if any(value not in (None, baseline, wanted, *plan.get(path, ())) for path, value in pages.items()):
            raise Skip("Another saved position uses the new name. Both positions have been kept.")
    else:
        wanted = current_page(pages, planned, observed)
    if all(existing == wanted for existing in pages.values()) and not plan:
        return wanted
    db.executemany("INSERT OR REPLACE INTO page_repair VALUES (?, ?, ?, ?)",
                   [(old, path, existing, wanted) for path, existing in pages.items()])
    db.commit()
    for path, existing in pages.items():
        stage_pages(reader, {path: existing}, wanted, existing)
    db.executemany("UPDATE page_repair SET observed=wanted WHERE source=? AND path=?",
                   [(old, path) for path in pages])
    db.commit()
    return wanted


def clipping_store(book):
    return posixpath.basename(cache_path(book)) + ".bin"


def clipping_family(listing, book):
    stem = clipping_store(book)
    return {suffix: listing[stem + suffix] for suffix in CLIP_SUFFIXES if stem + suffix in listing}


def read_clip(reader, listing, book, suffix):
    name = clipping_store(book) + suffix
    row = listing.get(name)
    if row is None:
        return None
    if row["isDirectory"] or not 0 <= row["size"] <= MAX_EPUB:
        raise Skip("The clipping file could not be verified. Its original is still on the reader.")
    data = reader.read(CLIPPINGS + "/" + name, row["size"])
    if len(data) != row["size"]:
        raise ValueError("The clipping transfer was incomplete. Reopen File Transfer and try again.")
    return data


def clip_digest(data):
    return None if data is None else checksum(data)


def copy_clippings(reader, db, old, listing, source, target):
    # Each target sibling can be created, edited or removed on a retry. Only
    # replace bytes that this transaction previously observed and intended to write.
    plan = {path: (before, wanted) for path, before, wanted in db.execute(
        "SELECT path, observed, wanted FROM staged_clip WHERE source=?", (old,))}
    changes = []
    for suffix in CLIP_SUFFIXES:
        name = clipping_store(target) + suffix
        existing = clip_digest(read_clip(reader, listing, target, suffix))
        wanted = clip_digest(read_clip(reader, listing, source, suffix))
        if existing == wanted:
            continue
        if existing is not None and existing not in plan.get(name, ()):
            raise Skip("A different set of clippings already uses the new name. Both sets have been kept.")
        changes.append((name, suffix, existing, wanted))
    db.executemany("INSERT OR REPLACE INTO staged_clip VALUES (?, ?, ?, ?)",
                   [(old, name, before, wanted) for name, _, before, wanted in changes])
    db.commit()
    for name, suffix, before, wanted in changes:
        path = CLIPPINGS + "/" + name
        data = read_clip(reader, listing, source, suffix)
        if clip_digest(data) != wanted or clip_digest(reader.optional(path, MAX_EPUB)) != before:
            raise Skip("Clippings changed during the transfer. Reopen File Transfer and try again.")
        if data is None:
            reader.form("/delete", path=path)
        elif before is None:
            reader.ensure_file(path, data)
        else:
            reader.upload(path, data, overwrite=True)
        if clip_digest(reader.optional(path, MAX_EPUB)) != wanted:
            raise ValueError("The reader could not verify the clipping transfer.")
        if data is None:
            listing.pop(name, None)
        else:
            listing[name] = {"size": len(data), "isDirectory": False}


def prepare_clippings(reader, db, old, listing, original, destination):
    aliases, targets = book_paths(original), book_paths(destination)
    plan = db.execute("SELECT book, digests, mirror FROM native_clip WHERE source=?", (old,)).fetchone()
    if plan:
        native_book, digests, mirror = plan
        if native_book not in aliases:
            raise Skip("The article folder changed. Restore its previous spelling and try again.")
        native = aliases.index(native_book)
        expected = json.loads(digests)
    else:
        native = int(len(aliases) == 2 and bool(clipping_family(listing, aliases[1]))
                     and not clipping_family(listing, original))
        expected = {}
        mirror = None
    source, target = aliases[native], targets[native]
    # The firmware moves clipping siblings one by one, then the EPUB. When
    # the old EPUB still exists, undo only moves verified against our journal.
    moved = clipping_family(listing, target)
    for suffix in moved:
        if (suffix not in expected or clipping_store(source) + suffix in listing
                or clip_digest(read_clip(reader, listing, target, suffix)) != expected[suffix]):
            raise Skip("Clippings already use the new filename. Both sets have been kept.")
    for suffix in moved:
        old_name, new_name = clipping_store(source) + suffix, clipping_store(target) + suffix
        reader.form("/rename", path=CLIPPINGS + "/" + new_name, name=old_name)
        listing[old_name] = listing.pop(new_name)
    if len(aliases) == 2:
        other = 1 - native
        # The rollback spelling identifies the previous move. The next move
        # can use the opposite spelling if that is where a first clipping was
        # saved while offline. Keep intentionally separate collections separate.
        if (mirror == source and not clipping_family(listing, source)
                and clipping_family(listing, aliases[other])):
            # The next native target must be empty. Remove only our own verified
            # staging copies. An independent destination edit stops the rename.
            copy_clippings(reader, db, old, listing, source, targets[other])
            native = other
            source = aliases[native]
            mirror = source
    digests = {suffix: checksum(read_clip(reader, listing, source, suffix))
               for suffix in clipping_family(listing, source)}
    if len(aliases) == 2:
        other = 1 - native
        if clipping_family(listing, aliases[other]) or mirror == aliases[other]:
            mirror = aliases[other]
        else:
            mirror = source
    db.execute("INSERT OR REPLACE INTO native_clip VALUES (?, ?, ?, ?)", (old, source, json.dumps(digests), mirror))
    db.commit()
    if mirror:
        copy_clippings(reader, db, old, listing, mirror, targets[other])
    return source


def checksum(body):
    return hashlib.sha256(body).hexdigest()


def migrate_one(reader, db, folder, old, files):
    item = LEGACY.fullmatch(old)[1]
    original = folder + "/" + old
    record = db.execute("SELECT target, digest, page, marks, clips_ready FROM pending WHERE source=?", (old,)).fetchone()
    fresh = record is None
    clipping_files = {name.lower(): row for name, row in reader.files(CLIPPINGS).items()}
    if fresh:
        if files[old]["size"] > MAX_EPUB:
            raise Skip("This EPUB is too large for the upgrade tool.")
        data = reader.read(original)
        if len(data) != files[old]["size"]:
            raise Skip("The EPUB transfer was incomplete. Run the tool again.")
        target = article_name(data, item)
        destination = folder + "/" + target
        if any(name.casefold() == target.casefold() for name in files):
            raise Skip("A file with the title-based name already exists.")
        targets = {posixpath.basename(cache_path(p)) for p in book_paths(destination)}
        sources = {posixpath.basename(cache_path(p)) for p in book_paths(original)}
        if (len(targets) != len(book_paths(destination)) or targets.intersection(sources)
                or targets.intersection(reader.files(CACHE))):
            raise Skip("The new name already has a reading cache.")
        if reader.optional(state_paths(destination)[1], 4 * 1024 * 1024) is not None:
            raise Skip("The new name already has bookmarks.")
        if any(clipping_family(clipping_files, alias) for alias in book_paths(destination)):
            raise Skip("Clippings already use the new filename. Both sets have been kept.")
        page = current_page(saved_pages(reader, original), None)
        marks = reader.optional(state_paths(original)[1], 4 * 1024 * 1024)
        record = (target, checksum(data), page, marks, 0)
        # Commit before touching the card. A failed firmware rename can clear the old cache.
        db.execute("INSERT INTO pending (source, target, digest, page, marks, clips_ready) VALUES (?, ?, ?, ?, ?, ?)", (old, *record))
        db.commit()

    target, digest, page, marks, clips_ready = record
    dest = folder + "/" + target
    if "/" in target or "\\" in target or filename(target.rsplit(" - ", 1)[0], item) != target:
        raise ValueError("The saved upgrade record has an invalid filename.")
    if old not in files and target not in files:
        raise Skip("The article is missing. Use the SD card on which the upgrade started.")
    if old in files:
        if any(name.casefold() == target.casefold() for name in files):
            raise Skip("Both filenames exist. Open Browse Files to check the two copies.")
        # On a retry the original may have been read or replaced since the interruption.
        if not fresh and checksum(reader.read(original)) != digest:
            raise Skip("The original EPUB changed after the upgrade started.")
        latest = page
        if not fresh:
            current_marks = reader.optional(state_paths(original)[1], 4 * 1024 * 1024)
            if current_marks is not None and current_marks != marks:
                raise Skip("Bookmarks changed during the interruption. Use Rename on the reader to keep them.")
            latest = recover_pages(reader, db, old, original, page)
        native = prepare_clippings(reader, db, old, clipping_files, original, dest)
        recover_pages(reader, db, old, dest, page, source_page=latest)
        if marks is not None:
            reader.ensure_file(state_paths(dest)[1], marks)
        page = latest
        db.execute("UPDATE pending SET page=?, clips_ready=1 WHERE source=?", (page, old))
        # Keep the observed destination values until the book moves. A later
        # reading session on the original may require updating them again.
        db.commit()
        try:
            reader.form("/rename", path=native, name=target)
        except HTTPError as exc:
            exc.close()
            # The firmware clears the old cache before it knows whether the move succeeded.
            if old in reader.files(folder):
                stage_pages(reader, saved_pages(reader, original), page, page)
            raise

    if old in files and old in reader.files(folder):
        raise ValueError("The old filename is still on the card. Check Browse Files before retrying.")
    if checksum(reader.read(dest)) != digest:
        raise ValueError("The renamed EPUB could not be verified. Keep File Transfer open and retry.")
    if old not in files:
        if not clips_ready and len(book_paths(original)) == 2:
            # A journal created by the previous tool can already have a renamed
            # book. Its firmware move only handled the listed folder spelling.
            alternate = book_paths(original)[1]
            if clipping_family(clipping_files, alternate):
                copy_clippings(reader, db, old, clipping_files, alternate, book_paths(dest)[1])
            db.execute("UPDATE pending SET clips_ready=1 WHERE source=?", (old,))
            db.commit()
        recover_pages(reader, db, old, dest, page)
        mark_path = state_paths(dest)[1]
        if marks is not None and reader.optional(mark_path, 4 * 1024 * 1024) is None:
            reader.ensure_file(mark_path, marks)
    db.execute("DELETE FROM native_clip WHERE source=?", (old,))
    db.execute("DELETE FROM staged_clip WHERE source=?", (old,))
    db.execute("DELETE FROM page_repair WHERE source=?", (old,))
    db.execute("DELETE FROM pending WHERE source=?", (old,))
    db.commit()
    return target


def migrate(reader, status, directory, report=print):
    if (status.get("firmwareFamily"), status.get("device"), status.get("version")) != ("crosspoint", "X3", "2.0.0"):
        raise ValueError("This upgrade supports CrossPoint 2.0.0 on the X3. Check the version in Settings.")
    identity = status.get("deviceId") or status.get("serial")
    if not isinstance(identity, str) or not identity or identity == "Not found":
        raise ValueError("The reader could not identify itself. Restart it and reopen File Transfer.")
    folder = next(("/" + name for name, row in reader.files("/").items()
                   if name.lower() == "matter" and row["isDirectory"]), MATTER)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    database = directory / (checksum(identity.encode()) + ".sqlite3")
    with closing(sqlite3.connect(database)) as db:
        db.execute("CREATE TABLE IF NOT EXISTS pending(source TEXT PRIMARY KEY, target TEXT, digest TEXT, page BLOB, marks BLOB)")
        if "clips_ready" not in {row[1] for row in db.execute("PRAGMA table_info(pending)")}:
            db.execute("ALTER TABLE pending ADD COLUMN clips_ready INTEGER NOT NULL DEFAULT 0")
        db.execute("CREATE TABLE IF NOT EXISTS page_repair(source TEXT, path TEXT, observed BLOB, wanted BLOB, PRIMARY KEY(source, path))")
        db.execute("CREATE TABLE IF NOT EXISTS native_clip(source TEXT PRIMARY KEY, book TEXT, digests TEXT, mirror TEXT)")
        db.execute("CREATE TABLE IF NOT EXISTS staged_clip(source TEXT, path TEXT, observed TEXT, wanted TEXT, PRIMARY KEY(source, path))")
        files = reader.files(folder)
        pending = [row[0] for row in db.execute("SELECT source FROM pending")]
        candidates = sorted({n for n, row in files.items() if LEGACY.fullmatch(n) and not row["isDirectory"]} | set(pending))
        renamed = skipped = 0
        for name in candidates:
            if not LEGACY.fullmatch(name):
                raise ValueError("The saved upgrade record is damaged.")
            try:
                target = migrate_one(reader, db, folder, name, files)
            except Skip as exc:
                report(f"Skipped {name}. {exc}")
                skipped += 1
                continue
            files.pop(name, None)
            files[target] = {"isDirectory": False}
            report("Renamed " + target)
            renamed += 1
    return renamed, skipped


def run(host=None):
    print("On your X3, open Home → File Transfer → Join Network.")
    try:
        request = reader_request(host or "crosspoint.local")
        try:
            status = json.loads(request("/api/status?plugin=matter"))
        except (OSError, URLError):
            if host:
                raise
            request = reader_request(input("Enter the Wi-Fi address shown on the reader: ").strip())
            status = json.loads(request("/api/status?plugin=matter"))
        renamed, skipped = migrate(Reader(request), status, config_home() / "Matter for CrossPoint" / "Article Upgrades")
    except (OSError, HTTPException, sqlite3.Error, ValueError, KeyError, KeyboardInterrupt) as exc:
        raise SystemExit("Upgrade stopped. " + str(exc) + "\nReopen File Transfer and run Rename Matter Articles again on this computer to resume.") from None
    if renamed or skipped:
        print(f"Renamed {renamed}. Skipped {skipped}.")
    else:
        print("No older Matter filenames found.")
    print("Exit File Transfer. Your articles are in Home → Browse Files → Matter.")
    if renamed:
        print("If Library still shows an old entry, choose Settings → Library → Refresh Library.")
    if skipped:
        raise SystemExit(1)
