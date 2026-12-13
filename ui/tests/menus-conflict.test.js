// Regression tests for left-click dropdown menus (Views) and the
// transfer-conflict dialog cancel path.
uiTest("Views dropdown opens on toolbar button click and stays visible", async () => {
  const btn = document.getElementById("btn-views");
  if (!btn) throw new Error("btn-views missing");
  btn.click();
  await new Promise((r) => setTimeout(r, 50));
  const ctx = document.getElementById("context-menu");
  if (!ctx) throw new Error("ctx menu element missing");
  if (ctx.classList.contains("hidden"))
    throw new Error("Views menu was hidden immediately after opening click");
  if (!ctx.textContent.includes("Details"))
    throw new Error("Views menu items missing, got: " + ctx.textContent.slice(0, 120));
});

uiTest("conflict dialog cancel resolves with skip", async () => {
  if (typeof window.__rxEvent !== "function")
    throw new Error("__rxEvent dispatcher missing");
  const before = (window.__ipcLog || []).length;
  window.__rxEvent("transfer", {
    kind: "conflict",
    id: 4242,
    requestId: 98765,
    conflicts: [{ source: "C:\\Test\\alpha.txt", target: "C:\\Test\\alpha.txt" }],
  });
  await new Promise((r) => setTimeout(r, 50));
  const backdrop = document.getElementById("conflict-backdrop");
  if (!backdrop || backdrop.classList.contains("hidden"))
    throw new Error("conflict dialog did not open");
  document.getElementById("conflict-cancel").click();
  await new Promise((r) => setTimeout(r, 50));
  const resolve = (window.__ipcLog || [])
    .slice(before)
    .find((e) => e.cmd === "resolve_conflict");
  if (!resolve) throw new Error("resolve_conflict was never invoked after cancel");
  if (resolve.args.requestId !== 98765)
    throw new Error("wrong requestId: " + JSON.stringify(resolve.args));
  if (resolve.args.conflict !== "skip")
    throw new Error("cancel must resolve as skip, got: " + JSON.stringify(resolve.args));
  if (!backdrop.classList.contains("hidden"))
    throw new Error("conflict dialog stayed open after cancel");
});
