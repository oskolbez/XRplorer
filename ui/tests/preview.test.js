// Preview panel: PDF embedding and image preview.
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
  const cardFor = (name) =>
    [...document.querySelectorAll("#view-left .thumb-card")].find((c) => c.textContent.includes(name));

  uiTest("PDF file renders an embedded preview frame", async () => {
    const card = await waitFor(() => cardFor("doc.pdf"), "pdf card");
    card.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    const frame = await waitFor(
      () => document.querySelector("#preview-content iframe.preview-pdf"),
      "pdf preview iframe"
    );
    assert(frame.getAttribute("src") === "about:blank", `unexpected pdf src ${frame.getAttribute("src")}`);
  });

  uiTest("text file renders a text preview", async () => {
    const card = await waitFor(() => cardFor("alpha.txt"), "text card");
    card.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    const pre = await waitFor(() => document.querySelector("#preview-content pre"), "text preview");
    assert(pre.textContent.includes("hello"), `unexpected text preview: ${pre.textContent}`);
  });
})();
