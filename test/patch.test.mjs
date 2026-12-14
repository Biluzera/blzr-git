// Stage/unstage/descarte parcial contra um repositório git real.  Rodar: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDiff, partialPatch } from "../src/patch.js";

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "blzr-"));
  const git = (args, input) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd: dir, input, encoding: "utf8" });
  git(["init", "-q"]);
  writeFileSync(join(dir, "f.txt"), "a\nb\nc\nd\ne\n");
  git(["add", "."]); git(["commit", "-qm", "init"]);
  return { dir, git, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const keysOf = (d, pred) => new Set(d.hunks.flatMap((h, hi) => h.lines.map((l, li) => (pred(l) ? hi + ":" + li : null)).filter(Boolean)));

test("stage de uma linha só deixa o resto fora do stage", (t) => {
  const r = repo(); t.after(r.cleanup);
  writeFileSync(join(r.dir, "f.txt"), "a\nB\nc\nd\nE\n");
  const d = parseDiff(r.git(["diff"]));
  r.git(["apply", "--cached", "--recount", "-"], partialPatch(d, keysOf(d, (l) => l === "-b" || l === "+B"), false));
  assert.equal(r.git(["show", ":f.txt"]), "a\nB\nc\nd\ne\n");
  assert.equal(readFileSync(join(r.dir, "f.txt"), "utf8"), "a\nB\nc\nd\nE\n");
});

test("stage só da adição, sem a remoção", (t) => {
  const r = repo(); t.after(r.cleanup);
  writeFileSync(join(r.dir, "f.txt"), "a\nX\nc\nd\ne\n");
  const d = parseDiff(r.git(["diff"]));
  r.git(["apply", "--cached", "--recount", "-"], partialPatch(d, keysOf(d, (l) => l === "+X"), false));
  assert.equal(r.git(["show", ":f.txt"]), "a\nb\nX\nc\nd\ne\n");
});

test("unstage de uma linha", (t) => {
  const r = repo(); t.after(r.cleanup);
  writeFileSync(join(r.dir, "f.txt"), "a\nB\nc\nd\nE\n");
  r.git(["add", "."]);
  const d = parseDiff(r.git(["diff", "--cached"]));
  r.git(["apply", "--cached", "--reverse", "--recount", "-"], partialPatch(d, keysOf(d, (l) => l === "-e" || l === "+E"), true));
  assert.equal(r.git(["show", ":f.txt"]), "a\nB\nc\nd\ne\n");
});

test("descartar uma linha do arquivo", (t) => {
  const r = repo(); t.after(r.cleanup);
  writeFileSync(join(r.dir, "f.txt"), "a\nB\nc\nd\nE\n");
  const d = parseDiff(r.git(["diff"]));
  r.git(["apply", "--reverse", "--recount", "-"], partialPatch(d, keysOf(d, (l) => l === "-b" || l === "+B"), true));
  assert.equal(readFileSync(join(r.dir, "f.txt"), "utf8"), "a\nb\nc\nd\nE\n");
});

test("hunk inteiro em arquivo CRLF sem newline no fim", (t) => {
  const r = repo(); t.after(r.cleanup);
  writeFileSync(join(r.dir, "w.txt"), "x\r\ny\r\nz");
  r.git(["add", "."]); r.git(["commit", "-qm", "w"]);
  writeFileSync(join(r.dir, "w.txt"), "x\r\nY\r\nz2");
  const d = parseDiff(r.git(["diff", "--", "w.txt"]));
  r.git(["apply", "--cached", "--recount", "-"], partialPatch(d, keysOf(d, () => true), false));
  assert.equal(r.git(["show", ":w.txt"]), "x\r\nY\r\nz2");
});
