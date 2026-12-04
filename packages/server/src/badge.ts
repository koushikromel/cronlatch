// SPDX-License-Identifier: AGPL-3.0-or-later
const COLORS: Record<string, string> = {
  up: "#16a34a", down: "#dc2626", late: "#ea580c", running: "#2563eb", new: "#6b7280", paused: "#6b7280", suspended: "#6b7280",
};
const SHIELDS: Record<string, string> = { up: "success", down: "critical", late: "orange", running: "blue", new: "inactive", paused: "inactive", suspended: "inactive" };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
// Approximate Verdana 11px width, good enough for a flat badge.
const width = (s: string) => Math.ceil([...s].reduce((w, ch) => w + (/[mwMW@]/.test(ch) ? 9.5 : /[ilj.,:;|!]/.test(ch) ? 3.5 : /[A-Z0-9]/.test(ch) ? 7.5 : 6.5), 0)) + 12;

export function badgeSvg(label: string, status: string): string {
  const l = label.length > 40 ? `${label.slice(0, 39)}…` : label;
  const lw = width(l);
  const sw = width(status);
  const color = COLORS[status] ?? "#6b7280";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${lw + sw}" height="20" role="img" aria-label="${esc(l)}: ${esc(status)}"><title>${esc(l)}: ${esc(status)}</title><linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient><clipPath id="r"><rect width="${lw + sw}" height="20" rx="3" fill="#fff"/></clipPath><g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#555"/><rect x="${lw}" width="${sw}" height="20" fill="${color}"/><rect width="${lw + sw}" height="20" fill="url(#s)"/></g><g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11"><text x="${lw / 2}" y="14">${esc(l)}</text><text x="${lw + sw / 2}" y="14">${esc(status)}</text></g></svg>`;
}

export function badgeJson(label: string, status: string) {
  return { schemaVersion: 1, label, message: status, color: SHIELDS[status] ?? "inactive" };
}
