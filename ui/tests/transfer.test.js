// Transfer progress indicator and cancel button in the status bar.
(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const assert = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };
  const transfer = (payload) => window.__rxEvent("transfer", payload);
  const bar = () => document.getElementById("transfer-progress");
  const text = () => document.getElementById("status-transfer");
  const cancel = () => document.getElementById("btn-cancel-transfer");

  uiTest("transfer progress updates the status bar and cancel sends IPC", async () => {
    window.__ipcLog = [];
    transfer({
      kind: "progress",
      id: 1,
      mode: "copy",
      doneItems: 1,
      totalItems: 4,
      bytesDone: 50,
      bytesTotal: 200,
      current: "C:\\a\\b.bin",
    });
    await sleep(20);
    assert(!bar().classList.contains("hidden"), "progress bar should be visible");
    assert(!text().classList.contains("hidden"), "status text should be visible");
    assert(!cancel().classList.contains("hidden"), "cancel button should be visible");
    assert(bar().value === 25, `expected 25%, got ${bar().value}`);
    assert(text().textContent.includes("25%"), `text should include percent: ${text().textContent}`);
    assert(text().textContent.includes("1/4"), `text should include items: ${text().textContent}`);
    assert(text().title.includes("b.bin"), `text title should include the current item: ${text().title}`);

    cancel().click();
    await sleep(50);
    const sent = window.__ipcLog.filter((e) => e.cmd === "cancel_transfer");
    assert(sent.length === 1, `cancel_transfer should be sent once, got ${sent.length}`);
    assert(cancel().disabled, "cancel button should be disabled after clicking");
  });

  uiTest("finished transfer hides the indicator and re-enables cancel", async () => {
    transfer({
      kind: "finished",
      id: 1,
      mode: "copy",
      processed: 3,
      skipped: 0,
      cancelled: true,
      errors: [],
    });
    await sleep(50);
    assert(bar().classList.contains("hidden"), "bar should hide");
    assert(text().classList.contains("hidden"), "text should hide");
    assert(cancel().classList.contains("hidden"), "cancel should hide");
    assert(!cancel().disabled, "cancel should be re-enabled for the next job");
  });

  uiTest("failed transfer hides the indicator", async () => {
    transfer({
      kind: "progress",
      id: 2,
      mode: "move",
      doneItems: 0,
      totalItems: 2,
      bytesDone: 0,
      bytesTotal: 100,
      current: "x",
    });
    await sleep(20);
    assert(!bar().classList.contains("hidden"), "bar should be visible while running");
    transfer({ kind: "failed", id: 2, mode: "move", error: "boom" });
    await sleep(50);
    assert(bar().classList.contains("hidden"), "bar should hide after a failure");
  });
})();
