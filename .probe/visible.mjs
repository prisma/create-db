import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.writeFileSync("win.ps1", `
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class W { public delegate bool P(IntPtr h, IntPtr l);
[DllImport("user32.dll")] public static extern bool EnumWindows(P p, IntPtr l);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
public static List<string> L() { var r = new List<string>(); var f = GetForegroundWindow(); EnumWindows((h,l)=>{ uint p; GetWindowThreadProcessId(h, out p); var s=new StringBuilder(200); GetWindowText(h,s,200); if (s.Length>0) r.Add(p+"|visible="+IsWindowVisible(h)+"|min="+IsIconic(h)+"|front="+(h==f)+"|"+s); return true; }, IntPtr.Zero); return r; } }
"@
$e = (Get-Process msedge -ErrorAction SilentlyContinue).Id
"msedge processes: $($e.Count)"
[W]::L() | ? { $e -contains [int]($_.Split('|')[0]) }
`);
const cli = path.resolve("../packages/create-db/dist/cli.mjs");
const url = "https://example.com/claim?a=1&b=2";
const ways = {
  "claim --open": () => spawnSync("node", [cli, "claim", "proj_x", "--open"], { encoding: "utf8", env: { ...process.env, DO_NOT_TRACK: "1", CLAIM_DB_WORKER_URL: "https://create-db.invalid" } }).stdout,
  rundll32: () => spawnSync("rundll32", ["url.dll,FileProtocolHandler", url]).status,
};
for (const round of [1, 2]) for (const [n, f] of Object.entries(ways)) {
  spawnSync("taskkill", ["/F", "/T", "/IM", "msedge.exe"]);
  await sleep(1500);
  console.log(`### ${round} ${n}:`, f());
  await sleep(7000);
  console.log(spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "win.ps1"], { encoding: "utf8" }).stdout);
}
