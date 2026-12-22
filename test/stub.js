// A pretend Apple Music (window.chrome.webview) and pretend lyrics sites (fetch).
"use strict";
window.T = {
  posted: [], listeners: [], files: [], asked: [],
  sites: {},  // host -> (url) => ({ status, json | text }) or a thrown error
  tell(data) { for (const f of T.listeners) f({ data }); },
  reset() { T.sites = {}; T.files = []; T.asked = []; T.tell({ type: "appleFilesChanged" }); },
};
Object.defineProperty(window, "chrome", { configurable: true, value: { webview: {
  addEventListener: (_, f) => T.listeners.push(f),
  postMessage(m) {
    T.posted.push(m);
    if (m.type === "appleFiles") setTimeout(() => T.tell({ type: m.type, id: m.id, files: T.files.map(({ json, ...f }) => f) }));
    if (m.type === "appleFile") setTimeout(() => T.tell({ type: m.type, id: m.id, json: T.files.find((f) => f.path === m.path)?.json ?? null }));
  },
} } });
const realFetch = window.fetch.bind(window);
window.fetch = async (url, options) => {
  const target = new URL(url, location.href);
  if (target.host === location.host) return realFetch(url, options);
  T.asked.push(target.href);
  const empty = { "lrc.red": { results: [] }, "lyricsplus.binimum.org": { results: [] }, "lrclib.net": [], "itunes.apple.com": { results: [] } };
  const answer = T.sites[target.host] ? await T.sites[target.host](target) : { json: empty[target.host] };
  if (answer === "offline") throw new TypeError("Failed to fetch");
  return new Response(answer.text ?? JSON.stringify(answer.json), { status: answer.status || 200 });
};
// Keeps hold of the lyrics component, so a test can ask it for its clock.
let makeComponent;
Object.defineProperty(window, "AmlLyricsComponent", { configurable: true, set(make) { makeComponent = (env) => (T.component = make(env)); }, get: () => makeComponent });
