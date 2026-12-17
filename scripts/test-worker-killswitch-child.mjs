#!/usr/bin/env node
// Child pentru test-worker-killswitch.mjs: ruleaza price-alert-worker.mjs CA MAIN, cu fetch stubuit
// (numara orice apel extern) si console.log capturat. Dupa ~1.5 s tipareste o linie RESULT si NU
// iese singur: cu alertele oprite worker-ul trebuie sa ramana in viata (parintele il omoara la timeout).
// Fara retea reala — orice fetch e interceptat.
const WORKER_URL = new URL("./price-alert-worker.mjs", import.meta.url).href;

const calls = [];
globalThis.fetch = async (url) => {
  calls.push(String(url).replace(/bot[^/]+\//, "bot***/")); // nu tiparim token-ul (fals) din URL
  return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }), text: async () => "" };
};
const logs = [];
const origLog = console.log;
console.log = (...a) => logs.push(a.join(" "));
process.argv[1] = WORKER_URL.slice("file://".length); // isMain portabil (Windows/POSIX)

await import(WORKER_URL);

setTimeout(() => {
  process.stdout.write("RESULT " + JSON.stringify({ fetchCalls: calls, logs }) + "\n");
  origLog.call(console, "child-reported");
  // Intentionat fara process.exit: verificam ca worker-ul tine procesul in viata.
}, 1500);
