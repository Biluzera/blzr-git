// Filtro, agrupamento e ícone dos arquivos da lista de alterações (sem DOM, testável no node).

const base = (p) => p.slice(p.lastIndexOf("/") + 1);
const dir = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
export const extOf = (p) => { const b = base(p); const i = b.lastIndexOf("."); return i > 0 ? b.slice(i + 1).toLowerCase() : ""; };

export const TYPES = { M: "Modificado", A: "Novo", "?": "Novo", D: "Excluído", R: "Renomeado", C: "Copiado", U: "Conflito", T: "Tipo mudou" };
const TYPE_WORDS = { modificado: "M", novo: "A?", adicionado: "A", excluido: "D", excluído: "D", deletado: "D", renomeado: "R", conflito: "U", naorastreado: "?" };

// Resource do FiveM: a pasta logo depois de resources/, pulando as categorias [entre colchetes].
export function resourceOf(p) {
  const parts = p.split("/");
  const i = parts.indexOf("resources");
  if (i < 0) return parts.length > 1 ? parts[0] : "(raiz)";
  const r = parts.slice(i + 1, -1).find((s) => !s.startsWith("["));
  return r || "(sem resource)";
}

/* Filtro: termos separados por espaço, todos precisam bater. "-termo" exclui.
   ext:lua,js · tipo:M (ou tipo:novo) · nome:grip · pasta:weapons · res:dtt_jobs · texto solto = caminho */
export function makeFilter(q) {
  const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean).map((t) => {
    const neg = t.startsWith("-") && t.length > 1;
    if (neg) t = t.slice(1);
    const m = t.match(/^(ext|tipo|type|nome|name|pasta|path|dir|res|resource):(.*)$/);
    const [k, v] = m ? [m[1], m[2]] : ["", t];
    const vals = v.split(",").filter(Boolean).map((x) => x.replace(/^\./, ""));
    let test;
    if (k === "ext") test = (f) => vals.includes(extOf(f.path));
    else if (k === "tipo" || k === "type") {
      const codes = vals.map((x) => TYPE_WORDS[x.normalize("NFD").replace(/[̀-ͯ]/g, "")] || TYPE_WORDS[x] || x.toUpperCase()).join("");
      test = (f) => codes.includes(f.code);
    } else if (k === "nome" || k === "name") test = (f) => vals.some((x) => base(f.path).toLowerCase().includes(x));
    else if (k === "pasta" || k === "path" || k === "dir") test = (f) => vals.some((x) => dir(f.path).toLowerCase().includes(x));
    else if (k === "res" || k === "resource") test = (f) => vals.some((x) => resourceOf(f.path).toLowerCase().includes(x));
    else test = (f) => f.path.toLowerCase().includes(v) || (f.orig || "").toLowerCase().includes(v);
    return neg ? (f) => !test(f) : test;
  });
  return terms.length ? (f) => terms.every((t) => t(f)) : null;
}

export const GROUPS = { folder: "Pasta", resource: "Resource", ext: "Extensão", type: "Tipo" };
export function groupKey(f, by) {
  if (by === "folder") return dir(f.path) || "(raiz)";
  if (by === "resource") return resourceOf(f.path);
  if (by === "ext") return extOf(f.path) ? "." + extOf(f.path) : "(sem extensão)";
  if (by === "type") return TYPES[f.code] || f.code;
  return "";
}

// Ícone: selo com a sigla e a cor da linguagem; o resto ganha as 3 primeiras letras da extensão.
const ICONS = {
  lua: ["LUA", "#5a7cff"], js: ["JS", "#f1e05a", "#222"], mjs: ["JS", "#f1e05a", "#222"], cjs: ["JS", "#f1e05a", "#222"],
  ts: ["TS", "#3178c6"], tsx: ["TSX", "#3178c6"], jsx: ["JSX", "#61dafb", "#222"], vue: ["VUE", "#41b883"], svelte: ["SV", "#ff3e00"],
  json: ["{}", "#cbcb41", "#222"], html: ["<>", "#e34c26"], htm: ["<>", "#e34c26"], css: ["CSS", "#563d7c"], scss: ["SCSS", "#c6538c"],
  md: ["MD", "#519aba"], rs: ["RS", "#dea584", "#222"], py: ["PY", "#3572a5"], go: ["GO", "#00add8"], java: ["JAVA", "#b07219"],
  cs: ["C#", "#178600"], c: ["C", "#555"], cpp: ["C++", "#f34b7d"], h: ["H", "#555"], php: ["PHP", "#4f5d95"],
  sh: ["SH", "#89e051", "#222"], ps1: ["PS", "#012456"], bat: ["BAT", "#c1f12e", "#222"], cmd: ["CMD", "#c1f12e", "#222"],
  sql: ["SQL", "#e38c00"], yml: ["YML", "#cb171e"], yaml: ["YML", "#cb171e"], toml: ["TOML", "#9c4221"], xml: ["XML", "#0060ac"],
  meta: ["META", "#0060ac"], cfg: ["CFG", "#6d8086"], ini: ["INI", "#6d8086"], txt: ["TXT", "#6d8086"], lock: ["LOCK", "#6d8086"],
  ydr: ["3D", "#8a5cf6"], yft: ["3D", "#8a5cf6"], ydd: ["3D", "#8a5cf6"], ybn: ["3D", "#8a5cf6"], ymap: ["MAP", "#8a5cf6"],
  ytyp: ["TYP", "#8a5cf6"], ytd: ["TEX", "#d946a8"], ycd: ["ANIM", "#8a5cf6"], awc: ["SND", "#e8912d"],
  png: ["IMG", "#d946a8"], jpg: ["IMG", "#d946a8"], jpeg: ["IMG", "#d946a8"], webp: ["IMG", "#d946a8"], gif: ["IMG", "#d946a8"], svg: ["SVG", "#ffb13b", "#222"], ico: ["IMG", "#d946a8"],
  ogg: ["SND", "#e8912d"], mp3: ["SND", "#e8912d"], wav: ["SND", "#e8912d"], ttf: ["FONT", "#6d8086"], woff2: ["FONT", "#6d8086"],
};
const NAMES = { ".gitignore": ["GIT", "#f05032"], ".gitattributes": ["GIT", "#f05032"], "fxmanifest.lua": ["FX", "#f40552"], dockerfile: ["DOCK", "#2496ed"] };
export function fileIcon(p) {
  const n = base(p).toLowerCase(), e = extOf(p);
  return NAMES[n] || ICONS[e] || [e ? e.slice(0, 3).toUpperCase() : "·", "#3a4250", "#c9d1d9"];
}
