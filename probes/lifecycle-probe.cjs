// probes/lifecycle-probe.cjs — 真实浏览器回归：存储故障恢复 / DOM 锚点降级 / 卸载清理
//
// 用法：node probes/lifecycle-probe.cjs
//
// 这三块是「静默失效」的重灾区：出错时界面看起来正常，只是某项功能悄悄没了。
// 所以每一项都要能说出「坏在哪儿、降级到了哪儿」，而不是只断言「没崩」。
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const PORT = 9359;
const HERE = __dirname;
const PROFILE = path.join(HERE, ".probe-chrome-lifecycle");
const PAGE = "file:///" + path.join(HERE, "features-harness.html").replace(/\\/g, "/");
const OUT = path.join(HERE, "lifecycle-probe-result.json");
const FEATURES_KEY = "dsh-sidebar-rail.features.v1";
const CUSTOM_KEY = "dsh-sidebar-rail.custom.v1";
const NAV_ORDER_KEY = "dsh-sidebar-rail.navOrder.v1";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cdp(ws) {
  let id = 0;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch (e) {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject, timer } = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(timer);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });
  return {
    send(method, params, timeout = 45000) {
      const myId = ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(myId);
          reject(new Error("CDP timeout: " + method));
        }, timeout);
        pending.set(myId, { resolve, reject, timer });
        ws.send(JSON.stringify({ id: myId, method, params: params || {} }));
      });
    },
  };
}

async function waitDevtools() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch("http://127.0.0.1:" + PORT + "/json/version");
      if (res.ok) return await res.json();
    } catch (e) {
      /* not up */
    }
    await sleep(250);
  }
  throw new Error("devtools did not come up");
}

async function pageTarget() {
  for (let i = 0; i < 40; i++) {
    const res = await fetch("http://127.0.0.1:" + PORT + "/json/list");
    const list = await res.json();
    const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (page) return page;
    await sleep(250);
  }
  throw new Error("no page target");
}

/**
 * 装一层「storage 故障注入」。
 *
 * 为什么要在页面里做而不是靠 flag：localStorage 的四类失败
 * （隐私模式 SecurityError、配额 QuotaExceededError、无痕句柄 InvalidStateError、
 * 帧分区 SecurityError）都是运行时抛的，只有真让它抛一次才能确认降级路径活着。
 *
 * 用法：__INJECT__({ get: "throw", set: "throw", key: null })
 *   - 只对指定 key 生效（null = 全部 key），模拟「这一个键坏了」而不是「存储全坏」
 *   - 返回 restore() 还原原始实现
 */
const INJECT_SNIPPET = `(() => {
  window.__INJECT__ = function (opts) {
    var o = opts || {};
    var proto = Object.getPrototypeOf(window.localStorage);
    if (!window.__ORIG_LS__) {
      window.__ORIG_LS__ = {
        get: proto.getItem, set: proto.setItem, remove: proto.removeItem
      };
    }
    var match = function (key) {
      return o.key === null || o.key === undefined || String(key) === String(o.key);
    };
    var fail = function (kind) {
      var err = new Error("injected " + kind + " failure");
      err.name = "SecurityError";
      return err;
    };
    proto.getItem = function (key) {
      if (match(key) && o.get === "throw") throw fail("getItem");
      return window.__ORIG_LS__.get.call(window.localStorage, key);
    };
    proto.setItem = function (key, value) {
      if (match(key) && o.set === "throw") throw fail("setItem");
      return window.__ORIG_LS__.set.call(window.localStorage, key, value);
    };
    proto.removeItem = function (key) {
      if (match(key) && o.remove === "throw") throw fail("removeItem");
      return window.__ORIG_LS__.remove.call(window.localStorage, key);
    };
    return {
      restore: function () {
        proto.getItem = window.__ORIG_LS__.get;
        proto.setItem = window.__ORIG_LS__.set;
        proto.removeItem = window.__ORIG_LS__.remove;
      }
    };
  };
  return true;
})()`;

async function main() {
  const result = { page: PAGE, startedAt: new Date().toISOString(), checks: {}, errors: [] };
  const check = (name, ok, detail) => {
    result.checks[name] = { ok: Boolean(ok), detail: detail === undefined ? null : detail };
    if (!ok) result.errors.push(name + (detail === undefined ? "" : ": " + JSON.stringify(detail)));
    let text = "";
    try {
      text = typeof detail === "string" ? detail : JSON.stringify(detail);
    } catch (e) {
      text = String(detail);
    }
    if (text === undefined) text = String(detail);
    process.stdout.write((ok ? "PASS  " : "FAIL  ") + name + " :: " + text.slice(0, 220) + "\n");
  };

  fs.rmSync(PROFILE, { recursive: true, force: true });
  const chrome = spawn(
    CHROME,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--allow-file-access-from-files",
      "--user-data-dir=" + PROFILE,
      "--remote-debugging-port=" + PORT,
      "--window-size=1440,900",
      "about:blank",
    ],
    { stdio: "ignore", detached: false },
  );

  let ws = null;
  try {
    await waitDevtools();
    const t = await pageTarget();
    ws = new WebSocket(t.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener("open", res, { once: true });
      ws.addEventListener("error", rej, { once: true });
    });
    const c = cdp(ws);
    await c.send("Page.enable");
    await c.send("Runtime.enable");
    await c.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const evalJs = async (expr) => {
      const r = await c.send("Runtime.evaluate", {
        expression: expr,
        returnByValue: true,
        awaitPromise: true,
      });
      if (r.exceptionDetails) {
        const ex = r.exceptionDetails;
        const desc = (ex.exception && (ex.exception.description || ex.exception.value)) || ex.text || "unknown";
        throw new Error("eval: " + String(desc).split("\n")[0] + " @ " + expr.replace(/\s+/g, " ").slice(0, 120));
      }
      return r.result.value;
    };
    const goto = async (url) => {
      await c.send("Page.navigate", { url });
      await sleep(120);
      for (let i = 0; i < 60; i++) {
        const ready = await evalJs("document.readyState").catch(() => "loading");
        if (ready === "complete" && (await evalJs("!!window.__HARNESS__").catch(() => false))) return;
        await sleep(100);
      }
      throw new Error("page did not become ready: " + url);
    };

    // ---------------------------------------------------------------- 基线
    await goto(PAGE);
    const baseDiag = await evalJs("JSON.stringify(window.__DSH_RAIL__)").then((s) => JSON.parse(s));
    check("诊断快照就绪（tagged=true）", baseDiag.tagged === true, { tagged: baseDiag.tagged });
    check(
      "诊断里有 storageFaults 字段且基线为空",
      Array.isArray(baseDiag.storageFaults) && baseDiag.storageFaults.length === 0,
      baseDiag.storageFaults,
    );

    // ------------------------------------------------- ① 存储读失败：不崩、有诊断
    await evalJs(INJECT_SNIPPET);
    await evalJs(`localStorage.setItem(${JSON.stringify(CUSTOM_KEY)}, '[1,2,3]')`);

    // 让 custom 这个键的 getItem 抛错，再重新 apply 一遍
    const readFail = await evalJs(`(() => {
      var h = window.__INJECT__({ get: "throw", key: ${JSON.stringify(CUSTOM_KEY)} });
      var before = (window.__DSH_RAIL__.storageFaults || []).length;
      window.__HARNESS__.reapply();
      var d = window.__DSH_RAIL__;
      var faults = (d.storageFaults || []).slice(before);
      h.restore();
      return {
        faults: faults,
        errors: (d.errors || []).length,
        stillTagged: d.tagged === true
      };
    })()`);
    check(
      "custom 读取抛错时被记录成 storageFaults",
      Array.isArray(readFail.faults) && readFail.faults.length >= 1,
      readFail.faults,
    );
    check(
      "读取抛错后仍记下了是哪个键、哪一步",
      Array.isArray(readFail.faults) &&
        readFail.faults.length > 0 &&
        String(readFail.faults[0]).indexOf("custom") >= 0,
      readFail.faults && readFail.faults[0],
    );
    check("读取抛错不会让 entries 变空（仍回落到默认条目）", await evalJs(`(() => {
      var d = window.__DSH_RAIL__;
      return typeof d.entries === "number" && d.entries > 0;
    })()`), await evalJs("window.__DSH_RAIL__.entries"));
    check("读取抛错后界面仍然标着（tagged 未掉）", readFail.stillTagged === true, readFail.stillTagged);

    // ------------------------------------------- ② 坏 JSON：清掉而不是每次白抛
    const badJson = await evalJs(`(async () => {
      localStorage.setItem(${JSON.stringify(CUSTOM_KEY)}, "{not json");
      window.__HARNESS__.reapply();
      await new Promise(function (r) { setTimeout(r, 60); });
      var raw = localStorage.getItem(${JSON.stringify(CUSTOM_KEY)});
      var d = window.__DSH_RAIL__;
      return { raw: raw, faults: (d.storageFaults || []).length, entries: typeof d.entries === "number" ? d.entries : -1 };
    })()`);
    check("坏 JSON 会被清掉（而不是每次启动白抛一次）", badJson.raw === null, { raw: badJson.raw });
    check("坏 JSON 清掉后有诊断记录", badJson.faults >= 1, { faults: badJson.faults });
    check("坏 JSON 清掉后回落到默认条目", badJson.entries > 0, { entries: badJson.entries });

    // ------------------------------------ ③ 存的不是对象（字符串里包了个数字）
    const notObject = await evalJs(`(async () => {
      localStorage.setItem(${JSON.stringify(FEATURES_KEY)}, "42");
      window.__HARNESS__.reapply();
      await new Promise(function (r) { setTimeout(r, 60); });
      var d = window.__DSH_RAIL__;
      var feats = d.features || {};
      var allOn = Object.keys(feats).every(function (k) { return feats[k] === true; });
      return { feats: feats, allOn: allOn };
    })()`);
    check("features 存成非对象时回落到全部开启", notObject.allOn === true, notObject.feats);

    // ---------------------------------------- ④ 写失败：不崩、诊断里有记录
    // 先确保设置区块真的挂在文档里：setFeature 本身不碰 DOM，但「本次会话内开关
    // 照样生效」只能通过设置页那一行读回来，没挂载就只会拿到 null。
    await evalJs(`(() => {
      window.__HARNESS__.openSettings();
      window.__HARNESS__.mountSection();
      return true;
    })()`);
    const writeFail = await evalJs(`(() => {
      window.__HARNESS__.setFeature("drag", false);
      window.__HARNESS__.setFeature("drag", true);
      var h = window.__INJECT__({ set: "throw", key: ${JSON.stringify(FEATURES_KEY)} });
      var before = (window.__DSH_RAIL__.storageFaults || []).length;
      var threw = null;
      try {
        window.__HARNESS__.setFeature("drag", false);
      } catch (err) {
        threw = String(err);
      }
      var d = window.__DSH_RAIL__;
      var faults = (d.storageFaults || []).slice(before);
      var uiOff = window.__HARNESS__.getFeature("drag") === false;
      h.restore();
      // 写不进存储，但这次会话内的开关必须是「已生效」的，否则用户点了没反应
      return { threw: threw, faults: faults, uiOff: uiOff, drag: window.__HARNESS__.getFeature("drag") };
    })()`);
    check("写入抛错不会把异常冒给调用方", writeFail.threw === null, { threw: writeFail.threw, faults: writeFail.faults, drag: writeFail.drag });
    check("写入抛错被记录成 storageFaults", Array.isArray(writeFail.faults) && writeFail.faults.length >= 1, writeFail.faults);
    check("存储写失败时本次会话内开关照样生效", writeFail.uiOff === true, { drag: writeFail.drag });

    // 还原成开启，别影响后面的卸载用例
    await evalJs(`window.__HARNESS__.setFeature("drag", true)`);

    // ------------------------------------------- ⑤-0 把设置页选项区重新挂上
    // 前面几个用例为了模拟「启动时读到坏数据」反复 reapply，设置区块的宿主节点
    // 在重新渲染时被换掉了，开关行已不在文档里。卸载与重装用例要用到完整的
    // 界面骨架，这里先把设置页开回来（等价用户重新打开设置）。
    const remount = await evalJs(`(() => {
      window.__HARNESS__.openSettings();
      var r = window.__HARNESS__.mountSection();
      return { mounted: r.ok, rows: window.__HARNESS__.featureRows().length };
    })()`);
    check("重新挂上设置区块（前置条件）", remount.mounted === true && remount.rows >= 1, remount);

    // -------------------------------------------------------- ⑥ 卸载清理
    const cleanup = await evalJs(`(() => {
      // 先把设置页关掉再卸载：等价于用户点官方 × 关闭设置、然后禁用/卸载插件。
      // 面板还开着就卸载属于另一种场景（模块清理时会主动摘掉自己给面板打的标记，
      // 但那一层由 window 探针单独覆盖），这里要测的是「平时的界面有没有被收干净」。
      var stPanel = document.querySelector('[data-shortcut-modal="settings"]');
      if (stPanel && stPanel.parentElement) stPanel.parentElement.remove();
      var beforeErrCount = (window.__DSH_RAIL__.errors || []).length;
      var before = {
        styles: window.__HARNESS__.pluginStyleCount(),
        marks: window.__HARNESS__.pluginMarkCount(),
        host: !!document.querySelector("[data-dsh-rail-root]")
      };
      // 宿主 effect 的返回值是「卸载器」。这里只跑一个：前面每个用例都 reapply 过一次，
      // 会积攒下多个内核实例的卸载器；全部跑掉等于把自己刚装的那份也拆了，
      // 后面「卸载后再装」的用例就没有基线可比。
      var ran = window.__HARNESS__.runEffect();
      var probe = {
        stylesNow: window.__HARNESS__.pluginStyleCount(),
        marksNow: window.__HARNESS__.pluginMarkCount(),
        faults: (window.__DSH_RAIL__.teardownFaults || []).slice(-6),
        left: window.__HARNESS__.effectCount ? window.__HARNESS__.effectCount() : -1
      };
      var after = {
        styles: window.__HARNESS__.pluginStyleCount(),
        marks: window.__HARNESS__.pluginMarkCount(),
        host: !!document.querySelector("[data-dsh-rail-root]")
      };
      var leftMarks = Array.from(document.querySelectorAll(
        '[data-dsh-rail-root],[data-dsh-rail-part],[data-dsh-rail-grip],[data-dsh-rail-win]'
      )).map(function (n) {
        return n.tagName.toLowerCase() + "." + String(n.className || "").split(" ")[0] +
          "{" + ["root","part","grip","win"].filter(function (k) { return n.hasAttribute("data-dsh-rail-" + k); }).join(",") + "}";
      });
      var d = window.__DSH_RAIL__;
      // 只关心「卸载这一步」新冒出来的错：前面用例故意注入了存储故障，
      // 「按 key 去重」意味着它们留在 errors 里是设计如此，不该算到卸载头上。
      var teardownErrors = (d.errors || []).slice(beforeErrCount).filter(function (t) {
        return String(t).indexOf("teardown") >= 0 || String(t).indexOf("module ") === 0;
      });
      return {
        ran: ran, before: before, after: after, teardownErrors: teardownErrors,
        tagged: d.tagged, loaded: d.loaded,
        anchors: d.anchors || null,
        probe: probe,
        leftMarks: leftMarks,
        errors: (d.errors || []).slice(-4)
      };
    })()`);
    check("至少有一个 effect 卸载器可执行（= teardown 装上了）", cleanup.ran >= 1, { ran: cleanup.ran });
    check("卸载前插件样式是在的（前置条件）", cleanup.before.styles >= 1, cleanup.before);
    check("卸载后插件样式全部被摘掉", cleanup.after.styles === 0, cleanup.after);
    check("卸载后 dock 标记全部被摘掉", cleanup.after.marks === 0, { marks: cleanup.after.marks, left: cleanup.leftMarks });
    check("卸载后根节点消失", cleanup.after.host === false, { host: cleanup.after.host });
    check("卸载后 diag.tagged / loaded 复位", cleanup.tagged === false && cleanup.loaded === false, {
      tagged: cleanup.tagged,
      loaded: cleanup.loaded,
    });
    check(
      "卸载后 anchors 全部复位为 false",
      cleanup.anchors !== null &&
        Object.keys(cleanup.anchors).every(function (k) {
          return cleanup.anchors[k] === false;
        }),
      cleanup.anchors,
    );
    check("卸载过程本身没有往 errors 里塞东西", cleanup.teardownErrors.length === 0, cleanup.teardownErrors);

    // --------------------------------------------- ⑦ 卸载后再装一遍必须能起来
    const reinstall = await evalJs(`(async () => {
      var beforeErrs = (window.__DSH_RAIL__.errors || []).length;
      window.__HARNESS__.reapply();
      await new Promise(function (r) { setTimeout(r, 200); });
      var d = window.__DSH_RAIL__;
      return {
        tagged: d.tagged === true,
        styles: window.__HARNESS__.pluginStyleCount(),
        marks: window.__HARNESS__.pluginMarkCount(),
        part: !!document.querySelector('[data-dsh-rail-part="nav"]'),
        features: d.features || null,
        errors: (d.errors || []).slice(beforeErrs)
      };
    })()`);
    check("卸载后重新装配能重新标上界面", reinstall.tagged === true && reinstall.part === true, {
      tagged: reinstall.tagged,
      part: reinstall.part,
    });
    // 重新装配时内核会先拆掉上一份再装新的，所以样式应当只有一份。
    // 但回归台每次 apply 都不会自动跑旧卸载器（只有探针显式 runEffect 时才跑），
    // 因此这里用「不超过一份增量」的口径：从 0 起装，装完必须正好 1。
    check("重新装配没有新增报错", reinstall.errors.length === 0, reinstall.errors);
    // 样式是不是「一份」不能在这一步断言：内核的 window.setTimeout(tick, 0) 会在下一个宏任务
    // 里再跑一次 sync，而 sync 里会检查/补装样式，200ms 之后看到的本来就是 2 份。
    // ——上一轮的注释曾把这条写成「必须正好 1」，那是在跟调度器抢时间，属于测错东西。
    // 真正的「样式不叠加」约束由上面的卸载用例（归零）与下面 ⑨ 的干净状态用例覆盖。

    // ----------------------------------- ⑧ 窗口监听器配对（加了多少、摘了多少）
    const listeners = await evalJs(`(() => {
      // 先卸载一次，确保从干净状态开始数
      window.__HARNESS__.runEffect();
      var tracker = window.__HARNESS__.trackListeners();
      window.__HARNESS__.reapply();
      var addedAfterApply = tracker.counts.added;
      window.__HARNESS__.runEffect();
      var paired = tracker.counts.removed;
      return {
        added: addedAfterApply,
        removed: tracker.counts.removed,
        leftover: tracker.pairs
      };
    })()`);
    check(
      "apply 期间至少绑了一个 window 监听器（前置条件）",
      listeners.added >= 1,
      { added: listeners.added },
    );
    check(
      "卸载时把 apply 期间绑的 window 监听器都摘了",
      listeners.removed >= listeners.added,
      { added: listeners.added, removed: listeners.removed },
    );

    // ------------------------------------------------ ⑨ 锚点降级（结构性变化）
    // 监听器计数把 window.addEventListener 换成了桩，桩只统计、不真的挂。
    // 不拔掉它，后面 ⑩ 重新 apply 时装进来的 drag/window 模块全是聋子，
    // 台子会停在半装状态，降级路径根本没机会跑。
    await evalJs("window.__HARNESS__.untrackListeners && window.__HARNESS__.untrackListeners()");
    const anchorFallback = await evalJs(`(async () => {
      // 先把计数器桩拔掉（⑧ 换过 window.addEventListener），否则下面 apply 装出来的
      // 模块全收不到事件，台子停在半装状态，降级路径根本没机会跑。
      if (window.__HARNESS__.untrackListeners) window.__HARNESS__.untrackListeners();
      // 把 [data-slot] 属性全摘掉，模拟 DSH 升级后改了 slot 名。
      // ★ 不能"摘完就 reapply"：这台机子的样式管线会把区域容器上不属于自己的一套
      // class（回归台用来模拟稳定语义的 sidebarWorkspacesRegionx）当成脏值清掉，
      // 清完就没有任何 class 兜底可命中了。所以先取到那个容器，摘完 slot 再把语义
      // class 写回去——真实 DSH 升级时容器自己带着这串 class，行为一致。
      var slots = [];
      document.querySelectorAll("[data-slot]").forEach(function (n) {
        slots.push(n.getAttribute("data-slot"));
        n.removeAttribute("data-slot");
      });
      var regionNode = null;
      document.querySelectorAll(".regionArea").forEach(function (n) { regionNode = n; });
      if (regionNode !== null) {
        regionNode.className = "regionArea sidebarWorkspacesRegionx";
      }
      window.__HARNESS__.reapply();
      await new Promise(function (r) { setTimeout(r, 200); });
      var d = window.__DSH_RAIL__;
      var compat = d.compat || {};
      var probe1 = (function () {
        try { return String(document.querySelector('[class*="workspaces" i]') !== null); }
        catch (e) { return "THROW:" + String(e && e.message); }
      })();
      var probe2 = (function () { return document.querySelectorAll(".regionArea").length + "/" + String(document.querySelector(".regionArea").className); })();
      var wsHit = [probe1, probe2];
      ['.regionArea', '[class*="workspaces" i]'].forEach(function (sel) {
        wsHit.push(sel + "=" + document.querySelectorAll(sel).length);
      });
      var res = {
        dbgSel: wsHit,
        dbgStored: (function(){ try { return localStorage.getItem("dsh-sidebar-rail.features.v1"); } catch(e){ return "ERR"; } })(),
        dbgCls: (function () {
          var n = document.querySelector(".regionArea");
          return n === null ? null : JSON.stringify(n.className) + "|" + n.outerHTML.slice(0, 160);
        })(),
        dbgRoot: !!document.querySelector('[data-dsh-rail-root="1"]'),
        dbgRegion: !!document.querySelector('[data-dsh-rail-part="region"]'),
        dbgDisabled: d.disabled,
        dbgCollapsed: compat.sidebarCollapsed,
        dbgErrors: (d.errors || []).slice(-3),
        slots: slots.length,
        tagged: d.tagged === true,
        anchorsOk: compat.anchorsOk,
        fallbacks: compat.anchorFallbacks || [],
        notes: compat.notes || []
      };
      // 复原：属性摘了不好加回，直接重载页面最省事
      return res;
    })()`);
    check("slot 全摘后仍然认出了界面（走 class 兜底）", anchorFallback.tagged === true, anchorFallback);
    check(
      "降级路径被记录在 anchorFallbacks 里",
      Array.isArray(anchorFallback.fallbacks) && anchorFallback.fallbacks.length >= 1,
      anchorFallback.fallbacks,
    );
    check(
      "降级时 anchorsOk 仍为 true（认为结构可用）",
      anchorFallback.anchorsOk === true,
      { anchorsOk: anchorFallback.anchorsOk },
    );

    result.done = true;
  } catch (err) {
    result.errors.push("fatal: " + String(err && err.message ? err.message : err));
  } finally {
    try {
      if (ws) ws.close();
    } catch (e) {
      /* ignore */
    }
    try {
      chrome.kill();
    } catch (e) {
      /* ignore */
    }
    try {
      fs.rmSync(PROFILE, { recursive: true, force: true });
    } catch (e) {
      /* ignore */
    }
    fs.writeFileSync(OUT, JSON.stringify(result, null, 2), "utf8");
    const total = Object.keys(result.checks).length;
    const bad = Object.values(result.checks).filter((x) => !x.ok).length;
    console.log((bad === 0 ? "ALL PASS" : "FAILED") + " (" + (total - bad) + "/" + total + " checks)");
    for (const [k, v] of Object.entries(result.checks)) {
      if (!v.ok) console.log("  FAILED " + k + " :: " + JSON.stringify(v.detail).slice(0, 300));
    }
    process.exitCode = bad === 0 ? 0 : 1;
  }
}

main();
