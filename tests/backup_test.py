import contextlib, importlib.util, io, os, sqlite3, stat, tarfile, tempfile, time, unittest
from unittest import mock

path = os.path.join(os.path.dirname(__file__), "..", "scripts", "backup.py")
spec = importlib.util.spec_from_file_location("backup", path)
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)


class Backup(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root, self.dest = tmp.name, os.path.join(tmp.name, "out")
        for d in ("data", "ssh"):
            os.mkdir(os.path.join(self.root, d))
        self.put("env", "ADMIN_PASSWORD=x\nMASTER_KEY=abc\n")
        self.put("ssh/key", "PRIVATE")
        self.put("data/known_hosts", "host key")
        self.db = sqlite3.connect(os.path.join(self.root, "data", "agent-config.db"))
        self.addCleanup(self.db.close)
        self.db.execute("PRAGMA journal_mode=WAL")
        for t in backup.TABLES:
            self.db.execute('CREATE TABLE "%s"(v TEXT)' % t)
        self.db.execute("INSERT INTO groups VALUES('only in the WAL file')")
        self.db.commit()  # the connection stays open, like the running site
        for name, value in (("PERSIST", self.root), ("ENV_FILE", os.path.join(self.root, "env")), ("DEST", self.dest)):
            p = mock.patch.object(backup, name, value)
            p.start()
            self.addCleanup(p.stop)

    def put(self, name, text):
        with open(os.path.join(self.root, name), "w") as f:
            f.write(text)

    def run_backup(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            backup.main()
        return out.getvalue()

    def archives(self):
        return sorted(n for n in os.listdir(self.dest) if n != ".lock")

    def test_everything_needed_is_restorable(self):
        out = self.run_backup()
        [name] = self.archives()
        full = os.path.join(self.dest, name)
        self.assertEqual((stat.S_IMODE(os.stat(full).st_mode), stat.S_IMODE(os.stat(self.dest).st_mode)), (0o600, 0o700))
        with tarfile.open(full) as tar, tempfile.TemporaryDirectory() as t:
            self.assertEqual(sorted(tar.getnames()), ["data/agent-config.db", "data/known_hosts", "env", "ssh/key"])
            tar.extractall(t, filter="data")
            with contextlib.closing(sqlite3.connect(os.path.join(t, "data/agent-config.db"))) as db:
                self.assertEqual(db.execute("SELECT v FROM groups").fetchall(), [("only in the WAL file",)])
        self.assertIn("groups 1 条", out)
        for secret in ("abc", "PRIVATE"):
            self.assertNotIn(secret, out)

    def test_only_our_old_archives_are_removed(self):
        os.makedirs(self.dest)
        stamp = lambda days: "agent-config-%s.tar.gz" % time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(time.time() - days * 86400))
        old, recent = stamp(15), stamp(13)
        for n in (old, recent, "agent-config-manual.tar.gz", "notes.txt"):
            open(os.path.join(self.dest, n), "w").close()
        self.run_backup()
        left = self.archives()
        self.assertNotIn(old, left)
        self.assertEqual(len(left), 4)

    def test_failure_keeps_old_backups_and_leaves_no_partial_file(self):
        os.makedirs(self.dest)
        old = "agent-config-20200101T000000Z.tar.gz"
        open(os.path.join(self.dest, old), "w").close()
        self.put("env", "ADMIN_PASSWORD=x\nMASTER_KEY=\n")
        with self.assertRaisesRegex(RuntimeError, "MASTER_KEY"):
            self.run_backup()
        self.put("env", "MASTER_KEY=abc\n")
        with mock.patch.object(backup.os, "replace", side_effect=OSError("disk")), self.assertRaises(OSError):
            self.run_backup()
        self.assertEqual(self.archives(), [old])


if __name__ == "__main__":
    unittest.main()
