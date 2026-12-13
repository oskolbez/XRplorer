// Breadcrumb (path bar) navigation: parent crumbs must open their own
// folder, not the currently displayed one.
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
  const crumbs = () => [...document.querySelectorAll("#breadcrumbs-left .crumb")];
  const crumbTexts = () => crumbs().map((c) => c.textContent);

  uiTest("breadcrumb parent click navigates to that folder", async () => {
    // Boot lands on the home dir C:\Test (fixture). Open the "beta" folder
    // by double-clicking its card/row (index 1 in the fixture listing).
    const beta = await waitFor(
      () => document.querySelector('#view-left [data-index="1"]'),
      "beta entry"
    );
    beta.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    await waitFor(() => crumbTexts().join("/") === "C:/Test/beta", "breadcrumbs at beta");
    assert(crumbs().length === 3, `expected 3 crumbs, got ${crumbTexts()}`);

    // Click the middle crumb ("Test"): must go UP to C:\Test, not stay.
    const testCrumb = crumbs().find((c) => c.textContent === "Test");
    assert(testCrumb, "Test crumb missing");
    testCrumb.click();
    await waitFor(() => crumbTexts().join("/") === "C:/Test", "breadcrumbs back at Test");
    assert(crumbs().length === 2, `expected 2 crumbs after up-nav, got ${crumbTexts()}`);

    // And the drive crumb goes to the drive root.
    const driveCrumb = crumbs().find((c) => c.textContent === "C:");
    assert(driveCrumb, "drive crumb missing");
    driveCrumb.click();
    await waitFor(() => crumbTexts().join("/") === "C:", "breadcrumbs at drive root");
  });
})();
