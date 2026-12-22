# Runs on the agent's own machine (or inside its container), fed over ssh stdin.
# The server prepends one line: PAYLOAD_B64 = "...". Nothing is installed remotely
# and API keys never appear in a process argument list. Standard library only
# (PyYAML is used for Hermes, which ships with it).
import base64, contextlib, copy, fcntl, hashlib, json, os, re, secrets, shutil, signal, socket, subprocess, sys, tempfile, time
import urllib.error, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor

MARK = "@@AGENT_CONFIG@@"
UA = "agent-config/1.0"
OC_HOME = os.path.expanduser("~/.openclaw")
OC_FILE = os.path.join(OC_HOME, "openclaw.json")


class Fail(Exception):
    pass


# ---------- model endpoint probing ----------

class NoRedirect(urllib.request.HTTPRedirectHandler):
    # Following a redirect would forward the API key to another host.
    def redirect_request(self, *a, **k):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def auth_headers(g):
    h = {"User-Agent": UA, "Content-Type": "application/json"}
    if g["protocol"] == "anthropic-messages":
        h["x-api-key"] = g["apiKey"]
        h["anthropic-version"] = "2023-06-01"
    elif g["protocol"] == "google-generative-ai":
        h["x-goog-api-key"] = g["apiKey"]
    else:
        h["Authorization"] = "Bearer " + g["apiKey"]
    return h


def chat_request(g, model, token_field="max_tokens"):
    base, p, ask = g["baseUrl"], g["protocol"], "Reply with OK."
    if p == "anthropic-messages":
        return base + "/v1/messages", {"model": model, "max_tokens": 16, "stream": True,
                                       "messages": [{"role": "user", "content": ask}]}
    if p == "openai-responses":
        return base + "/responses", {"model": model, "max_output_tokens": 16, "stream": True, "input": ask}
    if p == "google-generative-ai":
        return base + "/models/" + model + ":streamGenerateContent?alt=sse", {
            "contents": [{"role": "user", "parts": [{"text": ask}]}],
            "generationConfig": {"maxOutputTokens": 16}}
    return base + "/chat/completions", {"model": model, token_field: 16, "stream": True,
                                        "messages": [{"role": "user", "content": ask}]}


def clean(g, text):
    text = str(text).replace(g["apiKey"], "***")
    text = re.sub(r"sk-[A-Za-z0-9_-]{6,}", "sk-***", text)
    return re.sub(r"\s+", " ", text).strip()[:300]


def classify(status, text):
    t = text.lower()
    if re.search(r"insufficient|quota|balance|billing|余额|额度|欠费", t) or status == 402:
        return "balance"
    if status == 429 or "rate limit" in t:
        return "rate_limit"
    if re.search(r"model.{0,60}(not found|not exist|not_found|unsupported)|model_not_found|no available channel|无可用渠道", t):
        return "model"
    if status in (401, 403):
        return "auth"
    if status == 404:
        return "endpoint"
    return "upstream" if status >= 500 else "request"


def net_error(e):
    reason = getattr(e, "reason", e)
    if isinstance(reason, (socket.timeout, TimeoutError)):
        return "timeout", "请求超时"
    return "network", str(reason)


def probe(g, model, timeout=45):
    out = {"model": model, "ok": False}
    started = time.monotonic()
    ms = lambda: int((time.monotonic() - started) * 1000)
    field = "max_tokens"
    for _ in range(2):
        started = time.monotonic()
        url, body = chat_request(g, model, field)
        req = urllib.request.Request(url, json.dumps(body).encode(), auth_headers(g))
        try:
            with OPENER.open(req, timeout=timeout) as r:
                first, head, err = None, "", None
                for raw in r:
                    line = raw.decode("utf-8", "replace").strip()
                    if not line.startswith("data:"):
                        if len(head) < 600:
                            head += line + " "
                    elif line[5:].strip() != "[DONE]":
                        if first is None:
                            first = ms()
                        try:
                            ev = json.loads(line[5:])
                        except ValueError:
                            ev = None
                        if isinstance(ev, dict):
                            err = ev.get("error") or (ev.get("response") or {}).get("error")
                            if err or ev.get("type") in ("response.failed", "error"):
                                err = err or ev
                                break
                    if ms() > timeout * 1000:
                        out.update(kind="timeout", error="响应超过 %d 秒" % timeout)
                        return out
                if err:
                    text = json.dumps(err, ensure_ascii=False)
                    out.update(kind=classify(200, text), error=clean(g, text))
                elif first is None:
                    out.update(kind="endpoint", error=clean(g, "没有返回流式数据，请检查地址和协议。" + head))
                else:
                    out.update(ok=True, firstMs=first, totalMs=ms())
                return out
        except urllib.error.HTTPError as e:
            text = e.read(4000).decode("utf-8", "replace")
            if e.code == 400 and field == "max_tokens" and "max_completion_tokens" in text:
                field = "max_completion_tokens"
                continue
            out.update(kind=classify(e.code, text), status=e.code, error=clean(g, "HTTP %d %s" % (e.code, text)))
            return out
        except Exception as e:
            kind, text = net_error(e)
            out.update(kind=kind, error=clean(g, text))
            return out
    return out


def list_models(g):
    path = "/v1/models?limit=1000" if g["protocol"] == "anthropic-messages" else \
        "/models?pageSize=1000" if g["protocol"] == "google-generative-ai" else "/models"
    try:
        with OPENER.open(urllib.request.Request(g["baseUrl"] + path, headers=auth_headers(g)), timeout=25) as r:
            text = r.read(8000000).decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        body = e.read(4000).decode("utf-8", "replace")
        raise Fail(clean(g, "获取模型列表失败：HTTP %d %s" % (e.code, body)))
    except Exception as e:
        raise Fail(clean(g, "获取模型列表失败：" + net_error(e)[1]))
    try:
        d = json.loads(text)
        rows = d.get("data") or d.get("models") or []
        ids = [re.sub(r"^models/", "", x.get("id") or x.get("name") or "") for x in rows
               if "supportedGenerationMethods" not in x or "generateContent" in x["supportedGenerationMethods"]]
    except (ValueError, AttributeError, TypeError):
        raise Fail("模型列表接口返回的不是预期的 JSON，可以手动添加模型名")
    return sorted(set(i for i in ids if i))


def test_models(g, models):
    with ThreadPoolExecutor(max_workers=4) as pool:
        return list(pool.map(lambda m: probe(g, m), models))


# ---------- OpenClaw ----------

def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def oc_read():
    try:
        with open(OC_FILE, "rb") as f:
            raw = f.read()
    except OSError as e:
        raise Fail("读取 %s 失败：%s" % (OC_FILE, e.strerror))
    try:
        return raw, json.loads(raw)
    except ValueError:
        raise Fail("openclaw.json 含有注释或不是标准 JSON，为避免丢失内容，不自动处理")


def oc_bin():
    found = shutil.which("openclaw")
    for p in [found, "~/.npm-global/bin/openclaw", "~/.local/bin/openclaw", "/usr/local/bin/openclaw"]:
        if p and os.path.exists(os.path.expanduser(p)):
            return os.path.expanduser(p)
    raise Fail("找不到 openclaw 命令")


def oc_health(cfg, path="/health"):
    port = (cfg.get("gateway") or {}).get("port") or 18789
    try:
        with OPENER.open("http://127.0.0.1:%d%s" % (port, path), timeout=5) as r:
            return r.status == 200
    except Exception:
        return False


def split_model(v):
    if isinstance(v, dict):
        return {"primary": v.get("primary"), "fallbacks": v.get("fallbacks") or []}
    return {"primary": v, "fallbacks": []}


def oc_status():
    raw, d = oc_read()
    a = d.get("agents") or {}
    default = split_model((a.get("defaults") or {}).get("model"))
    agents = []
    for x in a.get("list") or []:
        own = x.get("model")
        agents.append(dict(split_model(own) if own else default, id=x.get("id"), inherits=not own))
    version = None
    try:
        pkg = os.path.join(os.path.dirname(os.path.realpath(oc_bin())), "package.json")
        if not os.path.exists(pkg):
            pkg = os.path.join(os.path.dirname(os.path.dirname(pkg)), "package.json")
        version = json.load(open(pkg)).get("version")
    except Exception:
        pass
    return {"running": oc_health(d), "version": version, "hash": digest(raw),
            "default": default, "agents": agents, "canApply": True}


def oc_slot(d, target):
    a = d.setdefault("agents", {})
    if target == "@default":
        return a.setdefault("defaults", {})
    for x in a.get("list") or []:
        if x.get("id") == target:
            return x
    raise Fail("配置里没有这个 agent：" + target)


def routes(p):
    """The primary followed by the fallbacks, each with its own group, without repeats."""
    out, seen = [], set()
    for g, m in [(p["group"], p["model"])] + [(f["group"], f["model"]) for f in p.get("fallbacks") or []]:
        if (g["providerId"], m) not in seen:
            seen.add((g["providerId"], m))
            out.append((g, m))
    return out


def upsert_provider(provs, g, wanted):
    """Add or refresh the provider for one group. Returns a visible change, or None."""
    pid = g["providerId"]
    old = provs.get(pid) or {}
    rows = {r["id"]: r for r in old.get("models") or []}
    twin = next((o for n, o in provs.items() if n != pid and o.get("api") == g["protocol"]
                 and (o.get("baseUrl") or "").rstrip("/") == g["baseUrl"]), None)
    for m in wanted:
        if m not in rows:
            known = next((r for o in provs.values() if o.get("api") == g["protocol"]
                          for r in o.get("models") or [] if r.get("id") == m), None)
            rows[m] = copy.deepcopy(known) if known else {"id": m, "name": m}
    new = dict(old, baseUrl=g["baseUrl"], api=g["protocol"], apiKey=g["apiKey"], models=list(rows.values()))
    if twin and not old:
        # Same relay and protocol: keep its compatibility settings, never its credentials.
        safe = {k: v for k, v in (twin.get("headers") or {}).items()
                if isinstance(v, str) and not re.search(r"auth|key|token|cookie|secret", k, re.I)}
        if safe:
            new["headers"] = safe
        if "authHeader" in twin:
            new["authHeader"] = twin["authHeader"]
    provs[pid] = new
    if new == old:
        return None
    return {"path": "models.providers." + pid, "before": "已存在，将更新" if old else "无",
            "after": "%s · %s · %s" % (g["baseUrl"], g["protocol"], ", ".join(rows))}


def oc_plan(d, p):
    """Return (new config, visible changes, undo list). The input is not modified."""
    d, undo = copy.deepcopy(d), []
    provs = d.setdefault("models", {}).setdefault("providers", {})
    chain = routes(p)
    groups = {}
    for g, m in chain:
        groups.setdefault(g["providerId"], (g, []))[1].append(m)
    changes = [c for c in (upsert_provider(provs, g, ms) for g, ms in groups.values()) if c]
    refs = [g["providerId"] + "/" + m for g, m in chain]
    known_models = d.setdefault("agents", {}).setdefault("defaults", {}).get("models")
    if isinstance(known_models, dict):
        for r in refs:
            known_models.setdefault(r, {})
    show = lambda v: "继承默认" if not v else v if isinstance(v, str) else \
        str(v.get("primary")) + (" → " + " → ".join(v["fallbacks"]) if v.get("fallbacks") else "")
    for t in p["targets"]:
        slot = oc_slot(d, t)
        before = copy.deepcopy(slot.get("model"))
        if p.get("fallbacks") is not None:
            after = {"primary": refs[0], "fallbacks": refs[1:]}
        elif isinstance(before, dict):
            after = dict(before, primary=refs[0])
        else:
            after = refs[0]
        if before != after:
            slot["model"] = after
            undo.append({"target": t, "before": before, "after": after})
            changes.append({"path": "默认模型" if t == "@default" else "agent " + t,
                            "before": show(before), "after": show(after)})
    return d, changes, undo


class Lock:
    def __enter__(self):
        self.f = open(os.path.join(OC_HOME, ".agent-config.lock"), "w")
        try:
            fcntl.flock(self.f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise Fail("另一个配置操作正在进行")

    def __exit__(self, *a):
        self.f.close()


def private_write(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())


def oc_write(raw, new):
    """Back up, validate the candidate file, then atomically swap it in."""
    stamp = time.strftime("%Y%m%d-%H%M%S") + "-%09d" % (time.time_ns() % 10**9)
    folder = os.path.join(OC_HOME, "backups", "agent-config")
    os.makedirs(folder, mode=0o700, exist_ok=True)
    backup = os.path.join(folder, "openclaw.json." + stamp)
    candidate = os.path.join(OC_HOME, ".openclaw.candidate-%s.json" % stamp)
    try:
        private_write(candidate, (json.dumps(new, ensure_ascii=False, indent=2) + "\n").encode())
        r = subprocess.run([oc_bin(), "config", "validate", "--json"], capture_output=True, text=True, timeout=90,
                           env=dict(os.environ, OPENCLAW_CONFIG_PATH=candidate))
        try:
            verdict = json.loads(r.stdout[r.stdout.index("{"):])
        except ValueError:
            verdict = {}
        if r.returncode or verdict.get("valid") is not True or \
                os.path.realpath(verdict.get("path") or "") != os.path.realpath(candidate):
            raise Fail("候选配置没有通过 OpenClaw 校验，正式配置未改动：" +
                       json.dumps(verdict.get("issues") or verdict.get("errors") or "未知原因", ensure_ascii=False)[:400])
        private_write(backup, raw)
        if oc_read()[0] != raw:
            raise Fail("配置刚刚被其他程序改过，正式配置未改动，请重新预览")
        os.replace(candidate, os.path.realpath(OC_FILE))
        return backup
    finally:
        if os.path.exists(candidate):
            os.unlink(candidate)


def oc_undo(undo):
    """Put back the previous models, leaving unrelated later edits alone."""
    raw, d = oc_read()
    skipped = []
    for u in undo:
        try:
            slot = oc_slot(d, u["target"])
        except Fail:
            skipped.append(u["target"])
            continue
        if slot.get("model") != u["after"]:
            skipped.append(u["target"])
        elif u["before"] is None:
            slot.pop("model")
        else:
            slot["model"] = u["before"]
    if len(skipped) == len(undo):
        raise Fail("这些 agent 的模型后来又被改过，没有可以回滚的内容")
    return oc_write(raw, d), skipped


def wait_ready():
    # Give the file watcher time to notice, then require a stable ready state.
    time.sleep(3)
    good = 0
    for _ in range(30):
        good = good + 1 if oc_health(oc_read()[1], "/readyz") else 0
        if good >= 3:
            return True
        time.sleep(1)
    return False


def oc_preview(p):
    raw, d = oc_read()
    return {"hash": digest(raw), "changes": oc_plan(d, p)[1]}


def oc_apply(p):
    with Lock():
        raw, d = oc_read()
        if digest(raw) != p["hash"]:
            raise Fail("配置在预览之后有变动，请重新预览")
        new, changes, undo = oc_plan(d, p)
        if not changes:
            raise Fail("没有需要改动的内容")
        with ThreadPoolExecutor(max_workers=4) as pool:
            tests = list(pool.map(lambda r: probe(*r), routes(p)))
        failed = ["%s（%s）" % (t["model"], t.get("error")) for t in tests if not t["ok"]]
        if failed:
            raise Fail("以下模型测试不通过，正式配置未改动：" + "；".join(failed))
        backup = oc_write(raw, new)
        out = {"ok": True, "backup": backup, "undo": undo, "rolledBack": False}
        if not wait_ready():
            out.update(ok=False, error="写入后 Gateway 没有恢复就绪")
            try:
                if undo:
                    oc_undo(undo)
                    out["rolledBack"] = True
                    out["readyAfterRollback"] = wait_ready()
            except Fail as e:
                out["error"] += "；自动回滚失败：%s" % e
        return out


def oc_rollback(p):
    with Lock():
        backup, skipped = oc_undo(p["undo"])
        return {"ok": wait_ready(), "backup": backup, "skipped": skipped}


# ---------- Hermes (read-only in this version) ----------

def hermes_home():
    return os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes")


def become_hermes():
    """docker exec starts us as root. Routing and file access can differ per user, so act as the user Hermes runs as."""
    try:
        owner = os.stat(hermes_home())
    except OSError:
        return
    if os.geteuid() == 0 and owner.st_uid != 0:
        os.setgroups([])
        os.setgid(owner.st_gid)
        os.setuid(owner.st_uid)


def hermes_status():
    import yaml
    home = hermes_home()
    try:
        with open(os.path.join(home, "config.yaml"), "rb") as f:
            raw = f.read()
    except OSError as e:
        raise Fail("读取 Hermes 配置失败：%s" % e.strerror)
    d = yaml.safe_load(raw) or {}
    m = d.get("model") or {}
    if isinstance(m, str):
        m = {"default": m}
    primary = "/".join(str(x) for x in [m.get("provider"), m.get("default") or m.get("model")] if x)
    fallbacks = ["%s/%s" % (f.get("provider"), f.get("model")) for f in d.get("fallback_providers") or []]
    running = False
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            args = open("/proc/%s/cmdline" % pid, "rb").read().split(b"\0")
        except OSError:
            continue
        if b"gateway" in args and any(b"hermes" in a for a in args):
            running = True
            break
    version = None
    try:
        r = subprocess.run(["hermes", "--version"], capture_output=True, text=True, timeout=20)
        version = (re.search(r"v?(\d+\.\d+\.\d+)", r.stdout) or [None, None])[1]
    except Exception:
        pass
    return {"running": running, "version": version, "hash": digest(raw), "canApply": False,
            "default": {"primary": primary or None, "fallbacks": fallbacks}, "agents": []}


# ---------- sing-box proxy nodes on the OpenClaw machine ----------
# Node credentials live only in the machine's own sing-box config; they are never returned.

SB_FILE = "/etc/sing-box/config.json"
SB_AUTO, SB_SELECTOR = "自动", "proxy"
SB_TYPES = {"vless", "vmess", "trojan", "shadowsocks", "hysteria2", "tuic"}
SB_CHECK_URL = "https://www.gstatic.com/generate_204"
SB_DOWNLOAD_URL = "https://speed.cloudflare.com/__down?bytes=2000000"
SB_TARGETS = {"general": SB_CHECK_URL, "telegram": "https://api.telegram.org/"}


def sudo(*args):
    return subprocess.run(["sudo", "-n"] + list(args), capture_output=True, timeout=60)


def must(r, what):
    if r.returncode:
        raise Fail(what + "失败")
    return r


def sb_read():
    if not shutil.which("sing-box"):
        return None, None
    r = sudo("cat", SB_FILE)
    if r.returncode:
        raise Fail("读取 sing-box 配置失败，登录账号需要免密 sudo")
    try:
        return r.stdout, json.loads(r.stdout)
    except ValueError:
        raise Fail("sing-box 配置不是标准 JSON，不自动处理")


def sb_nodes(d):
    return [o for o in d.get("outbounds") or [] if o.get("type") in SB_TYPES]


def sb_managed(d):
    api = (d.get("experimental") or {}).get("clash_api") or {}
    return bool(api.get("external_controller")) and any(o.get("tag") == SB_AUTO for o in d.get("outbounds") or [])


def sb_api(d, method, path, body=None, timeout=15):
    api = d["experimental"]["clash_api"]
    req = urllib.request.Request("http://" + api["external_controller"] + path, method=method,
                                 data=None if body is None else json.dumps(body).encode(),
                                 headers={"Authorization": "Bearer " + (api.get("secret") or "")})
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=timeout) as r:
        text = r.read()
    return json.loads(text) if text.strip() else None


def sb_status(d=None):
    if d is None:
        d = sb_read()[1]
    if d is None:
        return {"installed": False}
    out = {"installed": True, "managed": sb_managed(d), "mode": None, "current": None,
           "running": sudo("systemctl", "is-active", "sing-box").stdout.strip() == b"active",
           "nodes": [{"name": o["tag"], "type": o["type"], "server": o.get("server"), "port": o.get("server_port"),
                      "sni": (o.get("tls") or {}).get("server_name")} for o in sb_nodes(d)]}
    if not out["managed"]:
        out["mode"] = out["current"] = next((o.get("default") for o in d["outbounds"] if o.get("tag") == SB_SELECTOR), None)
    elif out["running"]:
        try:
            out["mode"] = sb_api(d, "GET", "/proxies/" + SB_SELECTOR)["now"]
            out["current"] = sb_api(d, "GET", "/proxies/" + urllib.parse.quote(SB_AUTO))["now"] if out["mode"] == SB_AUTO else out["mode"]
        except Exception:
            out["running"] = False
    return out


def sb_live():
    d = sb_read()[1]
    if d is None or not sb_managed(d):
        raise Fail("还没有启用节点切换")
    return d


def sb_test(relay=None):
    d = sb_live()
    targets = dict(SB_TARGETS, relay=relay) if relay else SB_TARGETS

    def delay(job):
        node, target = job
        q = urllib.parse.urlencode({"timeout": 8000, "url": targets[target]})
        try:
            return sb_api(d, "GET", "/proxies/%s/delay?%s" % (urllib.parse.quote(node), q))["delay"]
        except Exception:
            return None
    jobs = [(o["tag"], t) for o in sb_nodes(d) for t in targets]
    with ThreadPoolExecutor(max_workers=4) as pool:
        times = list(pool.map(delay, jobs))
    out = {}
    for (node, target), ms in zip(jobs, times):
        out.setdefault(node, {})[target] = ms
    for o in sb_nodes(d):  # one at a time, they share the same uplink
        out[o["tag"]]["mbps"] = sb_download(o)
    return {"delays": out, "status": sb_status(d)}


def sb_switch(name):
    d = sb_live()
    if name != SB_AUTO and name not in [o["tag"] for o in sb_nodes(d)]:
        raise Fail("没有这个节点：" + name)
    try:
        sb_api(d, "PUT", "/proxies/" + SB_SELECTOR, {"name": name})
        now = sb_api(d, "GET", "/proxies/" + SB_SELECTOR)["now"]
    except Exception:
        raise Fail("sing-box 没有响应，切换未完成")
    if now != name:
        raise Fail("切换没有生效")
    return sb_status(d)


def sb_parse_link(link, name):
    try:
        u = urllib.parse.urlsplit("".join(link.split()))
        q = dict(urllib.parse.parse_qsl(u.query))
        host, port, uuid = u.hostname, u.port, urllib.parse.unquote(u.username or "")
    except ValueError:
        raise Fail("节点链接格式不正确")
    if u.scheme != "vless" or not host or not port or not uuid:
        raise Fail("目前只支持 vless:// 链接")
    if q.get("security") != "reality" or q.get("type", "tcp") not in ("tcp", "raw"):
        raise Fail("目前只支持 REALITY + TCP 的节点")
    if not q.get("pbk") or not q.get("sni"):
        raise Fail("节点链接缺少 pbk 或 sni")
    node = {"type": "vless", "tag": name, "server": host, "server_port": port, "uuid": uuid,
            "tls": {"enabled": True, "server_name": q["sni"],
                    "utls": {"enabled": True, "fingerprint": q.get("fp") or "chrome"},
                    "reality": {"enabled": True, "public_key": q["pbk"], "short_id": q.get("sid", "")}}}
    if q.get("flow"):
        node["flow"] = q["flow"]
    return node


def sb_arrange(d):
    """Rebuild the selector and the automatic group around the current nodes. Nothing else is touched."""
    outs = d.get("outbounds") or []
    selector = next((o for o in outs if o.get("tag") == SB_SELECTOR and o.get("type") == "selector"), None)
    if not selector or (d.get("route") or {}).get("final") != SB_SELECTOR:
        raise Fail("sing-box 配置结构和预期不同，不自动处理")
    if not sb_managed(d):
        rest = json.dumps([d.get("route"), d.get("dns"), d.get("inbounds")])
        for i, o in enumerate(sb_nodes(d), 1):
            if json.dumps(o["tag"]) in rest:
                raise Fail("其他配置引用了节点 %s，不自动改名" % o["tag"])
            o["tag"] = "节点%d" % i
    names = [o["tag"] for o in sb_nodes(d)]
    has_direct = any(o.get("tag") == "direct" for o in outs)
    selector.update(outbounds=[SB_AUTO] + names + (["direct"] if has_direct else []), default=SB_AUTO)
    auto = next((o for o in outs if o.get("tag") == SB_AUTO), None) or {
        "type": "urltest", "tag": SB_AUTO, "url": SB_CHECK_URL, "interval": "3m", "tolerance": 300,
        "interrupt_exist_connections": False}
    auto["outbounds"] = names
    d["outbounds"] = [selector, auto] + [o for o in outs if o is not selector and o is not auto]
    exp = d.setdefault("experimental", {})
    exp.setdefault("clash_api", {"external_controller": "127.0.0.1:19090", "secret": secrets.token_hex(24)})
    exp.setdefault("cache_file", {"enabled": True})  # remembers a manual choice across restarts


def through(port, tries, pause=2):
    handler = urllib.request.ProxyHandler({"http": "http://127.0.0.1:%d" % port, "https": "http://127.0.0.1:%d" % port} if port else {})
    for i in range(tries):
        try:
            with urllib.request.build_opener(handler).open(SB_CHECK_URL, timeout=8) as r:
                if r.status == 204:
                    return True
        except Exception:
            pass
        if i < tries - 1:
            time.sleep(pause)
    return False


@contextlib.contextmanager
def sb_isolated(node):
    """Run one node in a separate loopback-only sing-box and yield its proxy port. The live service is not involved."""
    route = subprocess.run(["ip", "-4", "route", "show", "default", "table", "main"], capture_output=True, text=True).stdout
    dev = re.search(r"\bdev (\S+)", route)
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    extra = {"bind_interface": dev[1]} if dev else {}
    cfg = {"log": {"disabled": True}, "inbounds": [{"type": "mixed", "listen": "127.0.0.1", "listen_port": port}],
           "outbounds": [dict(node, **extra)]}
    folder = tempfile.mkdtemp(prefix="agent-config-")
    proc = None
    try:
        path = os.path.join(folder, "node.json")
        private_write(path, json.dumps(cfg).encode())
        proc = subprocess.Popen(["sing-box", "-D", folder, "-c", path, "run"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(1)
        yield port
    finally:
        if proc:
            proc.terminate()
            proc.wait(10)
        shutil.rmtree(folder)


def sb_probe_node(node):
    with sb_isolated(node) as port:
        return through(port, 3)


def sb_download(node, seconds=6):
    """Download speed in Mbit/s. A node can answer quickly and still barely move data."""
    with sb_isolated(node) as port:
        proxy = "http://127.0.0.1:%d" % port
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
        request = urllib.request.Request(SB_DOWNLOAD_URL, headers={"User-Agent": "curl/8"})
        size, start = 0, time.monotonic()
        try:
            with opener.open(request, timeout=seconds) as r:
                start = time.monotonic()
                while time.monotonic() - start < seconds:
                    chunk = r.read1(65536)
                    if not chunk:
                        break
                    size += len(chunk)
        except Exception:
            pass
        return round(size * 8 / 1e6 / max(time.monotonic() - start, 0.001), 2) if size else None


def sb_healthy(d):
    """The service is up and traffic flows, both through the local proxy port and transparently."""
    if sudo("systemctl", "is-active", "sing-box").stdout.strip() != b"active":
        return False
    port = next((i["listen_port"] for i in d.get("inbounds") or [] if i.get("type") == "mixed"), None)
    return (not port or through(port, 6)) and through(None, 4)


def sb_write(raw, new):
    """Validate, back up, swap in, restart, verify. Restores the old config if traffic does not come back."""
    signal.signal(signal.SIGHUP, signal.SIG_IGN)  # finish even if the restart drops our SSH connection
    owner, group, mode = must(sudo("stat", "-c", "%U %G %a", SB_FILE), "读取配置权限").stdout.decode().split()
    stamp = time.strftime("%Y%m%d-%H%M%S")
    backup = SB_FILE + ".bak-agent-config-" + stamp
    incoming = SB_FILE + ".agent-config-new"  # sing-box loads every *.json in this folder, so avoid that suffix
    folder = tempfile.mkdtemp(prefix="agent-config-")
    try:
        path = os.path.join(folder, "config.json")
        private_write(path, (json.dumps(new, ensure_ascii=False, indent=2) + "\n").encode())
        if subprocess.run(["sing-box", "check", "-c", path], capture_output=True, timeout=30).returncode:
            raise Fail("新配置没有通过 sing-box 校验，正式配置未改动")
        must(sudo("cp", "-p", SB_FILE, backup), "备份")
        if sb_read()[0] != raw:
            raise Fail("配置刚刚被其他程序改过，正式配置未改动")
        must(sudo("install", "-o", owner, "-g", group, "-m", mode, path, incoming), "写入")
        must(sudo("mv", incoming, SB_FILE), "写入")
    finally:
        shutil.rmtree(folder)
    sudo("systemctl", "restart", "sing-box")
    if sb_healthy(new):
        return backup
    sudo("cp", "-p", backup, incoming)
    sudo("mv", incoming, SB_FILE)
    sudo("systemctl", "restart", "sing-box")
    raise Fail("新配置启动后网络不通，已恢复原配置，" + ("网络正常" if sb_healthy(json.loads(raw)) else "但网络仍不通，请检查树莓派"))


def sb_change(p):
    with Lock():
        raw, d = sb_read()
        if d is None:
            raise Fail("这台机器没有安装 sing-box")
        name = p.get("name")
        sb_arrange(d)
        if p["op"] == "add":
            if name in [SB_AUTO] + [o.get("tag") for o in d["outbounds"]]:
                raise Fail("名称已被使用：" + name)
            node = sb_parse_link(p["link"], name)
            for o in sb_nodes(d):
                if (o.get("server"), o.get("server_port"), o.get("uuid")) == (node["server"], node["server_port"], node["uuid"]):
                    raise Fail("这个节点已经存在：" + o["tag"])
            if not sb_probe_node(node):
                raise Fail("新节点测试不通过，正式配置未改动")
            d["outbounds"].append(node)
        else:
            keep = [o for o in d["outbounds"] if o not in sb_nodes(d) or o["tag"] != name]
            if len(keep) == len(d["outbounds"]):
                raise Fail("没有这个节点：" + name)
            d["outbounds"] = keep
            if not sb_nodes(d):
                raise Fail("至少要保留一个节点")
        sb_arrange(d)
        backup = sb_write(raw, d)
        return dict(sb_status(d), backup=backup)


def main(p):
    action, kind = p["action"], p["kind"]
    if kind == "hermes":
        become_hermes()
    if action.startswith("proxy_"):
        if kind != "openclaw":
            raise Fail("只支持 OpenClaw 所在的机器")
        return {"proxy_status": sb_status, "proxy_test": lambda: sb_test(p.get("relay")), "proxy_switch": lambda: sb_switch(p["name"]),
                "proxy_change": lambda: sb_change(p)}[action]()
    if action == "status":
        return oc_status() if kind == "openclaw" else hermes_status()
    if action == "models":
        return {"models": list_models(p["group"])}
    if action == "test":
        return {"results": test_models(p["group"], p["models"])}
    if kind != "openclaw":
        raise Fail("Hermes 目前只支持查看和测试，暂不支持应用配置")
    return {"preview": oc_preview, "apply": oc_apply, "rollback": oc_rollback}[action](p)


if __name__ == "__main__":
    try:
        result = {"data": main(json.loads(base64.b64decode(PAYLOAD_B64)))}  # noqa: F821
    except Fail as e:
        result = {"error": str(e)}
    except Exception as e:
        result = {"error": "远端脚本异常：%s: %s" % (type(e).__name__, str(e)[:200])}
    sys.stdout.write("\n" + MARK + json.dumps(result) + "\n")
