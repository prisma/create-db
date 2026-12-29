import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
const win = process.platform === "win32";
const ID = "proj_ye1b134dj0bksfrcn4ldvd1m";
const file = fs.readdirSync(".").find((f) => f.endsWith(".tgz"));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "probe-"));
fs.copyFileSync(file, path.join(box, file));
fs.writeFileSync(path.join(box, "package.json"), "{}");
const tgz = "./" + file;
const hits = [];
const server = http.createServer((q, r) => {
  if (!q.url.includes("favicon")) hits.push({ url: q.url, ua: q.headers["user-agent"] });
  if (q.url.startsWith("/api/status")) {
    r.writeHead(200, { "content-type": "application/json" });
    return r.end(JSON.stringify({ state: "claimed_or_deleted", outcome: "deleted" }));
  }
  r.end("<h1>claim</h1>");
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function run(cmd, args, opts = {}) {
  return new Promise((ok) => {
    const t = Date.now();
    const p = spawn(cmd, args, { ...opts, env: { ...process.env, CREATE_DB_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1", ...opts.env } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    const kill = setTimeout(() => p.kill("SIGKILL"), 60000);
    p.on("error", (e) => ok({ code: "ERR " + e.message, out, ms: Date.now() - t }));
    p.on("exit", (code) => { clearTimeout(kill); setTimeout(() => ok({ code, out, ms: Date.now() - t }), 200); });
  });
}
const waitClaim = async (n, ms = 25000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const h = hits.slice(n).find((x) => x.url.startsWith("/claim")); if (h) return h; await sleep(200); }
  return null;
};
const show = (name, r, extra) => console.log(`\n### ${name}\nexit ${r.code} in ${r.ms} ms\n${r.out.trim()}\n${extra ?? ""}`);
const line = (extra = "") => `npx --yes --package=${tgz} create-db claim ${ID} --open ${extra}`;
const shells = win
  ? { cmd: ["cmd", ["/d", "/s", "/c", `"${line()}"`], { windowsVerbatimArguments: true }],
      powershell: ["powershell", ["-NoProfile", "-Command", line()]],
      pwsh: ["pwsh", ["-NoProfile", "-Command", line()]],
      "git bash": ["C:\\Program Files\\Git\\bin\\bash.exe", ["-c", line()]] }
  : { bash: ["bash", ["-c", line()]], zsh: ["zsh", ["-c", line()]] };
for (const [name, [c, a, o]] of process.env.SHELLS ? Object.entries(shells) : []) {
  const n = hits.length;
  const r = await run(c, a, { ...o, cwd: box, env: { CLAIM_DB_WORKER_URL: base } });
  const h = await waitClaim(n);
  show(`REAL BROWSER via ${name}`, r, `browser asked for: ${h ? h.url + "\n  UA " + h.ua : "NOTHING"}\nfull link: ${h?.url === `/claim?projectID=${ID}&utm_source=create-db&utm_medium=cli`}`);
}
const ps = (s) => { const r = spawnSync("powershell", ["-NoProfile", "-Command", s], { encoding: "utf8" }); return (r.stdout + r.stderr).trim(); };
if (win) console.log("windows:", ps("Get-Process | ? { $_.MainWindowTitle } | % { $_.Name + ' :: ' + $_.MainWindowTitle }"));
if (win && !process.env.SHELLS) {
  const cli = path.resolve("../packages/create-db/dist/cli.mjs");
  const claim = (env) => run("node", [cli, "claim", ID, "--open", "--json"], { env });
  for (const k of ["HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice", "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice", "HKCR\\http\\shell\\open\\command", "HKCR\\https\\shell\\open\\command"])
    console.log("reg", k, "\n", spawnSync("reg", ["query", k, "/s"], { encoding: "utf8" }).stdout || "none");
  const r = await claim({ CLAIM_DB_WORKER_URL: "https://create-db.invalid" });
  await sleep(4000);
  show("HTTPS, process list", r, ps("Get-CimInstance Win32_Process | ? { $_.CommandLine -like '*create-db.invalid*' -and $_.Name -notlike 'powershell*' } | select -first 3 | % { $_.Name + ' :: ' + $_.CommandLine }"));
  // stand-in handler
  const rec = path.resolve("rec.txt");
  fs.writeFileSync("rec.mjs", `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(rec)}, JSON.stringify(process.argv.slice(2)) + "\\n");`);
  const setHandler = (cmdline) => { for (const s of ["http", "https", "MSEdgeHTM"]) { const k = `HKCU\\Software\\Classes\\${s}`; spawnSync("reg", ["add", k, "/v", "URL Protocol", "/d", "", "/f"]); console.log(spawnSync("reg", ["add", `${k}\\shell\\open\\command`, "/ve", "/d", cmdline, "/f"], { encoding: "utf8" }).stdout.trim()); } };
  const url = "https://create-db.invalid/claim?projectID=proj_x&utm_source=a+b%26c%23d%PATH%&utm_medium=cli";
  const openers = {
    rundll32: ["rundll32", ["url.dll,FileProtocolHandler", url]],
    "cmd start quoted": ["cmd", ["/d", "/s", "/c", `"start "" "${url}""`], { windowsVerbatimArguments: true }],
    "cmd start old": ["cmd", ["/c", "start", "", url]],
    powershell: ["powershell", ["-NoProfile", "-NonInteractive", "-Command", `Start-Process '${url}'`]],
    explorer: ["explorer", [url]],
  };
  const all = async (label) => {
    fs.rmSync(rec, { force: true });
    show(`${label}: claim --open --json`, await claim({ CLAIM_DB_WORKER_URL: "https://create-db.invalid" }));
    await sleep(2500);
    console.log("recorded:", fs.existsSync(rec) ? fs.readFileSync(rec, "utf8").trim() : "nothing");
    for (const [n, [c, a, o]] of Object.entries(openers)) {
      fs.rmSync(rec, { force: true });
      const t = Date.now();
      const r = spawnSync(c, a, { ...o, encoding: "utf8", timeout: 15000, killSignal: "SIGKILL" });
      const ms = Date.now() - t;
      await sleep(2500);
      console.log(`-- ${label} / ${n}: status ${r.status} ${r.error?.message ?? ""} ${ms} ms | ${(r.stderr ?? "").trim().slice(0, 200)}\n   recorded: ${fs.existsSync(rec) ? fs.readFileSync(rec, "utf8").trim() : "nothing"}`);
    }
    console.log("windows:", ps("Get-Process | ? { $_.MainWindowTitle } | % { $_.Name + ' :: ' + $_.MainWindowTitle }"));
  };
  setHandler(`"${process.execPath}" "${path.resolve("rec.mjs")}" "%1"`);
  await all("STAND-IN");
  setHandler(`"C:\\nope\\missing.exe" "%1"`);
  await all("MISSING BROWSER");
  for (const s of ["http", "https", "MSEdgeHTM"]) spawnSync("reg", ["delete", `HKCU\\Software\\Classes\\${s}`, "/f"]);
  for (const k of ["HKLM\\Software\\Classes\\MSEdgeHTM", "HKLM\\Software\\Classes\\http\\shell", "HKLM\\Software\\Classes\\https\\shell", "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice", "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice"]) { const r = spawnSync("reg", ["delete", k, "/f"], { encoding: "utf8" }); console.log(k, r.status, r.stderr.trim()); }
  await all("NO ASSOCIATION");
} else {
  for (const u of ["nosuchscheme://x?a=1&b=2"]) { const r = spawnSync("open", [u], { encoding: "utf8" }); console.log("mac open unknown scheme:", r.status, r.stderr); }
  const n = hits.length; const r = spawnSync("open", ["-a", "NoSuchBrowser", base], { encoding: "utf8" }); console.log("mac missing app:", r.status, r.stderr, hits.length - n);
}
process.exit(0);
