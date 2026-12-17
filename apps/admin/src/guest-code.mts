import { createRequire } from "node:module";
import { escapeHtml, page } from "../../shared/page.mjs";
import { HttpError } from "../../shared/portal-http.mjs";

// Use the encoder's matrix directly so the output scales cleanly on paper.
const require = createRequire(import.meta.url);
const QRCode = require("qrcode-terminal/vendor/QRCode") as new (version: number, level: number) => {
  addData(text: string): void;
  make(): void;
  getModuleCount(): number;
  isDark(row: number, column: number): boolean;
};
const levels = require("qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel") as { Q: number };

function renderCode(url: string) {
  const code = new QRCode(0, levels.Q);
  code.addData(url);
  code.make();
  const size = code.getModuleCount();
  const margin = 4;
  const side = size + 2 * margin;
  const path: string[] = [];
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (code.isDark(row, col)) path.push(`M${col + margin} ${row + margin}h1v1h-1z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${side * 12}" height="${side * 12}"
    viewBox="0 0 ${side} ${side}" shape-rendering="crispEdges" role="img" aria-label="QR-Code zum Musikwunsch">
    <rect width="${side}" height="${side}" fill="#fff"/><path fill="#000" d="${path.join("")}"/></svg>`;
}

export function guestCode() {
  const origin = process.env.MWP_PUBLIC_GUEST_ORIGIN?.trim();
  const port = Number(process.env.MWP_GATEWAY_PORT ?? "3100");
  if (!origin && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new HttpError(503, "Der lokale Gästeport ist nicht festgelegt. Starte das Portal mit npm run start:local.");
  }
  const base = origin || "http://127.0.0.1:" + port;
  if (origin && (!URL.canParse(origin) || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(origin))) {
    throw new HttpError(503, "MWP_PUBLIC_GUEST_ORIGIN muss eine HTTPS-Adresse ohne Pfad und Zugangsdaten sein.");
  }
  const url = new URL("/wunsch", base).href;
  if (url.length > 512) throw new HttpError(503, "Die Gästeadresse ist zu lang.");
  return { url, local: !origin, svg: renderCode(url) };
}

export function guestCodePage() {
  const { url, local, svg } = guestCode();
  return page("QR-Code für Gäste", `<nav class="screen"><a href="/">Zur DJ-Ansicht</a></nav>
    <section class="poster">
      ${local ? '<p class="pause">Lokale Vorschau · Dieser Link funktioniert nur auf dem Entwicklungsrechner.</p>' : ''}
      <h1>Welchen Song wünschst du dir?</h1>
      <p>Scanne den Code und schick deinen Wunsch direkt an den DJ.</p>
      ${svg}
      <a class="url" href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(url)}</a>
      <p class="screen"><a class="action submit" href="/gastlink.svg" download>QR-Code herunterladen</a></p>
      <small class="screen">Mit Strg + P kannst du diese Seite drucken oder als PDF speichern.</small>
    </section>`);
}
