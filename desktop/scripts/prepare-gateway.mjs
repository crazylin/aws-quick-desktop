// Stages the (unmodified) upstream gateway + a Node runtime into src-tauri/resources.
// Upstream clone lives in ../src_repo and is never modified; building happens in build/gateway-src.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..");
const upstream = path.resolve(desktop, "../src_repo");
const stage = path.join(desktop, "build", "gateway-src");
const resRoot = path.join(desktop, "src-tauri", "resources");

// fs.cpSync crashes silently (exit 127) on this Windows setup, so copy manually.
function copyDir(src, dst, filter) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const sp = path.join(src, e.name);
    const dp = path.join(dst, e.name);
    if (filter && !filter(sp)) continue;
    if (e.isDirectory()) copyDir(sp, dp, filter);
    else fs.copyFileSync(sp, dp);
  }
}

function run(cmd, args, cwd) {
  console.log(`\n> ${cmd} ${args.join(" ")}   (cwd=${cwd})`);
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: true });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.status})`);
}

const [maj, min] = process.versions.node.split(".").map(Number);
if (maj < 22 || (maj === 22 && min < 13)) throw new Error(`Node >=22.13 required, got ${process.version}`);
if (!fs.existsSync(path.join(upstream, "package.json"))) throw new Error(`missing upstream clone: ${upstream}`);

// 1. copy upstream sources (no .git / node_modules / dist) into staging
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
copyDir(upstream, stage, (src) => {
  const rel = path.relative(upstream, src).split(path.sep)[0];
  return ![".git", "node_modules", "dist"].includes(rel);
});

// 2. install + build + prune dev deps
run("npm", ["ci"], stage);
run("npm", ["run", "build"], stage);
run("npm", ["prune", "--omit=dev"], stage);

// 3. stage resources
fs.rmSync(resRoot, { recursive: true, force: true });
const gw = path.join(resRoot, "gateway");
fs.mkdirSync(gw, { recursive: true });
for (const name of ["dist", "node_modules"]) copyDir(path.join(stage, name), path.join(gw, name));
for (const name of ["package.json", "package-lock.json", "LICENSE"]) {
  if (fs.existsSync(path.join(stage, name))) fs.copyFileSync(path.join(stage, name), path.join(gw, name));
}
fs.mkdirSync(path.join(resRoot, "node"), { recursive: true });
const nodeName = process.platform === "win32" ? "node.exe" : "node";
const nodeDst = path.join(resRoot, "node", nodeName);
fs.copyFileSync(process.execPath, nodeDst);
if (process.platform !== "win32") fs.chmodSync(nodeDst, 0o755);

const entry = path.join(gw, "dist", "src", "bootstrap.js");
if (!fs.existsSync(entry)) throw new Error(`build output missing: ${entry}`);
console.log(`\nOK  gateway staged -> ${gw}\n    node ${process.version} -> ${nodeDst}`);
