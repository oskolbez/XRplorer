// Color labels and tags: display, context menu, hotkeys, tag dialog, filters.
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
  const cards = () => [...document.querySelectorAll("#view-left .thumb-card")];
  const cardFor = (name) => cards().find((c) => c.textContent.includes(name));
  async function clickCard(name) {
    const card = await waitFor(() => cardFor(name), name + " card");
    card.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await sleep(60);
    return cardFor(name);
  }
  function key(k, opts = {}) {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: k, ...opts })
    );
  }
  async function openMenu(name) {
    const card = await clickCard(name);
    // Plain right-click opens the native shell menu; Shift+right-click opens
    // XRplorer's own menu (which hosts the label/tag commands).
    card.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 40,
        clientY: 40,
        shiftKey: true,
      })
    );
    const menu = document.getElementById("context-menu");
    await waitFor(() => !menu.classList.contains("hidden"), "context menu");
    return menu;
  }
  async function setFilter(value) {
    const input = document.getElementById("filter-input");
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(80);
  }

  uiTest("context menu sets a color label shown on the card", async () => {
    const menu = await openMenu("doc.pdf");
    const red = menu.querySelector(".ctx-color.label-red");
    assert(red, "red swatch missing in context menu");
    red.click();
    await waitFor(() => cardFor("doc.pdf")?.classList.contains("label-red"), "red label on card");
    const card = cardFor("doc.pdf");
    assert(card.classList.contains("has-label"), "has-label class missing");
    assert(card.querySelector(".label-dot"), "label dot missing");
    // Reopening the menu marks the current color as active.
    const menu2 = await openMenu("doc.pdf");
    assert(menu2.querySelector(".ctx-color.label-red").classList.contains("active"), "red swatch not active");
  });

  uiTest("Ctrl+digit sets a label and Ctrl+0 clears it", async () => {
    await clickCard("alpha.txt");
    key("3", { ctrlKey: true });
    await waitFor(() => cardFor("alpha.txt")?.classList.contains("label-yellow"), "yellow label");
    key("0", { ctrlKey: true });
    await waitFor(() => cardFor("alpha.txt") && !cardFor("alpha.txt").classList.contains("has-label"), "label cleared");
  });

  uiTest("tag dialog adds and removes a tag", async () => {
    await clickCard("alpha.txt");
    key("t", { ctrlKey: true, shiftKey: true });
    const backdrop = document.getElementById("tag-backdrop");
    await waitFor(() => !backdrop.classList.contains("hidden"), "tag dialog");
    const input = document.getElementById("tag-input");
    input.value = "Work";
    document.getElementById("tag-add").click();
    await waitFor(
      () => [...document.querySelectorAll("#tag-list .tag-chip")].some((c) => c.textContent.startsWith("work")),
      "work tag in dialog"
    );
    await waitFor(
      () => [...(cardFor("alpha.txt")?.querySelectorAll(".tag-chip") || [])].some((c) => c.textContent === "work"),
      "work tag on card"
    );
    // Remove it again through the chip's ×.
    const chip = [...document.querySelectorAll("#tag-list .tag-chip")].find((c) => c.textContent.startsWith("work"));
    chip.querySelector(".tag-remove").click();
    await waitFor(
      () => ![...(cardFor("alpha.txt")?.querySelectorAll(".tag-chip") || [])].some((c) => c.textContent === "work"),
      "work tag removed from card"
    );
    document.getElementById("tag-close").click();
    await waitFor(() => backdrop.classList.contains("hidden"), "tag dialog closed");
  });

  uiTest("tag: and color: filters narrow the list", async () => {
    // doc.pdf is red from the first test; tag it with "project".
    const menu = await openMenu("doc.pdf");
    [...menu.querySelectorAll(".ctx-item")]
      .find((el) => el.textContent.includes("Метка и теги"))
      .click();
    await waitFor(() => !document.getElementById("tag-backdrop").classList.contains("hidden"), "tag dialog");
    document.getElementById("tag-input").value = "project";
    document.getElementById("tag-add").click();
    await waitFor(
      () => [...(cardFor("doc.pdf")?.querySelectorAll(".tag-chip") || [])].some((c) => c.textContent === "project"),
      "project tag on card"
    );
    document.getElementById("tag-close").click();
    await sleep(80);

    const total = cards().length;
    await setFilter("tag:project");
    assert(cards().length === 1 && cardFor("doc.pdf"), `tag filter should keep 1 of ${total}`);
    await setFilter("color:red");
    assert(cards().length === 1 && cardFor("doc.pdf"), "color filter should keep doc.pdf");
    await setFilter("tag:project color:red");
    assert(cards().length === 1 && cardFor("doc.pdf"), "combined filter should keep doc.pdf");
    await setFilter("tag:nope");
    assert(cards().length === 0, "unknown tag should match nothing");
    await setFilter("tag:project alpha");
    assert(cards().length === 0, "tag + text should match nothing here");
    await setFilter("");
    assert(cards().length === total, "clearing the filter restores all entries");
  });
})();
