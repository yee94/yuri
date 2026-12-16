// The outer document contains no model markup. The child has an opaque
// origin, no forms/popups/top navigation and inherits the parent's CSP.
export function sandboxDocument(source: string) {
  const escaped = source.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const policy = "default-src 'none'; frame-src about:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;background:white}iframe{border:0;width:100%;height:100vh;display:block}</style>
<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${escaped}"></iframe>`;
}
