export function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export function page(title: string, content: string, script?: "/liste.js" | "/annahme.js") {
  const connection = script ? `<div id="connection" role="status">
    <p class="pause">Live-Verbindung wird aufgebaut oder ist unterbrochen. Die Anzeige kann veraltet sein.</p>
    <button id="reconnect" type="button" class="quiet">Jetzt neu verbinden</button> <a href="${script==="/liste.js"?"/":"/wunsch"}">Seite manuell aktualisieren</a></div>` : "";
  return `<!doctype html><html lang="de"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · DJ-Wunschportal</title>
<style>
*{box-sizing:border-box}html{color-scheme:dark}body{margin:0;background:#111719;color:#eff4ed;font:1rem/1.5 "Segoe UI",system-ui,sans-serif}
main{width:min(100% - 2rem,46rem);margin:clamp(2rem,7vw,5rem) auto}
header{display:flex;align-items:center;gap:.7rem;font-weight:650;letter-spacing:.04em}
header i{display:inline-block;width:1.55rem;height:1.55rem;border-radius:50%;border:5px solid #b8ed99;box-shadow:inset 0 0 0 3px #111719;background:#b8ed99}
section{margin-top:2rem;padding:clamp(1.2rem,4vw,2.4rem);background:#1b2225;border:1px solid #374246;border-radius:1rem}
h1{font-size:clamp(2rem,7vw,3rem);letter-spacing:-.045em;line-height:1.1;margin:.3rem 0 1.3rem}
h2{font-size:1.2rem;margin:0}p,.muted{color:#c3cec7}p{margin:.5rem 0 1rem}
label{display:block;font-weight:650;margin-top:1rem}input{display:block;width:100%;margin-top:.35rem;background:#111719;border:1px solid #687671;color:#eff4ed;border-radius:.5rem;padding:.75rem;font:inherit}
button,.action{display:inline-block;border:0;border-radius:.5rem;background:#b8ed99;color:#162111;padding:.75rem 1rem;font:inherit;font-weight:650;cursor:pointer;text-decoration:none}
button:focus-visible,a:focus-visible,input:focus-visible{outline:3px solid #e6ffbd;outline-offset:3px}
.submit{margin-top:1.4rem}a{color:#b8ed99}ul{padding:0;list-style:none}li,.row{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap}
li{border-top:1px solid #394548;padding:.85rem 0}li div{min-width:0;flex:1 1 11rem;overflow-wrap:anywhere}
li strong{display:block}.quiet{padding:.55rem .8rem;font-size:.95rem;background:#35433e;color:#eff4ed}
li .actions{display:flex;flex:0 1 auto;flex-wrap:wrap;gap:.45rem}
.actions .ablehnen,.rejected{color:#ffb99f}.played,.actions .gespielt{color:#b8ed99}
.reserved{color:#ffe1a3}.received{color:#9edbff}
#mine li b{display:inline-block;margin:.35rem .35rem 0 0}#mine li span{color:#c3cec7}
details{margin-top:1.5rem}summary{cursor:pointer}.error{color:#ffc7ac}
.intake{padding:.9rem 0;border-block:1px solid #394548;margin-bottom:1.3rem}
.pause{color:#ffe1a3}button:disabled{opacity:.55;cursor:default}
section{overflow-wrap:anywhere}.end-link{display:inline-block;margin-top:2rem;color:#ffc7ac}
.danger{background:#ffb99f;color:#391b12}.danger:hover{background:#ffd2bf}
nav{margin:1rem 0 -1rem;text-align:right}
.poster{text-align:center}.poster svg{display:block;width:min(100%,20rem);height:auto;margin:1.5rem auto}
.poster .url{display:block;overflow-wrap:anywhere}
@media print{
  :root{color-scheme:light}body,section,.poster a{color:#111;background:white}
  header,.screen{display:none}section{border:0}.poster svg{width:90mm}.poster p{color:#111}
}
</style></head><body><main><header><i aria-hidden="true"></i>DJ-Wunschportal</header>${connection}${content}</main>
${script ? '<script src="' + script + '" defer></script>' : ''}</body></html>`;
}
