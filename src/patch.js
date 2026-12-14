export function parseDiff(text) {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const d = { header: [], hunks: [], binary: /^Binary files /m.test(text) };
  for (const l of lines) {
    if (l.startsWith("@@")) d.hunks.push({ header: l, lines: [] });
    else if (d.hunks.length) d.hunks[d.hunks.length - 1].lines.push(l);
    else d.header.push(l);
  }
  return d;
}

// Monta um patch só com as linhas escolhidas. `reverse` = patch vai ser aplicado ao contrário
// (unstage/descartar): aí linhas "+" não escolhidas viram contexto e "-" somem; no stage é o inverso.
export function partialPatch(d, keys, reverse) {
  let out = d.header.join("\n") + "\n";
  d.hunks.forEach((h, hi) => {
    if (!h.lines.some((_, li) => keys.has(hi + ":" + li))) return;
    const lines = [];
    let dropped = false;
    h.lines.forEach((l, li) => {
      const c = l[0], on = keys.has(hi + ":" + li);
      if (c === "\\") { if (!dropped) lines.push(l); return; }
      dropped = false;
      if (c === "+" && !on) { if (reverse) lines.push(" " + l.slice(1)); else dropped = true; }
      else if (c === "-" && !on) { if (!reverse) lines.push(" " + l.slice(1)); else dropped = true; }
      else lines.push(l);
    });
    out += h.header + "\n" + lines.join("\n") + "\n";
  });
  return out;
}
