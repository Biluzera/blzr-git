import test from "node:test";
import assert from "node:assert/strict";
import { makeFilter, groupKey, resourceOf, fileIcon } from "../src/files.js";

const files = [
  { path: "server-data/resources/[weapons]/dtt_weaponskins/stream/_lib/dtt_at_grip_03.ydr", code: "M" },
  { path: "server-data/resources/[scripts]/dtt_jobs/client/main.lua", code: "M" },
  { path: "projeto/novo arquivo.lua", code: "?" },
  { path: "README.md", code: "D" },
];
const pick = (q) => files.filter(makeFilter(q)).map((f) => f.path.split("/").pop());

test("filtro", () => {
  assert.equal(makeFilter("  "), null);
  assert.deepEqual(pick("ext:lua"), ["main.lua", "novo arquivo.lua"]);
  assert.deepEqual(pick("ext:.lua,md"), ["main.lua", "novo arquivo.lua", "README.md"]);
  assert.deepEqual(pick("tipo:novo"), ["novo arquivo.lua"]);
  assert.deepEqual(pick("tipo:excluído"), ["README.md"]);
  assert.deepEqual(pick("tipo:M -ext:ydr"), ["main.lua"]);
  assert.deepEqual(pick("nome:grip"), ["dtt_at_grip_03.ydr"]);
  assert.deepEqual(pick("pasta:weapons"), ["dtt_at_grip_03.ydr"]);
  assert.deepEqual(pick("res:dtt_jobs"), ["main.lua"]);
  assert.deepEqual(pick("CLIENT"), ["main.lua"]);
});

test("agrupar e resource", () => {
  assert.equal(resourceOf(files[0].path), "dtt_weaponskins");
  assert.equal(resourceOf("projeto/x.lua"), "projeto");
  assert.equal(resourceOf("README.md"), "(raiz)");
  assert.equal(groupKey(files[1], "folder"), "server-data/resources/[scripts]/dtt_jobs/client");
  assert.equal(groupKey(files[3], "folder"), "(raiz)");
  assert.equal(groupKey(files[0], "ext"), ".ydr");
  assert.equal(groupKey(files[2], "type"), "Novo");
});

test("ícone", () => {
  assert.equal(fileIcon("a/b.lua")[0], "LUA");
  assert.equal(fileIcon("x/fxmanifest.lua")[0], "FX");
  assert.equal(fileIcon("x/arquivo.qwerty")[0], "QWE");
  assert.equal(fileIcon("Makefile")[0], "·");
});
