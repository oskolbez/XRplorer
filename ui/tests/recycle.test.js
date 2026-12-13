// Recycle bin browser: listing, restore and permanent delete.
(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const assert = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };
  async function waitFor(fn, what, ms = 4000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const v = fn();
      if (v) return v;
      await sleep(25);
    }
    throw new Error("timeout waiting for " + what);
  }
  async function openRecycleDialog() {
    document
      .querySelector('#menubar .menu-item[data-menu="tools"]')
      .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    const row = await waitFor(
      () => [...document.querySelectorAll("#menu-layer .menu-row")].find((r) => r.textContent.includes("Корзина")),
      "Корзина menu item"
    );
    row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await waitFor(
      () => !document.getElementById("recycle-backdrop").classList.contains("hidden"),
      "recycle dialog"
    );
  }

  uiTest("recycle dialog lists items and restores the checked ones", async () => {
    window.__ipcLog = [];
    await openRecycleDialog();
    const rows = await waitFor(
      () =>
        document.querySelectorAll("#recycle-list .recycle-row").length === 2
          ? [...document.querySelectorAll("#recycle-list .recycle-row")]
          : null,
      "recycle rows"
    );
    assert(rows[0].textContent.includes("old.txt"), `unexpected row: ${rows[0].textContent}`);
    assert(
      document.getElementById("recycle-summary").textContent.includes("2"),
      `summary should count 2: ${document.getElementById("recycle-summary").textContent}`
    );

    const all = document.getElementById("recycle-all");
    all.checked = true;
    all.dispatchEvent(new Event("change", { bubbles: true }));
    const boxes = [...document.querySelectorAll("#recycle-list input[type=checkbox]")];
    assert(boxes.every((b) => b.checked), "all checkboxes should be checked");

    document.getElementById("recycle-restore").click();
    const call = await waitFor(
      () => window.__ipcLog.find((e) => e.cmd === "recycle_restore"),
      "recycle_restore IPC"
    );
    assert(call.args.ids.length === 2, `expected 2 ids, got ${call.args.ids.length}`);
  });

  uiTest("purge asks for confirmation and sends the checked ids", async () => {
    window.__ipcLog = [];
    // Exactly one item, regardless of whether the post-restore refresh has
    // already replaced the rows (everything happens synchronously here).
    // Restore disables both buttons while its invoke is in flight; wait
    // for the post-restore refresh to settle (it re-renders the rows, so
    // checkboxes must be applied only after the buttons are re-enabled).
    await waitFor(() => !document.getElementById("recycle-purge").disabled, "purge button enabled");
    const boxes = [...document.querySelectorAll("#recycle-list input[type=checkbox]")];
    boxes.forEach((b, i) => (b.checked = i === 0));
    document.getElementById("recycle-purge").click();
    const modal = document.getElementById("modal-backdrop");
    await waitFor(() => !modal.classList.contains("hidden"), "confirmation dialog");
    document.getElementById("modal-ok").click();
    const call = await waitFor(
      () => window.__ipcLog.find((e) => e.cmd === "recycle_purge"),
      "recycle_purge IPC"
    );
    assert(call.args.ids.length === 1, `expected 1 id, got ${call.args.ids.length}`);
    document.getElementById("recycle-close").click();
    await waitFor(
      () => document.getElementById("recycle-backdrop").classList.contains("hidden"),
      "dialog closed"
    );
  });
})();
