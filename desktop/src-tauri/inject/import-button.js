/* AWS Quick Desktop: injected import button (shell-only; upstream gateway code is untouched).
 * Converts common account-file formats to the gateway's native credential format and posts them to the
 * gateway's own /v1/admin/keys/import-json using the already-logged-in admin session. Secrets are never displayed. */
(function () {
  "use strict";

  function b64url(str) {
    var bytes = new TextEncoder().encode(str), bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function hostOf(v) {
    var s = String(v || "").trim();
    if (!s) return "";
    try { return new URL(/^https?:\/\//i.test(s) ? s : "https://" + s).host.replace(/:443$/, ""); } catch (e) { return ""; }
  }

  // One account object -> {apiKey,...} or null
  function toCredential(a, label) {
    if (typeof a === "string") {
      var t = a.trim();
      if (!t) return null;
      if (t.charAt(0) === "{" || t.charAt(0) === "[") { try { return toCredential(JSON.parse(t), label); } catch (e) { return null; } }
      return { apiKey: t };
    }
    if (!a || typeof a !== "object") return null;
    if (typeof a.apiKey === "string" && a.apiKey.trim()) {
      var c0 = { apiKey: a.apiKey };
      ["label", "enabled", "proxyUrl", "chatAgentId", "group", "email"].forEach(function (k) { if (a[k] !== undefined) c0[k] = a[k]; });
      if (!c0.label && typeof c0.email === "string" && c0.email.indexOf("@") > 0) c0.label = c0.email;
      return c0;
    }
    var clientId = a.client_id || a.clientId, clientSecret = a.client_secret || a.clientSecret;
    var refresh = a.refresh_token || a.refreshToken, access = a.access_token || a.accessToken;
    var ws = hostOf(a.tenant_url || a.tenantUrl || a.wsHost || a.ws_host);
    if (!clientId || !clientSecret || !refresh || !ws) return null;
    var exp = a.access_token_expiry !== undefined ? a.access_token_expiry : (a.expiresAt !== undefined ? a.expiresAt : a.expires_at);
    var obj = {
      region: a.region || "us-east-1",
      issuerUrl: a.issuer_url || a.issuerUrl || "",
      wsHost: ws, clientId: clientId, clientSecret: clientSecret, refreshToken: refresh
    };
    if (access) obj.accessToken = access;
    if (typeof exp === "number" && isFinite(exp)) obj.expiresAt = exp < 1e12 ? Math.round(exp * 1000) : exp;
    if (a.email) obj.email = a.email;
    if (a.name) obj.name = a.name;
    var out = { apiKey: "oauth:" + b64url(JSON.stringify(obj)) };
    if (a.label) out.label = a.label;
    else if (typeof a.email === "string" && a.email.indexOf("@") > 0) out.label = a.email;
    if (a.email) out.email = a.email;
    return out;
  }

  // Parsed JSON value / text -> [credential]
  function collect(value, label, acc) {
    if (Array.isArray(value)) { value.forEach(function (v, i) { collect(v, label, acc); }); return acc; }
    if (value && typeof value === "object") {
      var list = value.accounts || value.credentials;
      if (Array.isArray(list) && !value.apiKey) { list.forEach(function (v) { collect(v, label, acc); }); return acc; }
    }
    var c = toCredential(value, label);
    if (c) acc.push(c);
    return acc;
  }

  function parseText(text, label) {
    var acc = [], t = String(text || "").trim();
    if (!t) return acc;
    try { collect(JSON.parse(t), label, acc); return acc; } catch (e) { /* not a single JSON doc */ }
    // otherwise: one credential per line (oauth:... / cURL / token)
    t.split(/\r?\n/).forEach(function (line) { var c = toCredential(line); if (c) acc.push(c); });
    return acc;
  }

  // Minimal ZIP reader (stored + deflate) using the browser's DecompressionStream.
  async function unzip(buf) {
    var dv = new DataView(buf), u8 = new Uint8Array(buf), files = [];
    var eocd = -1;
    for (var i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) { if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; } }
    if (eocd < 0) throw new Error("不是有效的 zip 文件");
    var count = dv.getUint16(eocd + 10, true), p = dv.getUint32(eocd + 16, true);
    for (var n = 0; n < count; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      var method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      var nl = dv.getUint16(p + 28, true), el = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), lho = dv.getUint32(p + 42, true);
      var name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl));
      p += 46 + nl + el + cl;
      if (/\/$/.test(name)) continue;
      var lnl = dv.getUint16(lho + 26, true), lel = dv.getUint16(lho + 28, true), start = lho + 30 + lnl + lel;
      var data = u8.subarray(start, start + csize), bytes;
      if (method === 0) bytes = data;
      else if (method === 8) {
        var ds = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        bytes = new Uint8Array(await new Response(ds).arrayBuffer());
      } else continue;
      files.push({ name: name, text: new TextDecoder().decode(bytes) });
    }
    return files;
  }

  async function readFile(file) {
    var base = file.name.replace(/\.[^.]+$/, ""), out = [];
    if (/\.zip$/i.test(file.name)) {
      var entries = await unzip(await file.arrayBuffer());
      entries.forEach(function (e) {
        if (/\.(json|txt)$/i.test(e.name)) parseText(e.text, e.name.replace(/^.*\//, "").replace(/\.[^.]+$/, "")).forEach(function (c) { out.push(c); });
      });
    } else {
      parseText(await file.text(), base).forEach(function (c) { out.push(c); });
    }
    return out;
  }

  var api = { toCredential: toCredential, collect: collect, parseText: parseText, unzip: unzip, readFile: readFile };
  if (typeof module !== "undefined" && module.exports) { module.exports = api; return; }

  // ---------------- UI (WebView only) ----------------
  if (window.top !== window) return;
  function onDashboard() { return location.hostname === "127.0.0.1" && /\/dashboard/.test(location.pathname); }

  var CSS = [
    ".aqd-fab{position:fixed;right:22px;bottom:22px;z-index:2147483000;display:flex;align-items:center;gap:8px;padding:11px 18px;border:1px solid var(--border-strong,#34343c);border-radius:999px;background:var(--cta-bg,#f4f4f5);color:var(--cta-fg,#09090b);font:600 13px/1 'Segoe UI','Microsoft YaHei',sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.28);cursor:pointer;transition:transform .15s,box-shadow .15s,background .15s}",
    ".aqd-fab:hover{transform:translateY(-1px);box-shadow:0 12px 30px rgba(0,0,0,.36);background:var(--cta-hover,#dcdce0)}",
    ".aqd-fab svg{width:16px;height:16px;flex:none}",
    ".aqd-mask{position:fixed;inset:0;z-index:2147483001;background:rgba(0,0,0,.5);-webkit-backdrop-filter:blur(5px);backdrop-filter:blur(5px);display:flex;align-items:center;justify-content:center;animation:aqd-fade .16s ease-out}",
    ".aqd-box{width:min(580px,92vw);max-height:88vh;display:flex;flex-direction:column;background:var(--panel,#111113);color:var(--fg,#f4f4f5);border:1px solid var(--border-strong,#34343c);border-radius:16px;box-shadow:0 28px 80px rgba(0,0,0,.5);font:14px/1.55 'Segoe UI','Microsoft YaHei',sans-serif;animation:aqd-pop .18s ease-out;overflow:hidden}",
    ".aqd-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:20px 22px 4px}",
    ".aqd-title{font-size:18px;font-weight:700;letter-spacing:.2px}",
    ".aqd-sub{color:var(--fg-muted,#a1a1aa);font-size:12.5px;margin-top:3px}",
    ".aqd-x{flex:none;width:30px;height:30px;border:0;border-radius:8px;background:transparent;color:var(--fg-muted,#a1a1aa);font-size:20px;line-height:1;cursor:pointer;transition:background .12s,color .12s}",
    ".aqd-x:hover{background:var(--panel-hover,#18181b);color:var(--fg,#f4f4f5)}",
    ".aqd-body{padding:14px 22px 6px;overflow:auto}",
    ".aqd-drop{display:flex;flex-direction:column;align-items:center;gap:6px;border:1.5px dashed var(--border-strong,#34343c);border-radius:12px;background:var(--subtle,#161619);padding:24px 16px;text-align:center;cursor:pointer;transition:border-color .15s,background .15s}",
    ".aqd-drop:hover,.aqd-drop.aqd-on{border-color:var(--ok,#10b981);background:rgba(16,185,129,.08)}",
    ".aqd-drop svg{width:34px;height:34px;color:var(--fg-muted,#a1a1aa);transition:color .15s,transform .15s}",
    ".aqd-drop:hover svg,.aqd-drop.aqd-on svg{color:var(--ok,#10b981);transform:translateY(-2px)}",
    ".aqd-drop b{font-size:14px;font-weight:600}",
    ".aqd-drop span{color:var(--fg-faint,#8e8e98);font-size:12px}",
    ".aqd-files{display:flex;flex-direction:column;gap:6px;margin-top:12px}",
    ".aqd-file{display:flex;align-items:center;gap:10px;padding:8px 10px 8px 12px;border:1px solid var(--border,#242429);border-radius:10px;background:var(--subtle,#161619);animation:aqd-fade .15s ease-out}",
    ".aqd-file .aqd-dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--ok,#10b981)}",
    ".aqd-file.aqd-bad .aqd-dot{background:var(--err,#ef4444)}",
    ".aqd-file .aqd-fname{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}",
    ".aqd-file .aqd-fmeta{flex:none;font-size:12px;color:var(--fg-muted,#a1a1aa)}",
    ".aqd-file.aqd-bad .aqd-fmeta{color:var(--err,#ef4444)}",
    ".aqd-file button{flex:none;width:24px;height:24px;border:0;border-radius:6px;background:transparent;color:var(--fg-faint,#8e8e98);cursor:pointer;font-size:15px;line-height:1}",
    ".aqd-file button:hover{background:var(--panel-hover,#18181b);color:var(--fg,#f4f4f5)}",
    ".aqd-more{margin-top:12px;border:1px solid var(--border,#242429);border-radius:10px;overflow:hidden}",
    ".aqd-more>button{display:flex;width:100%;align-items:center;justify-content:space-between;padding:9px 12px;border:0;background:transparent;color:var(--fg-muted,#a1a1aa);font:600 12.5px 'Segoe UI','Microsoft YaHei',sans-serif;cursor:pointer}",
    ".aqd-more>button:hover{background:var(--panel-hover,#18181b)}",
    ".aqd-more textarea{display:none;width:100%;height:96px;box-sizing:border-box;resize:vertical;border:0;border-top:1px solid var(--border,#242429);background:var(--bg,#0a0a0b);color:var(--fg,#f4f4f5);padding:10px 12px;font:12px/1.5 Consolas,'Courier New',monospace;outline:none}",
    ".aqd-more.aqd-open textarea{display:block}",
    ".aqd-sum{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:14px 0 4px;min-height:24px;font-size:12.5px;color:var(--fg-muted,#a1a1aa)}",
    ".aqd-sum strong{color:var(--fg,#f4f4f5);font-size:13px}",
    ".aqd-chip{padding:2px 9px;border:1px solid var(--border-strong,#34343c);border-radius:999px;background:var(--subtle,#161619);color:var(--fg,#f4f4f5);font-size:12px}",
    ".aqd-err{margin:10px 0 2px;padding:9px 12px;border:1px solid rgba(239,68,68,.45);border-radius:10px;background:rgba(239,68,68,.1);color:var(--err,#ef4444);font-size:12.5px;word-break:break-word}",
    ".aqd-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:6px 0 4px;animation:aqd-fade .2s ease-out}",
    ".aqd-stat{padding:14px 8px;border:1px solid var(--border,#242429);border-radius:12px;background:var(--subtle,#161619);text-align:center}",
    ".aqd-stat b{display:block;font-size:26px;line-height:1.1;font-weight:700}",
    ".aqd-stat span{font-size:12px;color:var(--fg-muted,#a1a1aa)}",
    ".aqd-stat.aqd-add b{color:var(--ok,#10b981)}",
    ".aqd-stat.aqd-skip b{color:var(--warn,#f59e0b)}",
    ".aqd-foot{display:flex;justify-content:flex-end;gap:10px;padding:14px 22px 18px}",
    ".aqd-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-width:88px;padding:9px 18px;border:1px solid var(--border-strong,#34343c);border-radius:10px;background:var(--panel-hover,#18181b);color:var(--fg,#f4f4f5);font:600 13px/1 'Segoe UI','Microsoft YaHei',sans-serif;cursor:pointer;transition:background .12s,opacity .12s}",
    ".aqd-btn:hover{background:var(--subtle,#161619)}",
    ".aqd-btn.aqd-pri{background:var(--cta-bg,#f4f4f5);color:var(--cta-fg,#09090b);border-color:transparent}",
    ".aqd-btn.aqd-pri:hover{background:var(--cta-hover,#dcdce0)}",
    ".aqd-btn[disabled]{opacity:.45;cursor:not-allowed}",
    ".aqd-spin{width:13px;height:13px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:aqd-rot .7s linear infinite}",
    "@keyframes aqd-fade{from{opacity:0}to{opacity:1}}",
    "@keyframes aqd-pop{from{opacity:0;transform:translateY(8px) scale(.98)}to{opacity:1;transform:none}}",
    "@keyframes aqd-rot{to{transform:rotate(360deg)}}"
  ].join("\n");

  var ICON_UP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4"/><path d="M7 9l5-5 5 5"/><path d="M4 16v3a1 1 0 001 1h14a1 1 0 001-1v-3"/></svg>';

  function h(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
  function ensureStyle() {
    if (document.getElementById("aqd-style")) return;
    var s = document.createElement("style"); s.id = "aqd-style"; s.textContent = CSS; document.head.appendChild(s);
  }

  function mount() {
    if (!onDashboard() || !document.body || document.getElementById("aqd-import-fab")) return;
    ensureStyle();
    var fab = h("button", "aqd-fab");
    fab.id = "aqd-import-fab"; fab.type = "button"; fab.title = "导入账号文件（zip / json）";
    fab.innerHTML = ICON_UP + "<span>导入账号</span>";
    fab.onclick = openModal;
    document.body.appendChild(fab);
  }

  function openModal() {
    ensureStyle();
    var items = [];      // {name, creds, error}
    var pasted = [];     // creds parsed from the textarea
    var busy = false, done = false;

    var mask = h("div", "aqd-mask"), box = h("div", "aqd-box");
    var head = h("div", "aqd-head"), ht = h("div");
    ht.appendChild(h("div", "aqd-title", "导入账号"));
    ht.appendChild(h("div", "aqd-sub", "支持 .zip / .json，可一次导入多个文件。令牌不会显示在页面上。"));
    var x = h("button", "aqd-x", "×"); x.type = "button"; x.title = "关闭 (Esc)";
    head.appendChild(ht); head.appendChild(x);

    var body = h("div", "aqd-body");
    var input = document.createElement("input"); input.type = "file"; input.multiple = true; input.accept = ".zip,.json,.txt"; input.style.display = "none";
    var drop = h("div", "aqd-drop");
    drop.innerHTML = ICON_UP;
    drop.appendChild(h("b", "", "拖入文件，或点击选择"));
    drop.appendChild(h("span", "", "识别 {accounts:[…]}、网关原生 {credentials:[…]} 和 oauth: 字符串"));
    var list = h("div", "aqd-files");
    var more = h("div", "aqd-more"), moreBtn = h("button", "", ""), ta = document.createElement("textarea");
    moreBtn.type = "button";
    moreBtn.innerHTML = "<span>或直接粘贴文本</span><span class='aqd-arrow'>▾</span>";
    ta.placeholder = "粘贴 JSON 或 oauth:…（一行一个）"; ta.spellcheck = false;
    more.appendChild(moreBtn); more.appendChild(ta);
    var sum = h("div", "aqd-sum"), errBox = h("div", "aqd-err"); errBox.style.display = "none";
    var result = h("div"); result.style.display = "none";
    [input, drop, list, more, sum, errBox, result].forEach(function (n) { body.appendChild(n); });

    var foot = h("div", "aqd-foot");
    var closeBtn = h("button", "aqd-btn", "关闭"), goBtn = h("button", "aqd-btn aqd-pri", "导入");
    closeBtn.type = goBtn.type = "button";
    foot.appendChild(closeBtn); foot.appendChild(goBtn);

    box.appendChild(head); box.appendChild(body); box.appendChild(foot);
    mask.appendChild(box); document.body.appendChild(mask);

    function all() {
      var seen = {}, out = [];
      items.concat([{ creds: pasted }]).forEach(function (it) { it.creds.forEach(function (c) { if (!seen[c.apiKey]) { seen[c.apiKey] = 1; out.push(c); } }); });
      return out;
    }
    function showErr(msg) { errBox.style.display = msg ? "" : "none"; errBox.textContent = msg || ""; }

    function render() {
      list.textContent = "";
      items.forEach(function (it, i) {
        var row = h("div", "aqd-file" + (it.error || !it.creds.length ? " aqd-bad" : ""));
        row.appendChild(h("i", "aqd-dot"));
        row.appendChild(h("div", "aqd-fname", it.name));
        row.appendChild(h("div", "aqd-fmeta", it.error ? "读取失败" : (it.creds.length ? it.creds.length + " 个账号" : "未识别到账号")));
        var rm = h("button", "", "×"); rm.type = "button"; rm.title = "移除"; rm.disabled = busy || done;
        rm.onclick = function () { items.splice(i, 1); render(); };
        row.appendChild(rm); list.appendChild(row);
      });
      var creds = all();
      sum.textContent = "";
      if (creds.length) {
        var s = h("strong", "", "已识别 " + creds.length + " 个账号"); sum.appendChild(s);
        creds.slice(0, 6).forEach(function (c) { sum.appendChild(h("span", "aqd-chip", c.label || "账号")); });
        if (creds.length > 6) sum.appendChild(h("span", "", "等"));
      } else if (!done) {
        sum.textContent = "尚未选择文件";
      }
      var bad = items.filter(function (it) { return it.error; })[0];
      showErr(bad ? bad.name + "：" + bad.error : "");
      if (!busy && !done) {
        goBtn.disabled = !creds.length;
        goBtn.textContent = creds.length ? "导入 " + creds.length + " 个账号" : "导入";
      }
    }

    async function addFiles(fileList) {
      for (var i = 0; i < fileList.length; i++) {
        var f = fileList[i], it = { name: f.name, creds: [], error: "" };
        try { it.creds = await readFile(f); } catch (e) { it.error = e.message || String(e); }
        items.push(it);
      }
      render();
    }

    drop.onclick = function () { if (!busy && !done) input.click(); };
    input.onchange = function () { var fl = Array.prototype.slice.call(input.files); input.value = ""; addFiles(fl); };
    ["dragenter", "dragover"].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add("aqd-on"); }); });
    ["dragleave", "drop"].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove("aqd-on"); }); });
    drop.addEventListener("drop", function (e) { if (!busy && !done && e.dataTransfer) addFiles(Array.prototype.slice.call(e.dataTransfer.files)); });
    // a file dropped outside the zone must not navigate the page away
    mask.addEventListener("dragover", function (e) { e.preventDefault(); });
    mask.addEventListener("drop", function (e) { e.preventDefault(); });
    moreBtn.onclick = function () { more.classList.toggle("aqd-open"); moreBtn.querySelector(".aqd-arrow").textContent = more.classList.contains("aqd-open") ? "▴" : "▾"; if (more.classList.contains("aqd-open")) ta.focus(); };
    ta.oninput = function () { pasted = parseText(ta.value, "pasted"); render(); };

    function close() { document.removeEventListener("keydown", onKey, true); mask.remove(); }
    function onKey(e) { if (e.key === "Escape" && !busy) { e.stopPropagation(); close(); } }
    document.addEventListener("keydown", onKey, true);
    x.onclick = closeBtn.onclick = function () { if (!busy) close(); };
    mask.addEventListener("mousedown", function (e) { if (e.target === mask && !busy) close(); });

    goBtn.onclick = async function () {
      if (done) { location.reload(); return; }
      var creds = all();
      if (!creds.length || busy) return;
      busy = true; showErr("");
      goBtn.disabled = true; closeBtn.disabled = true; x.disabled = true;
      goBtn.textContent = ""; goBtn.appendChild(h("i", "aqd-spin")); goBtn.appendChild(h("span", "", "导入中…"));
      try {
        var res = await fetch(location.pathname.replace(/\/dashboard.*$/, "") + "/v1/admin/keys/import-json", {
          method: "POST", credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Console-CSRF": "1" },
          body: JSON.stringify({ credentials: creds })
        });
        var data = await res.json().catch(function () { return {}; });
        if (res.status === 401) throw new Error("登录已过期或尚未登录，请先登录管理台后重试");
        if (!res.ok) throw new Error((data.error && data.error.message) || ("HTTP " + res.status));
        done = true;
        drop.style.display = list.style.display = more.style.display = sum.style.display = "none";
        result.style.display = ""; result.textContent = "";
        var grid = h("div", "aqd-stats");
        [["新增", data.added || 0, "aqd-add"], ["更新", data.updated || 0, ""], ["跳过", data.skipped || 0, (data.skipped ? "aqd-skip" : "")]].forEach(function (t) {
          var c = h("div", "aqd-stat " + t[2]); c.appendChild(h("b", "", String(t[1]))); c.appendChild(h("span", "", t[0])); grid.appendChild(c);
        });
        result.appendChild(grid);
        if (data.errors && data.errors.length) showErr(data.errors.length + " 个账号出错：" + (data.errors[0].error || ""));
        ht.firstChild.textContent = "导入完成";
        ht.lastChild.textContent = "账号已加入凭证池。请在列表里确认状态是否正常。";
        closeBtn.disabled = false; x.disabled = false; closeBtn.textContent = "稍后";
        goBtn.disabled = false; goBtn.textContent = "刷新列表";
      } catch (e) {
        showErr("导入失败：" + (e.message || e));
        goBtn.disabled = false; closeBtn.disabled = false; x.disabled = false; goBtn.textContent = "重试";
      } finally { busy = false; }
    };

    render();
  }

  function boot() { mount(); new MutationObserver(mount).observe(document.documentElement, { childList: true, subtree: true }); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
})();
