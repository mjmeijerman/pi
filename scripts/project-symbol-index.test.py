#!/usr/bin/env python3
"""Tests for bin/project-symbol-index — requirements 13, 14, 15 of specs/areas/context-budget.md.

Run with: python3 scripts/project-symbol-index.test.py
Radar blip 29 (harness quality evaluation): every rule the CLI claims is measured here on
synthetic temp repos only — nothing reads ~/.pi, live sessions, project checkouts or settings.
The credential-looking strings are assembled at runtime so no secret pattern sits in this file.
"""

import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "bin", "project-symbol-index")

FAKE_KEY = "sk-" + "a" * 24
FAKE_KEY_HEADER = "-----BEGIN RSA " + "PRIVATE KEY-----"
FAKE_TOKEN = "t" * 28
BODY_MARKER = "zzbodymarkerzz"  # a string that only exists inside a source body, never a symbol
NO_FTS5 = "PI_PROJECT_SYMBOL_INDEX_FORCE_NO_FTS5"
HAS_GIT = shutil.which("git") is not None


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)


def write_bytes(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(data)


def git(repo, *args):
    return subprocess.run(
        ["git", "-C", repo] + list(args),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
    )


def run(args, env=None):
    full_env = dict(os.environ)
    full_env.pop(NO_FTS5, None)
    if env:
        full_env.update(env)
    return subprocess.run(
        [sys.executable, BIN] + args,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=full_env,
    )


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="project-symbol-index-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.project = os.path.join(self.tmp, "proj")
        os.makedirs(self.project)
        self.cache = os.path.join(self.tmp, "cache")

    # --- helpers ---------------------------------------------------------------------------

    def make_git(self):
        git(self.project, "init", "-q")
        git(self.project, "config", "user.email", "t@example.invalid")
        git(self.project, "config", "user.name", "t")
        git(self.project, "add", "-A")

    def index(self, scope="s", project=None, extra=(), env=None, cache=None):
        args = [
            "index",
            "--scope",
            scope,
            "--project",
            project or self.project,
            "--cache-root",
            cache or self.cache,
            "--json",
        ] + list(extra)
        return run(args, env)

    def index_ok(self, **kw):
        res = self.index(**kw)
        self.assertEqual(res.returncode, 0, res.stderr.decode("utf-8", "replace"))
        return json.loads(res.stdout.decode("utf-8"))

    def query(self, text, scope="s", project=None, extra=(), env=None, cache=None, json_out=True):
        args = [
            "query",
            "--scope",
            scope,
            "--query",
            text,
            "--cache-root",
            cache or self.cache,
        ]
        if project:
            args += ["--project", project]
        if json_out:
            args.append("--json")
        args += list(extra)
        return run(args, env)

    def hits(self, text, **kw):
        res = self.query(text, **kw)
        self.assertEqual(res.returncode, 0, res.stderr.decode("utf-8", "replace"))
        return json.loads(res.stdout.decode("utf-8"))["hits"]

    def db_path(self, scope="s", cache=None):
        return os.path.join(cache or self.cache, scope, "index.sqlite")


# ==================================================================================================
# CLI basics, guards and named failures
# ==================================================================================================


class CliTests(Base):
    def test_help_documents_parser_limitations(self):
        res = run(["--help"])
        self.assertEqual(res.returncode, 0)
        out = res.stdout.decode("utf-8")
        self.assertIn("Parser limitations", out)
        for word in ("Python", "TS/JS", "shell", "Markdown", "setext", "destructured"):
            self.assertIn(word, out)

    def test_help_says_nothing_is_indexed_by_default(self):
        out = run(["--help"]).stdout.decode("utf-8")
        self.assertIn("nothing is indexed or searched unless a project is named explicitly", out)

    def test_no_command_is_usage_error(self):
        res = run([])
        self.assertEqual(res.returncode, 2)
        self.assertIn("a command is required", res.stderr.decode("utf-8"))

    def test_index_requires_project(self):
        res = run(["index", "--scope", "s", "--cache-root", self.cache])
        self.assertEqual(res.returncode, 2)
        self.assertIn("--project", res.stderr.decode("utf-8"))

    def test_bad_scope_is_refused(self):
        for bad in ("Bad/Scope", "../x", "", "UPPER"):
            res = self.index(scope=bad)
            self.assertEqual(res.returncode, 2, bad)
            self.assertIn("scope must match", res.stderr.decode("utf-8"))

    def test_query_without_index_names_the_build_command(self):
        res = self.query("anything")
        self.assertEqual(res.returncode, 4)
        err = res.stderr.decode("utf-8")
        self.assertIn("no index for scope 's'", err)
        self.assertIn("project-symbol-index index --scope s --project <dir>", err)

    def test_query_rejects_empty_query(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        self.index_ok()
        res = self.query("  --  ")
        self.assertEqual(res.returncode, 2)
        self.assertIn("at least one searchable term", res.stderr.decode("utf-8"))

    def test_query_limit_bounds(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        self.index_ok()
        res = self.query("alpha", extra=["--limit", "0"])
        self.assertEqual(res.returncode, 2)
        res = self.query("alpha", extra=["--limit", "51"])
        self.assertEqual(res.returncode, 2)
        self.assertIn("--limit must be between 1 and 50", res.stderr.decode("utf-8"))

    def test_bad_kind_is_refused(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        self.index_ok()
        res = self.query("alpha", extra=["--kind", "nonsense"])
        self.assertEqual(res.returncode, 2)
        self.assertIn("--kind must be one of", res.stderr.decode("utf-8"))

    def test_missing_fts5_index_fails_named_and_writes_no_index(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        res = self.index(env={NO_FTS5: "1"})
        self.assertEqual(res.returncode, 3)
        err = res.stderr.decode("utf-8")
        self.assertIn("SQLite FTS5 is not available", err)
        self.assertIn("grep/rg", err)
        self.assertFalse(os.path.exists(self.db_path()))

    def test_missing_fts5_query_fails_named(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        self.index_ok()
        res = self.query("alpha", env={NO_FTS5: "1"})
        self.assertEqual(res.returncode, 3)
        self.assertIn("SQLite FTS5 is not available", res.stderr.decode("utf-8"))

    def test_symlinked_project_root_is_refused(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        link = os.path.join(self.tmp, "projlink")
        os.symlink(self.project, link)
        res = self.index(project=link)
        self.assertEqual(res.returncode, 2)
        self.assertIn("symlink", res.stderr.decode("utf-8"))

    def test_non_directory_project_is_refused(self):
        path = os.path.join(self.tmp, "notadir.txt")
        write(path, "hi\n")
        res = self.index(project=path)
        self.assertEqual(res.returncode, 2)
        self.assertIn("is not a directory", res.stderr.decode("utf-8"))

    def test_cache_inside_project_is_refused(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        res = self.index(cache=os.path.join(self.project, ".cache"))
        self.assertEqual(res.returncode, 2)
        self.assertIn("must live outside the indexed project", res.stderr.decode("utf-8"))

    def test_cache_inside_git_checkout_is_refused(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        self.make_git()
        inside = os.path.join(self.project, "nested-cache")
        res = self.index(cache=inside)
        self.assertEqual(res.returncode, 2)
        self.assertIn("must live outside the indexed project", res.stderr.decode("utf-8"))

    def test_cache_modes_are_private(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        self.index_ok()
        dir_mode = stat.S_IMODE(os.stat(os.path.join(self.cache, "s")).st_mode)
        file_mode = stat.S_IMODE(os.stat(self.db_path()).st_mode)
        self.assertEqual(dir_mode, 0o700)
        self.assertEqual(file_mode, 0o600)

    def test_default_cache_root_honours_env_and_xdg(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        res = run(
            ["index", "--scope", "s", "--project", self.project, "--json"],
            env={"PI_PROJECT_SYMBOL_INDEX_CACHE": self.cache},
        )
        self.assertEqual(res.returncode, 0, res.stderr.decode("utf-8"))
        self.assertTrue(os.path.isfile(self.db_path()))
        xdg = os.path.join(self.tmp, "xdg")
        res = run(
            ["index", "--scope", "s", "--project", self.project, "--json"],
            env={"XDG_CACHE_HOME": xdg, "PI_PROJECT_SYMBOL_INDEX_CACHE": ""},
        )
        self.assertEqual(res.returncode, 0, res.stderr.decode("utf-8"))
        self.assertTrue(os.path.isfile(os.path.join(xdg, "pi-project-symbol-index", "s", "index.sqlite")))


# ==================================================================================================
# Structure and symbols: requirement 13
# ==================================================================================================


class StructureAndSymbolTests(Base):
    def test_query_finds_file_symbol_and_section_with_path_line(self):
        write(
            os.path.join(self.project, "pkg", "core.py"),
            "import os\n\n"
            "class Engine:\n"
            "    def run(self, job):\n"
            "        return job\n\n"
            "@staticmethod\n"
            "def reset_all():\n"
            "    pass\n",
        )
        write(
            os.path.join(self.project, "src", "bot.ts"),
            "export class Bot {\n"
            "  start() {\n"
            "    return 1;\n"
            "  }\n"
            "}\n"
            "export interface Config { name: string }\n"
            "export const helper = (x: number) => x + 1;\n",
        )
        write(
            os.path.join(self.project, "scripts", "boot.sh"),
            "#!/usr/bin/env bash\n"
            "function start_boot {\n  echo hi\n}\n"
            "stop_boot() {\n  echo bye\n}\n",
        )
        write(
            os.path.join(self.project, "docs", "guide.md"),
            "# Guide\n\n## Install steps\n\ntext\n\n### Deeper note\n",
        )
        report = self.index_ok()
        self.assertEqual(report["counts"]["indexed"], 4)

        py = self.hits("Engine")
        self.assertEqual([(h["citation"], h["kind"], h["name"]) for h in py][:1],
                         [("pkg/core.py:3", "class", "Engine")])
        method = [h for h in self.hits("run") if h["name"] == "run"][0]
        self.assertEqual((method["path"], method["line"], method["parent"]), ("pkg/core.py", 4, "Engine"))
        decorated = [h for h in self.hits("reset_all") if h["name"] == "reset_all"][0]
        self.assertEqual((decorated["line"], decorated["kind"]), (8, "function"))

        ts_class = [h for h in self.hits("Bot") if h["kind"] == "class"][0]
        self.assertEqual((ts_class["path"], ts_class["line"], ts_class["lang"]), ("src/bot.ts", 1, "ts"))
        ts_method = [h for h in self.hits("start") if h["kind"] == "method"][0]
        self.assertEqual((ts_method["line"], ts_method["parent"]), (2, "Bot"))
        arrow = [h for h in self.hits("helper") if h["kind"] == "function"][0]
        self.assertEqual((arrow["line"], arrow["parent"]), (7, ""))
        iface = [h for h in self.hits("Config") if h["kind"] == "interface"][0]
        self.assertEqual(iface["line"], 6)

        sh1 = [h for h in self.hits("start_boot") if h["kind"] == "function"][0]
        self.assertEqual((sh1["path"], sh1["line"], sh1["lang"]), ("scripts/boot.sh", 2, "shell"))
        sh2 = [h for h in self.hits("stop_boot") if h["kind"] == "function"][0]
        self.assertEqual(sh2["line"], 5)

        head = self.hits("Install steps")[0]
        self.assertEqual((head["citation"], head["kind"], head["lang"]), ("docs/guide.md:3", "heading", "markdown"))
        self.assertEqual(head["parent"], "Guide")
        deeper = self.hits("Deeper note")[0]
        self.assertEqual((deeper["line"], deeper["parent"]), (7, "Install steps"))

    def test_source_mode_recorded(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        self.assertEqual(self.index_ok()["source"], "walk")
        if HAS_GIT:
            self.make_git()
            self.assertEqual(self.index_ok()["source"], "git-tracked")

    def test_python_nested_class_and_method_parents(self):
        write(
            os.path.join(self.project, "nest.py"),
            "class Outer:\n"
            "    class Inner:\n"
            "        def inside(self):\n"
            "            pass\n"
            "    def sibling(self):\n"
            "        pass\n"
            "def toplevel():\n"
            "    def inner_fn():\n"
            "        pass\n",
        )
        self.index_ok()
        inside = [h for h in self.hits("inside") if h["name"] == "inside"][0]
        self.assertEqual((inside["line"], inside["parent"]), (3, "Inner"))
        sibling = [h for h in self.hits("sibling") if h["name"] == "sibling"][0]
        self.assertEqual((sibling["line"], sibling["parent"]), (5, "Outer"))
        inner_fn = [h for h in self.hits("inner_fn") if h["name"] == "inner_fn"][0]
        self.assertEqual((inner_fn["line"], inner_fn["parent"]), (8, "toplevel"))

    def test_markdown_fence_lines_are_not_headings(self):
        write(
            os.path.join(self.project, "doc.md"),
            "# Real\n\n```sh\n# Not a heading\n```\n\n~~~\n## Also not\n~~~\n\n## Second real\n",
        )
        self.index_ok()
        self.assertEqual([h["name"] for h in self.hits("heading")], [])
        names = sorted(h["name"] for h in self.hits("real") if h["kind"] == "heading")
        self.assertEqual(names, ["Real", "Second real"])
        second = [h for h in self.hits("Second real")][0]
        self.assertEqual((second["line"], second["parent"]), (11, "Real"))

    def test_python_multiline_signature_cites_the_def_line(self):
        write(
            os.path.join(self.project, "multi.py"),
            "def many(\n"
            "    one,\n"
            "    two,\n"
            "):\n"
            "    pass\n",
        )
        self.index_ok()
        hit = [h for h in self.hits("many") if h["name"] == "many"][0]
        self.assertEqual(hit["line"], 1)

    def test_file_entry_makes_a_path_query_find_the_file(self):
        write(os.path.join(self.project, "internal", "widget_loader.ts"), "export type T = 1;\n")
        self.index_ok()
        hits = [h for h in self.hits("widget loader") if h["kind"] == "file"]
        self.assertEqual([h["path"] for h in hits], ["internal/widget_loader.ts"])
        self.assertEqual(hits[0]["line"], 1)

    def test_citations_are_relative_bounded_path_line(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    x = 1\n")
        self.index_ok()
        out = self.query("alpha", json_out=False).stdout.decode("utf-8")
        for line in out.splitlines()[1:]:
            citation = line.split(" ", 2)[1]
            self.assertRegex(citation, r"^[A-Za-z0-9_./-]+:\d+$")
            self.assertNotIn(self.tmp, citation)
        for hit in self.hits("alpha"):
            self.assertNotIn(self.project, hit["path"])
            self.assertGreaterEqual(hit["line"], 1)
            self.assertLessEqual(hit["line"], 2)

    def test_plain_output_carries_no_snippet_without_the_flag(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    secret_body = 1\n")
        self.index_ok()
        res = self.query("alpha", json_out=False)
        self.assertNotIn("secret_body", res.stdout.decode("utf-8"))
        self.assertNotIn(">", res.stdout.decode("utf-8"))

    def test_kind_and_lang_filters(self):
        write(os.path.join(self.project, "a.py"), "def shared():\n    pass\n")
        write(os.path.join(self.project, "b.sh"), "shared() {\n  echo x\n}\n")
        self.index_ok()
        both = self.hits("shared")
        self.assertEqual(len(both), 2)
        only_sh = self.hits("shared", extra=["--lang", "shell"])
        self.assertEqual([h["path"] for h in only_sh], ["b.sh"])
        only_py = self.hits("shared", extra=["--lang", "python"])
        self.assertEqual([h["path"] for h in only_py], ["a.py"])
        files_only = self.hits("shared", extra=["--kind", "file"])
        self.assertTrue(all(h["kind"] == "file" for h in files_only))

    def test_limit_caps_hits(self):
        for i in range(20):
            write(os.path.join(self.project, "m%d.py" % i), "def fn():\n    pass\n")
        self.index_ok()
        self.assertEqual(len(self.hits("fn", extra=["--limit", "5"])), 5)
        self.assertEqual(len(self.hits("fn", extra=["--limit", "50"])), 20)


# ==================================================================================================
# Requirement 15: no source bodies, scope isolation, no secrets
# ==================================================================================================


class CitationAndScopeTests(Base):
    def test_no_source_bodies_in_index_or_query_output(self):
        write(
            os.path.join(self.project, "a.py"),
            "def alpha():\n    value = '%s'\n    return value\n" % BODY_MARKER,
        )
        res = self.index()
        self.assertEqual(res.returncode, 0, res.stderr.decode("utf-8"))
        index_out = res.stdout.decode("utf-8")
        query_res = self.query("alpha")
        query_out = query_res.stdout.decode("utf-8")
        self.assertNotIn(BODY_MARKER, index_out)
        self.assertNotIn(BODY_MARKER, query_out)
        conn = sqlite3.connect(self.db_path())
        try:
            rows = conn.execute("SELECT text, path, kind, name, parent FROM entries").fetchall()
        finally:
            conn.close()
        for row in rows:
            self.assertNotIn(BODY_MARKER, " ".join(str(c) for c in row))

    def test_snippet_is_one_bounded_line(self):
        write(
            os.path.join(self.project, "doc.md"),
            "# Long heading alpha %s\n\nbody text\n" % ("A" * 400),
        )
        self.index_ok()
        hits = [h for h in self.hits("alpha", extra=["--snippet"]) if h["kind"] == "heading"]
        snippet = hits[0]["snippet"]
        self.assertNotIn("\n", snippet)
        self.assertLessEqual(len(snippet), 120)
        self.assertTrue(snippet.endswith("\u2026"))
        self.assertNotIn("body text", snippet)

    def test_query_with_other_project_is_refused(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        self.index_ok()
        other = os.path.join(self.tmp, "other")
        os.makedirs(other)
        res = self.query("alpha", project=other)
        self.assertEqual(res.returncode, 2)
        err = res.stderr.decode("utf-8")
        self.assertIn("is indexed for project", err)
        self.assertIn("refusing to mix two projects", err)

    def test_reindexing_a_scope_with_another_project_is_refused(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        first = self.index_ok()
        other = os.path.join(self.tmp, "other")
        write(os.path.join(other, "b.py"), "def beta():\n    pass\n")
        res = self.index(project=other)
        self.assertEqual(res.returncode, 2)
        self.assertIn("refusing to mix two projects", res.stderr.decode("utf-8"))
        self.assertEqual(self.index_ok()["digest"], first["digest"])

    def test_index_copied_into_another_scope_name_is_refused(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        self.index_ok(scope="alpha")
        shutil.copytree(os.path.join(self.cache, "alpha"), os.path.join(self.cache, "beta"))
        res = self.query("alpha", scope="beta")
        self.assertEqual(res.returncode, 2)
        self.assertIn("belongs to scope 'alpha', not 'beta'", res.stderr.decode("utf-8"))

    def test_two_scopes_do_not_leak_hits_into_each_other(self):
        write(os.path.join(self.project, "a.py"), "def alphamarker():\n    pass\n")
        other = os.path.join(self.tmp, "other")
        write(os.path.join(other, "b.py"), "def betamarker():\n    pass\n")
        self.index_ok(scope="one", project=self.project)
        self.index_ok(scope="two", project=other)
        self.assertEqual(self.hits("betamarker", scope="one"), [])
        self.assertEqual(self.hits("alphamarker", scope="two"), [])
        self.assertEqual([h["path"] for h in self.hits("alphamarker", scope="one")], ["a.py"])

    def test_secret_names_are_skipped_and_never_indexed(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        write(os.path.join(self.project, ".env"), "API_KEY=%s\n" % FAKE_TOKEN)
        write(os.path.join(self.project, "credentials.json"), '{"token": "%s"}\n' % FAKE_TOKEN)
        write(os.path.join(self.project, "secrets", "app.py"), "def leaky():\n    pass\n")
        write(os.path.join(self.project, "id_rsa.py"), "def keyfn():\n    pass\n")
        report = self.index_ok()
        skipped = {s["path"]: s["reason"] for s in report["skipped"]}
        self.assertEqual(skipped.get(".env"), "hidden")
        self.assertEqual(skipped.get("credentials.json"), "secret")
        self.assertEqual(skipped.get("secrets/"), "secret")
        self.assertEqual(skipped.get("id_rsa.py"), "secret")
        out = self.index_ok()["indexed"]
        self.assertEqual([e["path"] for e in out], ["a.py"])
        self.assertEqual(self.hits("leaky"), [])
        self.assertEqual(self.hits("keyfn"), [])

    def test_secret_content_skips_the_whole_file_and_leaks_nothing(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        write(
            os.path.join(self.project, "config.py"),
            "def harmless():\n    pass\n\nKEY = '%s'\nHEADER = '%s'\n" % (FAKE_KEY, FAKE_KEY_HEADER),
        )
        report = self.index_ok()
        skipped = {s["path"]: s["reason"] for s in report["skipped"]}
        self.assertEqual(skipped.get("config.py"), "secret")
        self.assertEqual(self.hits("harmless"), [])
        conn = sqlite3.connect(self.db_path())
        try:
            rows = conn.execute("SELECT text, path, name, parent FROM entries").fetchall()
        finally:
            conn.close()
        blob = json.dumps(rows)
        self.assertNotIn(FAKE_KEY, blob)
        self.assertNotIn("PRIVATE KEY", blob)

    def test_python_file_named_like_credentials_is_skipped(self):
        write(os.path.join(self.project, "credentials.py"), "def keyfn():\n    pass\n")
        write(os.path.join(self.project, "deploy.pem"), "def pemfn():\n    pass\n")
        report = self.index_ok()
        skipped = {s["path"]: s["reason"] for s in report["skipped"]}
        self.assertEqual(skipped.get("credentials.py"), "secret")
        self.assertEqual(skipped.get("deploy.pem"), "secret")
        self.assertEqual(self.hits("keyfn"), [])


# ==================================================================================================
# Discovery: exclusions, no symlink escapes, generated and untracked inputs
# ==================================================================================================


class DiscoveryTests(Base):
    def test_hidden_and_generated_paths_are_skipped_with_reasons(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        write(os.path.join(self.project, ".hidden", "b.py"), "def hiddenfn():\n    pass\n")
        write(os.path.join(self.project, ".dot.py"), "def dotfn():\n    pass\n")
        write(os.path.join(self.project, "node_modules", "m", "index.js"), "function modfn() {}\n")
        write(os.path.join(self.project, "dist", "bundle.js"), "function bundlefn() {}\n")
        write(os.path.join(self.project, "web", "app.min.js"), "function minfn() {}\n")
        write(os.path.join(self.project, "package-lock.json"), "{}\n")
        write(os.path.join(self.project, "poetry.lock"), "x\n")
        report = self.index_ok()
        skipped = {s["path"]: s["reason"] for s in report["skipped"]}
        self.assertEqual(skipped.get(".hidden/"), "hidden")
        self.assertEqual(skipped.get(".dot.py"), "hidden")
        self.assertEqual(skipped.get("node_modules/"), "generated")
        self.assertEqual(skipped.get("dist/"), "generated")
        self.assertEqual(skipped.get("web/app.min.js"), "generated")
        self.assertEqual(skipped.get("package-lock.json"), "generated")
        self.assertEqual(skipped.get("poetry.lock"), "generated")
        self.assertEqual([e["path"] for e in report["indexed"]], ["a.py"])
        for term in ("hiddenfn", "dotfn", "modfn", "bundlefn", "minfn"):
            self.assertEqual(self.hits(term), [], term)

    def test_unknown_language_is_reported_skipped(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        write(os.path.join(self.project, "notes.txt"), "hello\n")
        write(os.path.join(self.project, "style.css"), "body {}\n")
        report = self.index_ok()
        skipped = {s["path"]: s["reason"] for s in report["skipped"]}
        self.assertEqual(skipped.get("notes.txt"), "not-a-language")
        self.assertEqual(skipped.get("style.css"), "not-a-language")

    def test_binary_non_utf8_and_too_large_are_skipped(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        write_bytes(os.path.join(self.project, "blob.py"), b"def b():\n    pass\n\x00\x00")
        write_bytes(os.path.join(self.project, "latin.py"), b"def c():\n    # caf\xe9\n")
        write(os.path.join(self.project, "big.py"), "def bigfn():\n    pass\n" + "#" * (600 * 1024))
        report = self.index_ok()
        skipped = {s["path"]: s["reason"] for s in report["skipped"]}
        self.assertEqual(skipped.get("blob.py"), "binary")
        self.assertEqual(skipped.get("latin.py"), "not-utf8")
        self.assertEqual(skipped.get("big.py"), "too-large")
        self.assertEqual([e["path"] for e in report["indexed"]], ["a.py"])

    def test_generated_marker_file_is_skipped(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        write(os.path.join(self.project, "gen.py"), "# @generated by tool\ndef genfn():\n    pass\n")
        write(os.path.join(self.project, "gen2.js"), "// DO NOT EDIT\nexport function gen2() {}\n")
        report = self.index_ok()
        skipped = {s["path"]: s["reason"] for s in report["skipped"]}
        self.assertEqual(skipped.get("gen.py"), "generated")
        self.assertEqual(skipped.get("gen2.js"), "generated")
        self.assertEqual(self.hits("genfn"), [])
        self.assertEqual(self.hits("gen2"), [])

    def test_symlinked_file_and_dir_inside_project_are_skipped_not_followed(self):
        outside = os.path.join(self.tmp, "outside")
        write(os.path.join(outside, "leak.py"), "def outsidefn():\n    pass\n")
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        os.symlink(os.path.join(outside, "leak.py"), os.path.join(self.project, "linked.py"))
        os.symlink(outside, os.path.join(self.project, "linkeddir"))
        report = self.index_ok()
        skipped = {s["path"]: s["reason"] for s in report["skipped"]}
        self.assertEqual(skipped.get("linked.py"), "symlink")
        self.assertEqual(skipped.get("linkeddir/"), "symlink")
        self.assertEqual([e["path"] for e in report["indexed"]], ["a.py"])
        self.assertEqual(self.hits("outsidefn"), [])

    @unittest.skipUnless(HAS_GIT, "git is not installed")
    def test_untracked_files_are_excluded_by_default_and_opted_in(self):
        write(os.path.join(self.project, "tracked.py"), "def trackedfn():\n    pass\n")
        self.make_git()
        write(os.path.join(self.project, "untracked.py"), "def untrackedfn():\n    pass\n")
        report = self.index_ok()
        self.assertEqual(report["source"], "git-tracked")
        self.assertEqual([e["path"] for e in report["indexed"]], ["tracked.py"])
        self.assertEqual(self.hits("untrackedfn"), [])

        report = self.index_ok(extra=["--include-untracked"])
        self.assertEqual(report["source"], "walk")
        self.assertEqual([e["path"] for e in report["indexed"]], ["tracked.py", "untracked.py"])
        self.assertEqual([h["path"] for h in self.hits("untrackedfn")], ["untracked.py"])

    @unittest.skipUnless(HAS_GIT, "git is not installed")
    def test_gitignored_file_is_excluded_by_default(self):
        write(os.path.join(self.project, "tracked.py"), "def trackedfn():\n    pass\n")
        write(os.path.join(self.project, ".gitignore"), "ignored.py\n")
        self.make_git()
        write(os.path.join(self.project, "ignored.py"), "def ignoredfn():\n    pass\n")
        report = self.index_ok()
        self.assertEqual([e["path"] for e in report["indexed"]], ["tracked.py"])
        self.assertEqual(self.hits("ignoredfn"), [])

    @unittest.skipUnless(HAS_GIT, "git is not installed")
    def test_tracked_file_inside_generated_dir_is_still_skipped(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        write(os.path.join(self.project, "dist", "gen.py"), "def distfn():\n    pass\n")
        self.make_git()
        report = self.index_ok()
        skipped = {s["path"]: s["reason"] for s in report["skipped"]}
        self.assertEqual(skipped.get("dist/gen.py"), "generated")
        self.assertEqual(self.hits("distfn"), [])

    def test_non_git_project_is_walked(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        report = self.index_ok()
        self.assertEqual(report["source"], "walk")
        self.assertEqual(report["counts"]["indexed"], 1)

    def test_empty_project_indexes_zero_files(self):
        report = self.index_ok()
        self.assertEqual(report["counts"]["indexed"], 0)
        self.assertEqual(report["digest"], "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")


# ==================================================================================================
# Requirement 14: incremental updates, determinism, stale removal, measured delta
# ==================================================================================================


class IncrementalTests(Base):
    def test_second_run_parses_nothing_and_keeps_the_same_digest(self):
        for i in range(4):
            write(os.path.join(self.project, "m%d.py" % i), "def fn%d():\n    pass\n" % i)
        write(os.path.join(self.project, "doc.md"), "# Doc\n\n## Part\n")
        first = self.index_ok()
        self.assertEqual(first["counts"]["indexed"], 5)
        self.assertEqual(first["counts"]["parsed"], 5)
        self.assertEqual(first["counts"]["added"], 5)
        second = self.index_ok()
        self.assertEqual(second["counts"]["parsed"], 0)
        self.assertEqual(second["counts"]["unchanged"], 5)
        self.assertEqual(second["counts"]["added"], 0)
        self.assertEqual(second["counts"]["updated"], 0)
        self.assertEqual(second["digest"], first["digest"])

    def test_only_the_changed_file_is_reparsed(self):
        for i in range(5):
            write(os.path.join(self.project, "m%d.py" % i), "def fn%d():\n    pass\n" % i)
        first = self.index_ok()
        write(os.path.join(self.project, "m2.py"), "def fn2():\n    pass\n\ndef added_later():\n    pass\n")
        second = self.index_ok()
        self.assertEqual(second["counts"]["parsed"], 1)
        self.assertEqual(second["counts"]["updated"], 1)
        self.assertEqual(second["counts"]["unchanged"], 4)
        self.assertEqual([e["path"] for e in second["indexed"] if e["status"] == "updated"], ["m2.py"])
        self.assertNotEqual(second["digest"], first["digest"])
        self.assertEqual([h["path"] for h in self.hits("added_later")], ["m2.py"])

    def test_touch_only_is_not_a_change(self):
        path = os.path.join(self.project, "a.py")
        write(path, "def alpha():\n    pass\n")
        first = self.index_ok()
        os.utime(path, (1000000000, 1000000000))
        second = self.index_ok()
        self.assertEqual(second["counts"]["parsed"], 0)
        self.assertEqual(second["digest"], first["digest"])

    def test_deleted_file_loses_its_symbols(self):
        write(os.path.join(self.project, "keep.py"), "def keepfn():\n    pass\n")
        write(os.path.join(self.project, "gone.py"), "def gonefn():\n    pass\n")
        first = self.index_ok()
        os.remove(os.path.join(self.project, "gone.py"))
        second = self.index_ok()
        self.assertEqual(second["removed"], ["gone.py"])
        self.assertEqual(second["counts"]["removed"], 1)
        self.assertNotEqual(second["digest"], first["digest"])
        self.assertEqual(self.hits("gonefn"), [])
        self.assertEqual([h["path"] for h in self.hits("keepfn")], ["keep.py"])

    def test_file_moved_into_a_generated_dir_is_removed_from_the_index(self):
        write(os.path.join(self.project, "a.py"), "def movedfn():\n    pass\n")
        self.index_ok()
        os.makedirs(os.path.join(self.project, "node_modules", "x"))
        shutil.move(
            os.path.join(self.project, "a.py"),
            os.path.join(self.project, "node_modules", "x", "a.py"),
        )
        report = self.index_ok()
        self.assertEqual(report["removed"], ["a.py"])
        self.assertEqual(self.hits("movedfn"), [])
        self.assertEqual(report["counts"]["indexed"], 0)

    def test_rename_is_remove_plus_add(self):
        write(os.path.join(self.project, "old.py"), "def renamable():\n    pass\n")
        self.index_ok()
        os.rename(
            os.path.join(self.project, "old.py"), os.path.join(self.project, "new.py")
        )
        report = self.index_ok()
        self.assertEqual(report["removed"], ["old.py"])
        statuses = {e["path"]: e["status"] for e in report["indexed"]}
        self.assertEqual(statuses, {"new.py": "added"})
        self.assertEqual([h["path"] for h in self.hits("renamable")], ["new.py"])

    def test_two_independent_caches_give_the_same_digest(self):
        write(os.path.join(self.project, "a.py"), "class A:\n    def m(self):\n        pass\n")
        write(os.path.join(self.project, "b.md"), "# H\n\n## S\n")
        one = self.index_ok(cache=os.path.join(self.tmp, "c1"))
        two = self.index_ok(cache=os.path.join(self.tmp, "c2"))
        self.assertEqual(one["digest"], two["digest"])
        self.assertEqual(one["counts"], two["counts"])

    def test_results_order_is_deterministic_with_ties(self):
        for name in ("shared-name_z", "shared-name_a", "shared-name_m"):
            write(
                os.path.join(self.project, name + ".py"),
                "def shared_name():\n    pass\n",
            )
        self.index_ok(cache=os.path.join(self.tmp, "c1"))
        self.index_ok(cache=os.path.join(self.tmp, "c2"))
        first = self.hits("shared name", cache=os.path.join(self.tmp, "c1"))
        second = self.hits("shared name", cache=os.path.join(self.tmp, "c2"))
        self.assertEqual(first, second)
        files = [h["path"] for h in first if h["kind"] == "file"]
        self.assertEqual(files, ["shared-name_a.py", "shared-name_m.py", "shared-name_z.py"])
        fns = [h["path"] for h in first if h["kind"] == "function"]
        self.assertEqual(fns, ["shared-name_a.py", "shared-name_m.py", "shared-name_z.py"])
        keys = [(h["path"], h["line"], h["kind"], h["name"]) for h in first]
        self.assertEqual(len(keys), len(set(keys)))
        again = self.hits("shared name", cache=os.path.join(self.tmp, "c1"))
        self.assertEqual(first, again)

    def test_report_lists_every_indexed_file_sorted_by_path(self):
        for name in ("c.py", "a.py", "b.py"):
            write(os.path.join(self.project, name), "def f():\n    pass\n")
        report = self.index_ok()
        self.assertEqual([e["path"] for e in report["indexed"]], ["a.py", "b.py", "c.py"])
        self.assertEqual(
            [s["path"] for s in report["skipped"]], sorted(s["path"] for s in report["skipped"])
        )

    def test_parser_version_bump_rebuilds(self):
        write(os.path.join(self.project, "a.py"), "def alpha():\n    pass\n")
        first = self.index_ok()
        conn = sqlite3.connect(self.db_path())
        try:
            with conn:
                conn.execute("UPDATE meta SET value = 'old' WHERE key = 'parser'")
        finally:
            conn.close()
        second = self.index_ok()
        self.assertEqual(second["counts"]["parsed"], 1)
        self.assertEqual(second["counts"]["added"], 1)
        self.assertEqual(second["counts"]["rebuilt"], "yes")
        self.assertEqual(second["digest"], first["digest"])

    def test_delta_reads_one_file_where_the_full_run_read_all(self):
        paths = []
        for i in range(6):
            path = os.path.join(self.project, "m%d.py" % i)
            write(path, "def fn%d():\n    pass\n" % i)
            paths.append(path)
        first = self.index_ok()
        self.assertEqual(first["counts"]["read"], 6)
        self.assertEqual(first["counts"]["parsed"], 6)
        second = self.index_ok()
        self.assertEqual(second["counts"]["read"], 0)
        self.assertEqual(second["counts"]["parsed"], 0)
        write(paths[3], "def fn3():\n    pass\n\ndef later():\n    pass\n")
        third = self.index_ok()
        self.assertEqual(third["counts"]["read"], 1)
        self.assertEqual(third["counts"]["parsed"], 1)
        self.assertEqual(third["counts"]["unchanged"], 5)
        self.assertEqual(third["counts"]["rebuilt"], "no")

    def test_rehash_flag_reads_every_file_again(self):
        for i in range(4):
            write(os.path.join(self.project, "m%d.py" % i), "def fn%d():\n    pass\n" % i)
        first = self.index_ok()
        again = self.index_ok(extra=["--rehash"])
        self.assertEqual(again["counts"]["read"], 4)
        self.assertEqual(again["counts"]["parsed"], 0)
        self.assertEqual(again["counts"]["unchanged"], 4)
        self.assertEqual(again["digest"], first["digest"])

    def test_same_size_same_mtime_rewrite_needs_the_rehash_fallback(self):
        path = os.path.join(self.project, "a.py")
        write(path, "def alpha():\n    pass\n")
        self.index_ok()
        before = os.stat(path)
        write(path, "def alphb():\n    pass\n")
        os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
        # The stat record says unchanged: the documented limit of the (size, mtime) fast path.
        self.assertEqual(self.hits("alphb"), [])
        self.assertEqual([h["name"] for h in self.hits("alpha")], ["alpha"])
        # The full-reindex net the requirement asks for is --rehash.
        report = self.index_ok(extra=["--rehash"])
        self.assertEqual(report["counts"]["updated"], 1)
        self.assertEqual([h["name"] for h in self.hits("alphb")], ["alphb"])

    def test_entry_count_matches_entries_in_db(self):
        write(os.path.join(self.project, "a.py"), "class A:\n    def m(self):\n        pass\n")
        write(os.path.join(self.project, "d.md"), "# H\n\n## S\n")
        report = self.index_ok()
        conn = sqlite3.connect(self.db_path())
        try:
            n = conn.execute("SELECT COUNT(*) FROM entries").fetchone()[0]
            docs = conn.execute("SELECT COUNT(*) FROM docs").fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(n, report["counts"]["entries"])
        self.assertEqual(docs, report["counts"]["indexed"])
        # 2 files + (A, m) + (H, S)
        self.assertEqual(n, 6)


if __name__ == "__main__":
    unittest.main(verbosity=2)
