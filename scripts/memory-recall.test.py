#!/usr/bin/env python3
"""Offline memory recall regression tests — requirement 28 of specs/areas/context-budget.md.

Radar blip 29 (harness quality evaluation): requirement 28 asks for a fixed question set that
finds earlier learned facts and decisions again, with a citation and scope proof on every hit.
The problem it fixes: the memory search CLI could be tested one flag at a time without ever
measuring whether the questions a person actually asks still find their source. This suite
drives the existing `bin/memory-search` CLI end to end on synthetic temp fixtures only (OM
topics, historical decisions and archived originals), and measures:

  - recall and precision of a stable question set against expected source citations,
  - citation proof: every hit's cited line range really holds the query terms and names a real
    file, with the session/source/scope recorded,
  - changed and stale entries: an edited topic stops answering the old question, a deleted
    topic is named removed, an added topic is found after the incremental refresh,
  - no cross-session or cross-scope leaks, and no secret result (a skipped secret never reaches
    an index, query, snippet or report).

Run with: python3 scripts/memory-recall.test.py
Nothing here reads ~/.pi, live sessions, memory trees, settings or credentials, and no model or
network call is made. Credential-looking fixtures are assembled at runtime so no secret pattern
sits in this file.
"""

import collections
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "bin", "memory-search")

# Thresholds a regression has to cross to fail. Recall is absolute: a fixed question that stops
# finding its expected source is a regression, not a tuning knob. Precision allows one stray hit
# in ten so a ranking tweak that drags in one extra line does not read as a broken corpus.
RECALL_TARGET = 1.0
PRECISION_TARGET = 0.9
QUERY_LIMIT = 5

FAKE_KEY = "sk-" + "a" * 24
SECRET_QUESTION = "renewal rotation"

Question = collections.namedtuple("Question", "qid query expected session")

# The fixed question set: stable questions with the exact citations that answer them. The
# fixtures are written below with known line numbers, so a shifted line is a detected regression.
QUESTIONS = [
    Question(
        "retry-budget-history",
        "observer retries failed chunk three times",
        ["memory:sess-aaa/retry-budget.md:10-11"],
        None,
    ),
    Question(
        "compaction-threshold",
        "compaction starts thirty-two thousand token trigger",
        ["memory:sess-aaa/compaction-threshold.md:10-11"],
        None,
    ),
    Question(
        "boss-model",
        "astra medium openai oauth",
        ["memory:sess-aaa/boss-model.md:10-11"],
        None,
    ),
    Question(
        "memory-provider",
        "deepseek flash",
        [
            "memory:sess-aaa/memory-provider.md:10-11",
            "archive:decisions/model-choice.md:3-4",
        ],
        None,
    ),
    Question(
        "deploy-target",
        "staging deploy eu-west host",
        ["memory:sess-bbb/deploy-target.md:10-11"],
        None,
    ),
    Question(
        "memory-layout",
        "session topic directory memory root",
        ["archive:decisions/memory-layout.md:3-4"],
        None,
    ),
    Question(
        "loop-incident",
        "four compactions thirty-seven seconds identical summary",
        ["archive:incidents/loop-2026-11.md:3-4"],
        None,
    ),
    Question(
        "staging-retry",
        "pipeline retries slow upload twice",
        ["memory:sess-bbb/retry-budget.md:10-11"],
        None,
    ),
    Question(
        "model-choice",
        "workers deepseek flash tokens default",
        ["archive:decisions/model-choice.md:3-4"],
        None,
    ),
    Question(
        "retry-any-session",
        "retries",
        [
            "memory:sess-aaa/retry-budget.md:10-11",
            "memory:sess-bbb/retry-budget.md:10-11",
        ],
        None,
    ),
]


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)
    return path


def topic(memory_root, session, stem, title, summary, body):
    """Write one OM topic file. Front matter is lines 1-6, so the body starts on line 8."""
    return write(
        os.path.join(memory_root, session, stem + ".md"),
        "---\nid: %s\ntitle: %s\nsummary: %s\nupdated: 2026-12-01\n---\n\n%s\n"
        % (stem, title, summary, body.strip("\n")),
    )


def tokens_of(text):
    """The same token rule bin/memory-search uses: lowercase alphanumeric words."""
    out = []
    cur = ""
    for ch in text.lower():
        if ch.isalnum():
            cur += ch
        else:
            if cur:
                out.append(cur)
            cur = ""
    if cur:
        out.append(cur)
    return out


def score(questions, results):
    """Measure recall and precision of a question set against its results.

    results maps qid -> list of hits (each a dict with a `citation`). Returns the measured
    numbers plus, for every expected citation that was not found, a gap record naming the
    question, its query, the expected citation and the citations that did come back. A
    regression report that cannot name the gap is not a test, so the gap record is part of the
    return value and the caller fails on it.
    """
    missed = []
    expected_total = 0
    found_total = 0
    relevant = 0
    total = 0
    for q in questions:
        hits = results.get(q.qid) or []
        seen = [h["citation"] for h in hits]
        seen_set = set(seen)
        for exp in q.expected:
            expected_total += 1
            if exp in seen_set:
                found_total += 1
            else:
                missed.append(
                    {
                        "qid": q.qid,
                        "query": q.query,
                        "expected": exp,
                        "got": seen,
                    }
                )
        total += len(hits)
        relevant += sum(1 for c in seen if c in q.expected)
    return {
        "recall": (float(found_total) / expected_total) if expected_total else 0.0,
        "precision": (float(relevant) / total) if total else 0.0,
        "expected": expected_total,
        "found": found_total,
        "relevant": relevant,
        "hits": total,
        "missed": missed,
    }


def verdict(measured):
    """The one-line verdict plus a named gap list, so a failure says which question broke."""
    line = (
        "recall=%.3f (%d/%d) precision=%.3f (%d/%d) questions=%d"
        % (
            measured["recall"],
            measured["found"],
            measured["expected"],
            measured["precision"],
            measured["relevant"],
            measured["hits"],
            len(set(q.qid for q in QUESTIONS)),
        )
    )
    if not measured["missed"]:
        return line
    gaps = [
        "  %s: query %r expected %s, got %s"
        % (m["qid"], m["query"], m["expected"], m["got"] or "no hits")
        for m in measured["missed"]
    ]
    return line + "\nmissed recall:\n" + "\n".join(gaps)


class Base(unittest.TestCase):
    """Synthetic fixtures: two OM sessions of topics and one archive of historical decisions."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="memory-recall-test-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.memory = os.path.join(self.tmp, "project", ".memory")
        self.archive = os.path.join(self.tmp, "project", "archive", "om")
        self.cache = os.path.join(self.tmp, "cache")
        self.home = os.path.join(self.tmp, "home")
        os.makedirs(self.memory, exist_ok=True)
        os.makedirs(self.archive, exist_ok=True)
        os.makedirs(self.home, exist_ok=True)
        self.write_fixtures()

    def write_fixtures(self):
        # session sess-aaa: current project OM topics
        topic(
            self.memory,
            "sess-aaa",
            "retry-budget",
            "Retry budget",
            "Caps and backoff for retried chunk workers.",
            "# Retry budget\n"
            "\n"
            "The observer retries a failed chunk at most three times.\n"
            "Backoff doubles from five seconds.\n",
        )
        topic(
            self.memory,
            "sess-aaa",
            "compaction-threshold",
            "Compaction threshold",
            "When context compaction starts.",
            "# Compaction threshold\n"
            "\n"
            "Compaction starts at the thirty-two thousand token trigger.\n"
            "After compaction the measured context stays below twenty thousand tokens.\n",
        )
        topic(
            self.memory,
            "sess-aaa",
            "boss-model",
            "Boss model",
            "Which model the boss runs.",
            "# Boss model\n"
            "\n"
            "The boss runs Astra medium over OpenAI OAuth only.\n"
            "No other provider or billing path is allowed.\n",
        )
        topic(
            self.memory,
            "sess-aaa",
            "memory-provider",
            "Memory provider",
            "Durable memory lives on disk under the project.",
            "# Memory provider\n"
            "\n"
            "Durable memory is stored per project under a dot memory directory.\n"
            "DeepSeek Flash renders the topic map deterministically.\n",
        )
        # a whole topic that must never be indexed or returned
        topic(
            self.memory,
            "sess-aaa",
            "credentials-notes",
            "Credential notes",
            "Provider credential renewal rotation.",
            "# Credential notes\n"
            "\n"
            "Provider %s happens at signup.\n"
            "key = %s\n" % (SECRET_QUESTION, FAKE_KEY),
        )
        # session sess-bbb: a second session with its own retry decision
        topic(
            self.memory,
            "sess-bbb",
            "retry-budget",
            "Retry budget staging",
            "Retry policy for the staging pipeline.",
            "# Retry budget\n"
            "\n"
            "The pipeline retries a slow upload at most twice.\n"
            "Delay stays flat at nine seconds.\n",
        )
        topic(
            self.memory,
            "sess-bbb",
            "deploy-target",
            "Deploy target",
            "Where the staging deploy goes.",
            "# Deploy target\n"
            "\n"
            "The staging deploy goes to the eu-west host only.\n"
            "No other region is allowed.\n",
        )
        # archive: historical decisions and incident originals
        write(
            os.path.join(self.archive, "decisions", "model-choice.md"),
            "# Model choice\n"
            "\n"
            "Workers stay on DeepSeek Flash, sixty-four thousand tokens by default.\n"
            "No paid fallback is allowed.\n",
        )
        write(
            os.path.join(self.archive, "decisions", "memory-layout.md"),
            "# Memory layout\n"
            "\n"
            "Each session keeps its own topic directory under the memory root.\n"
            "Ownership stays with the person who created it.\n",
        )
        write(
            os.path.join(self.archive, "incidents", "loop-2026-11.md"),
            "# Loop incident 2026-11\n"
            "\n"
            "Four compactions in thirty-seven seconds repeated an identical summary.\n"
            "The loop was stopped with a named alert.\n",
        )
        # an archive original whose body holds a credential pattern: skipped whole
        write(
            os.path.join(self.archive, "projects", "notes-with-key.md"),
            "# Deploy notes\n"
            "\n"
            "Provider %s happens at signup.\n"
            "api_key = %s\n" % (SECRET_QUESTION, FAKE_KEY),
        )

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
        return subprocess.run(
            [sys.executable, BIN] + list(args),
            cwd=self.tmp,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

    def index(self, *extra, **kwargs):
        scope = kwargs.pop("scope", "harness")
        memory = kwargs.pop("memory", self.memory)
        archive = kwargs.pop("archive", self.archive)
        args = ["index", "--scope", scope, "--cache-root", self.cache]
        if memory:
            args += ["--memory", memory]
        if archive:
            args += ["--archive", archive]
        args += list(extra)
        proc = self.run_cli(*args, **kwargs)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return proc

    def index_json(self, *extra, **kwargs):
        return json.loads(self.index("--json", *extra, **kwargs).stdout)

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

    def query_json(self, text, *extra, **kwargs):
        limit = kwargs.pop("limit", str(QUERY_LIMIT))
        proc = self.query(text, "--json", "--limit=" + str(limit), *extra, **kwargs)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def run_question_set(self):
        """Run every fixed question and return (payloads, results by qid)."""
        payloads = {}
        results = {}
        for q in QUESTIONS:
            extra = []
            if q.session:
                extra = ["--session", q.session]
            payload = self.query_json(q.query, *extra)
            payloads[q.qid] = payload
            results[q.qid] = payload["hits"]
        return payloads, results


class RecallMetrics(Base):
    def test_fixed_question_set_meets_recall_and_precision(self):
        self.index()
        payloads, results = self.run_question_set()
        measured = score(QUESTIONS, results)
        message = verdict(measured)
        print("\nmemory-recall: " + message)
        self.assertEqual(measured["missed"], [], message)
        self.assertGreaterEqual(measured["recall"], RECALL_TARGET, message)
        self.assertGreaterEqual(measured["precision"], PRECISION_TARGET, message)
        # every question was answered with at least one hit and within the limit asked
        for q in QUESTIONS:
            payload = payloads[q.qid]
            self.assertEqual(payload["scope"], "harness", q.qid)
            self.assertEqual(payload["query"], q.query, q.qid)
            self.assertLessEqual(len(payload["hits"]), QUERY_LIMIT, q.qid)
            self.assertGreaterEqual(len(payload["hits"]), 1, q.qid)

    def test_deterministic_results_for_a_repeated_question(self):
        self.index()
        first = self.query("deepseek flash", "--json", "--limit=5")
        second = self.query("deepseek flash", "--json", "--limit=5")
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(first.stdout, second.stdout)


class CitationAndScopeProof(Base):
    def test_every_hit_has_a_real_citation_scope_and_source(self):
        self.index()
        payloads, results = self.run_question_set()
        for q in QUESTIONS:
            for rank, hit in enumerate(results[q.qid], start=1):
                source = hit["source"]
                self.assertIn(source, ("memory", "archive"), q.qid)
                self.assertEqual(hit["rank"], rank, q.qid)
                prefix = source + ":"
                self.assertTrue(hit["citation"].startswith(prefix), hit)
                citation_path = hit["citation"][len(prefix) :]
                # the citation path is the real file, resolved under the named root
                if source == "memory":
                    fs_path = os.path.join(self.memory, hit["path"])
                    self.assertEqual(hit["session"], hit["path"].split("/")[0], hit)
                else:
                    fs_path = os.path.join(self.archive, hit["path"])
                    self.assertEqual(hit["session"], "archive", hit)
                self.assertTrue(os.path.isfile(fs_path), fs_path)
                # scope proof: the index holds this file under the session it names
                self.assertIn(hit["path"], citation_path, hit)
                # citation proof: the cited lines really hold every query term
                with open(fs_path, encoding="utf-8") as fh:
                    lines = fh.read().split("\n")
                start, end = hit["line_start"], hit["line_end"]
                self.assertGreaterEqual(start, 1, hit)
                self.assertGreaterEqual(end, start, hit)
                self.assertLessEqual(end, len(lines), hit)
                cited = "\n".join(lines[start - 1 : end]).lower()
                for token in tokens_of(q.query):
                    self.assertIn(token, cited, "%s: %s" % (q.qid, hit["citation"]))
                self.assertEqual(
                    hit["citation"],
                    "%s%s:%d" % (prefix, hit["path"], start)
                    if start == end
                    else "%s%s:%d-%d" % (prefix, hit["path"], start, end),
                    hit,
                )
        self.assertEqual(payloads["retry-budget-history"]["scope"], "harness")

    def test_query_without_session_returns_a_multi_session_question(self):
        self.index()
        payload = self.query_json("retries")
        sessions = sorted(h["session"] for h in payload["hits"])
        self.assertEqual(sessions, ["sess-aaa", "sess-bbb"], payload)
        for hit in payload["hits"]:
            self.assertTrue(hit["path"].startswith(hit["session"] + "/"), hit)


class SessionAndScopeIsolation(Base):
    def test_session_filter_returns_only_that_session(self):
        self.index()
        for session in ("sess-aaa", "sess-bbb"):
            payload = self.query_json("retries", "--session", session)
            self.assertEqual(payload["scope"], "harness")
            self.assertEqual(len(payload["hits"]), 1, payload)
            hit = payload["hits"][0]
            self.assertEqual(hit["session"], session)
            self.assertEqual(hit["citation"], "memory:%s/retry-budget.md:10-11" % session)
            self.assertFalse(
                any(other in hit["path"] for other in ("sess-aaa", "sess-bbb") if other != session),
                hit,
            )

    def test_archive_session_filter_never_returns_memory_hits(self):
        self.index()
        payload = self.query_json("deepseek flash", "--session", "archive")
        self.assertEqual(
            [h["citation"] for h in payload["hits"]],
            ["archive:decisions/model-choice.md:3-4"],
            payload,
        )
        for hit in payload["hits"]:
            self.assertEqual(hit["source"], "archive")
            self.assertEqual(hit["session"], "archive")

    def test_a_question_never_leaks_another_session_or_scope(self):
        # a second scope with its own memory root and cache directory
        other_memory = os.path.join(self.tmp, "other", ".memory")
        topic(
            other_memory,
            "sess-zzz",
            "other-only",
            "Other only",
            "A decision that belongs to the other scope.",
            "# Other only\n"
            "\n"
            "The zeta scope marker word appears here.\n",
        )
        self.index()
        other_env = {"memory": other_memory, "archive": None}
        self.index("--json", scope="other", **other_env)

        # harness scope cannot see the other scope's document
        leaked = self.query_json("zeta scope marker", scope="harness")
        self.assertEqual(leaked["hits"], [], leaked)
        self.assertEqual(leaked["scope"], "harness")

        # the other scope finds its own document with the right session and scope
        own = self.query_json("zeta scope marker", scope="other")
        self.assertEqual(
            [h["citation"] for h in own["hits"]],
            ["memory:sess-zzz/other-only.md:10"],
            own,
        )
        self.assertEqual(own["hits"][0]["session"], "sess-zzz")
        self.assertEqual(own["scope"], "other")

        # and the other scope cannot see harness documents
        other_harness_q = self.query_json("deepseek flash", scope="other")
        self.assertEqual(other_harness_q["hits"], [], other_harness_q)


class ChangedAndStale(Base):
    def test_edited_topic_drops_stale_terms_and_cites_the_new_lines(self):
        self.index()
        before = self.query_json("upload twice")
        self.assertEqual(
            [h["citation"] for h in before["hits"]],
            ["memory:sess-bbb/retry-budget.md:10-11"],
            before,
        )

        topic(
            self.memory,
            "sess-bbb",
            "retry-budget",
            "Retry budget staging",
            "Retry policy for the staging pipeline.",
            "# Retry budget\n"
            "\n"
            "The pipeline retries a slow upload at most six times.\n"
            "Delay ramps up from nine seconds.\n",
        )
        report = self.index_json()
        self.assertEqual(
            report["counts"],
            {"indexed": 9, "added": 0, "updated": 1, "unchanged": 8, "removed": 0, "skipped": 2},
            report["counts"],
        )

        # the changed text answers the new question on the same, now correct, line range
        after = self.query_json("upload six times")
        self.assertEqual(
            [h["citation"] for h in after["hits"]],
            ["memory:sess-bbb/retry-budget.md:10-11"],
            after,
        )
        changed = self.query_json("delay ramps nine")
        self.assertEqual(
            [h["citation"] for h in changed["hits"]],
            ["memory:sess-bbb/retry-budget.md:10-11"],
            changed,
        )
        # the stale wording no longer hits anywhere
        for stale in ("upload twice", "delay flat nine", "flat seconds"):
            self.assertEqual(self.query_json(stale)["hits"], [], stale)

    def test_deleted_topic_is_named_removed_and_no_longer_found(self):
        self.index()
        os.remove(os.path.join(self.memory, "sess-bbb", "deploy-target.md"))
        report = self.index_json()
        self.assertEqual(report["removed"], ["memory:sess-bbb/deploy-target.md"])
        self.assertEqual(
            report["counts"],
            {"indexed": 8, "added": 0, "updated": 0, "unchanged": 8, "removed": 1, "skipped": 2},
            report["counts"],
        )
        self.assertEqual(self.query_json("staging deploy eu-west host")["hits"], [])
        # the other session's retry decision is untouched by the removal
        self.assertEqual(
            [h["citation"] for h in self.query_json("pipeline retries slow upload twice")["hits"]],
            ["memory:sess-bbb/retry-budget.md:10-11"],
        )

    def test_added_topic_is_found_after_the_incremental_refresh(self):
        self.index()
        topic(
            self.memory,
            "sess-aaa",
            "rollback-rule",
            "Rollback rule",
            "How a bad memory provider is rolled back.",
            "# Rollback rule\n"
            "\n"
            "Rollback restores the previous memory provider within one minute.\n",
        )
        report = self.index_json()
        self.assertEqual(
            report["counts"],
            {"indexed": 10, "added": 1, "updated": 0, "unchanged": 9, "removed": 0, "skipped": 2},
            report["counts"],
        )
        found = self.query_json("rollback previous memory provider")
        self.assertEqual(
            [h["citation"] for h in found["hits"]],
            ["memory:sess-aaa/rollback-rule.md:10"],
            found,
        )


class NoSecretResults(Base):
    def test_secret_files_are_skipped_and_never_returned(self):
        report = self.index_json()
        skipped = {
            e["path"]: e["reason"]
            for e in report["skipped"]
        }
        self.assertEqual(
            skipped,
            {
                "memory:sess-aaa/credentials-notes.md": "secret",
                "archive:projects/notes-with-key.md": "secret",
            },
            report["skipped"],
        )
        # the marker never reaches the index report
        self.assertNotIn(FAKE_KEY, json.dumps(report))

    def test_queries_never_return_a_secret_or_its_terms(self):
        self.index()
        for extra in ([], ["--snippet"]):
            payload = self.query_json(SECRET_QUESTION, *extra)
            self.assertEqual(payload["hits"], [], payload)
            proc = self.query(SECRET_QUESTION, "--json", *extra)
            self.assertNotIn(FAKE_KEY, proc.stdout)
            self.assertNotIn(FAKE_KEY, proc.stderr)
        # a query for the credential's own tokens cannot reach a skipped file
        key_payload = self.query_json("site signup key")
        self.assertEqual(key_payload["hits"], [], key_payload)
        self.assertNotIn(FAKE_KEY, json.dumps(key_payload))


class MetricRegressionReporting(unittest.TestCase):
    """The metric itself fails on a regression and names the gap."""

    def test_missing_citation_is_reported_as_missed_recall(self):
        results = {
            q.qid: [{"citation": exp} for exp in q.expected] for q in QUESTIONS
        }
        self.assertEqual(score(QUESTIONS, results)["missed"], [])
        broken = dict(results)
        broken["memory-layout"] = []
        measured = score(QUESTIONS, broken)
        self.assertLess(measured["recall"], RECALL_TARGET)
        self.assertEqual(
            [(m["qid"], m["expected"]) for m in measured["missed"]],
            [("memory-layout", "archive:decisions/memory-layout.md:3-4")],
        )
        message = verdict(measured)
        self.assertIn("missed recall", message)
        self.assertIn("archive:decisions/memory-layout.md:3-4", message)

    def test_irrelevant_hits_lower_precision(self):
        results = {
            q.qid: [{"citation": exp} for exp in q.expected] for q in QUESTIONS
        }
        clean = score(QUESTIONS, results)
        self.assertEqual(clean["precision"], 1.0)
        noisy = dict(results)
        noisy["deploy-target"] = noisy["deploy-target"] + [
            {"citation": "archive:unrelated.md:1-1"},
            {"citation": "archive:unrelated.md:3-3"},
        ]
        measured = score(QUESTIONS, noisy)
        self.assertLess(measured["precision"], PRECISION_TARGET)
        self.assertEqual(measured["missed"], [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
