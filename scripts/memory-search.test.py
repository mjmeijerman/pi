#!/usr/bin/env python3
"""Tests for bin/memory-search — requirements 11, 12, 14, 15 of specs/areas/context-budget.md.

Run with: python3 scripts/memory-search.test.py
Radar blip 29 (harness quality evaluation): every rule the CLI claims is measured here on
synthetic temp fixtures only — nothing reads ~/.pi, live sessions, memory trees or settings.
The credential-looking strings are assembled at runtime so no secret pattern sits in this file.
"""

import json
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "bin", "memory-search")

FAKE_KEY = "sk-" + "a" * 24
FAKE_KEY_HEADER = "-----BEGIN RSA " + "PRIVATE KEY-----"
FAKE_TOKEN = "t" * 28


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)
    return path


def topic(memory_root, session, stem, title, summary, body):
    return write(
        os.path.join(memory_root, session, stem + ".md"),
        "---\nid: %s\ntitle: %s\nsummary: %s\nupdated: 2026-12-01\n---\n\n%s\n"
        % (stem, title, summary, body.strip("\n")),
    )


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="memory-search-test-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.memory = os.path.join(self.tmp, "project", ".memory")
        self.archive = os.path.join(self.tmp, "project", "archive", "om")
        self.cache = os.path.join(self.tmp, "cache")
        self.home = os.path.join(self.tmp, "home")
        os.makedirs(self.memory, exist_ok=True)
        os.makedirs(self.archive, exist_ok=True)
        os.makedirs(self.home, exist_ok=True)

    def env(self, **extra):
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": self.home,
            "LANG": "C.UTF-8",
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        env.update(extra)
        return env

    def run_cli(self, *args, **kwargs):
        env = self.env(**kwargs.pop("env_extra", {}))
        proc = subprocess.run(
            [sys.executable, BIN] + list(args),
            cwd=self.tmp,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        return proc

    def index(self, *extra, **kwargs):
        args = ["index", "--scope", kwargs.pop("scope", "harness"), "--cache-root", self.cache]
        args += list(extra)
        if kwargs.pop("memory", True):
            args += ["--memory", self.memory]
        if kwargs.pop("archive", True):
            args += ["--archive", self.archive]
        proc = self.run_cli(*args, **kwargs)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return proc

    def query(self, text, *extra, **kwargs):
        scope = kwargs.pop("scope", "harness")
        args = [
            "query",
            "--scope",
            scope,
            "--cache-root",
            self.cache,
            "--query",
            text,
        ] + list(extra)
        return self.run_cli(*args, **kwargs)

    def index_json(self, *extra, **kwargs):
        proc = self.index("--json", *extra, **kwargs)
        return json.loads(proc.stdout)

    def query_json(self, text, *extra, **kwargs):
        proc = self.query(text, "--json", *extra, **kwargs)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)


class UsageAndOptIn(Base):
    def test_no_args_is_a_named_usage_error(self):
        proc = self.run_cli()
        self.assertEqual(proc.returncode, 2)
        self.assertIn("a command is required", proc.stderr)
        self.assertIn("usage: memory-search", proc.stderr)

    def test_help_states_opt_in_and_no_defaults(self):
        proc = self.run_cli("--help")
        self.assertEqual(proc.returncode, 0)
        out = proc.stdout
        self.assertIn("No automatic indexing", out)
        self.assertIn("nothing is indexed or searched unless a root is named explicitly", out)

    def test_index_without_roots_is_refused(self):
        proc = self.run_cli(
            "index", "--scope", "harness", "--cache-root", self.cache
        )
        self.assertEqual(proc.returncode, 2)
        self.assertIn("nothing is indexed by default", proc.stderr)
        self.assertFalse(os.path.exists(self.cache))

    def test_bad_scope_and_limit_are_refused(self):
        for scope in ("../escape", "a/b", "Upper", "", "-x"):
            proc = self.run_cli(
                "index", "--scope=" + scope, "--cache-root", self.cache, "--memory", self.memory
            )
            self.assertEqual(proc.returncode, 2, scope)
            self.assertIn("scope must match", proc.stderr)
        topic(self.memory, "s1", "alpha", "Alpha", "s", "alpha beta gamma")
        self.index()
        for limit in ("0", "51", "-1"):
            proc = self.query("alpha", "--limit", limit)
            self.assertEqual(proc.returncode, 2, limit)
            self.assertIn("--limit must be between", proc.stderr)

    def test_query_without_index_names_the_fix_and_writes_nothing(self):
        proc = self.query("alpha")
        self.assertEqual(proc.returncode, 4)
        self.assertIn("no index for scope 'harness'", proc.stderr)
        self.assertIn("memory-search index --scope harness", proc.stderr)
        self.assertFalse(os.path.exists(self.cache))

    def test_query_without_terms_is_refused(self):
        topic(self.memory, "s1", "alpha", "Alpha", "s", "alpha beta")
        self.index()
        for text in ("", "   ", "!!! ???"):
            proc = self.query(text)
            self.assertEqual(proc.returncode, 2, repr(text))
            self.assertIn("needs at least one searchable term", proc.stderr)

    def test_symlinked_root_is_refused(self):
        real_memory = os.path.join(self.tmp, "real-memory")
        os.makedirs(real_memory)
        link = os.path.join(self.tmp, "linked-memory")
        os.symlink(real_memory, link)
        proc = self.run_cli(
            "index", "--scope", "harness", "--cache-root", self.cache, "--memory", link
        )
        self.assertEqual(proc.returncode, 2)
        self.assertIn("symlink", proc.stderr)


class IndexAndQuery(Base):
    def setUp(self):
        super().setUp()
        self.topic_body = (
            "# Retry budget\n"
            "\n"
            "The observer retries a failed chunk at most three times.\n"
            "Backoff doubles from five seconds.\n"
        )
        topic(
            self.memory,
            "s1",
            "retry-budget",
            "Retry budget",
            "Caps and backoff for retried chunk workers.",
            self.topic_body,
        )
        topic(
            self.memory,
            "s1",
            "user-profile",
            "User profile",
            "Who Mark is.",
            "# User profile\n\nPrefers Dutch answers and short commits.\n",
        )
        write(
            os.path.join(self.archive, "decisions", "memory-provider.md"),
            "# Memory provider\n\nOne explicit provider is pinned for all observer runs.\n",
        )

    def test_index_reports_coverage_and_query_cites_path_and_lines(self):
        report = self.index_json()
        self.assertEqual(report["counts"]["indexed"], 3)
        self.assertEqual(report["counts"]["skipped"], 0)
        citations = sorted(e["citation"] for e in report["indexed"])
        self.assertEqual(
            citations,
            [
                "archive:decisions/memory-provider.md",
                "memory:s1/retry-budget.md",
                "memory:s1/user-profile.md",
            ],
        )
        hits = self.query_json("backoff doubles")["hits"]
        self.assertEqual(len(hits), 1)
        hit = hits[0]
        self.assertEqual(hit["citation"], "memory:s1/retry-budget.md:10-11")
        self.assertEqual(hit["path"], "s1/retry-budget.md")
        self.assertEqual(hit["source"], "memory")
        self.assertEqual(hit["session"], "s1")
        self.assertEqual(hit["title"], "Retry budget")
        # the cited lines really are the lines in the file
        with open(os.path.join(self.memory, "s1", "retry-budget.md"), encoding="utf-8") as fh:
            lines = fh.read().split("\n")
        self.assertIn("retries a failed chunk", lines[hit["line_start"] - 1])
        self.assertIn("Backoff doubles", lines[hit["line_end"] - 1])

    def test_archive_original_is_found_with_its_own_citation(self):
        self.index()
        hits = self.query_json("observer runs")["hits"]
        self.assertEqual(hits[0]["citation"], "archive:decisions/memory-provider.md:3")
        self.assertEqual(hits[0]["title"], "Memory provider")
        self.assertEqual(hits[0]["session"], "archive")

    def test_no_raw_bodies_by_default_and_bounded_snippet_on_request(self):
        self.index()
        proc = self.query("backoff doubles")
        self.assertEqual(proc.returncode, 0)
        self.assertIn("memory:s1/retry-budget.md:10-11", proc.stdout)
        self.assertNotIn("Backoff doubles from five seconds", proc.stdout)
        self.assertNotIn("retries a failed chunk", proc.stdout)
        json_out = self.query_json("backoff doubles")
        self.assertNotIn("snippet", json_out["hits"][0])

        proc = self.query("backoff doubles", "--snippet")
        self.assertIn("> Backoff doubles from five seconds.", proc.stdout)
        snippet = self.query_json("backoff doubles", "--snippet")["hits"][0]["snippet"]
        self.assertEqual(snippet, "Backoff doubles from five seconds.")
        self.assertLessEqual(len(snippet), 120)

    def test_text_output_names_scope_query_hits_and_engine(self):
        self.index()
        proc = self.query("backoff doubles")
        first = proc.stdout.split("\n")[0]
        self.assertEqual(
            first, 'scope=harness query="backoff doubles" hits=1 engine=fts5 limit=10'
        )

    def test_title_and_summary_are_searchable_with_real_line_citations(self):
        self.index()
        hits = self.query_json("Caps and backoff")["hits"]
        self.assertTrue(hits)
        self.assertEqual(hits[0]["citation"], "memory:s1/retry-budget.md:4")
        hits = self.query_json("retry-budget")["hits"]
        # id line is front matter, not body: a query on the name cites the title/id line
        self.assertTrue(any(h["line_start"] in (2, 3) for h in hits))

    def test_no_hits_is_a_clean_zero(self):
        self.index()
        proc = self.query("nonexistentterm")
        self.assertEqual(proc.returncode, 0)
        self.assertIn("hits=0", proc.stdout)
        json_out = self.query_json("nonexistentterm")
        self.assertEqual(json_out["hits"], [])

    def test_fts_operators_in_the_query_cannot_change_the_query(self):
        self.index()
        for text in ('"retry" OR', "retry*", "retry NEAR/2 backoff", "retry AND (", "^retry"):
            proc = self.query(text)
            self.assertEqual(proc.returncode, 0, (text, proc.stderr))
            self.assertNotIn("Traceback", proc.stderr)
        # quoted AND: a term the document does not have yields no hits, not a syntax error
        proc = self.query("backoff nonexistentterm")
        self.assertEqual(proc.returncode, 0)
        self.assertIn("hits=0", proc.stdout)

    def test_deleted_and_replaced_content_never_lingers(self):
        self.index()
        with open(os.path.join(self.memory, "s1", "retry-budget.md"), "w", encoding="utf-8") as fh:
            fh.write(
                "---\nid: retry-budget\ntitle: Retry budget\nsummary: s\n---\n\n"
                "The cap is now a single attempt.\n"
            )
        self.index()
        self.assertEqual(self.query_json("backoff doubles")["hits"], [])
        self.assertEqual(len(self.query_json("single attempt")["hits"]), 1)


class Determinism(Base):
    def setUp(self):
        super().setUp()
        for i in range(3):
            topic(
                self.memory,
                "s1",
                "shared-%d" % i,
                "Shared %d" % i,
                "same text in every file",
                "# Shared\n\nthe same alpha beta phrase here\n",
            )
        topic(self.memory, "s1", "other", "Other", "s", "# Other\n\nalpha beta again\n")

    def dump(self, cache_root, scope="harness"):
        db = os.path.join(cache_root, scope, "index.sqlite")
        conn = sqlite3.connect(db)
        try:
            docs = conn.execute(
                "SELECT source, session, relpath, citation, title, summary, sha256, size, lines "
                "FROM docs ORDER BY citation"
            ).fetchall()
            blocks = conn.execute(
                "SELECT doc_id, line_start, line_end, text FROM blocks ORDER BY doc_id, line_start"
            ).fetchall()
            meta = conn.execute(
                "SELECT key, value FROM meta WHERE key IN ('scope','schema') ORDER BY key"
            ).fetchall()
        finally:
            conn.close()
        return meta, docs, blocks

    def test_identical_inputs_build_identical_indexes(self):
        cache_a = os.path.join(self.tmp, "cache-a")
        cache_b = os.path.join(self.tmp, "cache-b")
        for cache in (cache_a, cache_b):
            proc = self.run_cli(
                "index",
                "--scope",
                "harness",
                "--cache-root",
                cache,
                "--memory",
                self.memory,
                "--archive",
                self.archive,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.dump(cache_a), self.dump(cache_b))

    def test_top_n_is_deterministic_and_bounded(self):
        self.index()
        first = self.query_json("alpha beta", "--limit", "2")
        second = self.query_json("alpha beta", "--limit", "2")
        self.assertEqual(first, second)
        self.assertEqual(len(first["hits"]), 2)
        self.assertEqual(first["limit"], 2)
        # ties (identical text and score) break on citation, so the order is the same every run
        citations = [h["citation"] for h in first["hits"]]
        self.assertEqual(citations, sorted(citations))
        # the same query without a limit is capped at the default, never unbounded
        default = self.query_json("alpha beta")
        self.assertEqual(default["limit"], 10)
        self.assertEqual(len(default["hits"]), 4)
        for i, hit in enumerate(first["hits"], start=1):
            self.assertEqual(hit["rank"], i)

    def test_stdout_is_byte_identical_across_runs(self):
        self.index()
        a = self.query("alpha beta", "--limit", "3").stdout
        b = self.query("alpha beta", "--limit", "3").stdout
        self.assertEqual(a, b)


class Incremental(Base):
    def setUp(self):
        super().setUp()
        self.a = topic(self.memory, "s1", "alpha", "Alpha", "s", "# Alpha\n\nalpha token one\n")
        self.b = topic(self.memory, "s1", "beta", "Beta", "s", "# Beta\n\nbeta token two\n")

    def counts(self):
        return self.index_json(archive=False)["counts"]

    def dump_docs(self):
        conn = sqlite3.connect(os.path.join(self.cache, "harness", "index.sqlite"))
        try:
            return conn.execute(
                "SELECT id, citation, sha256 FROM docs ORDER BY citation"
            ).fetchall()
        finally:
            conn.close()

    def test_second_run_reindexes_nothing(self):
        first = self.counts()
        self.assertEqual(
            (first["added"], first["updated"], first["unchanged"], first["removed"]), (2, 0, 0, 0)
        )
        before = self.dump_docs()
        second = self.counts()
        self.assertEqual(
            (second["added"], second["updated"], second["unchanged"], second["removed"]),
            (0, 0, 2, 0),
        )
        self.assertEqual(before, self.dump_docs())

    def test_only_the_changed_file_is_reindexed(self):
        self.index(archive=False)
        untouched_before = dict((row[1], (row[0], row[2])) for row in self.dump_docs())[
            "memory:s1/beta.md"
        ]
        with open(self.a, "w", encoding="utf-8") as fh:
            fh.write(
                "---\nid: alpha\ntitle: Alpha\nsummary: s\n---\n\n# Alpha\n\nalpha changed three\n"
            )
        report = self.index_json(archive=False)
        c = report["counts"]
        self.assertEqual(
            (c["added"], c["updated"], c["unchanged"], c["removed"]), (0, 1, 1, 0)
        )
        statuses = dict((e["citation"], e["status"]) for e in report["indexed"])
        self.assertEqual(statuses["memory:s1/alpha.md"], "updated")
        self.assertEqual(statuses["memory:s1/beta.md"], "unchanged")
        untouched_after = dict((row[1], (row[0], row[2])) for row in self.dump_docs())[
            "memory:s1/beta.md"
        ]
        self.assertEqual(untouched_before, untouched_after)
        self.assertEqual(self.query_json("alpha token")["hits"], [])
        self.assertEqual(len(self.query_json("alpha changed")["hits"]), 1)

    def test_touching_a_file_without_changing_it_reindexes_nothing(self):
        self.index(archive=False)
        os.utime(self.a, (1000000, 1000000))
        c = self.index_json(archive=False)["counts"]
        self.assertEqual(
            (c["added"], c["updated"], c["unchanged"], c["removed"]), (0, 0, 2, 0)
        )

    def test_removed_file_leaves_the_index(self):
        self.index(archive=False)
        os.remove(self.b)
        report = self.index_json(archive=False)
        self.assertEqual(report["counts"]["removed"], 1)
        self.assertEqual(report["removed"], ["memory:s1/beta.md"])
        self.assertEqual(self.query_json("beta token")["hits"], [])
        self.assertEqual(len(self.query_json("alpha token")["hits"]), 1)

    def test_new_file_is_added(self):
        self.index(archive=False)
        topic(self.memory, "s1", "gamma", "Gamma", "s", "# Gamma\n\ngamma token new\n")
        c = self.index_json(archive=False)["counts"]
        self.assertEqual(
            (c["added"], c["updated"], c["unchanged"], c["removed"]), (1, 0, 2, 0)
        )
        self.assertEqual(len(self.query_json("gamma token")["hits"]), 1)


class ScopeIsolation(Base):
    def setUp(self):
        super().setUp()
        self.other_memory = os.path.join(self.tmp, "other", ".memory")
        topic(self.memory, "s1", "alpha", "Alpha", "s", "# Alpha\n\nshared-query alpha-only\n")
        topic(self.other_memory, "s9", "beta", "Beta", "s", "# Beta\n\nshared-query beta-only\n")
        topic(self.memory, "s2", "gamma", "Gamma", "s", "# Gamma\n\nshared-query gamma-only\n")

    def test_two_scopes_do_not_leak_into_each_other(self):
        self.index(scope="a", archive=False)
        self.run_cli(
            "index",
            "--scope",
            "b",
            "--cache-root",
            self.cache,
            "--memory",
            self.other_memory,
        )
        proc = self.query("shared-query", scope="a")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("alpha-only", self.query("shared-query", "--snippet", scope="a").stdout)
        citations = [h["citation"] for h in self.query_json("shared-query", scope="a")["hits"]]
        self.assertNotIn("memory:s9/beta.md", citations)
        self.assertTrue(
            all(c.startswith("memory:s1/") or c.startswith("memory:s2/") for c in citations)
        )
        b_citations = [h["citation"] for h in self.query_json("shared-query", scope="b")["hits"]]
        self.assertEqual(b_citations, ["memory:s9/beta.md:10"])
        # separate cache file per scope, both private
        for scope in ("a", "b"):
            db = os.path.join(self.cache, scope, "index.sqlite")
            self.assertTrue(os.path.isfile(db))
            self.assertEqual(stat.S_IMODE(os.stat(db).st_mode), 0o600)

    def test_foreign_cache_is_refused_not_read(self):
        self.index(scope="a", archive=False)
        self.run_cli(
            "index", "--scope", "b", "--cache-root", self.cache, "--memory", self.other_memory
        )
        shutil.copyfile(
            os.path.join(self.cache, "b", "index.sqlite"),
            os.path.join(self.cache, "a", "index.sqlite"),
        )
        proc = self.query("shared-query", scope="a")
        self.assertEqual(proc.returncode, 2)
        self.assertIn("belongs to scope 'b'", proc.stderr)

    def test_session_filter_excludes_other_sessions(self):
        self.index(archive=False)
        all_hits = self.query_json("shared-query")["hits"]
        self.assertEqual(sorted(h["session"] for h in all_hits), ["s1", "s2"])
        s2_hits = self.query_json("shared-query", "--session", "s2")["hits"]
        self.assertEqual([h["citation"] for h in s2_hits], ["memory:s2/gamma.md:10"])
        self.assertEqual(self.query_json("shared-query", "--session", "nope")["hits"], [])


class Refusals(Base):
    def test_hidden_runs_and_dotfiles_are_skipped_and_named(self):
        topic(self.memory, "s1", "alpha", "Alpha", "s", "# Alpha\n\nalpha visible\n")
        write(
            os.path.join(self.memory, "s1", ".runs", "receipt.md"),
            "# Receipt\n\nhiddenrun-marker should never be indexed\n",
        )
        write(
            os.path.join(self.archive, ".hidden", "note.md"),
            "# Note\n\nhiddenarchive-marker should never be indexed\n",
        )
        report = self.index_json()
        reasons = dict((s["path"], s["reason"]) for s in report["skipped"])
        self.assertEqual(reasons.get("memory:s1/.runs"), "hidden")
        self.assertEqual(reasons.get("archive:.hidden"), "hidden")
        self.assertEqual(self.query_json("hiddenrun-marker")["hits"], [])
        self.assertEqual(self.query_json("hiddenarchive-marker")["hits"], [])

    def test_symlinks_are_skipped_and_never_followed(self):
        topic(self.memory, "s1", "alpha", "Alpha", "s", "# Alpha\n\nalpha visible\n")
        outside = write(
            os.path.join(self.tmp, "outside", "secret-plan.md"),
            "# Outside\n\noutsidelink-marker never indexed\n",
        )
        os.symlink(outside, os.path.join(self.memory, "s1", "linked.md"))
        os.symlink(os.path.join(self.tmp, "outside"), os.path.join(self.memory, "s3"))
        os.symlink(outside, os.path.join(self.archive, "linked-archive.md"))
        report = self.index_json()
        reasons = dict((s["path"], s["reason"]) for s in report["skipped"])
        self.assertEqual(reasons.get("memory:s1/linked.md"), "symlink")
        self.assertEqual(reasons.get("memory:s3"), "symlink")
        self.assertEqual(reasons.get("archive:linked-archive.md"), "symlink")
        self.assertEqual(self.query_json("outsidelink-marker")["hits"], [])
        self.assertEqual(report["counts"]["indexed"], 1)

    def test_secrets_are_skipped_whole_and_never_reach_index_or_output(self):
        topic(self.memory, "s1", "alpha", "Alpha", "s", "# Alpha\n\nalpha visible\n")
        marker = "CANARY-secret-9f3a2b7c"
        write(
            os.path.join(self.memory, "s1", "credentials.md"),
            "---\nid: credentials\ntitle: Credentials\nsummary: s\n---\n\n%s\n" % marker,
        )
        write(
            os.path.join(self.archive, "leaked.md"),
            "# Leaked\n\n%s\nkey = %s\n" % (FAKE_KEY_HEADER, FAKE_KEY),
        )
        write(
            os.path.join(self.archive, "token-note.md"),
            "# Token note\n\n%s\ntoken: %s\n" % (marker, FAKE_TOKEN),
        )
        report = self.index_json()
        reasons = dict((s["path"], s["reason"]) for s in report["skipped"])
        self.assertEqual(reasons.get("memory:s1/credentials.md"), "secret")
        self.assertEqual(reasons.get("archive:leaked.md"), "secret")
        self.assertEqual(reasons.get("archive:token-note.md"), "secret")
        self.assertEqual(report["counts"]["indexed"], 1)
        self.assertNotIn(marker, json.dumps(report))
        with open(os.path.join(self.cache, "harness", "index.sqlite"), "rb") as fh:
            raw = fh.read()
        self.assertNotIn(marker.encode(), raw)
        self.assertNotIn(FAKE_KEY.encode(), raw)
        self.assertNotIn(FAKE_KEY_HEADER.encode(), raw)
        for text in ("CANARY-secret", FAKE_KEY, "PRIVATE KEY"):
            proc = self.query(text, "--snippet")
            self.assertEqual(proc.returncode, 0)
            self.assertIn("hits=0", proc.stdout)

    def test_oversized_binary_and_non_utf8_are_skipped(self):
        topic(self.memory, "s1", "alpha", "Alpha", "s", "# Alpha\n\nalpha visible\n")
        big = os.path.join(self.archive, "big.md")
        with open(big, "w", encoding="utf-8") as fh:
            fh.write("# Big\n\nbigmarker " + ("x" * (512 * 1024 + 10)) + "\n")
        with open(os.path.join(self.archive, "bin.md"), "wb") as fh:
            fh.write(b"# Bin\n\nbinmarker \x00\x01\x02\n")
        with open(os.path.join(self.archive, "latin.md"), "wb") as fh:
            fh.write(b"# Latin\n\nlatinmarker \xe9\xe8\n")
        reasons = dict((s["path"], s["reason"]) for s in self.index_json()["skipped"])
        self.assertEqual(reasons.get("archive:big.md"), "too-large")
        self.assertEqual(reasons.get("archive:bin.md"), "binary")
        self.assertEqual(reasons.get("archive:latin.md"), "not-utf8")

    def test_only_topic_shaped_memory_files_are_indexed(self):
        topic(self.memory, "s1", "alpha", "Alpha", "s", "# Alpha\n\nalpha visible\n")
        write(
            os.path.join(self.memory, "s1", "INDEX.md"),
            "# Memory index\n\nindexmarker not a topic\n",
        )
        write(
            os.path.join(self.memory, "s1", "JOURNEY.md"),
            "# Journey\n\njourneymarker not a topic\n",
        )
        write(
            os.path.join(self.memory, "s1", "wrong-id.md"),
            "---\nid: other\ntitle: Wrong\nsummary: s\n---\n\nwrongidmarker\n",
        )
        write(
            os.path.join(self.memory, "s1", "No-Frontmatter.md"),
            "# Bad name\n\nbadnamemarker\n",
        )
        write(os.path.join(self.memory, "s1", "notes.txt"), "notmarkdown\n")
        write(os.path.join(self.memory, "README.md"), "# Not a session dir\n\nrootfile\n")
        report = self.index_json()
        reasons = dict((s["path"], s["reason"]) for s in report["skipped"])
        self.assertEqual(reasons.get("memory:s1/INDEX.md"), "not-a-topic")
        self.assertEqual(reasons.get("memory:s1/JOURNEY.md"), "not-a-topic")
        self.assertEqual(reasons.get("memory:s1/wrong-id.md"), "not-a-topic")
        self.assertEqual(reasons.get("memory:s1/No-Frontmatter.md"), "not-a-topic")
        self.assertEqual(reasons.get("memory:s1/notes.txt"), "not-markdown")
        self.assertEqual(reasons.get("memory:README.md"), "not-a-session")
        self.assertEqual(report["counts"]["indexed"], 1)
        for text in (
            "indexmarker",
            "journeymarker",
            "wrongidmarker",
            "badnamemarker",
            "notmarkdown",
        ):
            self.assertEqual(self.query_json(text)["hits"], [])

    def test_text_coverage_report_names_indexed_and_skipped_files(self):
        topic(self.memory, "s1", "alpha", "Alpha", "s", "# Alpha\n\nalpha visible\n")
        write(os.path.join(self.memory, "s1", ".runs", "receipt.md"), "# Receipt\n\nhidden\n")
        proc = self.index()
        self.assertIn("coverage: indexed 1", proc.stdout)
        self.assertIn("indexed", proc.stdout)
        self.assertIn("memory:s1/alpha.md", proc.stdout)
        self.assertIn("skipped", proc.stdout)
        self.assertIn("memory:s1/.runs", proc.stdout)

    def test_secret_pattern_in_a_topic_body_skips_the_whole_topic(self):
        topic(self.memory, "s1", "alpha", "Alpha", "s", "# Alpha\n\nalpha visible\n")
        topic(
            self.memory,
            "s1",
            "leaked-topic",
            "Leaked topic",
            "s",
            "# Leaked\n\nkey = %s\nCANARY-topic-77aa\n" % FAKE_KEY,
        )
        report = self.index_json()
        reasons = dict((s["path"], s["reason"]) for s in report["skipped"])
        self.assertEqual(reasons.get("memory:s1/leaked-topic.md"), "secret")
        self.assertEqual(self.query_json("CANARY-topic")["hits"], [])

    def test_archive_only_indexes_markdown(self):
        write(os.path.join(self.archive, "note.txt"), "textmarker\n")
        write(os.path.join(self.archive, "real.md"), "# Real\n\narchivemark real\n")
        report = self.index_json()
        self.assertEqual(report["counts"]["indexed"], 1)
        reasons = dict((s["path"], s["reason"]) for s in report["skipped"])
        self.assertEqual(reasons.get("archive:note.txt"), "not-markdown")


class Fts5Missing(Base):
    def setUp(self):
        super().setUp()
        topic(self.memory, "s1", "alpha", "Alpha", "s", "# Alpha\n\nalpha fallback line\n")

    def test_index_without_fts5_fails_named_and_writes_nothing(self):
        proc = self.run_cli(
            "index",
            "--scope",
            "harness",
            "--cache-root",
            self.cache,
            "--memory",
            self.memory,
            env_extra={"PI_MEMORY_SEARCH_FORCE_NO_FTS5": "1"},
        )
        self.assertEqual(proc.returncode, 3)
        self.assertIn("FTS5 is not available", proc.stderr)
        self.assertIn("no index was written", proc.stderr)
        self.assertFalse(os.path.exists(self.cache))

    def test_query_without_fts5_falls_back_to_a_named_scan_with_same_citations(self):
        self.index(archive=False)
        expected = self.query_json("alpha fallback")["hits"]
        self.assertEqual(len(expected), 1)
        proc = self.run_cli(
            "query",
            "--scope",
            "harness",
            "--cache-root",
            self.cache,
            "--query",
            "alpha fallback",
            "--json",
            env_extra={"PI_MEMORY_SEARCH_FORCE_NO_FTS5": "1"},
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("literal-scan fallback", proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(out["engine"], "scan")
        self.assertEqual(
            [(h["citation"], h["line_start"], h["line_end"]) for h in out["hits"]],
            [(h["citation"], h["line_start"], h["line_end"]) for h in expected],
        )
        # deterministic and bounded in scan mode too
        again = json.loads(
            self.run_cli(
                "query",
                "--scope",
                "harness",
                "--cache-root",
                self.cache,
                "--query",
                "alpha fallback",
                "--json",
                env_extra={"PI_MEMORY_SEARCH_FORCE_NO_FTS5": "1"},
            ).stdout
        )
        self.assertEqual(out, again)

    def test_query_without_fts5_or_roots_or_index_is_a_named_error(self):
        proc = self.run_cli(
            "query",
            "--scope",
            "harness",
            "--cache-root",
            self.cache,
            "--query",
            "alpha",
            env_extra={"PI_MEMORY_SEARCH_FORCE_NO_FTS5": "1"},
        )
        self.assertEqual(proc.returncode, 3)
        self.assertIn("FTS5 is not available", proc.stderr)
        self.assertIn("no --memory/--archive root was given", proc.stderr)
        self.assertFalse(os.path.exists(self.cache))

    def test_query_without_fts5_can_scan_explicit_roots(self):
        proc = self.run_cli(
            "query",
            "--scope",
            "harness",
            "--cache-root",
            self.cache,
            "--query",
            "alpha fallback",
            "--memory",
            self.memory,
            env_extra={"PI_MEMORY_SEARCH_FORCE_NO_FTS5": "1"},
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("engine=scan", proc.stdout)
        self.assertIn("memory:s1/alpha.md:10", proc.stdout)
        self.assertFalse(os.path.exists(self.cache))


class CachePrivacy(Base):
    def setUp(self):
        super().setUp()
        topic(self.memory, "s1", "alpha", "Alpha", "s", "# Alpha\n\nalpha visible\n")

    def test_cache_inside_a_source_root_is_refused(self):
        for root in (self.memory, self.archive):
            proc = self.run_cli(
                "index",
                "--scope",
                "harness",
                "--cache-root",
                os.path.join(root, "cache"),
                "--memory",
                self.memory,
                "--archive",
                self.archive,
            )
            self.assertEqual(proc.returncode, 2)
            self.assertIn("must live outside the indexed roots", proc.stderr)

    def test_cache_inside_a_git_checkout_is_refused(self):
        repo = os.path.join(self.tmp, "repo")
        os.makedirs(os.path.join(repo, ".git"))
        proc = self.run_cli(
            "index",
            "--scope",
            "harness",
            "--cache-root",
            os.path.join(repo, "cache"),
            "--memory",
            self.memory,
        )
        self.assertEqual(proc.returncode, 2)
        self.assertIn("inside a git checkout", proc.stderr)

    def test_default_cache_is_private_and_follows_the_environment(self):
        xdg = os.path.join(self.tmp, "xdg")
        proc = self.run_cli(
            "index",
            "--scope",
            "harness",
            "--memory",
            self.memory,
            env_extra={"XDG_CACHE_HOME": xdg},
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        scope_dir = os.path.join(xdg, "pi-memory-search", "harness")
        db = os.path.join(scope_dir, "index.sqlite")
        self.assertTrue(os.path.isfile(db), proc.stdout)
        self.assertEqual(stat.S_IMODE(os.stat(scope_dir).st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(os.stat(db).st_mode), 0o600)
        self.assertIn(db, proc.stdout)

    def test_explicit_cache_env_wins_over_xdg(self):
        explicit = os.path.join(self.tmp, "explicit-cache")
        xdg = os.path.join(self.tmp, "xdg-ignored")
        proc = self.run_cli(
            "index",
            "--scope",
            "harness",
            "--memory",
            self.memory,
            env_extra={"XDG_CACHE_HOME": xdg, "PI_MEMORY_SEARCH_CACHE": explicit},
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(
            os.path.isfile(os.path.join(explicit, "harness", "index.sqlite")), proc.stdout
        )
        self.assertFalse(os.path.exists(xdg))

    def test_cache_root_is_never_written_before_validation(self):
        proc = self.run_cli(
            "index",
            "--scope",
            "harness",
            "--cache-root",
            self.cache,
            "--memory",
            os.path.join(self.tmp, "missing-memory"),
        )
        self.assertEqual(proc.returncode, 2)
        self.assertIn("is not a directory", proc.stderr)
        self.assertFalse(os.path.exists(self.cache))


if __name__ == "__main__":
    unittest.main(verbosity=2)
