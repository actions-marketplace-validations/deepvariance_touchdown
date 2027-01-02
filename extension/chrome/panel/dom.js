// Small helpers for the panel. Text from pages and models becomes text and never markup: there is no way here to
// turn a string into elements.

/** `h("p", {class: "a", onclick: f}, "text", otherElement)` */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  // Each text runs in the direction of its own language.
  if (/^(p|h3|ul|ol|table|dd|textarea|b|small)$/.test(tag)) el.dir = "auto";
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "checked" || k === "value" || k === "disabled" || k === "selected") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const NS = "http://www.w3.org/2000/svg";
export function icon(name) {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(NS, "use");
  use.setAttribute("href", `#${name}`);
  svg.append(use);
  return svg;
}

/** A link whose target is always in sight, since the model may have written both. */
function link(label, address) {
  let u;
  try {
    u = new URL(address);
  } catch {
    return label;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return label;
  const a = h("a", { href: u.href, target: "_blank", rel: "noopener noreferrer", title: u.href }, label);
  return label.includes(u.host) ? a : [a, ` (${u.host})`];
}

function inline(text) {
  const out = [];
  const parts = /(`+)([^`]+?)\1|\*\*(.+?)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?])/g;
  let at = 0;
  for (const m of text.matchAll(parts)) {
    out.push(text.slice(at, m.index));
    if (m[2]) out.push(h("code", {}, m[2]));
    else if (m[3]) out.push(h("strong", {}, inline(m[3])));
    else out.push(m[4] ? link(m[4], m[5]) : link(m[6], m[6]));
    at = m.index + m[0].length;
  }
  out.push(text.slice(at));
  return out.flat();
}

/** The few forms in which models write: paragraphs, lists, headings, tables and code. */
export function rich(text) {
  const out = [];
  const lines = String(text).split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (/^\s*(```|~~~)/.test(line)) {
      const code = [];
      while (++i < lines.length && !/^\s*(```|~~~)\s*$/.test(lines[i])) code.push(lines[i]);
      out.push(h("pre", { tabindex: "0" }, h("code", {}, code.join("\n"))));
    } else if (/^#{1,6}\s/.test(line)) out.push(h("h3", {}, inline(line.replace(/^#+\s+/, ""))));
    else if (/^\s*([-*•]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const list = h(ordered ? "ol" : "ul", ordered ? { start: line.match(/\d+/)[0] } : {});
      for (; i < lines.length && (/^\s*([-*•]|\d+[.)])\s+/.test(lines[i]) || /^\s{2,}\S/.test(lines[i])); i++) {
        if (/^\s*([-*•]|\d+[.)])\s+/.test(lines[i])) list.append(h("li", {}, inline(lines[i].replace(/^\s*([-*•]|\d+[.)])\s+/, ""))));
        else list.lastChild.append(" ", ...inline(lines[i].trim()));
      }
      i--;
      out.push(list);
    } else if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || "")) {
      const cells = (l) => l.trim().slice(1, -1).split("|").map((c) => c.trim());
      const table = h("table", { tabindex: "0" }, h("tr", {}, cells(line).map((c) => h("th", {}, inline(c)))));
      for (i += 2; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) table.append(h("tr", {}, cells(lines[i]).map((c) => h("td", {}, inline(c)))));
      i--;
      out.push(table);
    } else {
      const p = [];
      for (; i < lines.length && lines[i].trim() && !/^\s*(```|~~~|#{1,6}\s|[-*•]\s|\d+[.)]\s|\|)/.test(lines[i]); i++) p.push(lines[i]);
      if (!p.length) p.push(line);
      else i--;
      out.push(h("p", {}, p.flatMap((l, n) => (n ? [h("br"), ...inline(l)] : inline(l)))));
    }
  }
  return out;
}
