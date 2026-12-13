// Media filter tokens (dur/res/orient) backed by the file_meta cache.
(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const assert = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };
  async function waitFor(fn, what, ms = 6000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const v = fn();
      if (v) return v;
      await sleep(50);
    }
    throw new Error("timeout waiting for " + what);
  }
  const cards = () => [...document.querySelectorAll("#view-left .thumb-card")];
  async function setFilter(value) {
    const input = document.getElementById("filter-input");
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(60);
  }

  uiTest("media filter tokens: dur, res, orient", async () => {
    await waitFor(() => cards().length >= 3, "entries");
    await setFilter("dur:>1m");
    await waitFor(() => cards().length === 1 && cards()[0].textContent.includes("alpha.txt"), "dur:>1m -> alpha");
    await setFilter("res:1080p");
    await waitFor(() => cards().length === 1 && cards()[0].textContent.includes("alpha.txt"), "res:1080p -> alpha");
    await setFilter("res:4k");
    await waitFor(() => cards().length === 0, "res:4k -> none");
    await setFilter("orient:vertical");
    await waitFor(() => cards().length === 1 && cards()[0].textContent.includes("doc.pdf"), "orient:vertical -> doc.pdf");
    await setFilter("orient:landscape");
    await waitFor(() => cards().length === 1 && cards()[0].textContent.includes("alpha.txt"), "orient:landscape -> alpha");
    await setFilter("dur:<60s");
    await waitFor(() => cards().length === 0, "dur:<60s -> none");
    await setFilter("orient:vertical doc");
    await waitFor(() => cards().length === 1 && cards()[0].textContent.includes("doc.pdf"), "orient + text");
    await setFilter("");
  });
})();
