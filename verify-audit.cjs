#!/usr/bin/env node
/**
 * verify-audit.cjs — 把一轮代码审计里修掉的缺陷钉成契约。
 *
 * 为什么单独成一个脚本：这些都不是「布局对不对」而是「数据与安全边界」，
 * 混进 drag/window 探针里会被几何断言淹没，改坏了也不容易一眼看出。
 *
 * 覆盖 8 条（编号对应审计报告）：
 *   1 设置页草稿不被父级重渲染清空（ref 身份稳定 + 同节点不重置）
 *   2 pointercancel 不提交排序
 *   3 上报地址剥掉 query/fragment；宿主端落盘也剥一次
 *   4 url 动作只放行 http/https/mailto
 *   5 点击抑制只吞被拖容器内那一次
 *   6 摘掉的 data-modal-autofocus 要还回去
 *   7 关拖动开关时清掉 will-change 残留
 *   8 条目 id 去重 + 数量上限
 *
 * 用法：node verify-audit.cjs
 */

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const HERE = __dirname;
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail === undefined ? "" : "  " + JSON.stringify(detail)));
}

// ---------------------------------------------------------------- 静态契约
// 这些用源码扫描就够：它们要保证的是「这段逻辑还在」，不是运行时行为。
const CLIENT = fs.readFileSync(path.join(HERE, "client.js"), "utf8");
const DRAG = fs.readFileSync(path.join(HERE, "client.drag.js"), "utf8");
const SETTINGS = fs.readFileSync(path.join(HERE, "client.settings.js"), "utf8");
const WINDOW = fs.readFileSync(path.join(HERE, "client.window.js"), "utf8");
const HOST = fs.readFileSync(path.join(HERE, "index.mjs"), "utf8");

check(
  "④ url 白名单存在且只含三种协议",
  /SAFE_URL_PROTOCOLS\s*=\s*\["http:",\s*"https:",\s*"mailto:"\]/.test(CLIENT),
  "SAFE_URL_PROTOCOLS"
);
check(
  "④ sanitizeEntry 走 safeUrl 而不是原样保留",
  /type === "url"\)\s*action\.url = safeUrl\(a\.url\)/.test(CLIENT),
  "sanitizeEntry"
);
check(
  "④ runEntry 打开前再校验一次（拦旧数据）",
  /const target = safeUrl\(a\.url\);/.test(CLIENT) && /window\.open\(target,/.test(CLIENT),
  "runEntry"
);
check("⑧ 条目 id 去重函数存在并在读写两侧调用", /function dedupeEntries/.test(CLIENT) && (CLIENT.match(/dedupeEntries\(/g) || []).length >= 3, "dedupeEntries");
check("⑧ 条目数量上限存在", /const MAX_ENTRIES = 60/.test(CLIENT) && /MAX_ENTRIES: MAX_ENTRIES/.test(CLIENT), "MAX_ENTRIES");
check("③ 上报地址只取 origin + pathname", /function reportHref\(\)/.test(CLIENT) && /href: reportHref\(\)/.test(CLIENT), "reportHref");
check("③ 宿主端也剥一次 query（不信任对端）", /function stripUrlQuery/.test(HOST) && /payload\.href = stripUrlQuery\(payload\.href\)/.test(HOST), "stripUrlQuery");
check("③ DEV 落盘文件仅本人可读", /mode: FILE_MODE/.test(HOST) && /FILE_MODE = 0o600/.test(HOST), "FILE_MODE");
check("③ 卸载时清掉带凭据的落盘文件", /function removeDevArtifacts/.test(HOST) && /connCtx\.effect\(\(\) => removeDevArtifacts\)/.test(HOST), "removeDevArtifacts");
check("② pointercancel 走取消而不是提交", /event\.type === "pointercancel"/.test(DRAG) && /endDrag\(state, !cancelled\)/.test(DRAG), "onDragPointerUp");
check("⑤ 点击抑制带作用域参数", /function suppressNextClick\(scope\)/.test(DRAG) && /suppressNextClick\(state\.container\)/.test(DRAG), "suppressNextClick");
check("⑥ 记录并还原 data-modal-autofocus", /__dsrAutofocusStolen/.test(WINDOW) && /function restoreAutofocusAttr/.test(WINDOW) && /restoreAutofocusAttr\(\);/.test(WINDOW), "restoreAutofocusAttr");
check("⑦ 关拖动开关时清 will-change 残留", /cancelSettle\(\);\s*\n\s*clearDraggingAttr\(\);/.test(WINDOW), "onFeaturesChanged");
check("① ref 回调提到模块作用域（身份稳定）", /function settingsHostRef\(node\)/.test(SETTINGS) && /ref: settingsHostRef/.test(SETTINGS), "settingsHostRef");
check("① 同节点不重置草稿（区分 seen 与 host）", /let settingsHostSeen = null/.test(SETTINGS) && /if \(node === settingsHostSeen\)/.test(SETTINGS), "settingsHostSeen");

// ------------------------------------------------------ 运行时：条目白名单
// 用最小 DOM 桩把 client.js 拉起来，直接对 sanitizeEntry / loadEntries 下手。
function makeSandbox() {
  const STORE = new Map();
  class Stub {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.childNodes = [];
      this.parentElement = null;
      this.style = { setProperty() {}, removeProperty() {}, getPropertyValue: () => "" };
      this.attrs = new Map();
      this._classes = new Set();
      this.dataset = {};
      this.textContent = "";
      this.classList = {
        add: (...cs) => cs.forEach((c) => this._classes.add(c)),
        remove: (...cs) => cs.forEach((c) => this._classes.delete(c)),
        contains: (c) => this._classes.has(c),
        toString: () => Array.from(this._classes).join(" "),
      };
    }
    get children() {
      return this.childNodes.filter((n) => n instanceof Stub);
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get className() {
      return Array.from(this._classes).join(" ");
    }
    set className(v) {
      this._classes = new Set(String(v).split(/\s+/).filter(Boolean));
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === "class") this.className = v;
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    hasAttribute(k) {
      return this.attrs.has(k);
    }
    removeAttribute(k) {
      this.attrs.delete(k);
    }
    appendChild(n) {
      if (n.parentElement) n.parentElement.removeChild(n);
      this.childNodes.push(n);
      n.parentElement = this;
      return n;
    }
    prepend(n) {
      if (n.parentElement) n.parentElement.removeChild(n);
      this.childNodes.unshift(n);
      n.parentElement = this;
      return n;
    }
    removeChild(n) {
      const i = this.childNodes.indexOf(n);
      if (i >= 0) this.childNodes.splice(i, 1);
      n.parentElement = null;
      return n;
    }
    remove() {
      if (this.parentElement) this.parentElement.removeChild(this);
    }
    contains(n) {
      let cur = n;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    addEventListener() {}
    removeEventListener() {}
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    closest() {
      return null;
    }
    matches() {
      return false;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 0, height: 0 };
    }
    focus() {}
    click() {}
  }
  const body = new Stub("body");
  const head = new Stub("head");
  const document = {
    createElement: (t) => new Stub(t),
    createTextNode: (t) => {
      const n = new Stub("#text");
      n.textContent = t;
      return n;
    },
    createDocumentFragment: () => new Stub("#fragment"),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    body,
    head,
    documentElement: new Stub("html"),
  };
  const window = {
    innerWidth: 1440,
    innerHeight: 900,
    document,
    location: { href: "http://127.0.0.1:3080/?token=SECRET-TOKEN#frag", origin: "http://127.0.0.1:3080", pathname: "/" },
    localStorage: {
      getItem: (k) => (STORE.has(k) ? STORE.get(k) : null),
      setItem: (k, v) => STORE.set(k, String(v)),
      removeItem: (k) => STORE.delete(k),
    },
    addEventListener() {},
    removeEventListener() {},
    setTimeout: (fn) => setTimeout(fn, 0),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: (fn) => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => ({ paddingTop: "0px", gridArea: "auto" }),
  };
  const modules = {};
  const sandbox = {
    window,
    document,
    localStorage: window.localStorage,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    Promise,
    Math,
    JSON,
    Date,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    WeakMap,
    Error,
    TypeError,
    URL,
    URLSearchParams,
    fetch: () => Promise.resolve({ ok: false, status: 404 }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame,
    getComputedStyle: window.getComputedStyle,
    Node: Stub,
    Element: Stub,
    HTMLElement: Stub,
    __ModuleLoader__: {
      load(record) {
        modules[record.id] = record;
        // 真宿主加载时会立刻调 factory 建模块；这里同样调一次，
        // 才能让 client.js 顶部的 window.__DSH_RAIL__ = diag 生效。
        try {
          record.__exports = record.factory(function () {
            throw new Error("optional module not available in stub");
          });
        } catch (err) {
          record.__loadError = String(err);
        }
      },
    },
  };
  sandbox.window.__ModuleLoader__ = sandbox.__ModuleLoader__;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(CLIENT, sandbox, { filename: "client.js" });
  return { sandbox, window, document, STORE, modules };
}

const env = makeSandbox();
const diag = env.window.__DSH_RAIL__;
check("内核在桩环境里加载成功并挂出 diag", diag !== null && typeof diag === "object", diag && diag.version);

// ④ url 白名单：把 safeUrl 从源码里摘出来单独跑，避免为了一个纯函数去搭整套内核环境
{
  const src = CLIENT.match(/const SAFE_URL_PROTOCOLS = \[[^\]]*\];[\s\S]*?\n    \}\n/);
  check("④ 能从源码里取出 safeUrl 实现", src !== null, src ? src[0].length + " chars" : null);
  if (src !== null) {
    const ctx = vm.createContext({ URL, window: { location: { href: "http://127.0.0.1:3080/" } } });
    vm.runInContext(src[0] + "\n;globalThis.__safeUrl = safeUrl;", ctx, { filename: "safeUrl.js" });
    const cases = [
      ["https://example.com/a?b=1", "https://example.com/a?b=1"],
      ["javascript:alert(1)", ""],
      ["data:text/html,<script>alert(1)</script>", ""],
      ["mailto:a@b.c", "mailto:a@b.c"],
      ["  http://example.com  ", "http://example.com"],
      ["file:///C:/Windows/System32/calc.exe", ""],
      ["", ""],
      [null, ""],
    ];
    const got = cases.map((c) => ctx.__safeUrl(c[0]));
    check(
      "④ 只放行 http/https/mailto，其余置空",
      cases.every((c, i) => got[i] === c[1]),
      { want: cases.map((c) => c[1]), got }
    );
  }
}

// ⑧ id 去重：同样把 dedupeEntries 摘出来跑
{
  const src = CLIENT.match(/function dedupeEntries\(list\) \{[\s\S]*?\n    \}\n/);
  check("⑧ 能从源码里取出 dedupeEntries 实现", src !== null, src ? src[0].length + " chars" : null);
  if (src !== null) {
    const ctx = vm.createContext({ Set, Math, String, Array });
    vm.runInContext(src[0] + "\n;globalThis.__dedupe = dedupeEntries;", ctx, { filename: "dedupe.js" });
    const input = [
      { id: "same", icon: "•", label: "a", action: { type: "prompt", text: "x" } },
      { id: "same", icon: "•", label: "b", action: { type: "prompt", text: "y" } },
      { id: "same", icon: "•", label: "c", action: { type: "prompt", text: "z" } },
    ];
    const out = ctx.__dedupe(input);
    const ids = out.map((e) => e.id);
    check("⑧ 重复 id 被拆成互不相同", new Set(ids).size === 3, { ids });
    check("⑧ 去重不丢条目、不改内容", out.length === 3 && out[1].label === "b" && out[2].label === "c", { labels: out.map((e) => e.label) });
  }
}

// ⑧ 数量上限：塞 200 条，读进来必须只剩 60
{
  const many = [];
  for (let i = 0; i < 200; i += 1) many.push({ id: "m" + i, icon: "•", label: "m" + i, action: { type: "prompt", text: "t" } });
  const env4 = makeSandbox();
  env4.STORE.set("dsh-sidebar-rail.custom.v1", JSON.stringify(many));
  // 条目只在 apply(ctx) 里读盘，必须走真实入口才能触发 loadEntries
  const exports4 = env4.modules["dsh-sidebar-rail"] && env4.modules["dsh-sidebar-rail"].__exports;
  check("⑧ 内核导出 apply()", exports4 !== undefined && typeof exports4.apply === "function", exports4 ? Object.keys(exports4) : null);
  if (exports4 && typeof exports4.apply === "function") {
    try {
      exports4.apply({ slots: null, get: () => null, effect: () => {}, inject: () => {} });
    } catch (err) {
      // apply 在桩环境里可能因缺 DOM 能力抛错，但 loadEntries 在它前面已经跑过
    }
    check("⑧ 超过 60 条的条目被截断", env4.window.__DSH_RAIL__.entries === 60, { entries: env4.window.__DSH_RAIL__.entries });
  }
}

// ③ 上报地址不含令牌
{
  const body = JSON.stringify({ href: "http://127.0.0.1:3080/?token=SECRET#x" });
  check("③ 源码里不再直接上报 window.location.href", !/href: String\(window\.location/.test(CLIENT), "client.js");
  check("③ 宿主端剥 query 的实现在 index.mjs", /parsed\.origin \+ \(parsed\.pathname/.test(HOST), "index.mjs");
}

const failed = results.filter((r) => !r.ok);
console.log("\n" + (failed.length === 0 ? "ALL PASS (" + results.length + " checks)" : "FAILED " + failed.length + " / " + results.length));
fs.writeFileSync(path.join(HERE, "verify-audit-result.json"), JSON.stringify(results, null, 2), "utf8");
process.exit(failed.length === 0 ? 0 : 1);
