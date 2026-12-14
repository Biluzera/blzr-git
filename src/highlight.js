// Realce de sintaxe por linha para o diff: comentários, strings, números, palavras-chave e chamadas.
// shortcut: cada linha é colorida sozinha, então comentário/string de várias linhas só pinta a
// linha onde começa; trocar por um tokenizer com estado se isso incomodar.
const KW = {
  lua: "and break do else elseif end false for function goto if in local nil not or repeat return then true until while",
  js: "as async await break case catch class const continue debugger default delete do else enum export extends false finally for from function get if implements import in instanceof interface let new null of private protected public return set static super switch this throw true try type typeof undefined var void while with yield",
  rs: "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while",
  py: "and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield",
  sh: "if then else elif fi for while do done case esac function in return local export param foreach true false null",
  sql: "select from where and or not insert into values update set delete create table alter drop index join left right inner outer on as group by order limit null is primary key default",
  css: "",
};
const ALIAS = { lua: "lua", js: "js", mjs: "js", cjs: "js", ts: "js", tsx: "js", jsx: "js", json: "js", c: "js", h: "js", cpp: "js", hpp: "js", cs: "js", java: "js", go: "js", kt: "js", php: "js", rs: "rs", py: "py", ps1: "sh", psm1: "sh", sh: "sh", bash: "sh", yml: "sh", yaml: "sh", toml: "sh", cfg: "sh", ini: "sh", sql: "sql", css: "css", scss: "css", less: "css" };
const COMMENT = { lua: "--(?:\\[=*\\[.*?(?:\\]=*\\]|$)|.*)", js: "\\/\\/.*|\\/\\*.*?(?:\\*\\/|$)", rs: "\\/\\/.*|\\/\\*.*?(?:\\*\\/|$)", css: "\\/\\*.*?(?:\\*\\/|$)", py: "#.*", sh: "#.*", sql: "--.*" };
const STR = `"(?:\\\\.|[^"\\\\])*"?|'(?:\\\\.|[^'\\\\])*'?|\`(?:\\\\.|[^\`\\\\])*\`?`;
const cache = {};

function rules(lang) {
  if (cache[lang]) return cache[lang];
  const re = new RegExp(`(${COMMENT[lang]})|(${lang === "lua" ? "\\[=*\\[.*?(?:\\]=*\\]|$)|" : ""}${STR})|(\\b(?:0x[\\da-fA-F]+|\\d[\\d_]*(?:\\.\\d+)?(?:e[+-]?\\d+)?)\\b)|([A-Za-z_$][\\w$]*)(?=(\\s*\\()|)`, "g");
  return (cache[lang] = { re, kw: new Set(KW[lang].split(" ")) });
}

const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const langOf = (path) => ALIAS[path.split(".").pop().toLowerCase()] || null;

export function highlight(text, lang) {
  if (!lang) return esc(text);
  const { re, kw } = rules(lang);
  let out = "", last = 0, m;
  re.lastIndex = 0;
  while ((m = re.exec(text))) {
    if (m[0] === "") { re.lastIndex++; continue; }
    out += esc(text.slice(last, m.index));
    const cls = m[1] ? "c" : m[2] ? "s" : m[3] ? "n" : kw.has(m[4]) ? "k" : m[5] ? "f" : null;
    out += cls ? `<span class="h${cls}">${esc(m[0])}</span>` : esc(m[0]);
    last = re.lastIndex;
  }
  return out + esc(text.slice(last));
}
