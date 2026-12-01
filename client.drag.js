// dsh-sidebar-rail / 拖拽排序模块（可选模块，独立 chunk）
//
// 这个模块只负责「把轨道上的图标拖动换位置」，不碰布局、不碰悬浮、不碰设置页。
// 它通过 install(api) 拿到内核提供的最小接口，自己坏掉时内核只是少一个功能，
// 并列布局与其它模块照常工作。
//
// 为什么单独成一个文件：拖拽引擎是纯交互逻辑，改动频率高、出错也不影响布局，
// 出问题时可以只审这一个文件，不必在同一份两千行的内核里翻找。

window.__ModuleLoader__.load({
  id: "dsh-sidebar-rail",
  chunk: "client.drag.js",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    /** 由内核 install() 注入；未安装前所有导出函数都安全早退 */
    let api = null;

    let navEl = null;
    let navOrder = [];
    let pendingDrag = null;
    let activeDrag = null;

    const DRAG_THRESHOLD = 4;
    /**
     * 顺序表长度上限。
     * 正常侧边栏也就十来个面板；超过这个数要么是数据坏了、要么是被人塞进去的，
     * 保留下来只会让每次 sync 多比一轮 rank Map。切片而不是报错——多出来的顺序
     * 只是「排不上号」，不会让已有顺序失效。
     */
    const MAX_NAV_ORDER = 200;

    function navKeyOf(btn) {
      if (btn === null || btn === undefined) return "";
      return String(btn.getAttribute("aria-label") || "").trim();
    }

    /** 「更多」是菜单按钮，永远排在最后，不参与排序 */
    function isMoreButton(btn) {
      if (btn === null) return false;
      if (btn.getAttribute("aria-haspopup") === "menu") return true;
      return btn.getAttribute("aria-expanded") !== null;
    }

    /**
     * 「从左侧栏取消固定」按钮：真实 DSH 里它是 panelEntry 里的第二个 button，
     * 已被内核 CSS 隐藏，绝不能被当成排序项或代表按钮。
     */
    function isUnpinButton(btn) {
      if (btn === null) return false;
      const cls = String(btn.className || "");
      return cls.indexOf("panelUnpin") >= 0 || btn.getAttribute("aria-label") === "从左侧栏取消固定";
    }

    /**
     * 取一个「排序单元」的代表 button（用来读 aria-label / 判 More、unpin）。
     *
     * 真实 DSH 0.2.2 的 nav 结构是：
     *   nav.panelList
     *     ├─ div.panelEntry > button.panelRow   ← 图标被 div 包了一层
     *     └─ button[aria-haspopup="menu"]        ← More 才是 nav 的直接子
     * 早期版本与回归台则是 nav > button（无 wrapper）。两种都要认。
     */
    function repButtonOf(unit) {
      if (unit === null || unit === undefined) return null;
      if (unit.tagName === "BUTTON") return unit;
      const btns = typeof unit.querySelectorAll === "function" ? Array.from(unit.querySelectorAll("button")) : [];
      for (const b of btns) {
        if (isUnpinButton(b)) continue;
        return b;
      }
      return null;
    }

    /** 一个排序单元是否只装着「取消固定」（没有可排序的代表按钮） */
    function isUnpinUnit(unit) {
      if (unit === null || unit === undefined) return false;
      if (unit.tagName === "BUTTON") return isUnpinButton(unit);
      const btns = typeof unit.querySelectorAll === "function" ? Array.from(unit.querySelectorAll("button")) : [];
      return btns.length > 0 && btns.every(isUnpinButton);
    }

    /** nav 的排序单元就是它的直接子元素（wrapper div 或裸 button），不是 :scope > button */
    function navUnitsOf(nav) {
      return Array.from(nav.children);
    }

    /** 从被点的 button 往上找到直接挂在容器下的排序单元 */
    function sortUnitOf(container, btn) {
      let unit = btn;
      while (unit !== null && unit.parentElement !== container) unit = unit.parentElement;
      return unit !== null && unit.parentElement === container ? unit : null;
    }

    function loadNavOrder() {
      // 顺序表可能来自任何一次旧版本写入，逐项过滤：
      // 非字符串、空串、超长串都不该进 rank Map —— 它们既排不出顺序，
      // 又会让 navOrder 无限长大。长度上限与条目 label 的 40 字上限同量级。
      let raw = null;
      try {
        raw = window.localStorage.getItem(api.STORAGE_NAV_ORDER);
      } catch (err) {
        api.pushError("nav-order-load: " + String(err));
        navOrder = [];
        return;
      }
      if (raw === null || raw === "") {
        navOrder = [];
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        // 盘上是一条永远解析不了的数据：留着它每次启动都白抛一次，而且新顺序
        // 会被它顶掉，用户会觉得「拖了没保存」。直接丢掉，回到原生顺序。
        api.pushError("nav-order-parse: " + String(err));
        try {
          window.localStorage.removeItem(api.STORAGE_NAV_ORDER);
        } catch (e2) {
          /* 删不掉就算了，下次启动再抛一次同样的错，不影响本次 */
        }
        navOrder = [];
        return;
      }
      const list = Array.isArray(parsed) ? parsed : [];
      const seen = new Set();
      const kept = [];
      for (let i = 0; i < list.length && kept.length < MAX_NAV_ORDER; i += 1) {
        const item = list[i];
        if (typeof item !== "string") continue;
        const key = item.trim();
        if (key.length === 0 || key.length > 128) continue;
        if (seen.has(key)) continue;
        seen.add(key);
        kept.push(key);
      }
      navOrder = kept;
    }

    function saveNavOrder() {
      try {
        window.localStorage.setItem(api.STORAGE_NAV_ORDER, JSON.stringify(navOrder));
      } catch (err) {
        // 写不进去（配额满 / 隐私模式）不影响本次会话的顺序：navOrder 在内存里，
        // applyNavOrder 照常生效，只是下次启动会回到原生顺序。
        api.pushError("nav-order-save: " + String(err));
      }
    }

    /** 把记忆里的顺序落到 nav 的按钮上；没记录过的排在已记录项之后 */
    function applyNavOrder(nav) {
      if (nav === null) return;
      // 拖拽期间不能重放：ghost 挂到 body 会触发 observer → sync，
      // 此时若把 order 覆盖回已保存的顺序，拖动中的预览会被瞬间打回。
      if (activeDrag !== null) return;
      const rank = new Map();
      for (let i = 0; i < navOrder.length; i += 1) rank.set(navOrder[i], i);
      const units = navUnitsOf(nav);
      let tail = navOrder.length;
      for (const unit of units) {
        if (!unit.style) continue;
        const rep = repButtonOf(unit);
        if (rep === null) continue;
        // More 与「取消固定」都不是排序项，钉在末尾，不占用顺序档位
        if (isMoreButton(rep) || isUnpinUnit(unit)) {
          unit.style.order = "9999";
          continue;
        }
        const key = navKeyOf(rep);
        if (key.length === 0) continue;
        const idx = rank.has(key) ? rank.get(key) : tail++;
        unit.style.order = String(idx);
      }
    }

    function railItemsOf(container) {
      if (container === navEl) {
        return navUnitsOf(container).filter(function (unit) {
          if (!unit.style) return false;
          const rep = repButtonOf(unit);
          if (rep === null || isMoreButton(rep) || isUnpinUnit(unit)) return false;
          return true;
        });
      }
      return Array.from(container.querySelectorAll(".dsr-btn")).filter(function (btn) {
        return !btn.classList.contains("dsr-toggle") && !btn.classList.contains("dsr-float-toggle");
      });
    }

    /**
     * 记录「排序前」的位置。
     *
     * 必须先 cancel 掉还在跑的 FLIP：上一帧的动画会把 rect 顶偏，
     * 拿被顶偏的值当基准算出来的 dx/dy 是错的，连续快拖时画面会跳。
     */
    function capturePositions(nodes) {
      for (const node of nodes) node.getAnimations().forEach(function (a) {
        a.cancel();
      });
      const map = new Map();
      for (const node of nodes) map.set(node, node.getBoundingClientRect());
      return map;
    }

    /** FLIP：把「排序前 → 排序后」的位移用动画补回去，形成连续的滑动感 */
    function playFlip(nodes, before, duration) {
      const ms = duration || 170;
      for (const node of nodes) {
        const b = before.get(node);
        if (b === undefined) continue;
        const a = node.getBoundingClientRect();
        const dx = b.left - a.left;
        const dy = b.top - a.top;
        if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
        if (typeof node.animate !== "function") continue;
        if (typeof node.getAnimations === "function") {
          node.getAnimations().forEach(function (anim) {
            anim.cancel();
          });
        }
        node.animate(
          [{ transform: "translate(" + dx + "px," + dy + "px)" }, { transform: "translate(0px,0px)" }],
          { duration: ms, easing: "cubic-bezier(.2,0,0,1)" }
        );
      }
    }

    function computeDropIndex(items, dragged, pointerY) {
      let idx = 0;
      for (const item of items) {
        if (item === dragged) continue;
        const r = item.getBoundingClientRect();
        if (pointerY > r.top + r.height / 2) idx += 1;
      }
      return idx;
    }

    /** 拖动时实时重排：先算插入位，再改 order，最后用 FLIP 把位移补成动画 */
    function reorderDuringDrag(state, pointerY) {
      const items = railItemsOf(state.container);
      const current = items.map(function (n) {
        return n;
      });
      const rest = current.filter(function (n) {
        return n !== state.item;
      });
      const idx = computeDropIndex(rest, state.item, pointerY);
      const next = rest.slice(0, idx).concat([state.item], rest.slice(idx));
      const before = capturePositions(current);
      for (let i = 0; i < next.length; i += 1) next[i].style.order = String(i);
      // 被拖起的那一项不参与 FLIP：它由跟随指针的 ghost 代表，原件只需留在原位当占位
      const animating = current.filter(function (n) {
        return n !== state.item;
      });
      playFlip(animating, before, 170);
      state.previewKeys = next.map(function (n) {
        if (state.kind === "nav") return navKeyOf(repButtonOf(n));
        return n.getAttribute("data-dsr-entry-id") || "";
      });
    }

    function startDrag(state, pointerY) {
      state.item.classList.add("dsr-dragging");
      const r = state.item.getBoundingClientRect();
      const ghost = state.item.cloneNode(true);
      // cloneNode 会把原件刚加上的 .dsr-dragging 一起复制过来，
      // 导致跟随指针的 ghost 被压到 0.32 透明（看着像消失了），这里必须摘掉。
      ghost.classList.remove("dsr-dragging");
      ghost.classList.add("dsr-ghost");
      if (api.isRailExpanded()) ghost.classList.add("dsr-ghost-wide");
      ghost.removeAttribute("data-dsr-entry-id");
      ghost.style.cssText =
        "position:fixed;left:" + r.left + "px;top:" + r.top + "px;width:" + r.width + "px;height:" + r.height +
        "px;pointer-events:none;z-index:2147483000;margin:0;";
      document.body.appendChild(ghost);
      state.ghost = ghost;
      state.grabOffset = pointerY - r.top;
      state.active = true;
      if (document.body) document.body.classList.add("dsr-dragging-active");
      reorderDuringDrag(state, pointerY);
    }

    function moveDrag(state, pointerY) {
      if (state.ghost !== null) {
        const h = state.ghost.getBoundingClientRect().height;
        state.ghost.style.top = pointerY - (state.grabOffset || h / 2) + "px";
      }
      reorderDuringDrag(state, pointerY);
    }

    /** 拖拽结束后：面板图标写 navOrder，自定义条目重排 entries 并保存 */
    function endDrag(state, commit) {
      if (state.ghost !== null) {
        state.ghost.remove();
        state.ghost = null;
      }
      state.item.classList.remove("dsr-dragging");
      if (document.body) document.body.classList.remove("dsr-dragging-active");

      if (commit !== false) {
        const keys = state.previewKeys || [];
        if (state.kind === "nav") {
          if (keys.length > 0) {
            navOrder = keys;
            saveNavOrder();
          }
          if (navEl !== null) applyNavOrder(navEl);
        } else {
          const entries = api.getEntries();
          const byId = new Map();
          for (const e of entries) byId.set(e.id, e);
          const next = [];
          for (const id of keys) {
            const found = byId.get(id);
            if (found !== undefined) {
              next.push(found);
              byId.delete(id);
            }
          }
          for (const leftover of byId.values()) next.push(leftover);
          // 光比长度不够：若 keys 里有重复 id，长度能对上但内容已被悄悄替换。
          // 必须确认 id 集合与原来完全一致，否则这次排序直接丢弃。
          const before = entries
            .map(function (e) {
              return e.id;
            })
            .sort();
          const after = next
            .map(function (e) {
              return e.id;
            })
            .sort();
          const sameSet =
            before.length === after.length &&
            before.every(function (id, i) {
              return id === after[i];
            });
          if (sameSet) api.saveEntries(next);
        }
      }
      // 清掉拖拽期间的临时 order 之外的痕迹，并重新校准顺序
      if (state.kind === "nav" && navEl !== null) applyNavOrder(navEl);
    }

    /**
     * 吃掉拖拽手势自己顺带产生的那一次 click。
     *
     * 监听必须挂在 window 捕获阶段才拦得住，但**不能无条件吞**：
     * 若这次拖动没有产生 click（拖到空白处松手、浏览器不派发 click），
     * 接下来 400ms 内用户在任意位置的第一次点击都会被 preventDefault 掉 ——
     * 包括「新会话」按钮和发送键。所以只拦落在被拖容器内的那一次，
     * 一旦遇到范围外的点击就立刻解绑，绝不影响别处。
     */
    function suppressNextClick(scope) {
      let timer = 0;
      function cleanup() {
        window.removeEventListener("click", stop, true);
        if (timer !== 0) {
          window.clearTimeout(timer);
          timer = 0;
        }
      }
      function stop(event) {
        const target = event.target;
        let inside = false;
        if (scope !== null && scope !== undefined && target !== null && target !== undefined) {
          try {
            inside = scope.contains(target) === true;
          } catch (err) {
            inside = false;
          }
        }
        // 范围外的点击立刻放手：不清除的话它会白吃用户下一次操作
        cleanup();
        if (!inside) return;
        event.stopPropagation();
        event.preventDefault();
      }
      window.addEventListener("click", stop, true);
      timer = window.setTimeout(cleanup, 400);
    }

    function onDragPointerMove(event) {
      if (pendingDrag === null) return;
      if (activeDrag === null) {
        const dy = Math.abs(event.clientY - pendingDrag.y0);
        const dx = Math.abs(event.clientX - pendingDrag.x0);
        if (dy < DRAG_THRESHOLD && dx < DRAG_THRESHOLD) return;
        activeDrag = pendingDrag;
        startDrag(activeDrag, event.clientY);
      }
      if (activeDrag !== null) {
        event.preventDefault();
        moveDrag(activeDrag, event.clientY);
      }
    }

    /**
     * 松手 / 手势作废的统一出口。
     *
     * pointercancel 的语义是「这个手势已经作废了」（触控滚动接管、系统手势、
     * 指针设备断开），不是用户确认落位。两者必须分开：
     *   - pointerup   → commit，把预览顺序写进 localStorage
     *   - pointercancel → 只清现场，顺序保持原样
     * 否则手机上想上下滚动轨道，手指一滑就会把图标顺序改掉且已落盘。
     */
    function onDragPointerUp(event) {
      window.removeEventListener("pointermove", onDragPointerMove, true);
      window.removeEventListener("pointerup", onDragPointerUp, true);
      window.removeEventListener("pointercancel", onDragPointerUp, true);
      const state = activeDrag;
      const cancelled = event !== undefined && event !== null && event.type === "pointercancel";
      pendingDrag = null;
      activeDrag = null;
      if (state !== null) {
        endDrag(state, !cancelled);
        // 取消的手势本来就不该产生 click，别再挂吞点击的监听；
        // 正常松手也只吞落在被拖容器内的那一次
        if (!cancelled) suppressNextClick(state.container);
      }
    }

    /** 插件卸载/退回原生布局时把拖拽残留全部清掉 */
    function cancelDrag() {
      window.removeEventListener("pointermove", onDragPointerMove, true);
      window.removeEventListener("pointerup", onDragPointerUp, true);
      window.removeEventListener("pointercancel", onDragPointerUp, true);
      if (activeDrag !== null) {
        endDrag(activeDrag, false);
      }
      pendingDrag = null;
      activeDrag = null;
      if (document.body) document.body.classList.remove("dsr-dragging-active");
      document.querySelectorAll(".dsr-ghost").forEach(function (node) {
        node.remove();
      });
      // 容器监听器一并摘掉：卸载路径走的正是 cancel（见内核 teardown）
      detachContainers();
      navEl = null;
    }

    function onRailPointerDown(event) {
      if (event.button !== 0) return;
      const container = event.currentTarget;
      const btn = event.target.closest("button");
      if (btn === null || !container.contains(btn)) return;
      if (btn.classList.contains("dsr-toggle")) return;
      if (btn.classList.contains("dsr-float-toggle")) return;
      if (container === navEl && isMoreButton(btn)) return;
      if (container === navEl && isUnpinButton(btn)) return;
      // 真实 DSH 0.2.2：nav 直接子是 div.panelEntry，button 在里面。
      // 拖拽单元必须和 railItemsOf / applyNavOrder 一致，统一到 wrapper 这一层，
      // 否则 state.item 是 button、items 里全是 div，filter/FLIP/预览全部错位。
      const item = container === navEl ? sortUnitOf(container, btn) : btn;
      if (item === null) return;
      pendingDrag = {
        container: container,
        kind: container === navEl ? "nav" : "entry",
        item: item,
        x0: event.clientX,
        y0: event.clientY,
        ghost: null,
        previewKeys: null,
        active: false,
      };
      window.addEventListener("pointermove", onDragPointerMove, true);
      window.addEventListener("pointerup", onDragPointerUp, true);
      window.addEventListener("pointercancel", onDragPointerUp, true);
    }

    /**
     * 已绑定的容器。
     *
     * dataset 上的 dsrDragBound 标记只是为了「别重复绑」，它不能让监听器被摘掉：
     * 内核退回原生布局时 nav 节点由 React 复用而不是销毁，标记还在、监听器也还在，
     * 于是插件已停用却仍能从图标上拖出 ghost —— 这就是「卸载没清干净」的形态。
     * 所以这里留一份强引用，clearNav / cancel 时显式逐条摘除并清标记。
     */
    let boundContainers = [];

    function attachDrag(container) {
      if (container === null || container === undefined) return;
      if (container.dataset.dsrDragBound === "1") return;
      container.dataset.dsrDragBound = "1";
      container.addEventListener("pointerdown", onRailPointerDown);
      if (boundContainers.indexOf(container) < 0) boundContainers.push(container);
    }

    /** 把所有已绑容器的监听器摘掉；节点可能已被移除，所以每一步都单独兜底 */
    function detachContainers() {
      for (let i = 0; i < boundContainers.length; i += 1) {
        const node = boundContainers[i];
        try {
          node.removeEventListener("pointerdown", onRailPointerDown);
          if (node.dataset) delete node.dataset.dsrDragBound;
        } catch (err) {
          api.pushError("detach-container: " + String(err));
        }
      }
      boundContainers = [];
    }

    // ------------------------------------------------------------------ 导出

    function install(next) {
      api = next;
      // 记忆顺序必须在首次 sync 之前读进来：sync 里 setNav 会立即重放一遍，
      // 若此时 navOrder 还是空数组，就会按 DOM 原始顺序排，看起来像「没保存」。
      loadNavOrder();
      return exports;
    }

    /** 内核每次 sync 认出 nav 后调用：绑定事件 + 重放记忆顺序 */
    function setNav(nav) {
      navEl = nav === undefined ? null : nav;
      if (navEl === null) return;
      attachDrag(navEl);
      applyNavOrder(navEl);
    }

    /** 内核退回原生布局时调用：nav 引用失效，顺序仍留在 localStorage */
    function clearNav() {
      // nav 节点通常被 React 复用而不是销毁：只把引用置空的话，dsrDragBound 标记
      // 与 pointerdown 监听器都还在节点上，插件自称「已退回原生布局」却仍能拖。
      // 所以这里连同容器监听器一起摘掉（顺序数据不动，下次 sync 重新绑即可）。
      detachContainers();
      navEl = null;
    }

    /** 挂自定义条目的容器（内核创建挂载点时调用一次） */
    function attachContainer(container) {
      attachDrag(container);
    }

    exports.install = install;
    exports.setNav = setNav;
    exports.clearNav = clearNav;
    exports.attachContainer = attachContainer;
    exports.loadOrder = loadNavOrder;
    exports.applyOrder = applyNavOrder;
    exports.cancel = cancelDrag;
    exports.isDragging = function () {
      return activeDrag !== null;
    };
    return module.exports;
  },
});
