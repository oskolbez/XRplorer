// Windows integration toggles in the Settings dialog.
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

  uiTest("Windows integration toggles are applied from settings", async () => {
    window.__ipcLog = [];
    document.getElementById("btn-settings").click();
    await waitFor(
      () => !document.getElementById("settings-backdrop").classList.contains("hidden"),
      "settings dialog"
    );
    const wine = document.getElementById("set-wine-hotkey");
    const shell = document.getElementById("set-shell-context");
    await sleep(100); // integration_status response
    assert(wine && shell, "integration checkboxes missing");
    assert(wine.checked === false, "Win+E interception must be off by default");
    assert(shell.checked === false, "context menu starts disabled in the stub");

    wine.checked = true;
    shell.checked = true;
    document.getElementById("settings-ok").click();
    await waitFor(() => window.__ipcLog.find((e) => e.cmd === "set_wine_hotkey"), "set_wine_hotkey IPC");
    const wineCall = window.__ipcLog.find((e) => e.cmd === "set_wine_hotkey");
    const shellCall = window.__ipcLog.find((e) => e.cmd === "set_context_menu");
    assert(wineCall.args.enabled === true, "wine hotkey should be enabled");
    assert(shellCall && shellCall.args.enabled === true, "context menu should be enabled");

    // Leave both disabled again so later tests see the default state.
    document.getElementById("btn-settings").click();
    await sleep(150);
    document.getElementById("set-wine-hotkey").checked = false;
    document.getElementById("set-shell-context").checked = false;
    document.getElementById("settings-ok").click();
    await sleep(100);
  });
})();
