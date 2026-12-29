import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = path.resolve("show.txt");
fs.writeFileSync("h.ps1", `param($u)
Add-Type @"
using System; using System.Runtime.InteropServices;
public class S { [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct SI { public int cb; public string r, d, t; public int x,y,xs,ys,xc,yc,fa,flags; public short show, r2; public IntPtr p, a, b, c; }
[DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern void GetStartupInfoW(out SI s); }
"@
$s = New-Object S+SI; [S]::GetStartupInfoW([ref]$s)
"flags=$($s.flags) show=$($s.show) url=$u" | Out-File -Append -Encoding ascii '${log}'
`);
fs.writeFileSync("w.ps1", `Add-Type @"
using System; using System.Runtime.InteropServices;
public class W { [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll")] public static extern IntPtr FindWindowW([MarshalAs(UnmanagedType.LPWStr)] string c, [MarshalAs(UnmanagedType.LPWStr)] string t); }
"@
$h = [W]::FindWindowW([NullString]::Value, "Character Map"); "charmap window=$h visible=$([W]::IsWindowVisible($h))"`);
const ps = `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
const url = "https://create-db.invalid/claim?projectID=proj_x&utm_source=create-db&utm_medium=cli";
const cli = path.resolve("../packages/create-db/dist/cli.mjs");
const sp = (hide) => spawnSync(ps, ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:U"], { stdio: "ignore", windowsHide: hide, env: { ...process.env, U: url } }).status;
const rd = (hide) => spawnSync("rundll32", ["url.dll,FileProtocolHandler", url], { stdio: "ignore", windowsHide: hide }).status;
const ways = {
  "claim --open": () => spawnSync("node", [cli, "claim", "proj_x", "--open", "--json"], { encoding: "utf8", env: { ...process.env, DO_NOT_TRACK: "1", CLAIM_DB_WORKER_URL: "https://create-db.invalid" } }).status,
  "Start-Process hide": () => sp(true), "Start-Process": () => sp(false), "rundll32 hide": () => rd(true), "rundll32": () => rd(false),
};
const handler = (cmd) => { for (const s of ["http", "https", "MSEdgeHTM"]) { const k = `HKCU\\Software\\Classes\\${s}`; spawnSync("reg", ["add", k, "/v", "URL Protocol", "/d", "", "/f"]); spawnSync("reg", ["add", `${k}\\shell\\open\\command`, "/ve", "/d", cmd, "/f"]); } };
handler(`"${ps}" -NoProfile -ExecutionPolicy Bypass -File "${path.resolve("h.ps1")}" "%1"`);
for (const [n, f] of Object.entries(ways)) { fs.rmSync(log, { force: true }); const st = f(); await sleep(4000); console.log("STARTUP", n, st, fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim() : "nothing"); }
handler(`"${process.env.SystemRoot}\\System32\\charmap.exe"`);
for (const [n, f] of Object.entries(ways)) { spawnSync("taskkill", ["/F", "/IM", "charmap.exe"]); await sleep(500); const st = f(); await sleep(2000); console.log("GUI", n, st, spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "w.ps1"], { encoding: "utf8" }).stdout.trim()); }
