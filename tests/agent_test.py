"""Runs remote/agent.py against a throwaway OpenClaw home, a fake openclaw command and mock HTTP servers."""
import importlib.util, json, os, stat, subprocess, tempfile, threading, unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

spec = importlib.util.spec_from_file_location("agent", os.path.join(os.path.dirname(__file__), "../remote/agent.py"))
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)
KEY = "sk-unit-test-secret"
ready = {"ok": True}


class Mock(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, code, body, kind="application/json", extra=()):
        self.send_response(code)
        self.send_header("Content-Type", kind)
        for k, v in extra:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body.encode())

    def do_GET(self):
        if self.path in ("/health", "/readyz"):
            self.reply(200 if ready["ok"] else 503, "{}")
        elif self.path == "/v1/models":
            self.reply(200, json.dumps({"data": [{"id": "b"}, {"id": "a"}]}))
        elif self.path.startswith("/v1beta/models"):
            self.reply(200, json.dumps({"models": [
                {"name": "models/g", "supportedGenerationMethods": ["generateContent"]},
                {"name": "models/embed", "supportedGenerationMethods": ["embedContent"]}]}))
        else:
            self.reply(404, "{}")

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        m = body.get("model") or self.path
        sse = lambda *ev: self.reply(200, "".join("data: %s\n\n" % json.dumps(e) for e in ev), "text/event-stream")
        if m == "auth":
            self.reply(401, json.dumps({"error": "bad key " + self.headers["Authorization"]}))
        elif m == "broke":
            self.reply(403, json.dumps({"error": "insufficient balance"}))
        elif m == "gone":
            self.reply(404, json.dumps({"error": {"code": "model_not_found"}}))
        elif m == "html":
            self.reply(200, "<html>hi</html>", "text/html")
        elif m == "late-error":
            sse({"error": {"message": "upstream exploded"}})
        elif m == "redirect":
            self.reply(307, "", extra=[("Location", "/v1/chat/completions")])
        elif m == "newer" and "max_tokens" in body:
            self.reply(400, "use max_completion_tokens instead")
        else:
            sse({"ok": 1}, {"ok": 2})


class Base(unittest.TestCase):
    def setUp(self):
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), Mock)
        threading.Thread(target=self.srv.serve_forever, args=(0.01,), daemon=True).start()
        self.port = self.srv.server_address[1]
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        ready["ok"] = True

    def group(self, protocol="openai-completions", path="/v1"):
        return {"protocol": protocol, "baseUrl": "http://127.0.0.1:%d%s" % (self.port, path), "apiKey": KEY, "providerId": "ac-g1"}


class Probe(Base):
    def test_every_protocol_streams(self):
        for proto, path in [("openai-completions", "/v1"), ("openai-responses", "/v1"), ("anthropic-messages", ""), ("google-generative-ai", "/v1beta")]:
            r = agent.probe(self.group(proto, path), "good")
            self.assertTrue(r["ok"], (proto, r))
            self.assertLessEqual(r["firstMs"], r["totalMs"])

    def test_failures_are_classified_and_redacted(self):
        kinds = {"auth": "auth", "broke": "balance", "gone": "model", "html": "endpoint", "late-error": "request"}
        for r in agent.test_models(self.group(), list(kinds)):
            self.assertFalse(r["ok"])
            self.assertEqual(r["kind"], kinds[r["model"]], r)
            self.assertNotIn(KEY, json.dumps(r))

    def test_redirects_are_not_followed(self):
        self.assertFalse(agent.probe(self.group(), "redirect")["ok"])

    def test_newer_token_parameter(self):
        self.assertTrue(agent.probe(self.group(), "newer")["ok"])

    def test_model_lists(self):
        self.assertEqual(agent.list_models(self.group()), ["a", "b"])
        self.assertEqual(agent.list_models(self.group("google-generative-ai", "/v1beta")), ["g"])


class OpenClaw(Base):
    def setUp(self):
        super().setUp()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = tmp.name
        self.file = os.path.join(self.home, "openclaw.json")
        self.original = {
            "gateway": {"port": self.port}, "channels": {"keep": "me"},
            "models": {"providers": {"relay": {"baseUrl": "http://127.0.0.1:%d/v1" % self.port, "api": "openai-completions",
                       "headers": {"User-Agent": "x", "X-Api-Key": "private"}, "apiKey": "old",
                       "models": [{"id": "good", "name": "Good", "contextWindow": 1000}]}}},
            "agents": {"defaults": {"model": {"primary": "relay/good", "fallbacks": ["relay/b"]}, "models": {"relay/good": {}}},
                       "list": [{"id": "main"}, {"id": "qa", "model": "relay/good"}, {"id": "ops", "model": "relay/good"}]}}
        self.write(self.original)
        fake = os.path.join(self.home, "openclaw")
        with open(fake, "w") as f:
            f.write("#!/bin/sh\nif grep -q REJECT \"$OPENCLAW_CONFIG_PATH\"; then echo '{\"valid\":false,\"issues\":[\"bad\"]}'; exit 1; fi\n"
                    "echo '{\"valid\":true,\"path\":\"'\"$OPENCLAW_CONFIG_PATH\"'\"}'\n")
        os.chmod(fake, 0o755)
        for p in (mock.patch.object(agent, "OC_HOME", self.home), mock.patch.object(agent, "OC_FILE", self.file),
                  mock.patch.object(agent, "oc_bin", lambda: fake), mock.patch.object(agent.time, "sleep", lambda s: None)):
            p.start()
            self.addCleanup(p.stop)

    def write(self, d):
        with open(self.file, "w") as f:
            json.dump(d, f)

    def read(self):
        with open(self.file) as f:
            return json.load(f)

    def plan(self, **kw):
        p = dict({"group": self.group(), "model": "good", "fallbacks": None, "targets": ["@default", "qa"]}, **kw)
        return dict(p, hash=agent.oc_preview(p)["hash"])

    def assertUntouched(self):
        self.assertEqual(self.read(), self.original)
        self.assertFalse([f for f in os.listdir(self.home) if "candidate" in f])

    def test_preview_changes_nothing_and_hides_the_key(self):
        r = agent.oc_preview(self.plan())
        self.assertEqual([c["path"] for c in r["changes"]], ["models.providers.ac-g1", "默认模型", "agent qa"])
        self.assertNotIn(KEY, json.dumps(r))
        self.assertUntouched()

    def test_apply_only_changes_selected_targets(self):
        r = agent.oc_apply(self.plan())
        self.assertTrue(r["ok"], r)
        d = self.read()
        self.assertEqual(d["agents"]["defaults"]["model"], {"primary": "ac-g1/good", "fallbacks": ["relay/b"]})
        self.assertEqual([a.get("model") for a in d["agents"]["list"]], [None, "ac-g1/good", "relay/good"])
        new = d["models"]["providers"]["ac-g1"]
        self.assertEqual(new["models"], [{"id": "good", "name": "Good", "contextWindow": 1000}])
        self.assertEqual(new["headers"], {"User-Agent": "x"})
        self.assertIn("ac-g1/good", d["agents"]["defaults"]["models"])
        self.assertEqual(d["channels"], {"keep": "me"})
        with open(r["backup"]) as f:
            self.assertEqual(json.load(f), self.original)
        for f in (self.file, r["backup"]):
            self.assertEqual(stat.S_IMODE(os.stat(f).st_mode), 0o600)

    def test_fallbacks_from_other_groups(self):
        other = dict(self.group(), providerId="ac-g2", apiKey="sk-second-group-key")
        chain = [{"group": other, "model": "b"}, {"group": self.group(), "model": "c"},
                 {"group": self.group(), "model": "good"}, {"group": other, "model": "b"}]
        p = self.plan(fallbacks=chain)
        self.assertNotIn("sk-second", json.dumps(agent.oc_preview(p)))
        r = agent.oc_apply(p)
        self.assertTrue(r["ok"], r)
        d = self.read()
        want = {"primary": "ac-g1/good", "fallbacks": ["ac-g2/b", "ac-g1/c"]}
        self.assertEqual(d["agents"]["defaults"]["model"], want)
        self.assertEqual(d["agents"]["list"][1]["model"], want)
        self.assertEqual(d["agents"]["list"][2]["model"], "relay/good")
        provs = d["models"]["providers"]
        self.assertEqual([m["id"] for m in provs["ac-g1"]["models"]], ["good", "c"])
        self.assertEqual((provs["ac-g2"]["apiKey"], [m["id"] for m in provs["ac-g2"]["models"]]), ("sk-second-group-key", ["b"]))
        agent.oc_rollback({"undo": r["undo"]})
        self.assertEqual(self.read()["agents"]["list"], self.original["agents"]["list"])

    def test_empty_fallback_list_removes_them(self):
        agent.oc_apply(self.plan(fallbacks=[]))
        self.assertEqual(self.read()["agents"]["defaults"]["model"], {"primary": "ac-g1/good", "fallbacks": []})

    def test_failing_fallback_blocks_the_write(self):
        with self.assertRaisesRegex(agent.Fail, "gone"):
            agent.oc_apply(self.plan(fallbacks=[{"group": self.group(), "model": "gone"}]))
        self.assertUntouched()

    def test_rollback_keeps_later_unrelated_edits(self):
        undo = agent.oc_apply(self.plan())["undo"]
        d = self.read()
        d["channels"]["new"] = 1
        d["agents"]["list"][1]["model"] = "someone/else"
        self.write(d)
        r = agent.oc_rollback({"undo": undo})
        self.assertEqual(r["skipped"], ["qa"])
        d = self.read()
        self.assertEqual(d["agents"]["defaults"]["model"], self.original["agents"]["defaults"]["model"])
        self.assertEqual(d["agents"]["list"][1]["model"], "someone/else")
        self.assertEqual(d["channels"]["new"], 1)

    def test_inherited_model_is_restored_to_inherited(self):
        undo = agent.oc_apply(self.plan(targets=["main"]))["undo"]
        self.assertEqual(self.read()["agents"]["list"][0]["model"], "ac-g1/good")
        agent.oc_rollback({"undo": undo})
        self.assertNotIn("model", self.read()["agents"]["list"][0])

    def test_failed_model_test_blocks_the_write(self):
        with self.assertRaises(agent.Fail):
            agent.oc_apply(self.plan(model="gone"))
        self.assertUntouched()

    def test_invalid_candidate_is_never_installed(self):
        p = self.plan(model="REJECT")
        with self.assertRaisesRegex(agent.Fail, "校验"):
            agent.oc_apply(p)
        self.assertUntouched()

    def test_change_after_preview_is_detected(self):
        p = self.plan()
        self.original["channels"]["x"] = 1
        self.write(self.original)
        with self.assertRaisesRegex(agent.Fail, "重新预览"):
            agent.oc_apply(p)
        self.assertUntouched()

    def test_unhealthy_gateway_triggers_rollback(self):
        p = self.plan()
        ready["ok"] = False
        r = agent.oc_apply(p)
        self.assertEqual((r["ok"], r["rolledBack"]), (False, True))
        self.assertEqual(self.read()["agents"], dict(self.original["agents"], defaults=dict(
            self.original["agents"]["defaults"], models={"relay/good": {}, "ac-g1/good": {}})))



LINK = "vless://new-uuid@203.0.113.2:443?encryption=none&flow=xtls-rprx-vision&security=reali\n  ty&sni=b.test&fp=chrome&pbk=PUB&sid=ab&type=tcp#x"


class HermesUser(unittest.TestCase):
    def drop(self, euid, owner):
        calls = []
        with mock.patch.object(agent.os, "geteuid", lambda: euid), \
                mock.patch.object(agent.os, "stat", lambda p: mock.Mock(st_uid=owner, st_gid=owner)), \
                mock.patch.object(agent.os, "setgroups", lambda g: calls.append(("groups", g))), \
                mock.patch.object(agent.os, "setgid", lambda g: calls.append(("gid", g))), \
                mock.patch.object(agent.os, "setuid", lambda u: calls.append(("uid", u))):
            agent.become_hermes()
        return calls

    def test_root_becomes_the_owner_of_the_hermes_home(self):
        self.assertEqual(self.drop(0, 10000), [("groups", []), ("gid", 10000), ("uid", 10000)])

    def test_no_change_when_not_needed(self):
        self.assertEqual(self.drop(0, 0) + self.drop(1000, 10000), [])


class SingBox(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.file = os.path.join(tmp.name, "config.json")
        self.original = {
            "dns": {"final": "local"}, "inbounds": [{"type": "mixed", "listen_port": 7890}, {"type": "tun", "tag": "tun-in"}],
            "outbounds": [{"type": "selector", "tag": "proxy", "outbounds": ["primary-vless", "direct"], "default": "primary-vless"},
                          {"type": "direct", "tag": "direct"},
                          {"type": "vless", "tag": "primary-vless", "server": "203.0.113.1", "server_port": 443, "uuid": "old-uuid",
                           "tls": {"server_name": "a.test", "reality": {"public_key": "OLDPUB"}}}],
            "route": {"rules": [{"port": 53, "outbound": "direct"}], "final": "proxy"}}
        with open(self.file, "w") as f:
            json.dump(self.original, f)
        self.restarts, self.healthy, self.check = 0, [True], 0

        def sudo(*a):
            if a[0] == "systemctl":
                self.restarts += a[1] == "restart"
                return subprocess.CompletedProcess(a, 0, b"active\n")
            if a[0] == "stat":
                return subprocess.CompletedProcess(a, 0, b"root sing-box 640")
            if a[0] == "install":
                a = ("cp",) + a[-2:]
            return subprocess.run(a, capture_output=True)
        real_run = subprocess.run
        run = lambda a, **k: subprocess.CompletedProcess(a, self.check) if a[0] == "sing-box" else real_run(a, **k)
        for p in (mock.patch.object(agent, "SB_FILE", self.file), mock.patch.object(agent, "OC_HOME", tmp.name),
                  mock.patch.object(agent, "sudo", sudo), mock.patch.object(agent.shutil, "which", lambda n: n),
                  mock.patch.object(agent, "sb_probe_node", lambda n: self.probe), mock.patch.object(agent.subprocess, "run", run),
                  mock.patch.object(agent, "sb_healthy", lambda d: self.healthy.pop(0) if len(self.healthy) > 1 else self.healthy[0]),
                  mock.patch.object(agent, "sb_api", lambda d, m, path, body=None: {"now": "自动" if path.endswith("proxy") else "节点1"})):
            p.start()
            self.addCleanup(p.stop)
        self.probe = True

    def read(self):
        with open(self.file) as f:
            return json.load(f)

    def add(self, name="节点2"):
        return agent.sb_change({"op": "add", "name": name, "link": LINK})

    def assertUntouched(self):
        self.assertEqual((self.read(), self.restarts), (self.original, 0))

    def test_adding_a_node_enables_switching(self):
        r = self.add()
        d = self.read()
        by = {o["tag"]: o for o in d["outbounds"]}
        self.assertEqual(by["proxy"]["outbounds"], ["自动", "节点1", "节点2", "direct"])
        self.assertEqual((by["proxy"]["default"], by["自动"]["outbounds"]), ("自动", ["节点1", "节点2"]))
        self.assertEqual(dict(by["节点1"], tag="primary-vless"), self.original["outbounds"][2])
        self.assertEqual((by["节点2"]["uuid"], by["节点2"]["tls"]["reality"]["public_key"]), ("new-uuid", "PUB"))
        for k in ("dns", "inbounds", "route"):
            self.assertEqual(d[k], self.original[k])
        self.assertTrue(d["experimental"]["clash_api"]["external_controller"].startswith("127.0.0.1:"))
        self.assertGreater(len(d["experimental"]["clash_api"]["secret"]), 30)
        self.assertEqual((r["mode"], r["current"], self.restarts), ("自动", "节点1", 1))
        for secret in ("old-uuid", "new-uuid", "PUB", d["experimental"]["clash_api"]["secret"]):
            self.assertNotIn(secret, json.dumps(r))
        with open(r["backup"]) as f:
            self.assertEqual(json.load(f), self.original)

    def test_speed_test_covers_every_node(self):
        self.add()
        with mock.patch.object(agent, "sb_api", lambda d, m, path, body=None: {"delay": 5, "now": "节点1"}), \
                mock.patch.object(agent, "sb_download", lambda n: {"节点1": 0.04, "节点2": 8.2}[n["tag"]]):
            r = agent.sb_test("https://relay.test/v1")["delays"]
            self.assertNotIn("relay", agent.sb_test()["delays"]["节点1"])
        self.assertEqual(r["节点1"], {"general": 5, "telegram": 5, "relay": 5, "mbps": 0.04})
        self.assertEqual(r["节点2"]["mbps"], 8.2)

    def test_remove(self):
        self.add()
        secret = self.read()["experimental"]
        agent.sb_change({"op": "remove", "name": "节点1"})
        d = self.read()
        self.assertEqual([o["tag"] for o in agent.sb_nodes(d)], ["节点2"])
        self.assertEqual(d["experimental"], secret)
        with self.assertRaisesRegex(agent.Fail, "至少"):
            agent.sb_change({"op": "remove", "name": "节点2"})
        with self.assertRaisesRegex(agent.Fail, "没有这个节点"):
            agent.sb_change({"op": "remove", "name": "direct"})

    def test_bad_input_changes_nothing(self):
        for link in ("ss://x", "vless://u@h:443?security=tls&sni=a&pbk=b", "vless://u@h:443?security=reality&sni=a", "vless://u@h:bad"):
            with self.assertRaises(agent.Fail):
                agent.sb_change({"op": "add", "name": "n", "link": link})
        for name in ("自动", "proxy", "direct", "节点1"):
            with self.assertRaisesRegex(agent.Fail, "已被使用"):
                self.add(name)
        self.assertUntouched()

    def test_failed_probe_or_check_changes_nothing(self):
        self.probe = False
        with self.assertRaisesRegex(agent.Fail, "测试不通过"):
            self.add()
        self.probe, self.check = True, 1
        with self.assertRaisesRegex(agent.Fail, "校验"):
            self.add()
        self.assertUntouched()

    def test_original_is_restored_when_traffic_does_not_return(self):
        self.healthy = [False, True]
        with self.assertRaisesRegex(agent.Fail, "已恢复原配置，网络正常"):
            self.add()
        self.assertEqual((self.read(), self.restarts), (self.original, 2))

    def test_unexpected_layout_is_left_alone(self):
        self.original["route"]["rules"].append({"inbound": "x", "outbound": "primary-vless"})
        with open(self.file, "w") as f:
            json.dump(self.original, f)
        with self.assertRaisesRegex(agent.Fail, "引用"):
            self.add()
        self.assertUntouched()


if __name__ == "__main__":
    unittest.main()
