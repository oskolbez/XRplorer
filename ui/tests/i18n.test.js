// UI language: switching to English via Settings translates the dialog,
// switching back restores the original Russian strings.
(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const assert = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };
  async function waitFor(fn, what, ms = 4000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (fn()) return;
      await sleep(25);
    }
    throw new Error("timeout waiting for " + what);
  }
  const settingsText = () =>
    document.getElementById("settings-backdrop").textContent;
  async function openSettings() {
    document.getElementById("btn-settings").click();
    await waitFor(
      () => !document.getElementById("settings-backdrop").classList.contains("hidden"),
      "settings dialog"
    );
    await sleep(120);
  }

  uiTest("UI language switches settings labels EN -> RU", async () => {
    assert(
      document.getElementById("set-language"),
      "language select missing in settings"
    );
    await openSettings();
    assert(settingsText().includes("Тема"), "expected Russian label initially");
    document.getElementById("set-language").value = "en";
    document.getElementById("settings-ok").click();
    await sleep(250);

    await openSettings();
    assert(
      settingsText().includes("Theme"),
      "expected English 'Theme' label after switching to en"
    );
    assert(
      settingsText().includes("Interface language") ||
        settingsText().includes("Language"),
      "expected English language row label"
    );

    document.getElementById("set-language").value = "ru";
    document.getElementById("settings-ok").click();
    await sleep(250);
    await openSettings();
    assert(
      settingsText().includes("Тема"),
      "expected Russian 'Тема' label after switching back to ru"
    );

    // Restore auto for any later tests.
    document.getElementById("set-language").value = "";
    document.getElementById("settings-ok").click();
    await sleep(150);
  });
})();
