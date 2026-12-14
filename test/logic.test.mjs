import test from "node:test";
import assert from "node:assert/strict";
import { usesConvention, suggestCommit, logSearch, parseConflicts, resolveConflicts, parseBlame, changedSpan } from "../src/logic.js";

test("mensagem sugerida", () => {
  assert.equal(usesConvention(["feat(cdn): add icon", "Merge branch main", "fix(*): x"]), true);
  assert.equal(usesConvention(["update stuff", "wip", "more", "fix(a): b"]), false);
  const jobs = "server-data/resources/[scripts]/dtt_jobs/";
  assert.equal(suggestCommit([{ path: jobs + "client/main.lua", code: "M" }]), "tweak(dtt_jobs): ");
  assert.equal(suggestCommit([{ path: jobs + "a.lua", code: "A" }, { path: "server-data/resources/[x]/dtt_crm/b.lua", code: "M" }]), "feat(*): ");
  assert.equal(suggestCommit([{ path: "README.md", code: "M" }]), "docs((raiz)): ".replace("((raiz))", "(raiz)"));
  assert.equal(suggestCommit([{ path: "cdn/a.webp", code: "D" }]), "chore(cdn): ");
  assert.equal(suggestCommit([]), "");
});

test("busca no histórico", () => {
  const r = logSearch("autor:rafael arquivo:cdn/icons desde:7d ate:01/12/26 ícone novo");
  assert.deepEqual(r.paths, ["cdn/icons"]);
  assert.deepEqual(r.args, ["--author=rafael", "--since=7 days ago", "--until=2026-12-01", "-i", "--grep=ícone novo"]);
  assert.deepEqual(logSearch("").args, []);
});

test("conflitos", () => {
  const t = "a\r\n<<<<<<< HEAD\r\nmeu\r\n=======\r\ndeles\r\n>>>>>>> feat\r\nb\r\n";
  const p = parseConflicts(t);
  assert.equal(p.length, 3);
  assert.deepEqual(p[1].ours, ["meu\r"]);
  assert.equal(p[1].theirsLabel, "feat");
  assert.equal(resolveConflicts(p, ["theirs"]), "a\r\ndeles\r\nb\r\n");
  assert.equal(resolveConflicts(p, ["both"]), "a\r\nmeu\r\ndeles\r\nb\r\n");
  const d3 = parseConflicts("<<<<<<< ours\nx\n||||||| base\no\n=======\ny\n>>>>>>> theirs");
  assert.deepEqual([d3[0].ours, d3[0].base, d3[0].theirs], [["x"], ["o"], ["y"]]);
});

test("blame", () => {
  const sha = "a".repeat(40);
  const out = `${sha} 1 1 2\nauthor Fulano\nauthor-time 1700000000\nsummary msg\nfilename f\n\tlinha 1\n${sha} 2 2\n\tlinha 2\n`;
  const b = parseBlame(out);
  assert.equal(b.lines.length, 2);
  assert.equal(b.info[sha].author, "Fulano");
  assert.deepEqual(b.lines.map((l) => l.text), ["linha 1", "linha 2"]);
});

test("diff por palavra", () => {
  const a = 'local price = 100', b = 'local price = 250';
  const [s, ea, eb] = changedSpan(a, b);
  assert.equal(a.slice(s, ea), "100");
  assert.equal(b.slice(s, eb), "250");
  const [s2, ea2, eb2] = changedSpan("item = getItem()", "item = getItems()");
  assert.equal("item = getItems()".slice(s2, eb2), "getItems");
});
