#!/usr/bin/env python3
"""Back up everything needed to restore the site: database, .env (MASTER_KEY), SSH key and known_hosts.

Archives contain credentials, so they are readable by root only. Standard library only.
"""
import calendar, contextlib, fcntl, io, os, re, sqlite3, sys, tarfile, tempfile, time

PERSIST = os.environ.get("PERSIST_DIR", "/opt/persist/agent-config")
ENV_FILE = os.environ.get("ENV_FILE", "/opt/docker/agent-config/.env")
DEST = os.environ.get("BACKUP_DIR", "/opt/persist/_backups/agent-config")
KEEP_DAYS = 14
NAME = re.compile(r"agent-config-(\d{8}T\d{6}Z)\.tar\.gz")
TABLES = ("agents", "groups", "history")


def dump_database(path):
    """A consistent copy while the site keeps running. Returns the file content.

    As root, SQLite gives any -wal/-shm file it creates to the owner of the database, so the site can still open it.
    """
    with tempfile.TemporaryDirectory() as tmp:
        copy = os.path.join(tmp, "copy.db")
        with contextlib.closing(sqlite3.connect("file:%s?mode=ro" % path, uri=True, timeout=30)) as src, \
                contextlib.closing(sqlite3.connect(copy)) as dst:
            src.backup(dst)
            dst.execute("PRAGMA journal_mode=DELETE")
        with open(copy, "rb") as f:
            return f.read()


def check_database(content):
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "check.db")
        with open(path, "wb") as f:
            f.write(content)
        with contextlib.closing(sqlite3.connect(path)) as db:
            if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise RuntimeError("数据库完整性检查不通过")
            return {t: db.execute('SELECT count(*) FROM "%s"' % t).fetchone()[0] for t in TABLES}


def read(path):
    with open(path, "rb") as f:
        return f.read()


def collect():
    data = os.path.join(PERSIST, "data")
    files = {"data/agent-config.db": dump_database(os.path.join(data, "agent-config.db")), "env": read(ENV_FILE)}
    if not re.search(rb"^MASTER_KEY=\S+", files["env"], re.M):
        raise RuntimeError(".env 里没有 MASTER_KEY，这样的备份无法恢复")
    if os.path.exists(os.path.join(data, "known_hosts")):
        files["data/known_hosts"] = read(os.path.join(data, "known_hosts"))
    ssh = os.path.join(PERSIST, "ssh")
    for name in sorted(os.listdir(ssh)):
        files["ssh/" + name] = read(os.path.join(ssh, name))
    return files


def write_archive(files, final):
    part = final + ".part"
    try:
        fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "wb") as raw:
            with tarfile.open(fileobj=raw, mode="w:gz") as tar:
                for name, content in files.items():
                    info = tarfile.TarInfo(name)
                    info.size, info.mode, info.mtime = len(content), 0o600, int(time.time())
                    tar.addfile(info, io.BytesIO(content))
            raw.flush()
            os.fsync(raw.fileno())
        with tarfile.open(part) as tar:  # read it back before trusting it
            if {m.name: tar.extractfile(m).read() for m in tar} != files:
                raise RuntimeError("备份文件读回后内容不一致")
        os.replace(part, final)
    finally:
        if os.path.exists(part):
            os.unlink(part)


def prune(now):
    """Only runs after a successful backup, and only touches our own file names."""
    removed = 0
    for name in os.listdir(DEST):
        m = NAME.fullmatch(name)
        if m and now - calendar_time(m[1]) > KEEP_DAYS * 86400:
            os.unlink(os.path.join(DEST, name))
            removed += 1
    return removed


def calendar_time(stamp):
    return calendar.timegm(time.strptime(stamp, "%Y%m%dT%H%M%SZ"))


def main():
    os.umask(0o077)
    os.makedirs(DEST, mode=0o700, exist_ok=True)
    with open(os.path.join(DEST, ".lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        files = collect()
        counts = check_database(files["data/agent-config.db"])
        now = time.time()
        final = os.path.join(DEST, "agent-config-%s.tar.gz" % time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(now)))
        write_archive(files, final)
        removed = prune(now)
    print("备份完成：%s，%d 字节，%s，清理旧备份 %d 份" % (
        final, os.path.getsize(final), "，".join("%s %d 条" % kv for kv in counts.items()), removed))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        sys.exit("备份失败：%s: %s" % (type(e).__name__, e))
