// Regras sem DOM (testadas no node): mensagem sugerida, busca no histórico, conflitos, blame, diff por palavra.
import { resourceOf } from "./files.js";

// ---------- mensagem de commit no padrão tipo(resource): ----------
const CONV = /^([a-z]+)\(([^)]+)\)!?:\s/;
// o repositório segue o padrão se pelo menos 1/3 dos commits recentes usam "tipo(escopo): "
export const usesConvention = (subjects) => subjects.length > 0 && subjects.filter((s) => CONV.test(s)).length * 3 >= subjects.length;

// files: [{ path, code }] em stage. Tipo: só .md → docs; tem arquivo novo → feat; só exclusões → chore; resto → tweak
export function suggestCommit(files) {
  if (!files.length) return "";
  const scopes = [...new Set(files.map((f) => resourceOf(f.path)))];
  const scope = scopes.length === 1 ? scopes[0].replace(/^\(|\)$/g, "") : "*";
  const type = files.every((f) => /\.md$/i.test(f.path)) ? "docs"
    : files.some((f) => f.code === "A" || f.code === "?") ? "feat"
    : files.every((f) => f.code === "D") ? "chore" : "tweak";
  return `${type}(${scope}): `;
}

// ---------- busca no histórico ----------
// autor:fulano · arquivo:caminho · desde:01/12/26 ou 7d/2s/3m · ate:… · resto = texto da mensagem
export function logSearch(q) {
  const out = { args: [], paths: [] }, text = [];
  for (const t of q.trim().split(/\s+/).filter(Boolean)) {
    const m = t.match(/^(autor|author|arquivo|file|path|desde|since|ate|até|until):(.+)$/i);
    if (!m) { text.push(t); continue; }
    const k = m[1].toLowerCase(), v = m[2];
    if (k === "autor" || k === "author") out.args.push(`--author=${v}`);
    else if (k === "arquivo" || k === "file" || k === "path") out.paths.push(v);
    else out.args.push(`--${k === "desde" || k === "since" ? "since" : "until"}=${when(v)}`);
  }
  if (text.length) out.args.push("-i", `--grep=${text.join(" ")}`);
  return out;
}
function when(v) {
  const rel = v.match(/^(\d+)([dsma])$/i); // dias, semanas, meses, anos
  if (rel) return `${rel[1]} ${{ d: "days", s: "weeks", m: "months", a: "years" }[rel[2].toLowerCase()]} ago`;
  const br = v.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/);
  if (br) { const y = br[3] ? (br[3].length === 2 ? "20" + br[3] : br[3]) : new Date().getFullYear(); return `${y}-${br[2].padStart(2, "0")}-${br[1].padStart(2, "0")}`; }
  return v;
}

// ---------- conflitos ----------
// texto com marcadores → [{ text } | { ours, theirs, base, oursLabel, theirsLabel }]; cada linha mantém o \r original
export function parseConflicts(text) {
  const lines = text.split("\n"), parts = [];
  let plain = [], c = null, where = null;
  const flush = () => { if (plain.length) parts.push({ text: plain }); plain = []; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i], bare = l.replace(/\r$/, "");
    if (!c && bare.startsWith("<<<<<<<")) { flush(); c = { ours: [], theirs: [], base: null, oursLabel: bare.slice(8).trim(), theirsLabel: "" }; where = "ours"; continue; }
    if (c && where === "ours" && bare.startsWith("|||||||")) { c.base = []; where = "base"; continue; }
    if (c && (where === "ours" || where === "base") && bare === "=======") { where = "theirs"; continue; }
    if (c && where === "theirs" && bare.startsWith(">>>>>>>")) { c.theirsLabel = bare.slice(8).trim(); parts.push(c); c = null; where = null; continue; }
    if (c) c[where].push(l); else plain.push(l);
  }
  if (c) plain.unshift(...["<<<<<<<"], ...c.ours); // marcador sem fim: deixa como texto
  flush();
  return parts;
}
// choice por conflito: "ours" | "theirs" | "both" | "both-rev"
export function resolveConflicts(parts, choices) {
  let k = 0;
  return parts.flatMap((p) => {
    if (p.text) return p.text;
    const ch = choices[k++];
    return ch === "ours" ? p.ours : ch === "theirs" ? p.theirs : ch === "both" ? [...p.ours, ...p.theirs] : [...p.theirs, ...p.ours];
  }).join("\n");
}

// ---------- blame ----------
export function parseBlame(out) {
  const info = {}, lines = [];
  let cur = null;
  for (const l of out.split("\n")) {
    const h = l.match(/^([0-9a-f]{40}) \d+ (\d+)/);
    if (h) { cur = info[h[1]] ||= { sha: h[1] }; cur.line = +h[2]; continue; }
    if (!cur) continue;
    if (l.startsWith("\t")) { lines.push({ sha: cur.sha, n: cur.line, text: l.slice(1) }); continue; }
    const sp = l.indexOf(" "), k = l.slice(0, sp), v = l.slice(sp + 1);
    if (k === "author") cur.author = v;
    else if (k === "author-time") cur.at = +v;
    else if (k === "summary") cur.summary = v;
  }
  return { info, lines };
}

// ---------- diff por palavra ----------
// trecho que mudou entre duas linhas: [início, fim na antiga, fim na nova]
export function changedSpan(a, b) {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  // estende até a borda da palavra para não marcar meia palavra
  while (s > 0 && /\w/.test(a[s - 1])) s--;
  while (ea < a.length && /\w/.test(a[ea])) ea++;
  while (eb < b.length && /\w/.test(b[eb])) eb++;
  return [s, ea, eb];
}
