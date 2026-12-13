// Smart sorting dialog: rule defaults, preview and execution.
(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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

  uiTest("smart sort dialog previews and executes the plan", async () => {
    window.__ipcLog = [];
    document
      .querySelector('#menubar .menu-item[data-menu="tools"]')
      .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    const item = await waitFor(
      () => [...document.querySelectorAll("#menu-layer .menu-row")].find((r) => r.textContent.includes("Умная сортировка")),
      "smart sort menu item"
    );
    item.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await waitFor(
      () => !document.getElementById("smart-backdrop").classList.contains("hidden"),
      "smart dialog"
    );
    const rows = await waitFor(
      () =>
        document.querySelectorAll("#smart-preview .smart-row").length === 2
          ? [...document.querySelectorAll("#smart-preview .smart-row")]
          : null,
      "smart preview rows"
    );
    assert(rows[0].textContent.includes("a.pdf"), `unexpected first row: ${rows[0].textContent}`);
    assert(rows[0].textContent.includes("Книги"), `missing target: ${rows[0].textContent}`);
    assert(
      document.getElementById("smart-summary").textContent.includes("2"),
      `summary should count 2: ${document.getElementById("smart-summary").textContent}`
    );

    document.getElementById("smart-run").click();
    const run = await waitFor(
      () => window.__ipcLog.find((e) => e.cmd === "smart_sort_execute"),
      "smart_sort_execute IPC"
    );
    assert(Array.isArray(run.args.rules) && run.args.rules.length === 4, "default rules should be sent");
    assert(
      run.args.rules.some((r) => r.extensions.includes("fb2")),
      "books rule with fb2 missing"
    );
    document.getElementById("smart-close").click();
    await waitFor(
      () => document.getElementById("smart-backdrop").classList.contains("hidden"),
      "smart dialog closed"
    );
  });
})();
