// AI bar: endpoint / key / provider settings are passed to the backend and persisted.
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

  uiTest("AI endpoint settings reach ai_chat and the saved session", async () => {
    window.__ipcLog = [];
    document.getElementById("btn-settings").click();
    await waitFor(
      () => !document.getElementById("settings-backdrop").classList.contains("hidden"),
      "settings dialog"
    );
    document.getElementById("set-ai-endpoint").value = "http://127.0.0.1:9999/v1";
    document.getElementById("set-ai-key").value = "secret";
    document.getElementById("settings-ok").click();
    await sleep(100);

    document.getElementById("ai-provider").value = "openai";
    document.getElementById("ai-model").value = "test-model";
    document.getElementById("ai-input").value = "hello";
    document.getElementById("ai-send").click();

    const call = await waitFor(
      () => window.__ipcLog.find((e) => e.cmd === "ai_chat"),
      "ai_chat IPC"
    );
    assert(call.args.provider === "openai", `provider: ${call.args.provider}`);
    assert(call.args.model === "test-model", `model: ${call.args.model}`);
    assert(call.args.endpoint === "http://127.0.0.1:9999/v1", `endpoint: ${call.args.endpoint}`);
    assert(call.args.apiKey === "secret", `apiKey: ${call.args.apiKey}`);

    const saved = await waitFor(
      () => window.__ipcLog.filter((e) => e.cmd === "save_session").pop(),
      "save_session IPC"
    );
    assert(saved.args.aiEndpoint === "http://127.0.0.1:9999/v1", `saved endpoint: ${saved.args.aiEndpoint}`);
    assert(saved.args.aiProvider === "openai", `saved provider: ${saved.args.aiProvider}`);
    assert(saved.args.aiModel === "test-model", `saved model: ${saved.args.aiModel}`);
    // The API key must never be persisted.
    assert(!JSON.stringify(saved.args).includes("secret"), "api key leaked into the session");

    const output = document.getElementById("ai-output").textContent;
    assert(output === "ok", `unexpected AI output: ${output}`);
  });
})();
