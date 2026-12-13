// Tab management: duplicate, drag reorder, lock.
(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const tabs = () => [...document.querySelectorAll("#tabs-left .tab")];
  const ids = () => tabs().map((t) => t.dataset.tabId);
  const assert = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };
  async function waitFor(fn, what, ms = 5000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const v = fn();
      if (v) return v;
      await sleep(25);
    }
    throw new Error("timeout waiting for " + what);
  }
  async function ensureTabs(n) {
    await waitFor(() => tabs().length >= 1, "initial tab");
    while (tabs().length < n) {
      document.querySelector("#tabs-left .tab-add").click();
      await sleep(120);
    }
  }
  async function openTabMenu(tab) {
    tab.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })
    );
    const menu = document.getElementById("context-menu");
    await waitFor(() => !menu.classList.contains("hidden"), "tab context menu to open");
    return menu;
  }
  const menuItem = (menu, text) =>
    [...menu.querySelectorAll(".ctx-item")].find((el) => el.textContent.includes(text));

  async function dragTab(source, target, clientX, clientY) {
    const dt = new DataTransfer();
    source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
    const opts = { bubbles: true, cancelable: true, dataTransfer: dt, clientX, clientY };
    target.dispatchEvent(new DragEvent("dragover", opts));
    target.dispatchEvent(new DragEvent("drop", opts));
    source.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: dt }));
    await sleep(150);
  }

  uiTest("tab context menu duplicates a tab", async () => {
    await ensureTabs(1);
    const before = ids();
    const menu = await openTabMenu(tabs()[0]);
    const item = menuItem(menu, "Дублировать");
    assert(item, "duplicate menu item missing");
    item.click();
    await sleep(200);
    const after = ids();
    assert(after.length === before.length + 1, `expected ${before.length + 1} tabs, got ${after.length}`);
    assert(after[0] === before[0], `source tab moved: ${before} -> ${after}`);
    const copy = tabs()[1];
    assert(copy && copy.classList.contains("active"), "duplicated tab should be inserted after source and active");
  });

  uiTest("Ctrl+D duplicates the active tab", async () => {
    await ensureTabs(2);
    const before = ids();
    window.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "d", ctrlKey: true })
    );
    await sleep(200);
    const after = ids();
    assert(after.length === before.length + 1, `expected ${before.length + 1} tabs, got ${after.length}`);
  });

  uiTest("tab drag reorder moves a tab to the right", async () => {
    await ensureTabs(3);
    const before = ids();
    const source = tabs()[0];
    const target = tabs()[tabs().length - 1];
    const r = target.getBoundingClientRect();
    await dragTab(source, target, r.left + r.width * 0.75, r.top + r.height / 2);
    const after = ids();
    assert(
      after[after.length - 1] === before[0],
      `dragged tab should land last: before=${before} after=${after}`
    );
  });

  uiTest("tab drag reorder moves a tab to the left", async () => {
    await ensureTabs(3);
    const before = ids();
    const source = tabs()[tabs().length - 1];
    const target = tabs()[0];
    const r = target.getBoundingClientRect();
    await dragTab(source, target, r.left + r.width * 0.25, r.top + r.height / 2);
    const after = ids();
    assert(after[0] === before[before.length - 1], `dragged tab should land first: before=${before} after=${after}`);
  });

  uiTest("dropping a tab past the last tab moves it to the end", async () => {
    await ensureTabs(3);
    const before = ids();
    const bar = document.getElementById("tabs-left");
    const source = tabs()[0];
    // The tab bar scrolls when tabs overflow, so "empty space" is not
    // guaranteed: dropping to the right of the last tab means "append".
    const last = tabs()[tabs().length - 1].getBoundingClientRect();
    await dragTab(source, bar, last.right + 6, last.top + last.height / 2);
    const after = ids();
    assert(
      after[after.length - 1] === before[0],
      `tab dropped past the last tab should land last: before=${before} after=${after}`
    );
  });

  uiTest("tab drag is not hijacked by drag-over autoselect", async () => {
    await ensureTabs(3);
    const before = ids();
    const activeBefore = document.querySelector("#tabs-left .tab.active")?.dataset.tabId;
    const source = tabs()[0];
    const target = tabs()[tabs().length - 1];
    const dt = new DataTransfer();
    source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
    const r = target.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + r.width * 0.75, clientY: r.top + r.height / 2 };
    target.dispatchEvent(new DragEvent("dragover", opts));
    // Longer than the default 1000 ms autoselect delay: a tab drag must
    // never trigger autoselect (rebuilding the tab strip kills the drag).
    await sleep(1400);
    const activeMid = document.querySelector("#tabs-left .tab.active")?.dataset.tabId;
    assert(activeMid === activeBefore, `autoselect switched tabs mid-drag: ${activeBefore} -> ${activeMid}`);
    target.dispatchEvent(new DragEvent("drop", opts));
    source.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: dt }));
    await sleep(150);
    const after = ids();
    assert(after[after.length - 1] === before[0], `dragged tab should land last: before=${before} after=${after}`);
  });

  uiTest("tab drag moves a tab to the other pane", async () => {
    await ensureTabs(3);
    const rightTabs = () => [...document.querySelectorAll("#tabs-right .tab")];
    await waitFor(() => rightTabs().length >= 1, "right pane tab");
    const leftBefore = ids().length;
    const rightBefore = rightTabs().length;
    const source = tabs()[0];
    const draggedId = source.dataset.tabId;
    const target = rightTabs()[0];
    const r = target.getBoundingClientRect();
    await dragTab(source, target, r.left + r.width * 0.25, r.top + r.height / 2);
    await sleep(200);
    assert(tabs().length === leftBefore - 1, `left pane should lose one tab: ${leftBefore} -> ${tabs().length}`);
    assert(rightTabs().length === rightBefore + 1, `right pane should gain one tab: ${rightBefore} -> ${rightTabs().length}`);
    assert(
      rightTabs().some((t) => t.dataset.tabId === draggedId),
      "dragged tab id not found in right pane"
    );
  });

  uiTest("locked tab survives Ctrl+W and unlock allows closing", async () => {
    await ensureTabs(2);
    // Previous tests may have left the right pane active; Ctrl+W acts on
    // the active pane, so activate a left tab first.
    tabs()[0].click();
    await sleep(150);
    const count = tabs().length;
    const active = () => document.querySelector("#tabs-left .tab.active");
    const menu = await openTabMenu(active());
    menuItem(menu, "Заблокировать").click();
    await sleep(100);
    assert(active().querySelector(".tab-lock"), "lock indicator missing on active tab");
    window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "w", ctrlKey: true }));
    await sleep(150);
    assert(tabs().length === count, `locked tab was closed: ${count} -> ${tabs().length}`);
    const menu2 = await openTabMenu(active());
    menuItem(menu2, "Разблокировать").click();
    await sleep(100);
    window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "w", ctrlKey: true }));
    await sleep(150);
    assert(tabs().length === count - 1, `unlocked tab was not closed: ${count} -> ${tabs().length}`);
  });
})();
