// XRplorer Frontend — XYplorer-style Dual-Pane Explorer + Hold-LMB Preview
// No framework: virtualized DOM, delegated events, IPC over WebView2.

(() => {
  "use strict";

  // ---------------------------------------------------------------- IPC
  let reqId = 1;
  const pending = new Map();
  const listeners = new Map();

  window.__rxResolve = (resp) => {
    const entry = pending.get(resp.id);
    if (!entry) return;
    pending.delete(resp.id);
    if (entry.timer) clearTimeout(entry.timer);
    if (resp.ok) entry.resolve(resp.data);
    else entry.reject(new Error(resp.error || "IPC error"));
  };

  window.__rxEvent = (name, payload) => {
    const list = listeners.get(name);
    if (list) list.forEach((fn) => fn(payload));
  };

  function invoke(cmd, args = {}, timeoutMs = 0) {
    return new Promise((resolve, reject) => {
      const id = reqId++;
      const entry = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (pending.delete(id)) reject(new Error(`IPC timeout: ${cmd}`));
        }, timeoutMs);
      }
      pending.set(id, entry);
      window.ipc.postMessage(JSON.stringify({ id, cmd, args }));
    });
  }

  function onEvent(name, fn) {
    if (!listeners.has(name)) listeners.set(name, []);
    listeners.get(name).push(fn);
  }

  // ---------------------------------------------------------------- Helpers
  const $ = (id) => document.getElementById(id);

  // Inbound drops from other applications (wry forwards CF_HDROP paths).
  window.__rxExternalDrop = (paths, x, y) => {
    if (!Array.isArray(paths) || !paths.length) return;
    const el = document.elementFromPoint(x, y);
    let destDir = "";

    const treeRow = el && el.closest ? el.closest(".tree-row") : null;
    if (treeRow && treeRow.dataset.path) destDir = treeRow.dataset.path;

    if (!destDir) {
      const tabEl = el && el.closest ? el.closest(".tab") : null;
      if (tabEl && tabEl.dataset.tabId) {
        for (const paneName of ["left", "right"]) {
          const tab = state.panes[paneName].tabs.find((t) => t.id === tabEl.dataset.tabId);
          if (tab) {
            destDir = tab.path;
            break;
          }
        }
      }
    }

    if (!destDir) {
      const itemEl = el && el.closest ? el.closest("[data-index]") : null;
      if (itemEl) {
        const hostPane = itemEl.closest(".file-pane")?.dataset.pane;
        const candidates = hostPane ? [hostPane] : ["left", "right"];
        for (const paneName of candidates) {
          const vc = state.panes[paneName]?.vc;
          if (!vc) continue;
          const entry = vc.items[Number(itemEl.dataset.index)];
          if (entry) {
            destDir = entry.isDir ? entry.path : parentPath(entry.path);
            break;
          }
        }
      }
    }

    if (!destDir) {
      const paneEl = el && el.closest ? el.closest(".file-pane") : null;
      if (paneEl && paneEl.dataset.pane) destDir = activeTab(paneEl.dataset.pane)?.path || "";
    }
    if (!destDir) destDir = activeTab()?.path || "";
    if (!destDir) return;
    const normDir = (p) => String(p || "").replace(/[\\/]+$/, "").toLowerCase();
    const destNorm = normDir(destDir);
    const filtered = paths.filter((p) => normDir(parentPath(p) || "") !== destNorm);
    if (!filtered.length) return;
    transferWithConflicts("copy", filtered, destDir);
  };

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function plural(n, one, few, many) {
    const m10 = n % 10;
    const m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return one;
    if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
    return many;
  }

  function formatBytes(bytes) {
    if (!bytes) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    let val = bytes;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i++;
    }
    return `${val.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
  }

  function formatDate(ms) {
    if (!ms) return "";
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    switch (state.dateFormat) {
      case "iso":
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      case "dmy":
        return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      case "time":
        return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      default:
        return (
          d.toLocaleDateString() +
          " " +
          d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        );
    }
  }

  function copyPathsText(paths) {
    return paths
      .map((p) => {
        const en = entryByPath(p);
        return state.copyTrailingSlash && en?.isDir && !/[\/]$/.test(p) ? p + "\\" : p;
      })
      .join("\n");
  }

  function copyTextToClipboard(text) {
    invoke("clipboard_set_text", { text }).catch(() => navigator.clipboard?.writeText(text));
  }

  function baseName(path) {
    return path.split(/[\\/]/).filter(Boolean).pop() || path;
  }

  function parentPath(path) {
    const clean = String(path).replace(/[\\/]+$/, "");
    const idx = Math.max(clean.lastIndexOf("\\"), clean.lastIndexOf("/"));
    if (idx <= 0) return clean.endsWith(":") ? clean + "\\" : clean;
    let parent = clean.slice(0, idx);
    if (/^[A-Za-z]:$/.test(parent)) parent += "\\";
    return parent;
  }

  function joinPath(dir, name) {
    if (!dir) return name;
    return dir.replace(/[\\/]+$/, "") + "\\" + name;
  }

  function normalizePath(path) {
    let p = String(path || "").trim();
    if (p.length > 1 && p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
    if (/^[A-Za-z]:$/.test(p)) p += "\\";
    return p;
  }

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  // ---------------------------------------------------------------- State
  function newPaneState() {
    return {
      tabs: [],
      activeTabId: null,
      entries: [],
      selected: new Set(),
      freeBytes: 0,
      totalBytes: 0,
      focusIndex: -1,
      anchorIndex: -1,
      searchEntries: null,
      searchToken: 0,
      duplicatesMode: false,
      paperMode: null,
      paperEntries: null,
      paperToken: 0,
      contentEntries: null,
      contentToken: 0,
      branchEntries: null,
      branchToken: 0,
      archive: null,
      archiveEntries: null,
      vc: null,
    };
  }

  const state = {
    drives: [],
    homeDir: "",
    quickAccess: [],
    agentPort: null,
    activePane: "left",
    splitView: true,
    showPreview: true,
    showHidden: false,
    viewMode: "thumbs", // "thumbs" | "details" | "list"
    detailsWithThumbs: true,
    detailsGroupBy: "none",
    dateFormat: "system",
    theme: "dark", // "dark" | "light"
    uiLanguage: "", // "" = auto (system locale), "ru", "en"
    sortField: "name",
    sortOrder: "asc",
    sortField2: null,
    sortOrder2: "asc",
    foldersFirst: true,
    filterQuery: "",
    filterHistory: [],
    searchTemplates: [],
    searchMatchCase: false,
    searchMode: false,
    contentSearch: false,
    contentSearchExtensions:
      "txt, md, rs, js, ts, json, toml, yaml, yml, xml, html, css, csv, log, ini, bat, ps1, py",
    syncPanes: false,
    infoTab: "preview",
    previewHoldMs: 180,
    previewAutoplay: true,
    previewPlayMode: "loop",
    previewFirstSeconds: 0,
    previewKeepPlayingHidden: false,
    previewAudioWhenHidden: false,
    previewStaticSkipMs: 0,
    previewZoomFit: true,
    previewBorderStyle: "shadow",
    previewHighQuality: true,
    previewAutoRotate: true,
    previewTransparency: "grid",
    previewTransparencyColor1: "#ffffff",
    previewTransparencyColor2: "#d7d7d7",
    previewOverlayZoomFit: true,
    previewOverlayTopAlign: false,
    previewOverlayBg: "darkgray",
    previewBlowUp: true,
    previewTabSpaces: 0,
    previewUtf8Detect: true,
    previewDelayMs: 0,
    foldersAlwaysAsc: false,
    mixedSortDate: false,
    sortByBaseName: false,
    sortSizeDescDefault: true,
    sortDateDescDefault: true,
    keepCurrentInView: true,
    scrollTopAfterSort: true,
    showSortHeaders: false,
    renameExcludeExt: true,
    renameHideExtension: false,
    renameSerialUpDown: true,
    renameShowLength: false,
    renameUseDialog: false,
    renameAutoReplaceInvalid: false,
    renameResortAfter: true,
    renameArchiveOnFolder: false,
    autoRefresh: true,
    refreshIncludeNetwork: true,
    refreshDuringOps: true,
    dimSelectedIcons: false,
    genericIconsFast: false,
    genericIconsOnlyNetwork: false,
    customIconsEnabled: true,
    historyNoDuplicates: false,
    historyRetainsSelections: false,
    singleClickOpen: false,
    singleClickIconOnly: false,
    pointToSelect: false,
    pointToSelectIconOnly: false,
    hoverHighlight: true,
    dragShowStatus: true,
    disallowDragFromList: false,
    confirmDragDrop: false,
    confirmCopyMove: false,
    deleteOnKeyUp: false,
    copyTrailingSlash: false,
    pasteToSelectedFolder: true,
    showEmptyListMessage: true,
    showVersionInStatus: false,
    startupPath: "",
    startupExpandTree: true,
    startupPane: "last",
    startupWindowState: "last",
    cliPathNewTab: false,
    trayOnClose: true,
    minimizeToTrayStart: false,
    checkUpdatesOnStartup: false,
    backupSessionOnSave: true,
    keepPaneDataPrivate: false,
    accentColor: "",
    listStylesGlobal: false,
    semiGrid: false,
    underlineSelected: false,
    stickyCheckbox: false,
    lineSpacing: 1,
    showAgeMaxHours: 0,
    clipDimmedIcons: true,
    clipColoredLines: false,
    verticalGridLines: true,
    nameColMinWidth: 0,
    autosizeMaxWidth: 0,
    fontMain: "",
    fontButtons: "",
    fontToolbar: "",
    fontCode: "",
    fontEdit: "",
    zoomByWheel: true,
    deleteToRecycleBin: true,
    textPreviewDisabled: [],
    textPreviewCustom: [],
    textPreviewRemoved: [],
    clipHistory: [],
    foBackground: true,
    foQueue: true,
    foSuppressDeleteConfirm: false,
    foPreservePerms: true,
    foProgressModeless: true,
    undoLogEnabled: true,
    undoRemember: true,
    undoEvenWithoutSaving: true,
    undoMaxEntries: 100,
    undoLabelFormat: "age",
    undoPromptMode: "10min",
    undoShowLastActions: true,
    undoSingleStepMode: "single",
    undoShowOptions: true,
    clipLogEnabled: false,
    findShowRelativePath: true,
    findSyncTree: true,
    findCacheResults: false,
    findCacheMax: 1000,
    findFollowJunctions: false,
    findShowResultsIn: "current",
    findShowQuickInCurrent: true,
    findShowInfoInList: true,
    findInheritColumns: true,
    findExtendedPattern: true,
    findSmartBoolean: false,
    branchPersistAcross: false,
    branchToggleSameQuery: false,
    branchAutoRefresh: true,
    branchLevelIndentPx: 12,
    branchTreeSortDefault: false,
    branchFoldersPassFilters: false,
    branchMultiTop: false,
    branchDefaultType: "all",
    vfFilesOnly: false,
    vfPersistAcross: false,
    vfToggleSameFilter: false,
    vfIgnoreDiacritics: true,
    vfExtendedPattern: true,
    vfShowInfoInList: true,
    vfShowInfoInTab: false,
    lfHighlight: false,
    lfAutoSelectFirst: false,
    lfPersistent: false,
    lfNavKeys: false,
    lfDelayMs: 0,
    taEnabled: true,
    taMatchMode: "beginning",
    taHighlight: true,
    taIgnoreDiacritics: false,
    taPasteAndFind: false,
    taRedirectToFilter: false,
    thSize1W: 64,
    thSize1H: 64,
    thSize2W: 192,
    thSize2H: 192,
    thSize3W: 300,
    thSize3H: 200,
    thCacheOnDisk: true,
    thIncludeLocal: true,
    thIncludeRemovable: true,
    thIncludeSearchResults: false,
    thCachedOnly: false,
    thCreateAll: false,
    thShowRaw: true,
    thShowNonImages: true,
    thShowFolder: false,
    thShowInTiles: true,
    thSmallSize: 64,
    thLargeSize: 192,
    thShowFileIcon: false,
    thShowCaption: true,
    thFilmStrip: true,
    thShowDimensions: false,
    thAlignBottom: false,
    thZoomFill: false,
    thQuality: "highspeed",
    thTransparency: "white",
    thStyle: "frame",
    thPadding: 5,
    thCaptionLines: 4,
    thUseBg: false,
    thBgColor: "#f9f9f9",
    buWholeScreen: true,
    buCentered: false,
    buBorder: false,
    buShrinkToFit: true,
    buFitWidthOnly: false,
    buAllowPanning: false,
    buMovement: "loupe",
    buOnLeft: true,
    buOnMiddle: false,
    buOnRight: false,
    buStayUp: false,
    buFitToScreen: false,
    buFitWidthPopup: false,
    buByThumb: true,
    buIconsToo: false,
    buAudioPreview: false,
    buAudioLoop: true,
    buFolderPreview: false,
    buFolderInTree: true,
    buFolderInList: true,
    buFolderLeftUp: true,
    buFolderRightUp: false,
    buFolderSort: "name",
    previewOverlayStatusBar: false,
    tabNewPath: "",
    tabOpenNext: "next",
    tabCloseActivate: "right",
    tabCycleMRU: false,
    tabReuseExisting: false,
    tabMaxCount: 0,
    tabMaxWidth: 0,
    tabShowIcons: true,
    tabSelectedBold: true,
    tabFlexibleWidth: true,
    tabShowNewBtn: true,
    tabShowListBtn: true,
    tabPromptLocked: false,
    tabDragAutoSelect: true,
    tabDragDelayMs: 1000,
    tabDragInactivePane: true,
    tabCaptions: "name",
    tabCloseMode: "selected",
    tabVisualStyle: "windows",
    tabYellowHighlight: false,
    tabAutosaveTabsets: false,
    tabHomeRestoresLayout: false,
    dpTabKey: "panes",
    dpResizeMode: "both",
    dpKeepFirst: false,
    dpSyncRelative: true,
    shellScope: "user",
    shellAsDefault: false,
    dndUseStandard: true,
    dndSameDrive: "move",
    dndDiffDrive: "copy",
    featTagging: true,
    featUserCommands: true,
    featScripting: true,
    featDualPane: true,
    featTabsets: true,
    featCatalog: true,
    featShortcuts: true,
    foBackgroundScope: "all",
    foCustomCopyUse: false,
    foCustomCopyAllCopy: true,
    foCustomCopyNoProgressDup: false,
    foCustomCopyAllMove: true,
    foCustomCopyCrossOnly: false,
    foCustomCopyNoProgressIntra: false,
    foDefaultRepeat: false,
    foExternalHandler: "none",
    foBackupReplace: false,
    foBackupReplacePath: "",
    checkboxSelection: false,
    treePathTracing: true,
    showFolderSizes: true,
    findPanelOpen: false,
    findAutoSync: false,
    syncDiff: null,
    confirmDelete: false,
    confirmBatch: false,
    defaultConflictPolicy: "ask",
    thumbCacheLimitMb: 512,
    panes: { left: newPaneState(), right: newPaneState() },
    closedTabs: [],
    thumbByPath: new Map(), // path -> { url, mtimeMs, size, px }
    thumbRequested: new Set(),
    thumbFailed: new Set(),
    thumbQueue: new Map(),
    thumbFresh: true,
    thumbFlushTimer: null,
    currentEpoch: 0,
    treeExpanded: new Set(),
    treeFilter: "",
    treeChildren: new Map(),
    miniTree: false,
    branchView: false,
    treeSections: { catalog: true, paper: true, favorites: true, quick: true, recent: true, drives: true },
    treeCollapsed: {
      catalog: false,
      paper: false,
      favorites: false,
      quick: false,
      recent: false,
      drives: false,
    },
    treeOrder: ["catalog", "paper", "favorites", "quick", "recent", "drives"],
    favorites: [],
    favoriteLabels: {},
    aliases: {},
    recent: [],
    catalog: [],
    paperFolders: [],
    pfa: [],
    dropStack: [],
    sevenZip: false,
    updateUrl: "",
    tabGroups: { left: [], right: [] },
    paneSplit: 0.5,
    columnWidths: {
      name: null,
      size: 105,
      extension: 90,
      modified: 155,
      label: 90,
      tags: 170,
      attributes: 90,
      fullpath: 260,
      created: 155,
    },
    columns: {
      order: [
        "name",
        "size",
        "extension",
        "modified",
        "label",
        "tags",
        "attributes",
        "fullpath",
        "created",
      ],
      visible: {
        name: true,
        size: true,
        extension: true,
        modified: true,
        label: false,
        tags: false,
        attributes: false,
        fullpath: false,
        created: false,
      },
    },
    viewPresets: [],
    folderViews: {},
    colorFilters: [],
    customColumns: [],
    scripts: [],
    backupPath: "",
    hotkeys: {},
    customToolbar: [],
    viewDefaults: {
      viewMode: "thumbs",
      sortField: "name",
      sortOrder: "asc",
      columns: {
        order: [
          "name",
          "size",
          "extension",
          "modified",
          "label",
          "tags",
          "attributes",
          "fullpath",
          "created",
        ],
        visible: {
          name: true,
          size: true,
          extension: true,
          modified: true,
          label: false,
          tags: false,
          attributes: false,
          fullpath: false,
          created: false,
        },
      },
      columnWidths: {
        name: null,
        size: 105,
        extension: 90,
        modified: 155,
        label: 90,
        tags: 170,
        attributes: 90,
        fullpath: 260,
        created: 155,
      },
      zoom: 185,
      theme: "dark",
    },
    useViewDefaultsForNewTabs: false,
    currentPreview: null,
    currentPreviewEntry: null,
    dragPayload: null,
    clipboard: null, // { sources: [], cut: bool }
    aiProvider: "ollama",
    aiModel: "qwen2.5:7b",
    aiEndpoint: "", // empty = provider default
    aiApiKey: "", // memory only, never persisted
    wineHotkey: false, // Win+E interception, off by default
    smartRules: null, // restored from the session, defaults applied lazily
  };

  let tabCounter = 1;
  function makeTab(path) {
    return {
      id: "tab_" + tabCounter++,
      path,
      title: baseName(path),
      history: [path],
      histIndex: 0,
      locked: false,
      pinned: false,
    };
  }

  function tabsFromSession(savedTabs) {
    const valid = (savedTabs || []).filter((entry) => {
      const p = typeof entry === "string" ? entry : entry && entry.path;
      return typeof p === "string" && p.length > 0;
    });
    return valid.map((entry) => {
      const path = typeof entry === "string" ? entry : entry.path;
      const tab = makeTab(path);
      if (!entry || typeof entry !== "object") return tab;
      if (entry.locked) tab.locked = true;
      if (entry.pinned) tab.pinned = true;
      if (entry.searchResults) {
        tab._searchResults = true;
        tab.pinned = true;
      }
      if (
        Array.isArray(entry.history) &&
        entry.history.length > 0 &&
        entry.history.every((p) => typeof p === "string" && p)
      ) {
        tab.history = entry.history.slice();
        tab.histIndex = clamp(
          Number.isFinite(Number(entry.histIndex)) ? Number(entry.histIndex) : 0,
          0,
          tab.history.length - 1
        );
        tab.path = tab.history[tab.histIndex];
        tab.title = baseName(tab.path);
      }
      if (entry.viewState && typeof entry.viewState === "object") tab.viewState = entry.viewState;
      if (typeof entry.title === "string" && entry.title) tab.title = entry.title;
      if (typeof entry.color === "string" && entry.color) tab.color = entry.color;
      return tab;
    });
  }

  function activeTab(paneName = state.activePane) {
    const p = state.panes[paneName];
    return p.tabs.find((t) => t.id === p.activeTabId) || p.tabs[0];
  }

  function activePaneState() {
    return state.panes[state.activePane];
  }

  function selectedEntry() {
    const pane = activePaneState();
    if (pane.focusIndex >= 0 && pane.vc) return pane.vc.items[pane.focusIndex] || null;
    const path = Array.from(pane.selected)[0];
    return pane.entries.find((e) => e.path === path) || null;
  }

  // ---------------------------------------------------------------- DOM refs
  const elTreeRoot = $("tree-root");
  const elAddress = $("address-input");
  const crumbsEl = (paneName) => $(`breadcrumbs-${paneName}`);
  const suggEl = () => $("address-suggestions");
  let addressEditorPane = "left";
  const elFilter = $("filter-input");
  const elPreviewContent = $("preview-content");
  const elPreviewMeta = $("preview-meta");
  const elStatusItems = $("status-items");
  const elStatusSelected = $("status-selected");
  const elStatusFree = $("status-free");
  const elStatusAgent = $("status-agent");
  const elStatusThumbs = $("status-thumbs");
  const elZoomSlider = $("zoom-slider");
  const elCtxMenu = $("context-menu");
  let ctxMenuOpenedAt = 0;

  // ---------------------------------------------------------------- i18n
  // Russian is the source language (keys in I18N_EN are the original
  // Russian UI strings); English is applied by a DOM translator that
  // rewrites text nodes/attributes and watches for dynamic content, so
  // logic code stays untouched.
  const I18N_EN = {"(пусто)": "(empty)", "+ Правило": "+ Rule", ", в цикле": ", in loop", ", свои из": ", own from", ". Переменные:": ". Variables:", "7z-архив по томам создан": "Multi-volume 7z archive created", "7z-архив создан": "7z archive created", "; шаблоны имён:": "; name templates:", "A (архив)": "A (archive)", "AI-агент (видит открытые панели и выделение | мост: 127.0.0.1:47321)": "AI agent (sees open panes and selection | bridge: 127.0.0.1:47321)", "AI-ассистент": "AI assistant", "AI-ассистент (Ctrl+Space)": "AI assistant (Ctrl+Space)", "API-ключ": "API key", "C:\\путь": "C:\\path", "Drop Stack: временный стек файлов (перетащите файлы на кнопку или Shift+ПКМ → Добавить в стек)": "Drop Stack: temporary file stack (drag files onto the button or Shift+Right-click → Add to stack)", "H (скрытый)": "H (hidden)", "OpenAI-совместимый": "OpenAI-compatible", "OpenAI-совместимый режим: /v1/chat/completions (LM Studio, llama.cpp, шлюзы). Только http:// — TLS в встроенном клиенте не поддерживается.": "OpenAI-compatible mode: /v1/chat/completions (LM Studio, llama.cpp, gateways). HTTP only — the built-in client does not support TLS.", "R (только чтение)": "R (read-only)", "Robocopy выполняется синхронно и ждёт завершения; TeraCopy запускается в своём окне. Конфликты при этом разрешает сам обработчик.": "Robocopy runs synchronously and waits for completion; TeraCopy starts in its own window. Conflicts are resolved by the handler itself.", "S (системный)": "S (system)", "Sync Select учитывает относительные пути": "Sync Select honors relative paths", "Win+E перехватывается, пока XRplorer запущен (включая работу в трее). По умолчанию выключено.": "Win+E is intercepted while XRplorer is running (including in the tray). Off by default.", "XRplorer — файловый менеджер по умолчанию (HKCU)": "XRplorer is the default file manager (HKCU)", "http://127.0.0.1:11434 (пусто = по провайдеру)": "http://127.0.0.1:11434 (empty = provider default)", "Автовоспроизведение аудио/видео": "Autoplay audio/video", "Автовыбирать первое совпадение": "Auto-select first match", "Автовыбирать также вкладки неактивной панели": "Also auto-select tabs in the inactive pane", "Автовыбор вкладки при перетаскивании поверх": "Auto-select tab on drag-over", "Автозамена недопустимых символов при переименовании": "Auto-replace invalid characters when renaming", "Автообновление вида ветки": "Branch view auto-refresh", "Автообновление панелей": "Auto-refresh panes", "Автообновление: сетевые расположения": "Auto-refresh: network locations", "Автоопределение UTF-8 в текстовом превью": "UTF-8 auto-detection in text preview", "Автоповорот по EXIF": "Auto-rotate by EXIF", "Автосинхронизация с панелью": "Auto-sync with pane", "Автосохранять наборы вкладок при переключении": "Auto-save tabsets on switch", "Адреса-алиасы": "Address aliases", "Акцентный цвет интерфейса": "Interface accent color", "Архивный": "Archive", "Ассоциации файлов (PFA)": "File associations (PFA)", "Атрибуты": "Attributes", "Атрибуты и время": "Attributes & time", "Аудио": "Audio", "Аудио по кругу": "Loop audio", "Без даты": "No date", "Без индикатора прогресса при дублировании (копирование)": "No progress indicator for duplications (copy)", "Без индикатора прогресса при перемещениях внутри диска": "No progress indicator for intra-volume moves", "Без рамки": "No frame", "Безопасность перетаскивания и подтверждений": "Drag & confirmation safety", "Белый": "White", "Белый фон": "White background", "Быстрые иконки только в сетевых расположениях": "Fast icons only in network locations", "Быстрые общие иконки (без создания миниатюр)": "Fast generic icons (no thumbnails)", "В дереве": "In tree", "В конце": "At the end", "В начале имени": "At name start", "В полном пути": "In full path", "В списке": "In list", "Вверх (Backspace)": "Up (Backspace)", "Версия в строке состояния": "Version in status bar", "Вертикальные линии сетки в таблице": "Vertical grid lines in details", "Вести журнал буфера обмена и разрешить восстановление": "Keep a clipboard history and allow restoring it", "Вести журнал и включить отмену/повтор": "Keep a log and enable undo/redo", "Ветка: все файлы из подпапок": "Branch view: all files from subfolders", "Вид": "View", "Вид ветки (Branch View)": "Branch View", "Вид папки приведён к умолчанию": "Folder view restored to default", "Вид папки сброшен": "Folder view reset", "Вид по умолчанию": "Default view", "Видео": "Video", "Видео: пропуск к начальному кадру, мс": "Video: skip to first frame, ms", "Виды": "Views", "Визуальные фильтры — только к файлам": "Visual filters apply to files only", "Визуальный стиль": "Visual style", "Вкладке «Результаты поиска» (закреплённая)": "\"Search results\" tab (pinned)", "Вкладки": "Tabs", "Включая подпапки": "Including subfolders", "Включён мгновенный поиск по вводу": "Enable type-ahead find", "Внешний обработчик копирования": "External copy handler", "Возможности (Features)": "Features", "Возраст действия (назад по времени)": "Action age (time ago)", "Восстановить": "Restore", "Вперёд (Alt+Right)": "Forward (Alt+Right)", "Вписывать всплывающее в экран": "Fit popup to screen", "Время меняется только для одного элемента.": "Time can only be changed for a single item.", "Все": "All", "Все пользователи (потребуется подтверждение UAC)": "All users (UAC confirmation required)", "Все сохранённые виды папок очищены": "All saved folder views cleared", "Все типы": "All types", "Всегда": "Always", "Всегда показывать первую панель": "Always keep first pane visible", "Всем операциям": "All operations", "Всплывающее превью: выравнивать сверху при обрезке": "Popup preview: top-align when cropped", "Всплывающее превью: масштабировать под экран": "Popup preview: fit to screen", "Всплывающее только по ширине": "Popup width only", "Вставить (Ctrl+V)": "Paste (Ctrl+V)", "Вставка текста запускает поиск": "Pasted text triggers find", "Вставлять в выбранную папку": "Paste into selected folder", "Выберите один или несколько элементов для переименования": "Select one or more items to rename", "Выберите файл": "Select a file", "Выбранная вкладка жирным": "Selected tab bold", "Выделение чекбоксами": "Checkbox selection", "Выделите ровно два файла для сравнения": "Select exactly two files to compare", "Выделите файлы вместе с архивом": "Select the files together with the archive", "Выделите файлы для подсчёта хеша": "Select files to hash", "Выделите части файла (.001, .002, ...)": "Select file parts (.001, .002, ...)", "Выполнить": "Execute", "Выравнивать миниатюры по низу": "Align thumbnails to the bottom", "Вырезать (Ctrl+X)": "Cut (Ctrl+X)", "Высокая скорость": "High speed", "Высокое качество": "High quality", "Высококачественный ресемплинг изображений": "High-quality image resampling", "ГБ": "GB", "ГГГГ-ММ-ДД чч:мм": "YYYY-MM-DD hh:mm", "Где угодно в имени": "Anywhere in name", "Гибкая ширина вкладок": "Flexible tab width", "Горячие клавиши": "Hotkeys", "Готово": "Done", "Граница «большого» размера, px": "\"Large size\" threshold, px", "Граница «маленького» размера, px": "\"Small size\" threshold, px", "Граница предпросмотра:": "Preview border:", "ДД.ММ.ГГГГ чч:мм": "DD.MM.YYYY hh:mm", "Даже при выходе без сохранения настроек": "Even when exiting without saving settings", "Дата": "Date", "Дата и время": "Date and time", "Дата: сортировка по убыванию по умолчанию": "Date: descending by default", "Две панели (F10)": "Dual pane (F10)", "Движение": "Movement", "Двойная панель": "Dual pane", "Действие": "Action", "Действие перетаскивания на другой диск": "Drag action on a different drive", "Действие перетаскивания на тот же диск": "Drag action on the same drive", "Дерево папок": "Folder tree", "Диалог для переименования одиночных элементов": "Dialog for single-item rename", "Диски": "Drives", "Для всех операций копирования": "For all copy operations", "Для всех операций перемещения": "For all move operations", "Для синхронизации нужны две панели": "Two panes are needed for sync", "Для сравнения нужны две панели": "Two panes are needed for comparison", "Добавить": "Add", "Добавить «Открыть в XRplorer» в контекстное меню папок Windows": "Add \"Open in XRplorer\" to the Windows folder context menu", "Добавить ассоциацию": "Add association", "Добавить кнопку": "Add button", "Добавить колонку": "Add column", "Добавить правило": "Add rule", "Добавить текущую папку": "Add current folder", "Добавить…": "Add…", "Документы": "Documents", "Домой — также восстанавливать раскладку списка": "Going home also restores the list layout", "Дубли": "Duplicates", "Если действие старше 10 минут": "If the action is older than 10 minutes", "Живой фильтр (Live Filter Box)": "Live Filter Box", "Журнал действий отключён в настройках": "Action log is disabled in settings", "Жёлтая подсветка выбранной вкладки (классика)": "Yellow highlight for selected tab (classic)", "Задача передана в TeraCopy (выполняется в его окне)": "Task handed to TeraCopy (runs in its window)", "Задержка автовыбора, мс": "Auto-select delay, ms", "Задержка перед применением фильтра, мс": "Filter apply delay, ms", "Задержка показа превью, мс": "Preview show delay, ms", "Задержка удержания ЛКМ, мс": "LMB hold delay, ms", "Зажмите ЛКМ для полного экрана": "Hold LMB for fullscreen", "Закрыть": "Close", "Закрыть панель поиска": "Close find panel", "Замена, например photo_$1": "Replacement, e.g. photo_$1", "Заменить": "Replace", "Заменить, если новее": "Replace if newer", "Заменять": "Replace", "Заменять, если новее": "Replace if newer", "Заполнять область миниатюры (обрезка)": "Zoom to fill thumbnail area", "Запретить перетаскивание из списка файлов": "Ban dragging from file list", "Запуск и выход": "Startup & exit", "Затемнять неактивную панель": "Shade inactive pane", "Значок файла поверх миниатюры": "File icon overlay on thumbnail", "Игнорировать диакритику": "Ignore diacritics", "Играть аудио при скрытой панели": "Play audio when pane hidden", "Избранное": "Favorites", "Изменено до:": "Modified before:", "Изменено после:": "Modified after:", "Изменён": "Modified", "Изображения": "Images", "Импорт": "Import", "Имя": "Name", "Имя и расположение": "Name & location", "Имя колонки...": "Column name...", "Имя объединённого файла": "Joined file name", "Имя папки": "Folder name", "Имя пресета...": "Preset name...", "Имя скрипта...": "Script name...", "Имя шаблона поиска": "Search template name", "Имя:": "Name:", "Инвертировать": "Invert", "Интеграция с оболочкой": "Shell integration", "Искать в подпапках (рекурсивно)": "Search in subfolders (recursive)", "Искать скрытые": "Search hidden", "Исключить пути, содержащие (по одной подстроке в строке):": "Exclude paths containing (one substring per line):", "Исключённые": "Excluded", "Использовать пользовательские правила копирования": "Use custom copy rules", "История вкладок без повторов": "Tab history without duplicates", "История операций": "Operation history", "История операций...": "Operation history...", "История пуста": "History is empty", "История сохраняет выделение и позицию": "History keeps selection and position", "История фильтра (Alt+↓)": "Filter history (Alt+↓)", "История фильтра пуста": "Filter history is empty", "Ищет файлы с одинаковым содержимым в расположении со вкладки «Имя и расположение».": "Finds files with identical contents in the location from the \"Name & location\" tab.", "КБ": "KB", "Как в прошлый раз (обычное)": "As last time (normal)", "Каталог": "Catalog", "Качество": "Quality", "Клавиша Tab": "Tab key", "Клавиши навигации в поле фильтра (↑/↓ — выбор)": "Navigation keys in the filter box (↑/↓ — select)", "Классический": "Classic", "Кнопки закрытия X на вкладках": "Close (X) buttons on tabs", "Кнопки и подписи:": "Buttons & labels:", "Код / превью текста:": "Code / text preview:", "Колонки таблицы": "Details columns", "Команда или действие...": "Command or action...", "Команды:": "Commands:", "Конфликт имён": "Name conflict", "Копирование": "Copying", "Копировать": "Copy", "Копировать (Ctrl+C)": "Copy (Ctrl+C)", "Копировать (Windows)": "Copy (Windows standard)", "Копировать в другую панель (Ctrl+F5)": "Copy to other pane (Ctrl+F5)", "Копировать в новую подпапку": "Copy into a new subfolder", "Копировать пути папок с завершающим слэшем": "Copy folder paths with trailing slash", "Копировать элементы? (Отмена — переместить)": "Copy items? (Cancel — move instead)", "Корзина": "Recycle bin", "Кэш миниатюр": "Thumbnail cache", "Кэшировать миниатюры на диск": "Cache thumbnails on disk", "Кэшировать результаты поиска": "Cache search results", "Левая": "Left", "Левая фиксирована": "Left pane fixed", "Левую вкладку": "Left tab", "Лимит, МБ": "Limit, MB", "Липкое выделение чекбоксами при навигации": "Sticky checkbox selection on navigation", "Лупа (за курсором)": "Loupe (follows cursor)", "МБ": "MB", "Макс. ширина вкладки, px (0 — всё пространство)": "Max tab width, px (0 — all space)", "Макс. ширина колонок при автоподборе, px (0 — без ограничения)": "Max column width on autofit, px (0 — unlimited)", "Максимум вкладок (0 — без ограничения)": "Maximum tabs (0 — unlimited)", "Максимум записей журнала (до 256)": "Maximum log entries (up to 256)", "Максимум записей кэша поиска (0 — без ограничения)": "Maximum cached search entries (0 — unlimited)", "Манифест (URL или путь к файлу)": "Manifest (URL or file path)", "Маркеры буфера обмена: приглушённые иконки": "Clipboard markers: dimmed icons", "Маркеры буфера обмена: цветные линии": "Clipboard markers: colored lines", "Масштаб миниатюр (Ctrl+Колесо)": "Thumbnail zoom (Ctrl+Wheel)", "Масштаб миниатюр колесом с Ctrl": "Thumbnail zoom with Ctrl+wheel", "Мгновенный поиск по вводу (Type Ahead Find)": "Type Ahead Find", "Межстрочный интервал": "Line spacing", "Меню перехода": "Go menu", "Метки и теги": "Labels & tags", "Мини-дерево: только текущая ветка": "Mini tree: current branch only", "Миниатюры": "Thumbnails", "Миниатюры в плиточном виде": "Thumbnails in tiles views", "Миниатюры в результатах поиска": "Thumbnails in search results", "Миниатюры для RAW-файлов": "Thumbnails for RAW files", "Миниатюры для локальных дисков": "Thumbnails for local drives", "Миниатюры для не-изображений (аудио/видео/документы)": "Thumbnails for non-images (audio/video/documents)", "Миниатюры для съёмных носителей": "Thumbnails for removable media", "Миниатюры папок (первый файл внутри)": "Folder thumbnails (first file inside)", "Минимальная ширина колонки имени, px (0 — авто)": "Name column minimum width, px (0 — auto)", "Множественная ветка сверху — корневые папки первыми": "Multi-branch lists top folders first", "Модель...": "Model...", "Мышь и удобство": "Mouse & usability", "На весь экран": "Use whole screen", "На всех": "On all tabs", "На выбранной": "On selected tab", "Наборы вкладок": "Tabsets", "Наведение выбирает только по иконке": "Hover selects by icon only", "Наведение выбирает элемент": "Hover selects item", "Нажмите, чтобы отменить именно это действие (непоследовательно)": "Click to undo exactly this action (non-sequentially)", "Назад (Alt+Left)": "Back (Alt+Left)", "Найти": "Find", "Например: перемести все .mp4 из левой панели в правую...": "Example: move all .mp4 files from the left pane to the right...", "Настройки": "Settings", "Настройки отмены...": "Undo settings...", "Не выделять расширение при переименовании": "Don't select extension when renaming", "Не использовать (встроенный движок)": "Don't use (built-in engine)", "Не показывать подтверждение удаления (даже если включено в «Операции»)": "Don't ask for delete confirmation (even if enabled in \"Operations\")", "Не сохранять пути панелей в сессии": "Don't save pane paths in session", "Недавние": "Recent", "Недавние места": "Recent locations", "Некорректный размер тома": "Invalid volume size", "Некорректный размер части": "Invalid part size", "Немодальный диалог прогресса операций": "Non-modal operation progress dialog", "Несколько шагов (меню истории)": "Multiple steps (history menu)", "Нет": "None", "Нет файлов одинакового размера для сравнения": "No same-size files to compare", "Никогда": "Never", "Новая вкладка открывает путь (пусто — текущая папка)": "New tab opens path (empty — current folder)", "Новая категория": "New category", "Новая папка": "New folder", "Новая папка (F7)": "New folder (F7)", "Новый": "New", "Новый тег...": "New tag...", "Новый файл": "New file", "Обе панели гибкие": "Both panes flexible", "Область регистрации": "Registration scope", "Обновить (F5)": "Refresh (F5)", "Обновить дерево": "Refresh tree", "Обновить план": "Refresh plan", "Обновление, иконки, история": "Refresh, icons, history", "Обновления": "Updates", "Обновлять во время файловых операций": "Refresh during file operations", "Обычная навигация по элементам": "Normal focus navigation", "Обычное": "Normal", "Одиночный клик открывает элемент": "Single click opens item", "Одиночный клик только по иконке": "Single click on icon only", "Операции": "Operations", "Операции с файлами": "File operations", "Операция не удалась": "Operation failed", "Оригинальное расположение": "Original location", "Основной (семейство, размер):": "Main (family, size):", "Оставить оба": "Keep both", "Оставлять оба": "Keep both", "Остаётся после отпускания": "Stays up after release", "Отключать при повторном запросе той же папки": "Toggle off on same-folder repeat", "Отключать фильтр повторным выбором того же": "Toggle filter off by re-selecting it", "Открывать новую вкладку": "Open new tab", "Открыть с помощью (Ctrl+Alt+Enter)": "Open with (Ctrl+Alt+Enter)", "Отмена": "Cancel", "Отмена и журнал действий": "Undo & action log", "Отменить (Ctrl+Z)": "Undo (Ctrl+Z)", "Отменить выбранное действие вне очереди? Более поздние шаги могут ему помешать.": "Undo the selected action out of order? Later steps may interfere.", "Отменить действие": "Undo action", "Отменить операцию": "Cancel operation", "Отменить текущую": "Cancel current", "Отменить:": "Undo:", "Отменить: нечего": "Undo: nothing", "Отпускание на значке папки — предпросмотр содержимого": "Mouse-up on folder icon — content preview", "Отслеживание пути в дереве": "Tree path tracing", "Отступ внутри плитки, px": "Tile padding, px", "Отступ уровня, px (1–64)": "Level indent, px (1–64)", "Очередь операций": "Operation queue", "Очистить виды папок": "Clear folder views", "Очистить историю": "Clear history", "Очистить кэш": "Clear cache", "Очистить фильтр": "Clear filter", "Пакетное переименование": "Batch rename", "Панель инструментов": "Toolbar", "Панель инструментов:": "Toolbar:", "Панель поиска файлов": "Find Files panel", "Панель предпросмотра": "Preview pane", "Панель предпросмотра (F11)": "Preview pane (F11)", "Папка бэкапа замен": "Replacement backup folder", "Папка кэша: %LOCALAPPDATA%\\XRplorer\\thumbs (очистка — в разделе «Кэш миниатюр»).": "Cache folder: %LOCALAPPDATA%\\XRplorer\\thumbs (clear it in the \"Thumbnail cache\" section).", "Папки всегда по возрастанию (при сортировке)": "Folders always ascending (when sorting)", "Папки всегда сверху": "Folders always on top", "Папки пропускают все фильтры в виде ветки": "Folders pass all filters in branch view", "Пароль архива": "Archive password", "Пауза": "Pause", "Пауза очереди": "Pause queue", "Первая панель всегда видима (настройка Dual Pane)": "First pane is always visible (Dual Pane setting)", "Переименование": "Renaming", "Переименовано": "Renamed", "Переименовать": "Rename", "Переименовать (F2)": "Rename (F2)", "Переименовать в:": "Rename to:", "Перейти к месту (избранное, недавние, диски, коллекции)...": "Go to location (favorites, recent, drives, collections)...", "Перейти: быстрые папки и диски": "Go: quick folders and drives", "Переместить": "Move", "Переместить (Windows)": "Move (Windows standard)", "Переместить в другую панель (F6)": "Move to other pane (F6)", "Переместить в новую подпапку": "Move into a new subfolder", "Перемещение": "Moving", "Перенаправлять ввод в живой фильтр": "Redirect typing to the Live Filter Box", "Перетаскивание": "Drag & drop", "Перетаскивать элементы за миниатюру": "Drag items by thumbnail", "Перехватывать Win+E (вместо Проводника)": "Intercept Win+E (instead of Explorer)", "План перемещения": "Move plan", "Плейсхолдеры:": "Placeholders:", "Плёночная полоса поверх видео-миниатюр": "Film strip overlay on video thumbnails", "По дате": "By date", "По имени": "By name", "По левой кнопке": "On left mouse button", "По отпусканию левой кнопки": "On left mouse up", "По отпусканию правой кнопки": "On right mouse up", "По правой кнопке": "On right mouse button", "По размеру": "By size", "По средней кнопке": "On middle mouse button", "По умолчанию": "Default", "По умолчанию древовидная сортировка (по пути)": "Tree-like sort by default (by path)", "По умолчанию повторять последнее действие при коллизиях": "Default to repeating the last action on collisions", "По центру": "Centered", "Повторить (Ctrl+Y)": "Redo (Ctrl+Y)", "Повторить действие": "Redo action", "Повторить:": "Redo:", "Повторить: нечего": "Redo: nothing", "Повторно использовать существующие вкладки при смене расположения": "Reuse existing tabs when changing location", "Подписи вкладок": "Tab captions", "Подсвечивать совпадение": "Highlight match", "Подсвечивать совпадения фильтра": "Highlight filter matches", "Подсвечивать элемент при наведении": "Highlight item on hover", "Подтверждать копирование и перемещение": "Confirm copy and move", "Подтверждать пакетные операции": "Confirm batch operations", "Подтверждать перетаскивание": "Confirm drag & drop", "Подтверждать удаление в корзину": "Confirm recycle-bin delete", "Подтверждение операции": "Confirm operation", "Подчёркивать выбранные строки": "Underline selected rows", "Поиск (regex), например ^IMG_(\\d+)": "Match (regex), e.g. ^IMG_(\\d+)", "Поиск настройки...": "Search settings...", "Поиск по содержимому": "Content search", "Поиск по содержимому файлов": "Search file contents", "Поиск по содержимому:": "Content search:", "Поиск файлов и вид ветки": "Find files & branch view", "Поиск:": "Search:", "Показывать быстрый поиск в текущей вкладке": "Show quick search in the current tab", "Показывать возраст не старше, часов (0 — без ограничения)": "Show age no older than, hours (0 — unlimited)", "Показывать длину имени при переименовании": "Show name length when renaming", "Показывать заголовок сортировки в миниатюрах": "Show sort header in thumbnails", "Показывать значки вкладок": "Show tab icons", "Показывать информацию о поиске в списке": "Show search info in the list", "Показывать информацию о фильтре в заголовках вкладок": "Show filter info in tab headers", "Показывать информацию о фильтре в списке": "Show filter info in the list", "Показывать кнопку «Новая вкладка»": "Show \"New tab\" button", "Показывать кнопку списка вкладок": "Show tab list button", "Показывать относительный путь в колонке пути (вид ветки)": "Show relative path in the path column (branch view)", "Показывать подпись под миниатюрой": "Show caption under thumbnail", "Показывать последние действия в меню кнопки отмены": "Show recent actions in the Undo button menu", "Показывать пункты настроек в меню отмены": "Show settings items in the undo menu", "Показывать результаты поиска в": "Show search results in", "Показывать скрытые файлы": "Show hidden files", "Показывать статус перетаскивания": "Show drag status", "Показывать только кэшированные миниатюры": "Show cached thumbnails only", "Полный путь": "Full path", "Полупрозрачный цвет сетки": "Semi-transparent grid color", "Пользовательские горячие клавиши": "Custom keyboard shortcuts", "Пользовательские иконки папок": "Custom folder icons", "Пользовательские команды": "User commands", "Пользовательские операции копирования": "Custom copy operations", "Поля ввода:": "Input fields:", "Помнить действия между сессиями": "Remember actions between sessions", "Последняя": "Last", "Постоянный живой фильтр между папками": "Persistent live filter across folders", "Постоянный стартовый путь": "Permanent startup path", "Правая": "Right", "Правая фиксирована": "Right pane fixed", "Правую вкладку": "Right tab", "Предпрослушивание аудио при увеличении": "Audio preview on blow up", "Предпросмотр": "Preview", "Предпросмотр содержимого папок": "Folder contents preview", "Предупреждать перед отменой/повтором": "Warn before undo/redo", "Пресеты вида": "View presets", "При закрытии текущей вкладки активировать": "On closing the current tab, activate", "При изменении размера окна": "On window resize", "При конфликте имён": "On name conflict", "Приглушать иконки выбранных элементов": "Dim selected item icons", "Применить": "Apply", "Применяемые фильтры:": "Applied filters:", "Применять к новым вкладкам": "Apply to new tabs", "Применять стили списка глобально (не запоминать по папкам)": "Apply list styles globally (don't remember per folder)", "Применять фоновую обработку к": "Apply background processing to", "Пример": "Example", "Проверить": "Run check", "Проверять обновления при запуске": "Check for updates at startup", "Продолжать видео при скрытой панели": "Keep video playing when pane hidden", "Прозрачность": "Transparency", "Проиграть один раз": "Play once", "Прокручивать наверх после сортировки": "Scroll to top after sorting", "Пропускать": "Skip", "Пропустить": "Skip", "Просматриваемые форматы: текстовые файлы": "Previewed formats: text files", "Просмотр": "Preview", "Простой": "Simple", "Пусто — восстановленная сессия": "Empty — restored session", "Путь из командной строки открывать в новой вкладке": "Open command-line path in a new tab", "Путь к файлу каталога...": "Catalog file path...", "Путь...": "Path...", "Разворачивать дерево до текущей папки": "Expand tree to current folder", "Развёрнутое": "Maximized", "Различий нет": "No differences", "Разложить": "Apply", "Размер": "Size", "Размер #1 (ширина × высота)": "Size #1 (width × height)", "Размер #2": "Size #2", "Размер #3": "Size #3", "Размер до:": "Size to:", "Размер миниатюр": "Thumbnail size", "Размер от:": "Size from:", "Размер тома, МБ": "Volume size, MB", "Размер: сортировка по убыванию по умолчанию": "Size: descending by default", "Размеры оригинала на миниатюре": "Original dimensions on thumbnail", "Размеры папок": "Folder sizes", "Разрешить панораму перетаскиванием": "Allow panning by dragging", "Разумный булев запрос (AND / OR / NOT)": "Smart boolean query (AND / OR / NOT)", "Рамка с тенью": "Frame with shadow", "Распаковано (7-Zip)": "Extracted (7-Zip)", "Расположение:": "Location:", "Расширения (через запятую):": "Extensions (comma-separated):", "Расширения (через запятую, пусто — все файлы)": "Extensions (comma-separated, empty — all files)", "Расширенное сопоставление шаблонов (*, ?, re:)": "Extended pattern matching (*, ?, re:)", "Регистрирует открытие папок/дисков через XRplorer для текущего пользователя. Пункт контекстного меню и Win+E — выше в разделе «Windows».": "Registers folder/drive opening through XRplorer for the current user. The context-menu item and Win+E are in the \"Windows\" section above.", "Режим аудио/видео": "Audio/video mode", "Режим отмены": "Undo mode", "Режим:": "Mode:", "Резервная копия": "Backup", "Резервная копия сессии при сохранении": "Back up session on save", "Резервное копирование замен": "Replacement backup", "Результаты поиска": "Search results", "Результаты поиска наследуют текущие колонки": "Search results inherit current columns", "Родитель + имя": "Parent + name", "Рядом с текущей": "Next to current", "С рамкой": "With border", "Сбросить": "Reset", "Сбросить к встроенным": "Reset to built-in", "Сбросить фильтры": "Reset filters", "Светлая": "Light", "Светло-серый": "Light gray", "Свойства": "Properties", "Сворачивать в трей при закрытии окна": "Minimize to tray on close", "Сворачивать в трей при запуске": "Start minimized to tray", "Сделать текущий вид по умолчанию": "Make current view the default", "Сервисы": "Services", "Серийное переименование клавишами Up/Down": "Serial rename with Up/Down keys", "Синхронизация панелей": "Pane sync", "Синхронизация панелей: показать различия": "Pane sync: show differences", "Синхронизировать дерево с расположением поиска": "Sync tree with the search location", "Системный": "System", "Скриптинг": "Scripting", "Скрывать расширение в редакторе переименования": "Hide extension in rename editor", "Скрытые файлы (Ctrl+H)": "Hidden files (Ctrl+H)", "Скрытый": "Hidden", "Следовать по соединениям (junctions) при поиске": "Follow junctions during search", "Следовать по ссылкам на папки": "Follow folder links", "Смешанная сортировка по дате (папки не сверху)": "Mixed sort by date (folders not on top)", "Сначала введите фильтр": "Type a filter first", "Совпадение": "Match", "Содержимое": "Contents", "Создавать все миниатюры папки сразу": "Create all folder thumbnails at once", "Создан": "Created", "Сообщение при пустом списке": "Message for empty list", "Сортировать имена по базе (без расширения)": "Sort names by base name (without extension)", "Сортировать список сразу после переименования": "Re-sort list right after renaming", "Сортировка": "Sorting", "Сортировка содержимого": "Contents sort order", "Состояние окна при запуске": "Window state at startup", "Сохранить": "Save", "Сохранить скрипт": "Save script", "Сохранить текущий вид": "Save current view", "Сохранить текущий фильтр как шаблон...": "Save current filter as template...", "Сохранять вид ветки между папками": "Keep branch view across folders", "Сохранять визуальные фильтры между папками": "Persist visual filters across folders", "Сохранять заменённые файлы в папку бэкапа (вместо удаления)": "Keep replaced files in a backup folder (instead of deleting)", "Сохранять права доступа при перемещении": "Preserve permissions on move", "Сохранять текущий элемент в поле зрения после сортировки": "Keep current item in view after sorting", "Сплошной": "Solid", "Спрашивать": "Ask", "Спрашивать при закрытии заблокированной вкладки": "Prompt when closing a locked tab", "Сравнение файлов": "Compare files", "Ставить операции в очередь (последовательно)": "Queue operations (sequentially)", "Стандартное перетаскивание оболочки (HTML-перетаскивание внутри окна)": "Standard shell drag & drop (HTML drag inside the window)", "Стандартный": "Standard", "Стартовая панель": "Startup pane", "Статично": "Static", "Статусная строка в полноэкранном предпросмотре": "Status bar in fullscreen preview", "Стили списка": "List styles", "Стиль": "Style", "Стиль Windows": "Windows theme style", "Строк подписи": "Caption lines", "Таблица": "Details", "Тег (подстрока):": "Tag (substring):", "Теги": "Tags", "Теги файлов": "File tagging", "Текст в файлах:": "Text in files:", "Текстовое превью: табы как пробелы (0 — как есть)": "Text preview: tabs as spaces (0 — as-is)", "Текущая вкладка": "Current tab", "Тема": "Theme",
"Язык интерфейса": "Interface language",
"Авто (язык системы)": "Auto (system language)",
"Русский": "Russian", "Тень": "Shadow", "Тип вида ветки по умолчанию": "Default branch view type", "Тип:": "Type:", "Только время": "Time only", "Только для перемещений между дисками": "Cross-volume moves only", "Только копирование": "Copy only", "Только между панелями": "Between panes only", "Только одиночный шаг": "Single step only", "Только одиночный шаг: меню не отменяет старые действия": "Single step only: the menu does not undo older actions", "Только папки": "Folders only", "Только первые секунды (0 — без ограничения)": "Only first seconds (0 — unlimited)", "Только перемещение": "Move only", "Только по ширине": "Fit width only", "Только текущий пользователь": "Current user only", "Только файлы": "Files only", "Только чтение": "Read-only", "Тёмная": "Dark", "Тёмно-серый": "Dark gray", "Убрать выбранные": "Remove selected", "Увеличение по удержанию мыши (Mouse Down Blow Up)": "Mouse Down Blow Up", "Увеличение также на значках файлов": "Blow up on file icons as well", "Удаление — в корзину: настройка «Удаление в корзину» ниже (выкл = безвозвратное удаление с подтверждением).": "Delete target: the \"Delete to recycle bin\" setting below (off = permanent delete with confirmation).", "Удалить в корзину (Del)": "Delete to recycle bin (Del)", "Удалить все шаблоны": "Delete all templates", "Удалить навсегда": "Delete permanently", "Удалять в корзину (выкл — удалять безвозвратно)": "Delete to recycle bin (off — delete permanently)", "Удалять по отпусканию клавиши Delete": "Delete on Delete key release", "Удалён": "Deleted", "Удержание ЛКМ: всплывающее превью (Mouse down blow up)": "LMB hold: popup preview (Mouse down blow up)", "Удержание на миниатюрах и значках": "Hold on thumbnails and icons", "Ужимать под экран": "Shrink to fit", "Уменьшать изображения под область превью": "Shrink images to fit preview area", "Умная сортировка": "Smart sort", "Устанавливать атрибут Archive при переименовании папки": "Set Archive attribute when renaming a folder", "Учитывать регистр": "Match case", "Файлы и папки": "Files and folders", "Файлы одинакового размера совпадают по содержимому": "Same-size files have identical contents", "Фильтр (glob / re:regex / tag:имя / color:red / size:>1MB / date:today / !исключение)...": "Filter (glob / re:regex / tag:name / color:red / size:>1MB / date:today / !exclude)...", "Фильтр дерева...": "Tree filter...", "Фильтр: игнорировать диакритику": "Filter: ignore diacritics", "Фильтр: расширенное сопоставление шаблонов": "Filter: extended pattern matching", "Фильтры и мгновенный поиск": "Filters & type-ahead find", "Фон всплывающего превью": "Popup preview background", "Фон области миниатюр": "Thumbnail area background", "Фон прозрачности": "Transparency background", "Фоновая обработка файлов (очередь передач; выкл — выполнять сразу и ждать)": "Background file processing (transfer queue; off — run immediately and wait)", "Формат даты": "Date format", "Формат даты в подписях действий": "Date format in action labels", "Цвет фона": "Background color", "Цветовые фильтры": "Color filters", "Целое слово": "Whole word", "Цикл Ctrl+Tab в порядке недавнего использования": "Cycle Ctrl+Tab in recently used order", "Циклически": "Loop", "Чёрный": "Black", "Чёрный фон": "Black background", "Шаблон": "Template", "Шаблон сохранён": "Template saved", "Шахматка": "Checkerboard", "Шрифты": "Fonts", "Экспорт": "Export", "алиас (напр. mp)...": "alias (e.g. mp)...", "копирует в подпапку вида": "copies into a subfolder like", "не сохраняется на диск": "not saved to disk", "нет": "no", "подстрока или re:...": "substring or re:...", "слева → справа": "left → right", "справа → слева": "right → left", "текст / *.jpg / re:^IMG_": "text / *.jpg / re:^IMG_", "часть тега": "part of a tag", "элемент": "item", "элемента": "items", "элементов": "items"};
  const I18N_PATTERNS = [
    [/^Скопировано: (\d+)$/, "Copied: $1"],
    [/^Вырезано: (\d+)$/, "Cut: $1"],
    [/^Найдено: (\d+)$/, "Found: $1"],
    [/ошибок: (\d+)/g, "errors: $1"],
    [/^Дубликаты: (\d+) групп\(ы\), (\d+) файл\(ов\)$/, "Duplicates: $1 group(s), $2 file(s)"],
    [/^Бумажная папка «(.+)»: (\d+)$/, 'Paper folder "$1": $2 items'],
    [/^В «(.+)»: (\d+)$/, 'In "$1": $2 items'],
    [/^Не удалось открыть (.+): ([\s\S]+)$/, "Could not open $1: $2"],
    [/^Группа «(.+)» сохранена$/, 'Group "$1" saved'],
    [/^Группа «(.+)» открыта$/, 'Group "$1" opened'],
    [/^Открыть группу: (.+)$/, "Open group: $1"],
    [/^Удалить группу: (.+)$/, "Delete group: $1"],
    [/^Достигнут максимум вкладок \((\d+)\)$/, "Maximum tabs reached ($1)"],
    [/^Ширина подобрана для (\d+) колонок$/, "Widths fitted for $1 columns"],
    [/^Распаковано: (\d+)$/, "Extracted: $1"],
    [/^Копирование: /, "Copying: "],
    [/^Перемещение: /, "Moving: "],
    [/^Удаление: /, "Deleting: "],
    [/^Создание папки: /, "Folder creation: "],
    [/^Создание файла: /, "File creation: "],
    [/^(.+): (\d+) элемент\(ов\)$/, "$1: $2 item(s)"],
    [/^(\d+) файл\(ов\)/, "$1 file(s)"],
    [/^Стёрто: (\d+) файл\(ов\), (\d+) папок/, "Wiped: $1 file(s), $2 folders"],
    [/^Разложено: (\d+)$/, "Sorted: $1 items"],
    [/^Отчёт сохранён: (.+) \((\d+)\)$/, "Report saved: $1 ($2 items)"],
    [/^Не восстановлено: (\d+)/, "Not restored: $1"],
    [/^Не удалено: (\d+)/, "Not deleted: $1"],
    [/^Восстановлено: (\d+)$/, "Restored: $1"],
    [/^Удалено навсегда: (\d+)$/, "Deleted permanently: $1"],
    [/^Удалить (\d+) элементов(\?)$/, "Delete $1 items$2"],
    [/^Удалить (\d+) элемента(\?)$/, "Delete $1 items$2"],
    [/^Удалить (\d+) элемент(\?)$/, "Delete $1 item$2"],
    [/^Переименовано: (\d+)$/, "Renamed: $1"],
    [/^Размер скопирован: (\d+) байт$/, "Size copied: $1 bytes"],
    [/(\d+) сек назад$/, "$1 sec ago"],
    [/(\d+) мин назад$/, "$1 min ago"],
    [/(\d+) ч назад$/, "$1 h ago"],
    [/(\d+) дн назад$/, "$1 d ago"],
    [/^Текущая: (.+) • в очереди: (\d+) • (.+)$/, "Current: $1 • queued: $2 • $3"],
    [/^(\d+) в коллекции$/, "$1 in collection"],
    [/• фильтр:/, "• filter:"],
    [/^Сортировка: /, "Sort: "],
    [/^Сбросить вторичную сортировку \((.*)\)$/, "Reset secondary sort ($1)"],
    [/^Открыть через (.+)$/, "Open with $1"],
    [/^Вкладка перенесена в (left|right) панель$/, "Tab moved to the $1 pane"],
    [/^Удалить «(.+)»\?$/, 'Delete "$1"?'],
    [/^Не удалось /, "Failed to "],
  ];

  function effectiveLanguage() {
    const pref = state.uiLanguage || "";
    if (pref === "ru" || pref === "en") return pref;
    return (navigator.language || "").toLowerCase().startsWith("ru") ? "ru" : "en";
  }

  function translateString(text) {
    if (effectiveLanguage() !== "en" || !text) return text;
    const m = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
    const core = m ? m[2] : text;
    if (!core) return text;
    if (I18N_EN[core] !== undefined)
      return (m ? m[1] : "") + I18N_EN[core] + (m ? m[3] : "");
    let out = core;
    for (const [re, rep] of I18N_PATTERNS) out = out.replace(re, rep);
    if (I18N_EN[out] !== undefined) out = I18N_EN[out];
    return (m ? m[1] : "") + out + (m ? m[3] : "");
  }

  const i18nTextOriginals = new WeakMap();
  const i18nAttrOriginals = new WeakMap();

  function i18nSkippable(node) {
    const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    return !el || el.closest("script, style, textarea, pre, code");
  }

  function translateElementAttrs(el, en) {
    if (i18nSkippable(el)) return;
    for (const attr of ["title", "placeholder", "aria-label"]) {
      const cur = el.getAttribute(attr);
      if (cur == null) continue;
      let store = i18nAttrOriginals.get(el);
      if (!store) {
        store = {};
        i18nAttrOriginals.set(el, store);
      }
      if (!(attr in store)) store[attr] = cur;
      const next = en ? translateString(store[attr]) : store[attr];
      if (el.getAttribute(attr) !== next) el.setAttribute(attr, next);
    }
  }

  function translateTextNode(tn, en) {
    if (i18nSkippable(tn)) return;
    if (!i18nTextOriginals.has(tn)) i18nTextOriginals.set(tn, tn.nodeValue);
    const orig = i18nTextOriginals.get(tn);
    const cur = tn.nodeValue;
    if (!en) {
      if (cur !== orig) tn.nodeValue = orig;
      return;
    }
    if (cur === orig) {
      const tr = translateString(orig);
      if (tr !== cur) tn.nodeValue = tr;
    } else if (cur === translateString(orig)) {
      // our own write
    } else {
      // app set a fresh string on a reused node: adopt it as original
      i18nTextOriginals.set(tn, cur);
      const tr = translateString(cur);
      if (tr !== cur) tn.nodeValue = tr;
    }
  }

  function translateDom(root) {
    if (!root || root.nodeType !== Node.ELEMENT_NODE) return;
    const en = effectiveLanguage() === "en";
    const walker = document.createTreeWalker(
      root,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT
    );
    let node;
    const textNodes = [];
    while ((node = walker.nextNode())) {
      if (node.nodeType === Node.TEXT_NODE) textNodes.push(node);
      else translateElementAttrs(node, en);
    }
    for (const tn of textNodes) translateTextNode(tn, en);
  }

  let i18nObserver = null;
  function startI18nObserver() {
    if (i18nObserver || !window.MutationObserver || !document.body) return;
    i18nObserver = new MutationObserver((mutations) => {
      if (effectiveLanguage() !== "en") return;
      for (const m of mutations) {
        if (m.type === "characterData") {
          translateTextNode(m.target, true);
        } else if (m.type === "attributes") {
          if (m.target.nodeType === Node.ELEMENT_NODE)
            translateElementAttrs(m.target, true);
        } else {
          for (const added of m.addedNodes) {
            if (added.nodeType === Node.TEXT_NODE) translateTextNode(added, true);
            else if (added.nodeType === Node.ELEMENT_NODE) translateDom(added);
          }
        }
      }
    });
    i18nObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["title", "placeholder", "aria-label"],
    });
  }

  function applyLanguage() {
    const lang = effectiveLanguage();
    document.documentElement.lang = lang;
    translateDom(document.body);
    if (lang === "en") startI18nObserver();
  }


  // Surface uncaught JS errors into XRplorer\ui-errors.log next to the
  // session file so silent frontend failures can be diagnosed after the fact.
  let uiErrorLogging = false;
  function reportUiError(text) {
    if (uiErrorLogging) return;
    uiErrorLogging = true;
    try {
      invoke("ui_error_log", { message: String(text).slice(0, 4000) }).catch(
        () => {}
      );
    } catch (_) {}
    uiErrorLogging = false;
  }
  window.addEventListener("error", (e) =>
    reportUiError((e.error && e.error.stack) || e.message || "unknown error")
  );
  window.addEventListener("unhandledrejection", (e) =>
    reportUiError(
      "unhandledrejection: " + String((e.reason && e.reason.stack) || e.reason)
    )
  );
  const elMenuLayer = $("menu-layer");

  let saveTimer = null;
  let previewToken = 0;
  let watchTimer = null;
  let autoRefreshTimer = null;
  let menuOpen = false;
  let tabDrag = null;
  let tabAutoSelectTimer = null;
  let tabAutoSelectKey = null;
  function clearTabAutoSelect() {
    if (tabAutoSelectTimer) clearTimeout(tabAutoSelectTimer);
    tabAutoSelectTimer = null;
    tabAutoSelectKey = null;
  }
  let treeSectionDrag = null;
  let filePointerDrag = null;
  let suppressViewClick = false;
  let hotkeyCapture = null;

  // Folder sizes are computed in the background, two at a time, and cached
  // by path+mtime. Visible folders are requested as they are rendered.
  const dirStatsCache = new Map(); // path -> { mtimeMs, pending, size, files, dirs, truncated, error, promise }
  const dirStatsQueue = [];
  let dirStatsActive = 0;
  const DIR_STATS_CONCURRENCY = 2;

  function getDirStats(entry) {
    const existing = dirStatsCache.get(entry.path);
    if (existing && existing.mtimeMs === entry.modifiedMs) return existing.promise;

    const item = { path: entry.path, mtimeMs: entry.modifiedMs, pending: true };
    item.promise = new Promise((resolve) => {
      item.resolve = resolve;
    });
    dirStatsCache.set(entry.path, item);
    dirStatsQueue.push(item);
    pumpDirStats();
    return item.promise;
  }

  function pumpDirStats() {
    while (dirStatsActive < DIR_STATS_CONCURRENCY && dirStatsQueue.length > 0) {
      const item = dirStatsQueue.shift();
      if (dirStatsCache.get(item.path) !== item) {
        item.resolve(item);
        continue;
      } // superseded
      dirStatsActive++;
      invoke("dir_stats", { path: item.path })
        .then((stats) => Object.assign(item, stats))
        .catch((err) => {
          item.error = err.message;
        })
        .finally(() => {
          item.pending = false;
          dirStatsActive--;
          item.resolve(item);
          patchDirSize(item.path);
          pruneDirStatsCache();
          pumpDirStats();
        });
    }
  }

  function pruneDirStatsCache() {
    if (dirStatsCache.size <= 4000) return;
    let removed = 0;
    for (const [key, value] of dirStatsCache) {
      if (!value.pending) {
        dirStatsCache.delete(key);
        if (++removed >= 1000) break;
      }
    }
  }

  function dirSizeLabel(entry) {
    if (state.showFolderSizes === false) return "";
    if (entry.archive) return formatBytes(entry.size);
    const info = dirStatsCache.get(entry.path);
    if (!info || info.mtimeMs !== entry.modifiedMs) {
      getDirStats(entry);
      return "…";
    }
    if (info.pending) return "…";
    if (info.error) return "Папка";
    return formatBytes(info.size) + (info.truncated ? "+" : "");
  }

  function patchDirSize(path) {
    for (const paneName of ["left", "right"]) {
      const vc = state.panes[paneName].vc;
      if (!vc) continue;
      for (const el of vc.win.children) {
        const entry = vc.items[Number(el.dataset.index)];
        if (!entry || entry.path !== path || !entry.isDir) continue;
        if (vc.mode === "thumbs") {
          const sub = el.querySelector(".thumb-sub");
          if (sub) sub.textContent = dirSizeLabel(entry);
        } else {
          const size = el.querySelector(".dcol-size");
          if (size) size.textContent = dirSizeLabel(entry);
        }
      }
    }
  }

  // ---------------------------------------------------------------- Toasts
  function toast(message, type = "", duration = 3200) {
    const host = $("toasts");
    if (!host) return;
    const el = document.createElement("div");
    el.className = "toast " + type;
    el.textContent = message;
    host.appendChild(el);
    requestAnimationFrame(() => el.classList.add("show"));
    setTimeout(() => {
      el.classList.remove("show");
      setTimeout(() => el.remove(), 200);
    }, duration);
  }

  function reportOp(res, verb) {
    if (res && res.errors && res.errors.length) {
      toast(`${verb}: ${res.processed} ok, ошибок: ${res.errors.length}`, "error");
      console.warn(res.errors);
    } else if (res) {
      toast(`${verb}: ${res.processed} элемент(ов)`, "ok", 1800);
    }
  }

  // ---------------------------------------------------------------- SVG icons
  function folderSvg() {
    return `<svg class="folder-svg" viewBox="0 0 64 54">
      <defs>
        <linearGradient id="fgBack" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#e4a930"/>
          <stop offset="100%" stop-color="#c48515"/>
        </linearGradient>
        <linearGradient id="fgFront" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#ffe47a"/>
          <stop offset="45%" stop-color="#f5c03b"/>
          <stop offset="100%" stop-color="#dc9718"/>
        </linearGradient>
      </defs>
      <path d="M4 10c0-2.8 2.2-5 5-5h15l4.5 5H55c2.8 0 5 2.2 5 5v31c0 2.8-2.2 5-5 5H9c-2.8 0-5-2.2-5-5V10z" fill="url(#fgBack)"/>
      <rect x="8" y="13" width="48" height="10" rx="1.5" fill="#f7f7f7" opacity="0.92"/>
      <path d="M4 18c0-2.2 1.8-4 4-4h48c2.2 0 4 1.8 4 4v28c0 2.8-2.2 5-5 5H9c-2.8 0-5-2.2-5-5V18z" fill="url(#fgFront)"/>
      <path d="M5 18.5c0-1.6 1.3-2.9 3-2.9h48c1.7 0 3 1.3 3 2.9" fill="none" stroke="#fff4b8" stroke-width="1.2" opacity="0.75"/>
    </svg>`;
  }

  function miniFolderSvg() {
    return `<svg class="mini-folder-svg" viewBox="0 0 24 20">
      <path d="M1 3c0-1.1.9-2 2-2h6l2 2h10c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H3c-1.1 0-2-.9-2-2V3z" fill="#d39218"/>
      <path d="M1 6c0-.8.7-1.5 1.5-1.5h19c.8 0 1.5.7 1.5 1.5v11c0 1.1-.9 2-2 2H3c-1.1 0-2-.9-2-2V6z" fill="#f6c544"/>
    </svg>`;
  }

  // ---------------------------------------------------------------- Breadcrumbs
  function renderBreadcrumbs(path, paneName = state.activePane) {
    const bc = crumbsEl(paneName);
    if (!bc) return;
    bc.innerHTML = "";
    if (!path) return;
    const segs = [];
    const re = /([^\\/]+)([\\/]*)/g;
    let m;
    while ((m = re.exec(path))) segs.push({ name: m[1], sep: m[2] });

    let acc = "";
    segs.forEach((seg, i) => {
      acc += seg.name + seg.sep;
      if (i > 0) {
        const sepEl = document.createElement("span");
        sepEl.className = "crumb-sep";
        sepEl.textContent = "›";
        bc.appendChild(sepEl);
      }
      const el = document.createElement("span");
      el.className = "crumb" + (i === segs.length - 1 ? " current" : "");
      el.textContent = seg.name;
      el.title = acc;
      // Snapshot per crumb: the handlers close over this binding, not the
      // shared `acc` accumulator (which by click time holds the full path
      // for every crumb, making parent crumbs navigate to the current dir).
      const crumbPath = acc;
      if (i < segs.length - 1) {
        el.addEventListener("click", () => navigatePane(paneName, crumbPath, true));
      }
      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        renderContextMenu(
          [
            { label: "Открыть", action: () => navigatePane(paneName, crumbPath, true) },
            { label: "Открыть в новой вкладке", action: () => openInNewTab(paneName, crumbPath) },
            {
              label: "Открыть в другой панели",
              action: () => navigatePane(paneName === "left" ? "right" : "left", crumbPath, true),
            },
            { sep: true },
            {
              label: "Копировать путь",
              action: () =>
                copyTextToClipboard(
                  state.copyTrailingSlash && !/[\/]$/.test(crumbPath)
                    ? crumbPath + "\\"
                    : crumbPath
                ),
            },
          ],
          e.clientX,
          e.clientY
        );
      });
      bc.appendChild(el);
    });
  }

  function showAddressEditor(show, paneName = state.activePane) {
    if (show) {
      addressEditorPane = paneName;
      setActivePane(paneName);
      elAddress.value = activeTab(paneName)?.path || "";
      elAddress.focus();
      elAddress.select();
      updateAddressSuggestions();
    } else {
      hideAddressSuggestions();
    }
  }

  let addressSuggestTimer = null;
  let addressSuggestToken = 0;
  let addressSuggestions = [];
  let addressSuggestIndex = -1;

  function hideAddressSuggestions() {
    addressSuggestions = [];
    addressSuggestIndex = -1;
    suggEl()?.classList.add("hidden");
    const host0 = suggEl();
    if (host0) host0.innerHTML = "";
  }

  function showAddressSuggestions(items) {
    const host = suggEl();
    addressSuggestions = items;
    addressSuggestIndex = -1;
    host.innerHTML = "";
    if (!items.length) {
      hideAddressSuggestions();
      return;
    }
    const rect = elAddress.getBoundingClientRect();
    host.style.left = rect.left + "px";
    host.style.top = rect.bottom + "px";
    host.style.width = Math.max(320, rect.width) + "px";
    items.forEach((item, index) => {
      const row = document.createElement("div");
      row.className = "addr-suggestion";
      row.innerHTML = `<svg class="icon"><use href="#${item.isDir ? "i-folder" : "i-file"}"/></svg><span class="addr-path">${escapeHtml(item.path)}</span><span class="addr-source">${escapeHtml(item.source)}</span>`;
      // mousedown so it runs before the input loses focus
      row.addEventListener("mousedown", (e) => {
        e.preventDefault();
        pickAddressSuggestion(index);
      });
      host.appendChild(row);
    });
    host.classList.remove("hidden");
  }

  function highlightAddressSuggestion(index) {
    if (!addressSuggestions.length) return;
    addressSuggestIndex = clamp(index, 0, addressSuggestions.length - 1);
    [...suggEl().children].forEach((row, i) =>
      row.classList.toggle("active", i === addressSuggestIndex)
    );
    elAddress.value =
      addressSuggestions[addressSuggestIndex].path;
  }

  function pickAddressSuggestion(index) {
    const item = addressSuggestions[index];
    if (!item) return;
    elAddress.value = item.path;
    hideAddressSuggestions();
    showAddressEditor(false, addressEditorPane);
    navigatePane(addressEditorPane, item.path, true);
  }

  async function updateAddressSuggestions() {
    const token = ++addressSuggestToken;
    const text = elAddress.value.trim();
    if (!text) {
      // Empty input: offer recent folders and favorites.
      const items = [];
      const seen = new Set();
      const push = (path, source) => {
        if (!path) return;
        const key = path.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        items.push({ path, isDir: true, source });
      };
      for (const path of state.recent) push(path, "недавние");
      for (const path of state.favorites) push(path, "избранное");
      showAddressSuggestions(items.slice(0, 12));
      return;
    }
    const separator = Math.max(text.lastIndexOf("\\"), text.lastIndexOf("/"));
    const dirPart =
      separator > 0 ? text.slice(0, separator) : activeTab(addressEditorPane)?.path || "";
    const leaf = (separator > 0 ? text.slice(separator + 1) : text).toLowerCase();

    const items = [];
    const seen = new Set();
    const push = (path, isDir, source) => {
      if (!path) return;
      const key = path.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      items.push({ path, isDir, source });
    };

    const lower = text.toLowerCase();
    for (const path of state.recent) if (path.toLowerCase().includes(lower)) push(path, true, "недавние");
    for (const path of state.favorites) if (path.toLowerCase().includes(lower)) push(path, true, "избранное");

    if (dirPart) {
      try {
        const res = await invoke("list_dir", {
          path: dirPart,
          showHidden: false,
          sortField: "name",
          sortOrder: "asc",
        });
        if (token !== addressSuggestToken) return;
        for (const entry of res.entries) {
          if (!entry.isDir) continue;
          if (leaf && !entry.name.toLowerCase().startsWith(leaf)) continue;
          push(entry.path, true, "папка");
        }
      } catch (_) {}
    }
    if (token !== addressSuggestToken) return;
    showAddressSuggestions(items.slice(0, 12));
  }

  // ---------------------------------------------------------------- Navigation
  async function navigatePane(paneName, path, pushHistory = true, opts = {}) {
    path = normalizePath(path);
    if (!path) return;
    const pane = state.panes[paneName];
    if (state.tabReuseExisting && !pane.archive) {
      const existing = pane.tabs.find(
        (t) =>
          t.id !== pane.activeTabId &&
          t.path.toLowerCase() === path.toLowerCase()
      );
      if (existing) {
        await switchToTab(paneName, existing.id);
        return true;
      }
    }
    const currentPath = activeTab(paneName)?.path;
    if (pane.archive && currentPath && currentPath.toLowerCase() !== path.toLowerCase()) {
      pane.archive = null;
      pane.archiveEntries = null;
    }
    let tab = activeTab(paneName);
    let forceNewDir = !!opts.forceNewDir;
    if (
      tab &&
      tab._searchResults &&
      tab.path.toLowerCase() !== path.toLowerCase()
    )
      tab._searchResults = false;

    // A locked tab stays put: navigating elsewhere opens a new tab next to it.
    if (tab && tab.locked && tab.path !== path) {
      const lockedId = tab.id;
      const newTab = makeTab(path);
      const index = pane.tabs.findIndex((t) => t.id === lockedId);
      pane.tabs.splice(index + 1, 0, newTab);
      pane.activeTabId = newTab.id;
      tab = newTab;
      pushHistory = false;
      forceNewDir = true;
    }

    const previousPath = tab ? tab.path : null;
    const isNewDir = forceNewDir || !tab || tab.path !== path;
    const navView = $(`view-${paneName}`);
    if (isNewDir && previousPath && navView) {
      rememberFolderScroll(previousPath, navView.scrollTop);
    }

    // Per-folder view memory: remember how the folder we leave looked, and
    // restore the settings of the folder we enter (before listing, so the
    // saved sort order is used for the query).
    if (isNewDir && !forceNewDir) {
      if (previousPath) captureFolderView(previousPath);
      applyFolderView(path);
    }

    if (!tab) {
      tab = makeTab(path);
      pane.tabs.push(tab);
      pane.activeTabId = tab.id;
    } else if (pushHistory && tab.path !== path) {
      tab.history = tab.history.slice(0, tab.histIndex + 1);
      tab.history.push(path);
      if (state.historyNoDuplicates)
        tab.history = tab.history.filter((p, i, arr) => arr.indexOf(p) === i);
      if (tab.history.length > 200) tab.history = tab.history.slice(-200);
      tab.histIndex = tab.history.length - 1;
    }

    tab.path = path;
    tab.title = baseName(path);
    if (isNewDir) {
      if (!opts.skipViewStateSave) saveActiveTabViewState(paneName);
      if (!state.stickyCheckbox) pane.selected.clear();
      if (!state.vfPersistAcross && !state.lfPersistent && state.filterQuery) {
        state.filterQuery = "";
        if (elFilter) elFilter.value = "";
      }
      if (state.branchView && !state.branchPersistAcross) setBranchView(false);
      if (
        state._layoutBeforeHome &&
        state.tabHomeRestoresLayout &&
        path.toLowerCase() !== (state.homeDir || "").toLowerCase()
      ) {
        const savedLayout = state._layoutBeforeHome;
        state._layoutBeforeHome = null;
        applyViewConfigState(savedLayout);
      }
      pane.focusIndex = -1;
      pane.anchorIndex = -1;
      if (!isPreviewEntryInVisiblePane(paneName)) clearPreview();
    }
    renderBreadcrumbs(path, paneName);
    if (paneName === state.activePane && document.activeElement !== elAddress)
      elAddress.value = path;

    try {
      const res = await invoke("list_dir", {
        path,
        showHidden: state.showHidden,
        sortField: state.sortField,
        sortOrder: state.sortOrder,
        sortField2: state.sortField2,
        sortOrder2: state.sortOrder2,
        foldersFirst:
          state.foldersFirst && !(state.sortField === "modified" && state.mixedSortDate),
        foldersAlwaysAsc: state.foldersAlwaysAsc === true,
        sortByBase: state.sortByBaseName === true,
      });
      // Another navigation may have superseded this one while awaiting.
      if (tab.path !== path) return false;
      pane.entries = res.entries;
      pane.freeBytes = res.freeBytes;
      pane.totalBytes = res.totalBytes;
      if (!isNewDir) prunePaneSelection(paneName);
      if (isNewDir) {
        // Clear transient result sets BEFORE the first render of the new
        // folder, or stale search/branch results flash under its path.
        pane.searchEntries = null;
        pane.findMode = false;
        pane.findToken = (pane.findToken || 0) + 1;
        pane.searchToken++;
        pane.duplicatesMode = false;
        pane.paperMode = null;
        pane.paperEntries = null;
        pane.paperToken++;
        pane.contentEntries = null;
        pane.contentToken++;
        pane.branchEntries = null;
        pane.branchToken++;
      }
      const view = $(`view-${paneName}`);
      const targetScroll = opts.resetScroll
        ? 0
        : isNewDir
          ? getFolderScroll(path)
          : view.scrollTop;
      renderPane(paneName);
      if (view.scrollTop !== targetScroll) {
        view.scrollTop = targetScroll;
        renderWindow(paneName, true);
      }
      updateStatusBar();
      syncUiState();
      scheduleSaveSession();
      if (isNewDir) {
        // The next thumbnail batch starts a new epoch on the backend, so
        // stale extraction jobs are cancelled without racing a separate IPC.
        state.thumbQueue.clear();
        state.thumbRequested.clear();
        state.thumbFresh = true;
        if (state.splitView) {
          const otherPane = paneName === "left" ? "right" : "left";
          if (state.panes[otherPane]?.vc) renderPane(otherPane);
        }
        watchDirs();
        pushRecent(path);
        if (state.startupExpandTree !== false && state.treePathTracing !== false)
          ensureTreeBranch(path);
        maybeSyncFindPanel(path);
      }
      if (state.searchMode && state.filterQuery.trim()) scheduleSearch();
      else if (state.contentSearch && state.filterQuery.trim()) scheduleContentSearch();
      if (state.branchView) runBranchView();
      scheduleSyncRecompute();
      return true;
    } catch (err) {
      if (tab.path === path) {
        tab.path = previousPath ?? tab.path;
        tab.title = baseName(tab.path);
        if (pushHistory && tab.history[tab.histIndex] === path) {
          tab.history.splice(tab.histIndex, 1);
          tab.histIndex = Math.max(0, tab.histIndex - 1);
        }
        renderBreadcrumbs(tab.path, paneName);
        renderTabs(paneName);
      }
      if (!opts.silent) toast(`Не удалось открыть ${path}: ${err.message}`, "error");
      return false;
    }
  }

  function refreshBothPanes(preserveScroll = false) {
    const l = activeTab("left");
    if (l) navigatePane("left", l.path, false, { resetScroll: !preserveScroll });
    if (state.splitView) {
      const r = activeTab("right");
      if (r) navigatePane("right", r.path, false, { resetScroll: !preserveScroll });
    }
  }

  function setActivePane(paneName) {
    state.activePane = paneName;
    $("pane-left").classList.toggle("active", paneName === "left");
    $("pane-right").classList.toggle("active", paneName === "right");
    const t = activeTab(paneName);
    renderBreadcrumbs(t ? t.path : "", paneName);
    if (t && t.path !== revealedTreePath) ensureTreeBranch(t.path);
    addressEditorPane = paneName;
    elAddress.value = t ? t.path : "";
    updateStatusBar();
  }

  function updateStatusBar() {
    const pane = activePaneState();
    const visible = pane.vc ? pane.vc.items : pane.entries;
    const searching = state.filterQuery.trim() && (state.searchMode || state.contentSearch);
    elStatusItems.textContent = pane.duplicatesMode
      ? `${visible.length} duplicates`
      : pane.paperMode
        ? `${visible.length} в коллекции`
        : searching
          ? `${visible.length} ${state.contentSearch ? "matches" : "found"}`
          : state.branchView
            ? `${visible.length} in branch`
            : `${visible.length}/${pane.entries.length} items`;
    const selectedEntries = [...pane.selected]
      .map((p) => entryByPath(p))
      .filter((e) => e && !e.isDir);
    const selectedBytes = selectedEntries.reduce((sum, e) => sum + e.size, 0);
    elStatusSelected.textContent =
      `${pane.selected.size} selected` +
      (pane.selected.size ? ` • ${formatBytes(selectedBytes)}` : "");
    elStatusFree.textContent = pane.freeBytes ? `${formatBytes(pane.freeBytes)} free` : "";
  }

  // ---------------------------------------------------------------- Labels & tags
  const LABEL_COLORS = [
    ["red", "Красный"],
    ["orange", "Оранжевый"],
    ["yellow", "Жёлтый"],
    ["green", "Зелёный"],
    ["blue", "Синий"],
    ["purple", "Фиолетовый"],
    ["gray", "Серый"],
  ];
  const LABEL_NAME = Object.fromEntries(LABEL_COLORS);

  function entryByPath(path) {
    for (const paneName of ["left", "right"]) {
      const pane = state.panes[paneName];
      const lists = [
        pane.entries,
        pane.searchEntries,
        pane.branchEntries,
        pane.contentEntries,
        pane.paperEntries,
        pane.archiveEntries,
      ];
      const hit = lists
        .filter(Boolean)
        .map((list) => list.find((e) => e.path === path))
        .find(Boolean);
      if (hit) return hit;
    }
    return null;
  }

  function selectedEntries(paneName = state.activePane) {
    const pane = state.panes[paneName];
    return [...pane.selected].map(entryByPath).filter(Boolean);
  }

  // Context menu actions target the clicked entry unless it is part of the
  // current selection; hotkeys always target the selection.
  function actionEntries(fallback) {
    const sel = selectedEntries();
    if (fallback && !sel.some((e) => e.path === fallback.path)) return [fallback];
    return sel.length ? sel : fallback ? [fallback] : [];
  }

  function updateEntryMeta(paths, mutate) {
    const wanted = new Set(paths);
    for (const paneName of ["left", "right"]) {
      const pane = state.panes[paneName];
      for (const list of [
        pane.entries,
        pane.searchEntries,
        pane.branchEntries,
        pane.contentEntries,
        pane.paperEntries,
        pane.archiveEntries,
      ]) {
        if (!list) continue;
        for (const entry of list) if (wanted.has(entry.path)) mutate(entry);
      }
    }
  }

  function refreshAfterMetaChange() {
    renderPane("left");
    if (state.splitView) renderPane("right");
    updateStatusBar();
    refreshTagDialog();
  }

  async function applyColor(entries, color) {
    const paths = entries.map((e) => e.path);
    if (!paths.length) return;
    try {
      await invoke("set_color", { paths, color });
      updateEntryMeta(paths, (e) => {
        if (color) e.color = color;
        else delete e.color;
      });
      refreshAfterMetaChange();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function applyTag(entries, tag) {
    const clean = String(tag || "").trim().toLowerCase();
    if (!clean) return;
    const paths = entries.map((e) => e.path);
    if (!paths.length) return;
    try {
      await invoke("add_tag", { paths, tag: clean });
      updateEntryMeta(paths, (e) => {
        e.tags = [...new Set([...(e.tags || []), clean])].sort();
      });
      refreshAfterMetaChange();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function unapplyTag(entries, tag) {
    const paths = entries.map((e) => e.path);
    if (!paths.length) return;
    try {
      await invoke("remove_tag", { paths, tag });
      updateEntryMeta(paths, (e) => {
        e.tags = (e.tags || []).filter((t) => t !== tag);
        if (!e.tags.length) delete e.tags;
      });
      refreshAfterMetaChange();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function setColorForSelection(color) {
    applyColor(actionEntries(), color);
  }

  function clipMarkerClasses(path) {
    const classes = [];
    const clip = state.clipboard;
    if (clip && Array.isArray(clip.sources) && clip.sources.includes(path)) {
      if (clip.cut && state.clipDimmedIcons !== false) classes.push("clip-cut-dim");
      if (state.clipColoredLines) classes.push("clip-cut-line");
    }
    return classes;
  }

  function refreshClipMarkers() {
    document.querySelectorAll("[data-path]").forEach((el) => {
      for (const c of clipMarkerClasses(el.dataset.path)) el.classList.add(c);
      if (!clipMarkerClasses(el.dataset.path).length) {
        el.classList.remove("clip-cut-dim", "clip-cut-line");
      }
    });
  }

  function applyEntryMeta(el, entry) {
    el.dataset.path = entry.path;
    for (const c of clipMarkerClasses(entry.path)) el.classList.add(c);
    if (entry.color) el.classList.add("has-label", "label-" + entry.color);
    const bits = [];
    if (entry.color) bits.push("Метка: " + (LABEL_NAME[entry.color] || entry.color));
    if (state.featTagging !== false && entry.tags && entry.tags.length)
      bits.push("Теги: " + entry.tags.join(", "));
    if (bits.length) el.title = (el.title ? el.title + "\n" : "") + bits.join(" • ");
  }

  function globMatch(pattern, text) {
    const re = new RegExp(
      "^" +
        pattern
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, ".*")
          .replace(/\?/g, ".") +
        "$",
      "i"
    );
    return re.test(text);
  }

  function colorForEntry(entry) {
    for (const rule of state.colorFilters) {
      if (rule.enabled === false || !rule.pattern) continue;
      try {
        if (globMatch(rule.pattern, entry.name)) return rule.color;
      } catch (_) {}
    }
    return null;
  }

  function ensureFileMeta(entry) {
    if (!state.metaCache) state.metaCache = new Map();
    if (!state.metaPending) state.metaPending = new Set();
    const cached = state.metaCache.get(entry.path);
    if (cached) return cached;
    if (!state.metaPending.has(entry.path)) {
      state.metaPending.add(entry.path);
      invoke("file_meta", { path: entry.path })
        .then((meta) => {
          state.metaCache.set(entry.path, meta);
          if (state.metaCache.size > 20000) state.metaCache.clear();
          patchMetaCells(entry.path, meta);
          if (hasMediaFilter(state.filterQuery)) scheduleMetaRefilter();
        })
        .catch(() => {})
        .finally(() => state.metaPending.delete(entry.path));
    }
    return null;
  }

  function dimensionsLabel(entry) {
    if (entry.isDir) return "";
    const meta = ensureFileMeta(entry);
    if (!meta) return "…";
    return meta.width && meta.height ? `${meta.width}×${meta.height}` : "";
  }

  function ownerLabel(entry) {
    const meta = ensureFileMeta(entry);
    if (!meta) return "…";
    return meta.owner || "";
  }

  function exifDateLabel(entry) {
    const meta = ensureFileMeta(entry);
    if (!meta) return "…";
    return meta.exifDate || "";
  }

  function accessedLabel(entry) {
    if (entry.isDir) return "";
    const meta = ensureFileMeta(entry);
    if (!meta) return "…";
    return meta.accessedMs ? formatDate(meta.accessedMs) : "";
  }

  function durationText(secs) {
    if (!secs || secs <= 0) return "";
    const total = Math.round(secs);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    return (
      (hours ? `${hours}:${String(minutes).padStart(2, "0")}` : `${minutes}`) +
      ":" +
      String(seconds).padStart(2, "0")
    );
  }

  function durationLabel(entry) {
    if (entry.isDir) return "";
    const meta = ensureFileMeta(entry);
    if (!meta) return "…";
    return durationText(meta.durationSecs);
  }

  function linkTargetLabel(entry) {
    const meta = ensureFileMeta(entry);
    if (!meta) return "…";
    return meta.linkTarget || "";
  }

  function fileVersionLabel(entry) {
    const meta = ensureFileMeta(entry);
    if (!meta) return "…";
    return meta.version?.fileVersion || "";
  }

  function patchMetaCells(path, meta) {
    const values = {
      ".dcol-dimensions": meta.width && meta.height ? `${meta.width}×${meta.height}` : "",
      ".dcol-owner": meta.owner || "",
      ".dcol-exif": meta.exifDate || "",
      ".dcol-accessed": meta.accessedMs ? formatDate(meta.accessedMs) : "",
      ".dcol-duration": durationText(meta.durationSecs),
      ".dcol-link": meta.linkTarget || "",
      ".dcol-version": meta.version?.fileVersion || "",
    };
    for (const paneName of ["left", "right"]) {
      const vc = state.panes[paneName].vc;
      if (!vc) continue;
      for (const el of vc.win.children) {
        const entry = vc.items[Number(el.dataset.index)];
        if (!entry || entry.path !== path) continue;
        for (const [selector, text] of Object.entries(values)) {
          const cell = el.querySelector(selector);
          if (cell) cell.textContent = text;
        }
      }
    }
  }

  function makeSyncBadge(entry) {    const kind = syncKindFor(entry.path);
    if (!kind) return null;
    const badge = document.createElement("span");
    badge.className = "sync-badge sync-" + kind;
    badge.textContent = kind === "changed" ? "≠" : kind === "only-left" ? "→" : "←";
    badge.title =
      kind === "changed"
        ? "Отличается между панелями"
        : kind === "only-left"
          ? "Только в левой панели"
          : "Только в правой панели";
    return badge;
  }

  function makeTagChip(tag, className = "") {    const chip = document.createElement("span");
    chip.className = "tag-chip" + (className ? " " + className : "");
    chip.textContent = tag;
    return chip;
  }

  // Tag dialog
  let tagDialogPaths = [];

  function openTagDialog(fallback) {
    const entries = actionEntries(fallback);
    if (!entries.length) {
      toast("Сначала выберите файлы или папки", "error");
      return;
    }
    tagDialogPaths = entries.map((e) => e.path);
    $("tag-backdrop").classList.remove("hidden");
    $("tag-input").value = "";
    loadTagSuggestions();
    refreshTagDialog();
    $("tag-input").focus();
  }

  function closeTagDialog() {
    $("tag-backdrop").classList.add("hidden");
    tagDialogPaths = [];
  }

  function tagDialogEntries() {
    return tagDialogPaths.map(entryByPath).filter(Boolean);
  }

  async function loadTagSuggestions() {
    try {
      const res = await invoke("get_tags");
      const list = $("tag-suggestions");
      list.innerHTML = "";
      for (const tag of res.tags || []) {
        const opt = document.createElement("option");
        opt.value = tag;
        list.appendChild(opt);
      }
    } catch (_) {}
  }

  function refreshTagDialog() {
    if ($("tag-backdrop").classList.contains("hidden")) return;
    const entries = tagDialogEntries();
    if (!entries.length) {
      closeTagDialog();
      return;
    }
    $("tag-title").textContent =
      `Метки и теги • ${entries.length} ${plural(entries.length, "элемент", "элемента", "элементов")}`;
    $("tag-target").textContent =
      entries.slice(0, 3).map((e) => e.name).join(", ") +
      (entries.length > 3 ? ` +${entries.length - 3}` : "");

    const current = entries[0].color || null;
    const mixed = entries.some((e) => (e.color || null) !== current);
    const colors = $("tag-colors");
    colors.innerHTML = "";
    for (const [id, name] of LABEL_COLORS) {
      const btn = document.createElement("button");
      btn.className = "tag-swatch label-" + id + (current === id && !mixed ? " active" : "");
      btn.title = name;
      btn.onclick = () => applyColor(entries, id);
      colors.appendChild(btn);
    }
    const none = document.createElement("button");
    none.className = "tag-swatch none" + (!current && !mixed ? " active" : "");
    none.title = "Без метки";
    none.textContent = "×";
    none.onclick = () => applyColor(entries, null);
    colors.appendChild(none);

    const counts = new Map();
    for (const e of entries) for (const t of e.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
    const list = $("tag-list");
    list.innerHTML = "";
    if (!counts.size) {
      list.innerHTML = `<span class="tag-empty">Тегов нет</span>`;
      return;
    }
    for (const [tag, count] of [...counts].sort((a, b) => a[0].localeCompare(b[0]))) {
      const chip = makeTagChip(tag + (count < entries.length ? ` (${count})` : ""), "removable");
      const x = document.createElement("span");
      x.className = "tag-remove";
      x.textContent = "×";
      x.title = "Убрать тег";
      x.onclick = () => unapplyTag(entries, tag);
      chip.appendChild(x);
      list.appendChild(chip);
    }
  }

  // ---------------------------------------------------------------- Tabs
  function renderTabs(paneName) {
    const pane = state.panes[paneName];
    const bar = $(`tabs-${paneName}`);
    bar.innerHTML = "";
    pane.tabs.forEach((tab) => {
      const el = document.createElement("div");
      el.className = "tab" + (tab.id === pane.activeTabId ? " active" : "");
      if (tab.color) el.classList.add("label-" + tab.color, "tab-colored");
      el.title = tab.path;
      el.draggable = true;
      el.tabIndex = 0;
      el.setAttribute("role", "tab");
      el.setAttribute("aria-selected", tab.id === pane.activeTabId ? "true" : "false");
      el.dataset.tabId = tab.id;
      let tabText = tab.title;
      if (state.tabCaptions === "fullpath") tabText = tab.path;
      else if (state.tabCaptions === "parent")
        tabText = `${baseName(parentPath(tab.path) || tab.path)} › ${tab.title}`;
      if (
        state.vfShowInfoInTab &&
        tab.id === pane.activeTabId &&
        paneName === state.activePane &&
        state.filterQuery.trim()
      )
        tabText += ` • фильтр: ${state.filterQuery.trim()}`;
      const showClose =
        !tab.locked &&
        !tab.pinned &&
        pane.tabs.length > 1 &&
        (state.tabCloseMode === "all" ||
          (state.tabCloseMode !== "none" && tab.id === pane.activeTabId));
      el.innerHTML =
        `<span class="tab-title" style="display:flex;align-items:center;gap:5px;">${state.tabShowIcons === false ? "" : miniFolderSvg()}<span>${escapeHtml(tabText)}</span></span>` +
        (tab.pinned ? `<span class="tab-pin" title="Закреплена">📌</span>` : "") +
        (tab.locked ? `<span class="tab-lock"><svg class="icon"><use href="#i-lock"/></svg></span>` : "") +
        (showClose ? `<span class="tab-close">×</span>` : "");

      el.addEventListener("click", (e) => {
        if (e.target.classList.contains("tab-close")) {
          e.stopPropagation();
          closeTab(paneName, tab.id);
          return;
        }
        setActivePane(paneName);
        switchToTab(paneName, tab.id);
      });
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          setActivePane(paneName);
          switchToTab(paneName, tab.id);
        }
      });
      el.addEventListener("auxclick", (e) => {
        if (e.button === 1) {
          e.preventDefault();
          closeTab(paneName, tab.id);
        }
      });
      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        showTabMenu(e.clientX, e.clientY, paneName, tab);
      });

      el.addEventListener("dragstart", (e) => {
        tabDrag = { paneName, tabId: tab.id };
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", tab.path);
        el.classList.add("dragging");
      });
      el.addEventListener("dragend", () => {
        clearTabAutoSelect();
        tabDrag = null;
        el.classList.remove("dragging");
        clearTabDropIndicators();
      });

      // Dropping files onto a tab header moves/copies them into that folder.
      // Tab reordering is handled by the tab bar itself (see setupTabBarDrop)
      // so drops in the gaps or on the empty part of the bar still work.
      el.addEventListener("dragover", (e) => {
        if (
          state.tabDragAutoSelect !== false &&
          tab.id !== pane.activeTabId &&
          (paneName === state.activePane || state.tabDragInactivePane !== false) &&
          // File drags only: autoselecting mid tab-drag would rebuild the
          // tab strip DOM (switchToTab renders tabs) and the browser
          // cancels the whole drag operation.
          !tabDrag &&
          [...(e.dataTransfer?.types || [])].includes("Files")
        ) {
          const key = paneName + ":" + tab.id;
          if (tabAutoSelectKey !== key) {
            clearTabAutoSelect();
            tabAutoSelectKey = key;
            const delay = Math.max(0, Number(state.tabDragDelayMs) || 1000);
            tabAutoSelectTimer = setTimeout(() => {
              clearTabAutoSelect();
              switchToTab(paneName, tab.id);
            }, delay);
          }
        } else {
          clearTabAutoSelect();
        }
        if (tabDrag) {
          if (tabDrag.paneName === paneName) return; // the tab bar handles reordering
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          const rect = el.getBoundingClientRect();
          const before = e.clientX < rect.left + rect.width / 2;
          el.classList.toggle("drop-before", before);
          el.classList.toggle("drop-after", !before);
          return;
        }
        e.preventDefault();
        e.dataTransfer.dropEffect = e.ctrlKey ? "copy" : "move";
        el.classList.add("drag-over");
      });
      el.addEventListener("dragleave", (e) => {
        if (e.relatedTarget && el.contains(e.relatedTarget)) return;
        clearTabAutoSelect();
        el.classList.remove("drag-over", "drop-before", "drop-after");
      });
      el.addEventListener("drop", async (e) => {
        clearTabAutoSelect();
        if (tabDrag) {
          if (tabDrag.paneName === paneName) return; // the tab bar handles reordering
          e.preventDefault();
          e.stopPropagation();
          const before = el.classList.contains("drop-before");
          const source = tabDrag;
          tabDrag = null;
          clearTabDropIndicators();
          moveTabBetweenPanes(source.paneName, source.tabId, paneName, {
            targetTabId: tab.id,
            before,
          });
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        el.classList.remove("drag-over");
        await handleDropInto(tab.path, e.ctrlKey, e);
      });

      bar.appendChild(el);
    });

    const addBtn = document.createElement("button");
    addBtn.className = "tab-add";
    addBtn.textContent = "+";
    addBtn.title = "Новая вкладка (Ctrl+T)";
    addBtn.addEventListener("click", () => newTab(paneName));
    if (state.tabShowNewBtn === false) addBtn.style.display = "none";
    bar.appendChild(addBtn);

    // Keep the active tab visible when the bar overflows.
    const activeEl = bar.querySelector(".tab.active");
    if (activeEl) {
      const barRect = bar.getBoundingClientRect();
      const activeRect = activeEl.getBoundingClientRect();
      if (activeRect.left < barRect.left) {
        bar.scrollLeft = Math.max(0, bar.scrollLeft - (barRect.left - activeRect.left) - 8);
      } else if (activeRect.right > barRect.right) {
        bar.scrollLeft += activeRect.right - barRect.right + 8;
      }
    }

    const groupsBtn = document.createElement("button");
    groupsBtn.className = "tab-add";
    groupsBtn.textContent = "⋮";
    groupsBtn.title = "Группы вкладок";
    groupsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (state.featTabsets === false) {
        toast("Наборы вкладок отключены в настройках (Features)", "error", 2000);
        return;
      }
      showTabGroupsMenu(paneName, groupsBtn);
    });
    if (state.tabShowListBtn === false) groupsBtn.style.display = "none";
    bar.appendChild(groupsBtn);
  }

  function clearTabDropIndicators() {
    document
      .querySelectorAll(".tab.drop-before, .tab.drop-after")
      .forEach((t) => t.classList.remove("drop-before", "drop-after"));
  }

  function tabDropIndex(bar, clientX) {
    const els = [...bar.querySelectorAll(".tab")];
    for (let i = 0; i < els.length; i++) {
      const r = els[i].getBoundingClientRect();
      if (clientX < r.left + r.width / 2) return i;
    }
    return els.length;
  }

  function showTabDropIndicator(bar, index) {
    const els = [...bar.querySelectorAll(".tab")];
    els.forEach((t) => t.classList.remove("drop-before", "drop-after"));
    if (els.length === 0) return;
    if (index >= els.length) els[els.length - 1].classList.add("drop-after");
    else els[index].classList.add("drop-before");
  }

  // The whole tab bar is the drop zone, not just the individual tabs: this
  // makes reordering work in the gaps, on the "+" button and on empty space.
  // Dropping onto the other pane's bar moves the tab there.
  function setupTabBarDrop(paneName) {
    const bar = $(`tabs-${paneName}`);
    bar.addEventListener("dragover", (e) => {
      if (!tabDrag) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (tabDrag.paneName === paneName) {
        showTabDropIndicator(bar, tabDropIndex(bar, e.clientX));
      } else {
        bar.classList.add("drag-over");
      }
    });
    bar.addEventListener("dragleave", (e) => {
      if (e.relatedTarget && bar.contains(e.relatedTarget)) return;
      bar.classList.remove("drag-over");
      clearTabDropIndicators();
    });
    bar.addEventListener("drop", (e) => {
      if (!tabDrag) return;
      e.preventDefault();
      e.stopPropagation();
      const source = tabDrag;
      tabDrag = null;
      bar.classList.remove("drag-over");
      clearTabDropIndicators();
      if (source.paneName === paneName) {
        moveTabToIndex(paneName, source.tabId, tabDropIndex(bar, e.clientX));
      } else {
        moveTabBetweenPanes(source.paneName, source.tabId, paneName, null);
      }
    });
  }

  function moveTabBetweenPanes(sourcePane, tabId, targetPane, target) {
    if (sourcePane === targetPane) return;
    const src = state.panes[sourcePane];
    const dst = state.panes[targetPane];
    if (src.tabs.length <= 1) {
      toast("Нельзя перенести последнюю вкладку панели", "error", 1800);
      return;
    }
    const sourceIndex = src.tabs.findIndex((t) => t.id === tabId);
    if (sourceIndex < 0) return;
    const [tab] = src.tabs.splice(sourceIndex, 1);

    let index = dst.tabs.length;
    if (target && target.targetTabId) {
      const targetIndex = dst.tabs.findIndex((t) => t.id === target.targetTabId);
      if (targetIndex >= 0) index = target.before ? targetIndex : targetIndex + 1;
    }
    dst.tabs.splice(index, 0, tab);
    dst.activeTabId = tab.id;

    if (src.activeTabId === tabId) {
      const next = src.tabs[Math.max(0, sourceIndex - 1)];
      if (next) {
        src.activeTabId = next.id;
        navigatePane(sourcePane, next.path, false);
      }
    }
    renderTabs(sourcePane);
    setActivePane(targetPane);
    navigatePane(targetPane, tab.path, false);
    scheduleSaveSession();
    toast(`Вкладка перенесена в ${targetPane === "left" ? "левую" : "правую"} панель`, "ok", 1400);
  }

  async function moveTabToIndex(paneName, sourceId, targetIndex) {
    const pane = state.panes[paneName];
    const sourceIndex = pane.tabs.findIndex((t) => t.id === sourceId);
    if (sourceIndex < 0) return;
    if (targetIndex > sourceIndex) targetIndex--;
    targetIndex = clamp(targetIndex, 0, pane.tabs.length - 1);
    if (targetIndex === sourceIndex) return;
    saveActiveTabViewState(paneName);
    const [tab] = pane.tabs.splice(sourceIndex, 1);
    pane.tabs.splice(targetIndex, 0, tab);
    pane.activeTabId = tab.id;
    resetPaneTransientState(paneName);
    renderTabs(paneName);
    const ok = await navigatePane(paneName, tab.path, false, {
      forceNewDir: true,
      skipViewStateSave: true,
    });
    if (ok) {
      applyTabViewState(paneName);
      updateSelectionUi(paneName);
      updateStatusBar();
    }
    scheduleSaveSession();
  }

  function duplicateTab(paneName, tabId) {
    const pane = state.panes[paneName];
    const index = pane.tabs.findIndex((t) => t.id === tabId);
    if (index < 0) return;
    const source = pane.tabs[index];
    saveActiveTabViewState(paneName);
    const copy = makeTab(source.path);
    copy.history = source.history.slice();
    copy.histIndex = source.histIndex;
    copy.color = source.color || null;
    if (source.viewState) copy.viewState = JSON.parse(JSON.stringify(source.viewState));
    pane.tabs.splice(index + 1, 0, copy);
    pane.activeTabId = copy.id;
    setActivePane(paneName);
    navigatePane(paneName, copy.path, false, {
      forceNewDir: true,
      skipViewStateSave: true,
    }).then(() => {
      applyTabViewState(paneName);
      updateSelectionUi(paneName);
      updateStatusBar();
    });
    scheduleSaveSession();
  }

  function setTabColor(paneName, tabId, color) {
    const pane = state.panes[paneName];
    const tab = pane.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    tab.color = color || null;
    renderTabs(paneName);
    scheduleSaveSession();
  }

  function toggleTabLock(paneName, tabId) {
    const pane = state.panes[paneName];
    const tab = pane.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    tab.locked = !tab.locked;
    renderTabs(paneName);
    scheduleSaveSession();
    toast(tab.locked ? "Вкладка заблокирована" : "Вкладка разблокирована", "ok", 1400);
  }

  function toggleTabPin(paneName, tabId) {
    const pane = state.panes[paneName];
    const tab = pane.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    tab.pinned = !tab.pinned;
    renderTabs(paneName);
    scheduleSaveSession();
    toast(tab.pinned ? "Вкладка закреплена" : "Вкладка откреплена", "ok", 1400);
  }

  function closeOtherTabs(paneName, tabId) {
    const pane = state.panes[paneName];
    const kept = pane.tabs.filter((t) => t.id === tabId || t.locked || t.pinned);
    if (kept.length === pane.tabs.length) return;
    pane.tabs.filter((t) => !kept.includes(t)).forEach((t) => rememberClosedTab(t, paneName));
    pane.tabs = kept;
    pane.activeTabId = tabId;
    const tab = pane.tabs.find((t) => t.id === tabId);
    if (tab) {
      navigatePane(paneName, tab.path, false, {
        forceNewDir: true,
        skipViewStateSave: true,
      }).then(() => {
        applyTabViewState(paneName);
        updateSelectionUi(paneName);
      });
    } else {
      renderTabs(paneName);
    }
    scheduleSaveSession();
  }

  function closeTabsToRight(paneName, tabId) {
    const pane = state.panes[paneName];
    const index = pane.tabs.findIndex((t) => t.id === tabId);
    if (index < 0) return;
    const kept = pane.tabs.filter((t, i) => i <= index || t.locked || t.pinned);
    if (kept.length === pane.tabs.length) return;
    pane.tabs.filter((t) => !kept.includes(t)).forEach((t) => rememberClosedTab(t, paneName));
    pane.tabs = kept;
    scheduleSaveSession();
    renderTabs(paneName);
  }

  function closeAllTabs(paneName) {
    const pane = state.panes[paneName];
    let kept = pane.tabs.filter((t) => t.locked || t.pinned);
    if (!kept.length) {
      const active = pane.tabs.find((t) => t.id === pane.activeTabId) || pane.tabs[0];
      if (active) kept = [active];
    }
    if (!kept.length || kept.length === pane.tabs.length) return;
    pane.tabs.filter((t) => !kept.includes(t)).forEach((t) => rememberClosedTab(t, paneName));
    pane.tabs = kept;
    if (!pane.tabs.some((t) => t.id === pane.activeTabId)) pane.activeTabId = kept[0].id;
    const tab = pane.tabs.find((t) => t.id === pane.activeTabId);
    if (tab) {
      navigatePane(paneName, tab.path, false, {
        forceNewDir: true,
        skipViewStateSave: true,
      }).then(() => {
        applyTabViewState(paneName);
        updateSelectionUi(paneName);
      });
    }
    scheduleSaveSession();
    renderTabs(paneName);
  }

  function cycleTabInPane(paneName, delta) {
    const pane = state.panes[paneName];
    if (pane.tabs.length < 2) return;
    if (state.tabCycleMRU) {
      const order = (pane.mruTabs || []).filter((id) =>
        pane.tabs.some((t) => t.id === id)
      );
      for (const t of pane.tabs) if (!order.includes(t.id)) order.push(t.id);
      const pos = Math.max(0, order.indexOf(pane.activeTabId));
      const nextId = order[(pos + delta + order.length) % order.length];
      switchToTab(paneName, nextId);
      return;
    }
    const index = pane.tabs.findIndex((t) => t.id === pane.activeTabId);
    const next = (index + delta + pane.tabs.length) % pane.tabs.length;
    switchToTab(paneName, pane.tabs[next].id);
  }

  // Each tab remembers its selection and scroll position while the app runs.
  function saveActiveTabViewState(paneName) {
    const pane = state.panes[paneName];
    const tab = pane.tabs.find((t) => t.id === pane.activeTabId);
    if (!tab) return;
    tab.viewState = {
      selection: Array.from(pane.selected),
      focusIndex: pane.focusIndex,
      anchorIndex: pane.anchorIndex,
      scrollTop: $(`view-${paneName}`).scrollTop,
    };
  }

  // Clears per-pane transient result sets (search/content/branch/paper/
  // archive) whose entries belong to the folder being left behind.
  function resetPaneTransientState(paneName) {
    const pane = state.panes[paneName];
    pane.searchEntries = null;
    pane.findMode = false;
    pane.searchToken++;
    pane.contentEntries = null;
    pane.contentToken++;
    pane.branchEntries = null;
    pane.branchToken++;
    pane.paperEntries = null;
    pane.paperToken++;
    pane.paperMode = null;
    pane.archive = null;
    pane.archiveEntries = null;
    pane.duplicatesMode = false;
  }

  function prunePaneSelection(paneName) {
    const pane = state.panes[paneName];
    if (!pane || !pane.selected || !pane.selected.size) return;
    if (
      pane.searchEntries ||
      pane.contentEntries ||
      pane.branchEntries ||
      pane.paperEntries ||
      pane.duplicatesMode ||
      pane.archive
    )
      return;
    const live = new Set(pane.entries.map((e) => e.path.toLowerCase()));
    let changed = false;
    for (const p of [...pane.selected]) {
      if (!live.has(p.toLowerCase())) {
        pane.selected.delete(p);
        changed = true;
      }
    }
    if (changed && !pane.selected.size) {
      pane.focusIndex = -1;
      pane.anchorIndex = -1;
    }
  }

  function applyTabViewState(paneName) {
    const pane = state.panes[paneName];
    const tab = pane.tabs.find((t) => t.id === pane.activeTabId);
    const viewState = tab?.viewState;
    pane.selected = new Set(viewState?.selection || []);
    prunePaneSelection(paneName);
    pane.focusIndex = Number.isFinite(viewState?.focusIndex) ? viewState.focusIndex : -1;
    pane.anchorIndex = Number.isFinite(viewState?.anchorIndex) ? viewState.anchorIndex : -1;
    if (viewState && typeof viewState.scrollTop === "number") {
      $(`view-${paneName}`).scrollTop = viewState.scrollTop;
    }
  }

  async function goHome() {
    if (!state.homeDir) return;
    if (
      state.tabHomeRestoresLayout &&
      activeTab()?.path.toLowerCase() === state.homeDir.toLowerCase()
    ) {
      state._layoutBeforeHome = null;
      applyViewConfigState(state.viewDefaults);
      renderPane(state.activePane);
      return;
    }
    if (state.tabHomeRestoresLayout) {
      state._layoutBeforeHome = currentViewConfig();
      const ok = await navigatePane(state.activePane, state.homeDir, true);
      if (ok !== false) {
        applyViewConfigState(state.viewDefaults);
        renderPane(state.activePane);
      }
      return;
    }
    await navigatePane(state.activePane, state.homeDir, true);
  }

  async function switchToTab(paneName, tabId) {
    const pane = state.panes[paneName];
    if (pane.activeTabId === tabId) return;
    saveActiveTabViewState(paneName);
    if (state.tabAutosaveTabsets) {
      const groups = state.tabGroups[paneName] || (state.tabGroups[paneName] = []);
      const data = serializePaneTabs(paneName);
      const auto = { id: "autosave", name: "Автосохранение", ...data };
      const existing = groups.findIndex((g) => g.id === "autosave");
      if (existing >= 0) groups[existing] = auto;
      else groups.push(auto);
      scheduleSaveSession();
    }
    pane.activeTabId = tabId;
    pane.mruTabs = [tabId, ...(pane.mruTabs || []).filter((id) => id !== tabId)];
    setActivePane(paneName);
    const tab = pane.tabs.find((t) => t.id === tabId);
    if (tab)
      await navigatePane(paneName, tab.path, false, {
        forceNewDir: true,
        skipViewStateSave: true,
      });
    applyTabViewState(paneName);
    updateSelectionUi(paneName);
    updateStatusBar();
  }

  function cycleTab(delta) {
    cycleTabInPane(state.activePane, delta);
  }

  async function renameTab(paneName, tabId) {
    const pane = state.panes[paneName];
    const tab = pane.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    const name = await modalPrompt("Имя вкладки (пустое — по умолчанию)", tab.title);
    if (name === null) return;
    tab.title = name || baseName(tab.path);
    renderTabs(paneName);
    scheduleSaveSession();
  }

  function showTabMenu(x, y, paneName, tab) {
    renderContextMenu(
      [
        { label: "Дублировать вкладку", action: () => duplicateTab(paneName, tab.id) },
        { label: "Переименовать вкладку...", action: () => renameTab(paneName, tab.id) },
        {
          colors: true,
          current: tab.color || null,
          onPick: (color) => setTabColor(paneName, tab.id, color),
        },
        {
          label: tab.pinned ? "Открепить вкладку" : "Закрепить вкладку",
          action: () => toggleTabPin(paneName, tab.id),
        },
        {
          label: tab.locked ? "Разблокировать вкладку" : "Заблокировать вкладку",
          action: () => toggleTabLock(paneName, tab.id),
        },
        { sep: true },
        { label: "Закрыть вкладку", action: () => closeTab(paneName, tab.id) },
        { label: "Закрыть другие вкладки", action: () => closeOtherTabs(paneName, tab.id) },
        { label: "Закрыть вкладки справа", action: () => closeTabsToRight(paneName, tab.id) },
        { label: "Закрыть все вкладки", action: () => closeAllTabs(paneName) },
        { sep: true },
        {
          label: "Восстановить закрытую вкладку",
          shortcut: "Ctrl+Alt+T",
          disabled: !state.closedTabs.length,
          action: reopenClosedTab,
        },
      ],
      x,
      y
    );
  }

  function newTab(paneName) {
    const pane = state.panes[paneName];
    if (state.tabMaxCount > 0 && pane.tabs.length >= state.tabMaxCount) {
      toast(`Достигнут максимум вкладок (${state.tabMaxCount})`, "error", 2000);
      return;
    }
    const cur = activeTab(paneName);
    saveActiveTabViewState(paneName);
    const startPath =
      (state.tabNewPath || "").trim() ||
      (cur ? cur.path : state.homeDir || state.drives[0]?.path || "C:\\");
    const t = makeTab(startPath);
    if (state.tabOpenNext === "next" && cur) {
      const idx = pane.tabs.findIndex((x) => x.id === cur.id);
      pane.tabs.splice(idx + 1, 0, t);
    } else {
      pane.tabs.push(t);
    }
    pane.activeTabId = t.id;
    if (state.useViewDefaultsForNewTabs) applyViewConfigState(state.viewDefaults);
    setActivePane(paneName);
    navigatePane(paneName, t.path, false, {
      forceNewDir: true,
      skipViewStateSave: true,
    });
  }

  async function closeTab(paneName, tabId) {
    const pane = state.panes[paneName];
    if (pane.tabs.length <= 1) return;
    const idx = pane.tabs.findIndex((t) => t.id === tabId);
    if (idx < 0) return;
    if (pane.tabs[idx].pinned) {
      toast("Вкладка закреплена. Открепите её, чтобы закрыть.", "error", 2000);
      return;
    }
    if (pane.tabs[idx].locked) {
      if (state.tabPromptLocked) {
        const ok = await modalConfirm(
          "Закрыть заблокированную вкладку?",
          `${pane.tabs[idx].path} будет разблокирована и закрыта.`
        );
        if (!ok) return;
        pane.tabs[idx].locked = false;
      } else {
        toast("Вкладка заблокирована. Снимите блокировку, чтобы закрыть.", "error", 2000);
        return;
      }
    }
    rememberClosedTab(pane.tabs[idx], paneName);
    pane.tabs = pane.tabs.filter((t) => t.id !== tabId);
    if (pane.activeTabId === tabId) {
      const nextIdx =
        state.tabCloseActivate === "left"
          ? Math.max(0, idx - 1)
          : Math.min(idx, pane.tabs.length - 1);
      const next = pane.tabs[nextIdx];
      pane.activeTabId = next.id;
      navigatePane(paneName, next.path, false, {
        forceNewDir: true,
        skipViewStateSave: true,
      }).then(() => {
        applyTabViewState(paneName);
        updateSelectionUi(paneName);
        updateStatusBar();
      });
    } else {
      renderTabs(paneName);
    }
  }

  function rememberClosedTab(tab, paneName) {
    state.closedTabs.push({ path: tab.path, title: tab.title, paneName });
    if (state.closedTabs.length > 20) state.closedTabs.shift();
  }

  async function reopenClosedTab() {
    const last = state.closedTabs.pop();
    if (!last) {
      toast("Нет закрытых вкладок", "", 1200);
      return;
    }
    const paneName = last.paneName || state.activePane;
    setActivePane(paneName);
    const pane = state.panes[paneName];
    const tab = makeTab(last.path);
    if (last.title) tab.title = last.title;
    pane.tabs.push(tab);
    pane.activeTabId = tab.id;
    renderTabs(paneName);
    await navigatePane(paneName, last.path, false);
  }

  function closeActiveTab(paneName) {
    const tab = activeTab(paneName);
    if (tab) closeTab(paneName, tab.id);
  }

  // ---------------------------------------------------------------- Tab groups
  function serializePaneTabs(paneName) {
    const pane = state.panes[paneName];
    return {
      tabs: pane.tabs.map((t) => ({
        path: t.path,
        title: t.title,
        color: t.color || null,
        locked: !!t.locked,
        pinned: !!t.pinned,
        history: t.history.slice(),
        histIndex: t.histIndex,
        searchResults: !!t._searchResults,
      })),
      activeIndex: Math.max(
        0,
        pane.tabs.findIndex((t) => t.id === pane.activeTabId)
      ),
    };
  }

  async function saveTabGroup(paneName) {
    const groups = state.tabGroups[paneName];
    const name = await modalPrompt("Название группы вкладок", `Группа ${groups.length + 1}`);
    if (!name) return;
    const data = serializePaneTabs(paneName);
    const group = {
      id: "tg_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name,
      ...data,
    };
    const existing = groups.findIndex((g) => g.name.toLowerCase() === name.toLowerCase());
    if (existing >= 0) groups[existing] = group;
    else groups.push(group);
    scheduleSaveSession();
    toast(`Группа «${name}» сохранена`, "ok", 1400);
  }

  function applyTabGroup(paneName, group) {
    const pane = state.panes[paneName];
    const tabs = tabsFromSession(group.tabs);
    if (!tabs.length) return;
    pane.tabs = tabs;
    const index = clamp(Number(group.activeIndex) || 0, 0, tabs.length - 1);
    pane.activeTabId = tabs[index].id;
    setActivePane(paneName);
    navigatePane(paneName, tabs[index].path, false);
    scheduleSaveSession();
    toast(`Группа «${group.name}» открыта`, "ok", 1400);
  }

  function deleteTabGroup(paneName, groupId) {
    state.tabGroups[paneName] = state.tabGroups[paneName].filter((g) => g.id !== groupId);
    scheduleSaveSession();
    toast("Группа удалена", "ok", 1200);
  }

  function showTabGroupsMenu(paneName, anchor) {
    const groups = state.tabGroups[paneName] || [];
    const items = [
      { label: "Сохранить группу вкладок...", action: () => saveTabGroup(paneName) },
    ];
    if (groups.length) {
      items.push({ sep: true });
      for (const group of groups) {
        items.push({
          label: `Открыть группу: ${group.name}`,
          action: () => applyTabGroup(paneName, group),
        });
      }
      items.push({ sep: true });
      for (const group of groups) {
        items.push({
          label: `Удалить группу: ${group.name}`,
          action: () => deleteTabGroup(paneName, group.id),
        });
      }
    }
    const rect = anchor.getBoundingClientRect();
    renderContextMenu(items, rect.left, rect.bottom);
  }

  // ---------------------------------------------------------------- Views
  // `tag:name` and `color:red` tokens can be mixed with the normal text/glob/
  // regex query, e.g. `tag:work *.png` or `color:blue re:^IMG`.
  function parseMetaFilter(q) {
    const tokens = [];
    const rest = q
      .replace(/(?:^|\s)(tag|color|size|date|comment|dur|res|orient):("[^"]+"|\S+)/gi, (_, kind, value) => {
        tokens.push({
          kind: kind.toLowerCase(),
          value: value.replace(/^"|"$/g, "").toLowerCase(),
        });
        return " ";
      })
      .trim();
    return { tokens, rest };
  }

  const MEDIA_FILTER_KINDS = new Set(["dur", "res", "orient"]);
  // Metadata is loaded on demand; cap the requests one render pass may start
  // so a 50k-item folder with `res:4k` does not flood the IPC bridge.
  let filterMetaBudget = 0;

  function hasMediaFilter(q) {
    return /(?:^|\s)(dur|res|orient):/i.test(q || "");
  }

  function parseDurationSpec(value) {
    const m = value.match(/^(>=|<=|>|<|=)?\s*(\d+(?:[.,]\d+)?)\s*(s|sec|m|min|h|hour|с|м|ч)?$/);
    if (!m) return null;
    const unit =
      { s: 1, sec: 1, "с": 1, m: 60, min: 60, "м": 60, h: 3600, hour: 3600, "ч": 3600 }[
        m[3] || "s"
      ];
    return { op: m[1] || "=", seconds: Number(m[2].replace(",", ".")) * unit };
  }

  function parseResSpec(value) {
    const buckets = {
      "480p": 480,
      "720p": 720,
      hd: 720,
      "1080p": 1080,
      fullhd: 1080,
      "1440p": 1440,
      "2k": 1440,
      "4k": 2160,
      "2160p": 2160,
      "8k": 4320,
    };
    if (buckets[value]) return { min: buckets[value] };
    const m = value.match(/^(\d{2,5})\s*[x×]\s*(\d{2,5})$/);
    return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
  }

  function compareNum(actual, op, expected) {
    switch (op) {
      case ">":
        return actual > expected;
      case ">=":
        return actual >= expected;
      case "<":
        return actual < expected;
      case "<=":
        return actual <= expected;
      default:
        return actual === expected;
    }
  }

  function entryMatchesMedia(token, meta) {
    if (token.kind === "dur") {
      if (!meta.durationSecs) return false;
      const spec = parseDurationSpec(token.value);
      return spec ? compareNum(meta.durationSecs, spec.op, spec.seconds) : false;
    }
    if (token.kind === "res") {
      if (!meta.width || !meta.height) return false;
      const spec = parseResSpec(token.value);
      if (!spec) return false;
      const short = Math.min(meta.width, meta.height);
      const long = Math.max(meta.width, meta.height);
      // Classes use the short side, so vertical 1080×1920 still matches 1080p.
      if (spec.min) return short >= spec.min;
      return short >= Math.min(spec.w, spec.h) && long >= Math.max(spec.w, spec.h);
    }
    if (token.kind === "orient") {
      if (!meta.width || !meta.height) return false;
      if (token.value === "vertical" || token.value === "portrait") {
        return meta.height > meta.width;
      }
      if (token.value === "landscape" || token.value === "horizontal") {
        return meta.width > meta.height;
      }
      if (token.value === "square") return meta.width === meta.height;
      return false;
    }
    return true;
  }

  let metaRefilterTimer = null;
  function scheduleMetaRefilter() {
    if (metaRefilterTimer) return;
    metaRefilterTimer = setTimeout(() => {
      metaRefilterTimer = null;
      renderPane("left");
      if (state.splitView) renderPane("right");
    }, 120);
  }

  function entryMatchesMeta(entry, token) {
    if (token.kind === "tag") {
      return (entry.tags || []).some((t) => t.toLowerCase() === token.value);
    }
    if (token.kind === "color") {
      if (token.value === "none" || token.value === "нет") return !entry.color;
      return (entry.color || "").toLowerCase() === token.value;
    }
    if (token.kind === "comment") {
      return (entry.comment || "").toLowerCase().includes(token.value);
    }
    if (token.kind === "size") {
      const match = token.value.match(/^(>=|<=|>|<|=)?([\d.]+)(b|kb|mb|gb|tb)?$/i);
      if (!match) return false;
      const op = match[1] || "=";
      const units = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 };
      const scale = units[(match[3] || "b").toLowerCase()] || 1;
      const value = parseFloat(match[2]) * scale;
      const size = entry.size || 0;
      switch (op) {
        case ">":
          return size > value;
        case ">=":
          return size >= value;
        case "<":
          return size < value;
        case "<=":
          return size <= value;
        default:
          return Math.abs(size - value) < 1;
      }
    }
    if (token.kind === "date") {
      const now = Date.now();
      const day = 86400000;
      const stamp = entry.modifiedMs || 0;
      const value = token.value;
      if (value === "today") {
        const start = new Date();
        start.setHours(0, 0, 0, 0);
        return stamp >= start.getTime();
      }
      if (value === "week") return stamp >= now - 7 * day;
      if (value === "month") return stamp >= now - 31 * day;
      if (value === "year") return stamp >= now - 366 * day;
      const match = value.match(/^(>=|<=|>|<)?(\d{4}-\d{2}-\d{2})$/);
      if (match) {
        const threshold = new Date(match[2] + "T00:00:00").getTime();
        if (Number.isNaN(threshold)) return false;
        switch (match[1] || ">=") {
          case ">":
            return stamp > threshold;
          case ">=":
            return stamp >= threshold;
          case "<":
            return stamp < threshold;
          default:
            return stamp <= threshold + 86399999;
        }
      }
      return false;
    }
    if (MEDIA_FILTER_KINDS.has(token.kind)) {
      if (entry.isDir) return false;
      const meta = state.metaCache?.get(entry.path);
      if (!meta) {
        if (filterMetaBudget > 0) {
          filterMetaBudget--;
          ensureFileMeta(entry);
        }
        return false;
      }
      return entryMatchesMedia(token, meta);
    }
    return true;
  }

  // Translates the parsed `size:`/`date:` filter tokens into backend search
  // bounds so recursive search prunes before the result cap is applied.
  function metaTokensToSearchBounds(tokens) {
    const out = {};
    const day = 86400000;
    for (const token of tokens) {
      if (token.kind === "size") {
        const match = token.value.match(/^(>=|<=|>|<|=)?([\d.]+)(b|kb|mb|gb|tb)?$/i);
        if (!match) continue;
        const units = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 };
        const value = Math.round(parseFloat(match[2]) * (units[(match[3] || "b").toLowerCase()] || 1));
        switch (match[1] || "=") {
          case ">":
            out.minSize = value + 1;
            break;
          case ">=":
            out.minSize = value;
            break;
          case "<":
            out.maxSize = Math.max(0, value - 1);
            break;
          case "<=":
            out.maxSize = value;
            break;
          default:
            out.minSize = value;
            out.maxSize = value;
        }
      } else if (token.kind === "date") {
        const now = Date.now();
        const value = token.value;
        if (value === "today") {
          const start = new Date();
          start.setHours(0, 0, 0, 0);
          out.modifiedAfterMs = start.getTime();
        } else if (value === "week") out.modifiedAfterMs = now - 7 * day;
        else if (value === "month") out.modifiedAfterMs = now - 31 * day;
        else if (value === "year") out.modifiedAfterMs = now - 366 * day;
        else {
          const match = value.match(/^(>=|<=|>|<)?(\d{4}-\d{2}-\d{2})$/);
          if (!match) continue;
          const threshold = new Date(match[2] + "T00:00:00").getTime();
          if (Number.isNaN(threshold)) continue;
          switch (match[1] || ">=") {
            case ">":
              out.modifiedAfterMs = threshold + 1;
              break;
            case ">=":
              out.modifiedAfterMs = threshold;
              break;
            case "<":
              out.modifiedBeforeMs = threshold - 1;
              break;
            default:
              out.modifiedBeforeMs = threshold + day - 1;
          }
        }
      }
    }
    return out;
  }

  // Matches a single name against the text part of the filter (supports
  // substring, glob and `re:` regex syntax).
  function foldForFilter(s) {
    const str = String(s);
    return state.vfIgnoreDiacritics === false
      ? str
      : str.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  }

  function nameMatchesQuery(name, query) {
    const caseSensitive = !!state.searchMatchCase;
    const fold = (s) => foldForFilter(caseSensitive ? s : s.toLowerCase());
    const lower = fold(query);
    const source = fold(name);
    if (state.vfExtendedPattern === false) return source.includes(lower);
    if (lower.startsWith("re:")) {
      try {
        return new RegExp(query.slice(3), caseSensitive ? "" : "i").test(name);
      } catch (_) {
        return false;
      }
    }
    if (lower.includes("*") || lower.includes("?")) {
      const re = new RegExp(
        "^" + lower.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$",
        caseSensitive ? "" : "i"
      );
      return re.test(source);
    }
    return source.includes(lower);
  }

  function smartBooleanMatch(name, rest) {
    if (!state.findSmartBoolean) return nameMatchesQuery(name, rest);
    const ands = [];
    const ors = [];
    const nots = [];
    let cur = ands;
    let sawOp = false;
    for (const tok of rest.split(/\s+/).filter(Boolean)) {
      const up = tok.toUpperCase();
      if (up === "AND") { cur = ands; sawOp = true; continue; }
      if (up === "OR") { cur = ors; sawOp = true; continue; }
      if (up === "NOT") { cur = nots; sawOp = true; continue; }
      cur.push(tok);
    }
    if (!sawOp) return nameMatchesQuery(name, rest);
    return (
      ands.every((x) => nameMatchesQuery(name, x)) &&
      (!ors.length || ors.some((x) => nameMatchesQuery(name, x))) &&
      nots.every((x) => !nameMatchesQuery(name, x))
    );
  }

  function appendHighlightedText(span, text) {
    const q = (state.filterQuery || "").trim().replace(/^!/, "");
    const plain =
      state.lfHighlight && q && !/[*?]|re:|tag:|color:|size:|date:/.test(q);
    if (!plain) {
      span.textContent = text;
      return;
    }
    const fold = (s) =>
      foldForFilter(state.searchMatchCase ? s : s.toLowerCase());
    const hay = fold(text);
    const needle = fold(q);
    const idx = needle ? hay.indexOf(needle) : -1;
    if (idx < 0) {
      span.textContent = text;
      return;
    }
    span.appendChild(document.createTextNode(text.slice(0, idx)));
    const mark = document.createElement("mark");
    mark.className = "filter-match";
    mark.textContent = text.slice(idx, idx + needle.length);
    span.appendChild(mark);
    span.appendChild(document.createTextNode(text.slice(idx + needle.length)));
  }

  const recentMovedMap = new Map();
  function markRecentlyMoved(sources, destDir) {
    if (!Array.isArray(sources) || !destDir) return;
    const base = String(destDir).replace(/[\\/]+$/, "");
    const now = Date.now();
    for (const src of sources) {
      const name = baseName(src);
      if (!name) continue;
      const dst = (base + "\\" + name).toLowerCase();
      recentMovedMap.delete(dst);
      recentMovedMap.set(dst, now);
    }
    while (recentMovedMap.size > 2000) {
      const oldest = recentMovedMap.keys().next().value;
      if (oldest === undefined) break;
      recentMovedMap.delete(oldest);
    }
  }

  const CLIENT_SORT_FIELDS = new Set(["label", "tags", "created", "fullpath", "attributes", "recent"]);
  const BACKEND_SORT_FIELDS = new Set(["name", "size", "modified", "extension"]);

  function clientSortKey(entry, field) {
    switch (field) {
      case "created":
        return entry.createdMs || 0;
      case "recent":
        return recentMovedMap.get(entry.path.toLowerCase()) || entry.modifiedMs || 0;
      case "fullpath":
        return entry.path.toLowerCase();
      case "attributes":
        return entry.attributes || "";
      case "tags":
        return (entry.tags || []).join(",").toLowerCase();
      case "label": {
        const order = LABEL_COLORS.map((c) => c[0]);
        const i = order.indexOf(entry.color || "");
        return i < 0 ? 99 : i;
      }
      default:
        return entry.name.toLowerCase();
    }
  }

  function getFilteredEntries(paneName) {
    const entries = getFilteredEntriesRaw(paneName);
    const field = state.sortField;
    if (!CLIENT_SORT_FIELDS.has(field)) return entries;
    const dir = state.sortOrder === "desc" ? -1 : 1;
    const sorted = [...entries].sort((a, b) => {
      const ka = clientSortKey(a, field);
      const kb = clientSortKey(b, field);
      const cmp =
        typeof ka === "number" && typeof kb === "number"
          ? ka - kb
          : String(ka).localeCompare(String(kb));
      return cmp * dir;
    });
    if (state.foldersFirst) {
      return [
        ...sorted.filter((e) => e.isDir),
        ...sorted.filter((e) => !e.isDir),
      ];
    }
    return sorted;
  }

  function getFilteredEntriesRaw(paneName) {
    const pane = state.panes[paneName];
    if (pane.archive) {
      const query = state.filterQuery.trim().toLowerCase();
      const list = pane.archiveEntries || [];
      return query ? list.filter((entry) => entry.name.toLowerCase().includes(query)) : list;
    }
    const q = state.filterQuery.trim();
    if (state.contentSearch && q && pane.contentEntries) return pane.contentEntries;
    const duplicatesMode = pane.duplicatesMode && pane.searchEntries;
    const paperMode = !duplicatesMode && pane.paperMode && pane.paperEntries;
    const searching =
      !duplicatesMode && !paperMode && ((state.searchMode && q) || pane.findMode) && pane.searchEntries;
    const { tokens, rest: rawRest } = parseMetaFilter(q);
    filterMetaBudget = 250;
    // A leading `!` inverts the text match: `!*.tmp` hides temp files.
    const exclude = rawRest.trim().startsWith("!");
    const rest = exclude ? rawRest.trim().slice(1).trim() : rawRest;
    let entries = duplicatesMode
      ? pane.searchEntries
      : paperMode
        ? pane.paperEntries
        : searching
          ? pane.searchEntries
          : state.branchView && pane.branchEntries
            ? pane.branchEntries
            : pane.entries;
    if (
      state.syncPanes &&
      state.syncDiff &&
      !searching &&
      !duplicatesMode &&
      !paperMode &&
      !(state.branchView && pane.branchEntries) &&
      !(state.contentSearch && pane.contentEntries)
    ) {
      entries = entries.filter((e) => state.syncDiff[paneName].has(e.path));
    }
    if (tokens.length) entries = entries.filter((e) => tokens.every((t) => entryMatchesMeta(e, t)));
    if (!rest) return entries;
    if (searching) {
      // The backend already matched the text query; only inversion is left.
      return exclude ? entries.filter((e) => !nameMatchesQuery(e.name, rest)) : entries;
    }
    const matched = entries.filter((e) => smartBooleanMatch(e.name, rest));
    const matchedPaths = new Set(matched.map((e) => e.path));
    if (!exclude) {
      if (
        (state.branchView && state.branchFoldersPassFilters) ||
        state.vfFilesOnly
      )
        return entries.filter((e) => e.isDir || matchedPaths.has(e.path));
      return matched;
    }
    return entries.filter((e) => !matchedPaths.has(e.path));
  }

  async function runBranchView() {
    if (!state.branchView) return;
    for (const paneName of ["left", "right"]) {
      if (paneName === "right" && !state.splitView) continue;
      const pane = state.panes[paneName];
      const tab = activeTab(paneName);
      if (!tab) continue;
      const token = ++pane.branchToken;
      try {
        const res = await invoke("search_files", {
          root: tab.path,
          pattern: "",
          maxResults: 5000,
          maxDepth: 128,
          followLinks: state.findFollowJunctions === true,
          showHidden: state.showHidden,
        });
        if (pane.branchToken !== token) continue;
        const root = tab.path.replace(/[\/]+$/, "").toLowerCase();
        let branchList = (res.entries || []).map((entry) => {
          const full = entry.path.toLowerCase();
          const relative = full.startsWith(root)
            ? entry.path.slice(root.length).replace(/^[\\/]+/, "")
            : entry.path;
          return {
            ...entry,
            name:
              state.findShowRelativePath === false
                ? entry.name
                : relative || entry.name,
          };
        });
        if (state.branchDefaultType === "files")
          branchList = branchList.filter((e) => !e.isDir);
        else if (state.branchDefaultType === "folders")
          branchList = branchList.filter((e) => e.isDir);
        if (state.branchTreeSortDefault || state.branchMultiTop)
          branchList.sort((a, b) => a.path.localeCompare(b.path));
        if (state.branchMultiTop) {
          const depthOf = (p) =>
            p.slice(root.length).split(/[\/]/).filter(Boolean).length;
          branchList.sort(
            (a, b) =>
              (depthOf(a.path) === 1 ? 0 : 1) - (depthOf(b.path) === 1 ? 0 : 1) ||
              a.path.localeCompare(b.path)
          );
        }
        pane.branchEntries = branchList;
      } catch (_) {
        if (pane.branchToken !== token) continue;
        pane.branchEntries = [];
      }
      renderPane(paneName);
    }
    updateStatusBar();
  }

  function setBranchView(on) {
    const curPath = activeTab(state.activePane)?.path || "";
    if (
      on &&
      state.branchView &&
      state.branchToggleSameQuery &&
      state._branchPath === curPath
    )
      on = false;
    state.branchView = !!on;
    if (on) state._branchPath = curPath;
    $("btn-branch-view").classList.toggle("active", state.branchView);
    scheduleSaveSession();
    if (state.branchView) {
      runBranchView();
    } else {
      for (const paneName of ["left", "right"]) {
        state.panes[paneName].branchEntries = null;
        state.panes[paneName].branchToken++;
        renderPane(paneName);
      }
      updateStatusBar();
    }
  }

  let searchTimer = null;
  const searchResultCache = new Map();
  let contentSearchTimer = null;

  function parseExtensionList(text) {
    return String(text || "")
      .split(/[,;\s]+/)
      .map((token) => token.trim().replace(/^\./, "").toLowerCase())
      .filter(Boolean);
  }

  // ---------------------------------------------------------------- Pane sync
  function computeSyncDiff() {
    const left = state.panes.left.entries || [];
    const right = state.panes.right.entries || [];
    const syncKey = (e) =>
      state.dpSyncRelative === false
        ? e.path.toLowerCase()
        : e.name.toLowerCase();
    const rightMap = new Map(right.map((e) => [syncKey(e), e]));
    const leftMap = new Map(left.map((e) => [syncKey(e), e]));
    const leftSet = new Set();
    const rightSet = new Set();
    const kind = new Map();
    let onlyLeft = 0;
    let onlyRight = 0;
    let changed = 0;
    let same = 0;

    for (const [key, l] of leftMap) {
      const r = rightMap.get(key);
      if (!r) {
        leftSet.add(l.path);
        kind.set(l.path, "only-left");
        onlyLeft++;
        continue;
      }
      const differs = l.isDir !== r.isDir || (!l.isDir && l.size !== r.size);
      if (differs) {
        leftSet.add(l.path);
        rightSet.add(r.path);
        kind.set(l.path, "changed");
        kind.set(r.path, "changed");
        changed++;
      } else {
        same++;
      }
    }
    for (const [key, r] of rightMap) {
      if (!leftMap.has(key)) {
        rightSet.add(r.path);
        kind.set(r.path, "only-right");
        onlyRight++;
      }
    }
    state.syncDiff = { left: leftSet, right: rightSet, kind, onlyLeft, onlyRight, changed, same };
    updateSyncStatus();
  }

  // Hashes same-size files in both panes and marks pairs with different
  // contents as changed (the size-based diff cannot see those).
  async function comparePanesByContent() {
    if (!state.splitView) {
      toast("Для сравнения нужны две панели", "error");
      return;
    }
    if (!state.syncPanes) setSyncPanes(true);
    else computeSyncDiff();
    const diff = state.syncDiff;
    const left = state.panes.left.entries || [];
    const right = state.panes.right.entries || [];
    const syncKey2 = (e) =>
      state.dpSyncRelative === false
        ? e.path.toLowerCase()
        : e.name.toLowerCase();
    const rightMap = new Map(right.map((e) => [syncKey2(e), e]));
    const pairs = [];
    for (const l of left) {
      const r = rightMap.get(syncKey2(l));
      if (r && !l.isDir && !r.isDir && l.size === r.size) pairs.push([l, r]);
    }
    if (!pairs.length) {
      toast("Нет файлов одинакового размера для сравнения", "", 1600);
      return;
    }
    const capped = pairs.slice(0, 500);
    try {
      const [leftRes, rightRes] = await Promise.all([
        invoke("file_hash", { paths: capped.map(([l]) => l.path), algo: "sha256" }),
        invoke("file_hash", { paths: capped.map(([, r]) => r.path), algo: "sha256" }),
      ]);
      const toMap = (res) =>
        new Map((res.results || []).filter((r) => r.hash).map((r) => [r.path, r.hash]));
      const leftHashes = toMap(leftRes);
      const rightHashes = toMap(rightRes);
      // Sync may have been toggled off (or panes navigated) during the
      // hash await: bail out instead of dereferencing a null diff.
      if (!diff || state.syncDiff !== diff) return;
      let different = 0;
      for (const [l, r] of capped) {
        const lh = leftHashes.get(l.path);
        const rh = rightHashes.get(r.path);
        if (!lh || !rh || lh === rh) continue;
        diff.left.add(l.path);
        diff.right.add(r.path);
        diff.kind.set(l.path, "changed");
        diff.kind.set(r.path, "changed");
        different++;
      }
      diff.changed += different;
      updateSyncStatus();
      renderPane("left");
      renderPane("right");
      toast(
        different
          ? `По содержимому отличаются: ${different} пар(ы)`
          : "Файлы одинакового размера совпадают по содержимому",
        "ok",
        2000
      );
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function updateSyncStatus() {
    const el = $("status-sync");
    if (!el) return;
    if (!state.syncPanes || !state.syncDiff) {
      el.textContent = "";
      return;
    }
    const d = state.syncDiff;
    el.textContent = `Синхр: слева ${d.onlyLeft} • справа ${d.onlyRight} • отличий ${d.changed}`;
  }

  function syncKindFor(path) {
    if (!state.syncPanes || !state.syncDiff) return null;
    return state.syncDiff.kind.get(path) || null;
  }

  // Copies the differing items of one pane into the other (XYplorer-style
  // folder sync). Same-name files are confirmed before being replaced.
  async function reconcilePanes(direction) {
    if (!state.splitView) {
      toast("Для синхронизации нужны две панели", "error");
      return;
    }
    computeSyncDiff();
    const diff = state.syncDiff;
    if (!diff) return;
    const from = direction === "left-to-right" ? "left" : "right";
    const to = from === "left" ? "right" : "left";
    const sources = [...diff[from]];
    const dest = activeTab(to)?.path;
    if (!sources.length) {
      toast("Различий нет", "ok", 1200);
      return;
    }
    if (!dest) return;
    const changedCount = sources.filter((p) => diff.kind.get(p) === "changed").length;
    if (changedCount) {
      const ok = await modalConfirm(
        "Синхронизация панелей",
        `${changedCount} существующих элемент(ов) с тем же именем будут заменены. Продолжить?`
      );
      if (!ok) return;
    }
    await transferWithConflicts("copy", sources, dest, "replace");
    toast(
      `Синхронизация: ${sources.length} элем. ${from === "left" ? "слева → справа" : "справа → слева"}`,
      "ok",
      1800
    );
    refreshBothPanes(true);
  }

  let syncTimer = null;
  function scheduleSyncRecompute() {
    if (!state.syncPanes) return;
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncTimer = null;
      if (!state.syncPanes) return;
      computeSyncDiff();
      renderPane("left");
      if (state.splitView) renderPane("right");
    }, 80);
  }

  function setSyncPanes(on) {
    state.syncPanes = !!on;
    $("btn-sync-panes").classList.toggle("active", state.syncPanes);
    if (state.syncPanes) {
      if (!state.splitView) setSplitView(true);
      computeSyncDiff();
    } else {
      state.syncDiff = null;
    }
    renderPane("left");
    if (state.splitView) renderPane("right");
    updateSyncStatus();
    scheduleSaveSession();
  }

  function scheduleContentSearch() {
    if (contentSearchTimer) clearTimeout(contentSearchTimer);
    contentSearchTimer = setTimeout(runContentSearch, 300);
  }

  async function runContentSearch() {
    contentSearchTimer = null;
    const query = state.filterQuery.trim();
    if (!state.contentSearch || !query) return;
    const jobs = [];
    for (const paneName of [state.activePane]) {
      const pane = state.panes[paneName];
      const tab = activeTab(paneName);
      if (!tab) continue;
      const token = ++pane.contentToken;
      jobs.push(
        invoke("search_contents", {
          root: tab.path,
          pattern: query,
          extensions: parseExtensionList(state.contentSearchExtensions),
          maxResults: 300,
          maxDurationMs: 4000,
          showHidden: state.showHidden,
        })
          .then((res) => {
            if (pane.contentToken !== token) return;
            pane.contentEntries = (res.matches || []).map((m) => ({
              name: `${m.name}:${m.line}  ${m.preview}`,
              path: m.path,
              isDir: false,
              isHidden: false,
              size: m.size,
              modifiedMs: m.modifiedMs,
              extension: m.extension,
            }));
            renderPane(paneName);
            updateStatusBar();
          })
          .catch((err) => {
            if (pane.contentToken !== token) return;
            pane.contentEntries = [];
            renderPane(paneName);
            toast("Поиск по содержимому: " + err.message, "error");
          })
      );
    }
    await Promise.allSettled(jobs);
  }

  function scheduleSearch() {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 250);
  }

  function rememberFilterQuery(query) {
    const q = String(query || "").trim();
    if (!q) return;
    state.filterHistory = [q, ...state.filterHistory.filter((x) => x !== q)].slice(0, 20);
    scheduleSaveSession();
  }

  function showFilterHistory(anchor) {
    const items = [];
    for (const tpl of state.searchTemplates) {
      items.push({
        label: `★ ${tpl.name}  (${tpl.query})`,
        action: () => {
          if (state.vfToggleSameFilter && elFilter.value === tpl.query) {
            elFilter.value = "";
            elFilter.dispatchEvent(new Event("input"));
            elFilter.focus();
            return;
          }
          elFilter.value = tpl.query;
          elFilter.dispatchEvent(new Event("input"));
          elFilter.focus();
        },
      });
    }
    if (state.searchTemplates.length) items.push({ sep: true });
    for (const query of state.filterHistory) {
      items.push({
        label: query,
        action: () => {
          if (state.vfToggleSameFilter && elFilter.value === query) {
            elFilter.value = "";
            elFilter.dispatchEvent(new Event("input"));
            elFilter.focus();
            return;
          }
          elFilter.value = query;
          elFilter.dispatchEvent(new Event("input"));
          elFilter.focus();
        },
      });
    }
    if (!state.filterHistory.length && !state.searchTemplates.length) {
      items.push({ label: "История фильтра пуста", disabled: true });
    }
    items.push(
      { sep: true },
      { label: "Сохранить текущий фильтр как шаблон...", action: saveFilterTemplate },
      {
        label: "Удалить все шаблоны",
        disabled: !state.searchTemplates.length,
        action: () => {
          state.searchTemplates = [];
          scheduleSaveSession();
        },
      },
      {
        label: "Очистить историю",
        disabled: !state.filterHistory.length,
        action: () => {
          state.filterHistory = [];
          scheduleSaveSession();
        },
      }
    );
    const rect = anchor.getBoundingClientRect();
    renderContextMenu(items, rect.left, rect.bottom);
  }

  async function saveFilterTemplate() {
    const query = elFilter.value.trim();
    if (!query) {
      toast("Сначала введите фильтр", "error");
      return;
    }
    const name = await modalPrompt("Имя шаблона поиска", query);
    if (!name) return;
    state.searchTemplates = state.searchTemplates.filter((t) => t.name !== name);
    state.searchTemplates.push({
      id: "st_" + Date.now().toString(36),
      name,
      query,
    });
    scheduleSaveSession();
    toast("Шаблон сохранён", "ok", 1200);
  }

  function ensureSearchResultsTab(paneName) {
    const pane = state.panes[paneName];
    const cur = activeTab(paneName);
    if (!cur) return;
    let rt = pane.tabs.find((t) => t._searchResults);
    if (!rt) {
      rt = makeTab(cur.path);
      rt.pinned = true;
      rt._searchResults = true;
      rt.title = "Результаты поиска";
      pane.tabs.push(rt);
    } else if (rt.path !== cur.path) {
      rt.path = cur.path;
      rt.history = [cur.path];
      rt.histIndex = 0;
    }
    if (pane.activeTabId !== rt.id) pane.activeTabId = rt.id;
    renderTabs(paneName);
  }

  async function runSearch() {
    searchTimer = null;
    const query = state.filterQuery.trim();
    if (!state.searchMode || !query) return;
    const { tokens, rest } = parseMetaFilter(query);
    const bounds = metaTokensToSearchBounds(tokens);
    // With `!` the backend must return everything so the UI can subtract the
    // matches; otherwise it receives the text pattern itself.
    const exclude = rest.trim().startsWith("!");
    const pattern = exclude ? "" : rest.trim();
    const jobs = [];
    if (state.findShowResultsIn === "locked-tab") {
      for (const paneName of ["left", "right"]) {
        if (paneName === "right" && !state.splitView) continue;
        ensureSearchResultsTab(paneName);
      }
    }
    for (const paneName of ["left", "right"]) {
      if (paneName === "right" && !state.splitView) continue;
      const pane = state.panes[paneName];
      const tab = activeTab(paneName);
      if (!tab) continue;
      const token = ++pane.searchToken;
      if (state.findSyncTree) ensureTreeBranch(tab.path);
      const applySearchEntries = (entries) => {
        if (pane.searchToken !== token) return;
        const sorted = [...entries].sort(
          (a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name)
        );
        pane.searchEntries = sorted;
        pane.findMode = false;
        renderPane(paneName);
        updateStatusBar();
      };
      const cacheKey = JSON.stringify([
        tab.path,
        pattern,
        state.showHidden,
        state.searchMatchCase,
        bounds,
        state.findFollowJunctions === true,
      ]);
      if (state.findCacheResults && searchResultCache.has(cacheKey)) {
        const hit = searchResultCache.get(cacheKey);
        jobs.push(Promise.resolve().then(() => applySearchEntries(hit)));
        continue;
      }
      jobs.push(
        invoke("search_files", {
          root: tab.path,
          pattern,
          maxResults: 2000,
          showHidden: state.showHidden,
          matchCase: state.searchMatchCase,
          followLinks: state.findFollowJunctions === true,
          ...bounds,
        })
          .then((res) => {
            if (pane.searchToken !== token) return;
            const entries = res.entries || [];
            if (state.findCacheResults) {
              searchResultCache.set(cacheKey, entries);
              const cap = Number(state.findCacheMax) || 0;
              if (cap > 0)
                while (searchResultCache.size > cap)
                  searchResultCache.delete(searchResultCache.keys().next().value);
            }
            applySearchEntries(entries);
          })
          .catch((err) => {
            if (pane.searchToken !== token) return;
            pane.searchEntries = [];
            renderPane(paneName);
            toast("Поиск: " + err.message, "error");
          })
      );
    }
    await Promise.allSettled(jobs);
  }

  function csvEscape(value) {
    const text = String(value ?? "");
    // Formula/DDE injection guard: a cell starting with =, +, -, @, tab
    // or CR can execute as a formula when opened in a spreadsheet.
    const first = text.trimStart()[0];
    const guarded =
      first === "=" || first === "+" || first === "-" || first === "@" || text[0] === "\t" || text[0] === "\r"
        ? "'" + text
        : text;
    return /[",\n\r]/.test(guarded) ? '"' + guarded.replace(/"/g, '""') + '"' : guarded;
  }

  async function exportListingCsv() {
    const tab = activeTab();
    if (!tab) return;
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const name = await modalPrompt("Имя файла отчёта", `listing-${stamp}.csv`);
    if (!name) return;
    const entries = getFilteredEntries(state.activePane);
    const lines = [["name", "path", "size", "modified", "extension", "attributes"].join(",")];
    for (const entry of entries) {
      lines.push(
        [
          entry.name,
          entry.path,
          entry.isDir ? "" : entry.size,
          entry.modifiedMs ? new Date(entry.modifiedMs).toISOString() : "",
          entry.extension || "",
          entry.attributes || "",
        ]
          .map(csvEscape)
          .join(",")
      );
    }
    try {
      await invoke("save_backup", {
        path: joinPath(tab.path, name),
        data: lines.join("\r\n"),
      });
      toast(`Отчёт сохранён: ${name} (${entries.length})`, "ok", 1800);
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function findDuplicates(paneName) {
    const tab = activeTab(paneName);
    if (!tab) return;
    const pane = state.panes[paneName];
    const token = ++pane.searchToken;
    const { tokens, rest } = parseMetaFilter(state.filterQuery.trim());
    const bounds = metaTokensToSearchBounds(tokens);
    const exclude = rest.trim().startsWith("!");
    const pattern = exclude ? "" : rest.trim();
    try {
      const res = await invoke("find_duplicates", {
        root: tab.path,
        pattern,
        showHidden: state.showHidden,
        matchCase: state.searchMatchCase,
        maxGroups: 200,
        ...bounds,
      });
      if (pane.searchToken !== token) return;
      const flat = [];
      for (const group of res.groups || []) {
        for (const file of group.files) flat.push(file);
      }
      pane.duplicatesMode = true;
      pane.searchEntries = flat;
      setActivePane(paneName);
      $(`view-${paneName}`).scrollTop = 0;
      renderPane(paneName);
      updateStatusBar();
      toast(
        flat.length
          ? `Дубликаты: ${res.groupCount} групп(ы), ${res.fileCount} файл(ов)`
          : "Дубликаты не найдены",
        "ok",
        2500
      );
    } catch (err) {
      if (pane.searchToken !== token) return;
      toast("Дубликаты: " + err.message, "error");
    }
  }

  function exitDuplicatesMode() {
    for (const p of ["left", "right"]) {
      const pane = state.panes[p];
      if (!pane.duplicatesMode && !pane.paperMode) continue;
      pane.duplicatesMode = false;
      pane.searchEntries = null;
      pane.searchToken++;
      pane.paperMode = null;
      pane.paperEntries = null;
      pane.paperToken++;
      renderPane(p);
    }
  }

  // ---------------------------------------------------------------- Paper folders
  function newPaperId() {
    return "paper_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  async function openPaperFolder(paperId) {
    const folder = state.paperFolders.find((f) => f.id === paperId);
    if (!folder) return;
    const paneName = state.activePane;
    const pane = state.panes[paneName];
    const token = ++pane.paperToken;
    try {
      const res = await invoke("entries_for_paths", { paths: folder.paths });
      if (pane.paperToken !== token) return;
      pane.duplicatesMode = false;
      pane.searchEntries = null;
      pane.paperMode = { id: folder.id, name: folder.name };
      pane.paperEntries = res.entries || [];
      setActivePane(paneName);
      renderTree();
      $(`view-${paneName}`).scrollTop = 0;
      renderPane(paneName);
      updateStatusBar();
    } catch (err) {
      toast("Бумажная папка: " + err.message, "error");
    }
  }

  async function createPaperFolderFromSelection() {
    const entries = actionEntries();
    if (!entries.length) {
      toast("Выделите элементы для коллекции", "error");
      return;
    }
    const name = await modalPrompt("Имя бумажной папки", "Коллекция");
    if (name === null || !name) return;
    const folder = { id: newPaperId(), name, paths: entries.map((e) => e.path) };
    state.paperFolders.push(folder);
    renderTree();
    scheduleSaveSession();
    toast(`Бумажная папка «${folder.name}»: ${folder.paths.length}`, "ok", 1500);
  }

  async function renamePaperFolder(paperId) {
    const folder = state.paperFolders.find((f) => f.id === paperId);
    if (!folder) return;
    const name = await modalPrompt("Новое имя", folder.name);
    if (name === null || !name) return;
    folder.name = name;
    for (const p of ["left", "right"]) {
      const mode = state.panes[p].paperMode;
      if (mode && mode.id === paperId) {
        mode.name = folder.name;
        renderPane(p);
      }
    }
    renderTree();
    scheduleSaveSession();
  }

  function removePaperFolder(paperId) {
    state.paperFolders = state.paperFolders.filter((f) => f.id !== paperId);
    for (const p of ["left", "right"]) {
      const pane = state.panes[p];
      if (pane.paperMode && pane.paperMode.id === paperId) {
        pane.paperMode = null;
        pane.paperEntries = null;
        pane.paperToken++;
        renderPane(p);
      }
    }
    renderTree();
    scheduleSaveSession();
  }

  function addPathsToPaperFolder(paperId, paths) {
    const folder = state.paperFolders.find((f) => f.id === paperId);
    if (!folder) return;
    for (const path of paths) {
      if (path && !folder.paths.includes(path)) folder.paths.push(path);
    }
    scheduleSaveSession();
    const pane = state.panes[state.activePane];
    if (pane.paperMode?.id === paperId) openPaperFolder(paperId);
    toast(`В «${folder.name}»: ${folder.paths.length}`, "ok", 1200);
  }

  function currentPx() {
    return clamp(Number(elZoomSlider.value) || 185, 96, 320);
  }

  function getValidThumb(entry) {
    if (state.viewMode === "thumbs" && state.thShowInTiles === false) return null;
    const t = state.thumbByPath.get(entry.path);
    if (!t) return null;
    if (t.mtimeMs !== entry.modifiedMs || t.size !== entry.size || t.px !== currentPx()) return null;
    return t.url;
  }

  const THUMB_RAW_EXTS = new Set([
    "cr2", "crw", "nef", "arw", "dng", "orf", "rw2", "pef", "sr2", "mrw", "x3f", "raf", "iiq",
    "3fr", "fff", "erf", "kdc", "dcs", "mef", "mos", "nrw",
  ]);
  const THUMB_VIDEO_EXTS = new Set(["mp4", "mkv", "avi", "mov", "webm", "wmv", "m4v", "ts", "mpg", "mpeg"]);
  const THUMB_AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "flac", "m4a", "aac"]);
  const THUMB_DOC_EXTS = new Set(["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt"]);

  function enqueueThumb(entry, paneName) {
    if (entry.archive) return;
    if (entry.isDir && state.thShowFolder !== true) return;
    if (state.thCacheOnDisk === false) return;
    if (state.thCachedOnly && !entry.isDir && !getValidThumb(entry)) return;
    if (paneName) {
      const pane = state.panes[paneName];
      if (pane.findMode && state.thIncludeSearchResults !== true) return;
    }
    const extLower = (entry.extension || "").toLowerCase();
    if (THUMB_RAW_EXTS.has(extLower) && state.thShowRaw === false) return;
    if (
      !entry.isDir &&
      state.thShowNonImages === false &&
      (THUMB_VIDEO_EXTS.has(extLower) ||
        THUMB_AUDIO_EXTS.has(extLower) ||
        THUMB_DOC_EXTS.has(extLower))
    )
      return;
    if (entry.path.startsWith("\\\\")) {
      if (state.thIncludeRemovable === false) return;
    } else if (/^[a-zA-Z]:/.test(entry.path) && state.thIncludeLocal === false) {
      return;
    }
    if (
      state.genericIconsFast &&
      (!state.genericIconsOnlyNetwork || entry.path.startsWith("\\"))
    )
      return;
    const px = currentPx();
    if (getValidThumb(entry)) return;
    const key = `${entry.path}|${entry.modifiedMs}|${entry.size}|${px}`;
    if (state.thumbRequested.has(key) || state.thumbFailed.has(key)) return;
    state.thumbRequested.add(key);
    if (state.thumbRequested.size > 20000) state.thumbRequested.clear();
    if (state.thumbFailed.size > 20000) state.thumbFailed.clear();
    state.thumbQueue.set(key, {
      path: entry.path,
      extension: entry.extension,
      mtimeMs: entry.modifiedMs,
      size: entry.size,
    });
    if (!state.thumbFlushTimer) {
      state.thumbFlushTimer = setTimeout(flushThumbQueue, 40);
    }
  }

  function flushThumbQueue() {
    state.thumbFlushTimer = null;
    if (state.thumbQueue.size === 0) return;
    const items = Array.from(state.thumbQueue.values());
    state.thumbQueue.clear();
    const fresh = state.thumbFresh;
    state.thumbFresh = false;
    invoke("request_thumbs", {
      items,
      px: currentPx(),
      freshEpoch: fresh,
      quality: state.thQuality || "highspeed",
    })
      .then((r) => {
        if (fresh && r && r.epoch) {
          state.currentEpoch = Math.max(state.currentEpoch, r.epoch);
        }
      })
      .catch(() => {});
  }

  onEvent("thumb-ready", (ev) => {
    if (ev.epoch < state.currentEpoch) return;
    const failKey = `${ev.filePath}|${ev.mtimeMs}|${ev.size}|${ev.px}`;
    if (!ev.thumbUrl) {
      state.thumbFailed.add(failKey);
      if (ev.done < ev.total) elStatusThumbs.textContent = `creating thumb ${ev.done}/${ev.total}`;
      else elStatusThumbs.textContent = "";
      return;
    }
    if (state.thumbByPath.size > 50000) state.thumbByPath.clear();
    state.thumbByPath.set(ev.filePath, {
      url: ev.thumbUrl,
      mtimeMs: ev.mtimeMs,
      size: ev.size,
      px: ev.px,
    });

    // Patch visible cards without re-rendering the whole pane.
    for (const paneName of ["left", "right"]) {
      const vc = state.panes[paneName].vc;
      if (!vc) continue;
      if (vc.mode === "thumbs") {
        for (const card of vc.win.querySelectorAll(".thumb-card")) {
          const idx = Number(card.dataset.index);
          const entry = vc.items[idx];
          if (!entry || entry.path !== ev.filePath) continue;
          const box = card.querySelector(".thumb-box");
          if (box && !box.querySelector("img")) {
            box.innerHTML = "";
            const img = document.createElement("img");
            img.src = ev.thumbUrl;
            img.decoding = "async";
            box.appendChild(img);
          }
        }
      } else {
        for (const iconEl of vc.win.querySelectorAll(".entry-icon[data-icon-path]")) {
          if (iconEl.dataset.iconPath !== ev.filePath) continue;
          iconEl.innerHTML = "";
          const img = document.createElement("img");
          img.src = ev.thumbUrl;
          img.alt = "";
          iconEl.appendChild(img);
        }
      }
    }

    if (ev.done < ev.total) elStatusThumbs.textContent = `creating thumb ${ev.done}/${ev.total}`;
    else elStatusThumbs.textContent = "";
  });

  // ---------------------------------------------------------------- Hover box
  let hoverBoxTimer = null;
  let hoverBoxToken = 0;
  let hoverBoxPath = null;

  function hideHoverBox() {
    if (hoverBoxTimer) {
      clearTimeout(hoverBoxTimer);
      hoverBoxTimer = null;
    }
    hoverBoxToken++;
    hoverBoxPath = null;
    const box = $("hover-box");
    box.classList.add("hidden");
    box.innerHTML = "";
  }

  function scheduleHoverBox(entry, x, y) {
    return;
    if (!entry || entry.isDir || entry.archive) return;
    if (hoverBoxPath === entry.path && (hoverBoxTimer || !$("hover-box").classList.contains("hidden"))) {
      return;
    }
    hideHoverBox();
    hoverBoxPath = entry.path;
    const token = ++hoverBoxToken;
    hoverBoxTimer = setTimeout(async () => {
      hoverBoxTimer = null;
      if (token !== hoverBoxToken) return;
      const box = $("hover-box");
      const ext = (entry.extension || "").toLowerCase();
      let html = "";
      if (["png", "jpg", "jpeg", "jfif", "webp", "gif", "bmp", "svg", "ico"].includes(ext)) {
        const thumb = getValidThumb(entry);
        if (thumb) html = `<img src="${escapeHtml(thumb)}" alt="">`;
      }
      if (!html) {
        try {
          const data = await invoke("inspect_file", { path: entry.path });
          if (token !== hoverBoxToken) return;
          if (data.kind === "image") html = `<img src="${escapeHtml(data.url)}" alt="">`;
          else if (data.kind === "text") {
            html = `<pre>${escapeHtml(data.content.slice(0, 400))}</pre>`;
          } else if (data.kind === "hex") {
            html = `<pre>${escapeHtml(data.content.slice(0, 300))}</pre>`;
          }
        } catch (_) {}
      }
      if (!html) {
        html =
          `<div class="hover-info">${escapeHtml(entry.name)}<br>` +
          `${formatBytes(entry.size)}${entry.modifiedMs ? " • " + formatDate(entry.modifiedMs) : ""}</div>`;
      }
      box.innerHTML = html;
      box.classList.remove("hidden");
      const rect = box.getBoundingClientRect();
      box.style.left = Math.max(4, Math.min(x + 16, window.innerWidth - rect.width - 8)) + "px";
      box.style.top = Math.max(4, Math.min(y + 16, window.innerHeight - rect.height - 8)) + "px";
    }, 550);
  }

  function renderMarkdown(text) {
    const escaped = escapeHtml(String(text || ""));
    const lines = escaped.split(/\r?\n/);
    const html = [];
    let inCode = false;
    let code = [];
    let listType = null;
    const closeList = () => {
      if (listType) {
        html.push(`</${listType}>`);
        listType = null;
      }
    };
    const inline = (s) => {
      // Extract code spans first so emphasis/link transforms never
      // reformat (or linkify) their contents.
      const codeSpans = [];
      let out = s.replace(/`([^`]+)`/g, (whole, code) => {
        codeSpans.push(code);
        return "\u0000" + (codeSpans.length - 1) + "\u0000";
      });
      const urlAllowed = (url) =>
        !/^(javascript|data|vbscript):/i.test(url) &&
        (/^(https?:|mailto:|\/|\.\/|\.\.\/|#)/i.test(url) ||
          /^[\w.\-]+(?:\/[\w.\-]*)+$/.test(url) ||
          /^[\w\-]+\.[\w]+$/.test(url));
      out = out
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\*([^*]+)\*/g, "<em>$1</em>")
        .replace(/!\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, (whole, alt, url) =>
          urlAllowed(url) ? `<img src="${url}" alt="${alt}">` : alt
        )
        .replace(/\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, (whole, label, url) =>
          urlAllowed(url)
            ? `<a href="${url}" target="_blank" rel="noopener">${label}</a>`
            : label
        );
      return out.replace(/\u0000(\d+)\u0000/g, (whole, i) => `<code>${codeSpans[Number(i)]}</code>`);
    };
    for (const line of lines) {
      const fence = line.match(/^```([-\w+#.]*)\s*$/);
      if (fence) {
        if (inCode) {
          html.push(`<pre><code>${code.join("\n")}</code></pre>`);
          code = [];
          inCode = false;
        } else {
          closeList();
          inCode = true;
        }
        continue;
      }
      if (inCode) {
        code.push(line);
        continue;
      }
      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        closeList();
        const level = heading[1].length;
        html.push(`<h${level}>${inline(heading[2])}</h${level}>`);
        continue;
      }
      if (line.trim() && /^[\s\-*_]+$/.test(line) && /[-*_].*[-*_]/.test(line.trim())) {
        closeList();
        html.push("<hr>");
        continue;
      }
      const ul = line.match(/^\s*[-*+]\s+(.*)$/);
      if (ul) {
        if (listType !== "ul") {
          closeList();
          html.push("<ul>");
          listType = "ul";
        }
        html.push(`<li>${inline(ul[1])}</li>`);
        continue;
      }
      const ol = line.match(/^\s*\d+\.\s+(.*)$/);
      if (ol) {
        if (listType !== "ol") {
          closeList();
          html.push("<ol>");
          listType = "ol";
        }
        html.push(`<li>${inline(ol[1])}</li>`);
        continue;
      }
      if (/^\s*&gt;\s?/.test(line)) {
        closeList();
        html.push(`<blockquote>${inline(line.replace(/^\s*&gt;\s?/, ""))}</blockquote>`);
        continue;
      }
      if (!line.trim()) {
        closeList();
        continue;
      }
      closeList();
      html.push(`<p>${inline(line)}</p>`);
    }
    if (inCode) html.push(`<pre><code>${code.join("\n")}</code></pre>`);
    closeList();
    return html.join("\n");
  }

  function markdownDocument(htmlContent) {
    return `<!doctype html><html><head><meta charset="utf-8"><style>
      body { font-family: "Segoe UI", sans-serif; font-size: 13px; color: #ddd; background: #1b1b1b; padding: 8px 12px; line-height: 1.5; }
      h1, h2, h3, h4 { color: #fff; margin: 12px 0 6px; }
      code { background: #2a2a2a; padding: 1px 4px; border-radius: 3px; font-family: Consolas, monospace; }
      pre { background: #242424; padding: 8px; border-radius: 4px; overflow: auto; }
      pre code { background: none; padding: 0; }
      a { color: #82aaff; }
      blockquote { border-left: 3px solid #555; margin: 6px 0; padding-left: 10px; color: #aaa; }
      hr { border: none; border-top: 1px solid #444; margin: 10px 0; }
      ul, ol { padding-left: 22px; margin: 6px 0; }
    </style></head><body>${htmlContent}</body></html>`;
  }

  const CODE_KEYWORDS = new Set([
    "fn", "let", "mut", "if", "else", "for", "while", "loop", "return", "match", "struct", "enum",
    "impl", "trait", "pub", "use", "mod", "const", "static", "async", "await", "move", "ref", "self",
    "super", "crate", "where", "function", "var", "new", "this", "class", "extends", "constructor",
    "import", "from", "export", "default", "try", "catch", "finally", "throw", "typeof", "instanceof",
    "yield", "switch", "case", "break", "continue", "def", "elif", "lambda", "pass", "raise", "with",
    "as", "in", "not", "and", "or", "is", "None", "True", "False", "true", "false", "null",
    "undefined", "int", "string", "bool", "void", "double", "float", "char", "long", "interface",
    "type", "package", "private", "protected", "public", "readonly", "override", "namespace",
  ]);

  function codeLanguage(ext) {
    return [
      "rs", "js", "jsx", "ts", "tsx", "py", "json", "toml", "css", "ps1", "bat", "cmd", "xml",
      "yaml", "yml", "c", "h", "cpp", "hpp", "java", "cs", "go", "sh",
    ].includes(ext);
  }

  // Splits code into plain / keyword / string / comment / number segments.
  function tokenizeCode(text, ext) {
    const segments = [];
    const push = (type, value) => {
      if (value) segments.push({ type, value });
    };
    const hashComment = ["py", "ps1", "bat", "cmd", "yaml", "yml", "toml", "sh"].includes(ext);
    const slashComment = [
      "rs", "js", "jsx", "ts", "tsx", "css", "c", "h", "cpp", "hpp", "java", "cs", "go", "json",
    ].includes(ext);
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      const two = text.slice(i, i + 2);
      if (slashComment && two === "//") {
        const end = text.indexOf("\n", i);
        const stop = end === -1 ? text.length : end;
        push("comment", text.slice(i, stop));
        i = stop;
        continue;
      }
      if (two === "/*") {
        const end = text.indexOf("*/", i + 2);
        const stop = end === -1 ? text.length : end + 2;
        push("comment", text.slice(i, stop));
        i = stop;
        continue;
      }
      if (hashComment && ch === "#") {
        const end = text.indexOf("\n", i);
        const stop = end === -1 ? text.length : end;
        push("comment", text.slice(i, stop));
        i = stop;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        let j = i + 1;
        while (j < text.length) {
          if (text[j] === "\\") {
            j += 2;
            continue;
          }
          if (text[j] === ch) {
            j++;
            break;
          }
          if (text[j] === "\n" && ch !== "`") break;
          j++;
        }
        push("string", text.slice(i, j));
        i = j;
        continue;
      }
      if (/[0-9]/.test(ch) && (i === 0 || !/[\w$]/.test(text[i - 1]))) {
        let j = i;
        while (j < text.length && /[\w.]/.test(text[j])) j++;
        push("number", text.slice(i, j));
        i = j;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i;
        while (j < text.length && /[\w$]/.test(text[j])) j++;
        const word = text.slice(i, j);
        push(CODE_KEYWORDS.has(word) ? "keyword" : "plain", word);
        i = j;
        continue;
      }
      push("plain", ch);
      i++;
    }
    return segments;
  }

  function renderHighlightedCode(text, ext) {
    const pre = document.createElement("pre");
    for (const segment of tokenizeCode(text, ext)) {
      if (segment.type === "plain") {
        pre.appendChild(document.createTextNode(segment.value));
      } else {
        const span = document.createElement("span");
        span.className = "tok-" + segment.type;
        span.textContent = segment.value;
        pre.appendChild(span);
      }
    }
    return pre;
  }

  function renderPane(paneName) {
    renderTabs(paneName);
    const tab = activeTab(paneName);
    const pane = state.panes[paneName];
    const archiveLabel = $(`archive-path-${paneName}`);
    const crumbsBox = crumbsEl(paneName);
    if (pane.archive) {
      archiveLabel.textContent = `${pane.archive.zipPath}${pane.archive.innerPath ? "\\" + pane.archive.innerPath.split("/").join("\\") : ""} (архив)`;
      archiveLabel.classList.remove("hidden");
      crumbsBox?.classList.add("hidden");
    } else if (pane.paperMode) {
      archiveLabel.textContent = `[Бумажная папка] ${pane.paperMode.name}`;
      archiveLabel.classList.remove("hidden");
      crumbsBox?.classList.add("hidden");
    } else {
      archiveLabel.classList.add("hidden");
      crumbsBox?.classList.remove("hidden");
      renderBreadcrumbs(tab ? tab.path : "", paneName);
    }

    const view = $(`view-${paneName}`);
    const keepScroll = view.scrollTop;
    const items = getFilteredEntries(paneName);
    if (pane.focusIndex >= items.length) pane.focusIndex = items.length - 1;
    if (pane.anchorIndex >= items.length) pane.anchorIndex = items.length - 1;

    view.innerHTML = "";
    view.classList.toggle("details-mode", state.viewMode === "details");
    if (state.viewMode === "thumbs") buildThumbsView(view, paneName, items);
    else if (state.viewMode === "list") buildListView(view, paneName, items);
    else buildDetailsView(view, paneName, items);

    view.scrollTop = keepScroll;
    renderWindow(paneName, true);
    if (paneName === state.activePane) renderBreadcrumbs(tab ? tab.path : "");
  }

  function buildThumbsView(view, paneName, items) {
    const css = getComputedStyle(document.documentElement);
    const cardMin = parseFloat(css.getPropertyValue("--card-min")) || 185;
    const thumbH = parseFloat(css.getPropertyValue("--thumb-h")) || 133;
    const cardH = parseFloat(css.getPropertyValue("--card-h")) || thumbH + 46;
    const gap = 10;
    const width = Math.max(120, view.clientWidth - 16);
    const cols = Math.max(1, Math.floor((width + gap) / (cardMin + gap)));
    const rowH = cardH + gap;
    const totalRows = Math.ceil(items.length / cols);
    const totalH = Math.max(0, totalRows * rowH - gap);

    const content = document.createElement("div");
    content.className = "v-content";
    content.style.height = totalH + "px";
    const win = document.createElement("div");
    win.className = "thumb-grid v-window";
    win.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    content.appendChild(win);
    if (state.showSortHeaders) {
      const labels = { name: "Имя", size: "Размер", modified: "Дата", extension: "Тип" };
      const bar = document.createElement("div");
      bar.className = "thumbs-sortbar";
      bar.textContent =
        `Сортировка: ${labels[state.sortField] || state.sortField} ${state.sortOrder === "asc" ? "▲" : "▼"}` +
        (state.sortField2
          ? `, ${labels[state.sortField2] || state.sortField2} ${state.sortOrder2 === "asc" ? "▲²" : "▼²"}`
          : "");
      view.appendChild(bar);
    }
    view.appendChild(content);
    if (!items.length) {
      const empty = document.createElement("div");
      empty.className = "preview-empty";
      empty.textContent = "Папка пуста";
      view.appendChild(empty);
    }

    state.panes[paneName].vc = {
      mode: "thumbs",
      items,
      rowH,
      cols,
      cardMin,
      win,
      view,
      headerH: 0,
      lastStart: -1,
      lastEnd: -1,
    };
  }

  function buildListRow(paneName, entry, index) {
    const pane = state.panes[paneName];
    const row = document.createElement("div");
    if (pane.vc?.rowH) row.style.height = pane.vc.rowH + "px";
    row.className =
      "details-row list-row" +
      (pane.selected.has(entry.path) ? " selected" : "") +
      (pane.focusIndex === index ? " focused" : "");
    row.dataset.index = String(index);
    row.title = entry.path;
    const rowFilter = colorForEntry(entry);
    if (rowFilter) row.classList.add("filter-" + rowFilter);
    if (state.checkboxSelection) {
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.className = "cb-select";
      cb.checked = pane.selected.has(entry.path);
      cb.addEventListener("click", (e) => e.stopPropagation());
      cb.addEventListener("change", () => {
        if (cb.checked) pane.selected.add(entry.path);
        else pane.selected.delete(entry.path);
        pane.anchorIndex = index;
        pane.focusIndex = index;
        updateSelectionUi(paneName);
        updateStatusBar();
        syncUiState();
      });
      row.appendChild(cb);
    }
    const icon = document.createElement("span");
    icon.className = "entry-icon";
    renderEntryIcon(icon, entry);
    const nameText = document.createElement("span");
    nameText.className = "list-name";
    appendHighlightedText(nameText, entry.name);
    const sizeText = document.createElement("span");
    sizeText.className = "list-size";
    sizeText.textContent = entry.isDir ? dirSizeLabel(entry) : formatBytes(entry.size);
    row.append(icon, nameText, sizeText);
    applyEntryMeta(row, entry);
    return row;
  }

  function buildListView(view, paneName, items) {
    const content = document.createElement("div");
    content.className = "v-content";
    const win = document.createElement("div");
    win.className = "v-window";
    content.appendChild(win);
    const listRowH = Math.round(28 * (state.lineSpacing || 1));
    content.style.height = Math.max(0, items.length * listRowH) + "px";
    view.appendChild(content);
    if (!items.length && state.showEmptyListMessage !== false) {
      const empty = document.createElement("div");
      empty.className = "preview-empty details-empty";
      empty.textContent = "Папка пуста";
      view.appendChild(empty);
    }
    state.panes[paneName].vc = {
      mode: "list",
      items,
      rowH: listRowH,
      cols: 1,
      win,
      view,
      headerH: 0,
      lastStart: -1,
      lastEnd: -1,
      groupedRows: null,
      rowTopByIndex: null,
    };
  }

  function buildDetailsView(view, paneName, items) {
    const head = document.createElement("div");
    head.className = "details-head";
    for (const field of visibleColumns()) {
      const def = columnDef(field);
      if (!def) continue;
      const { label, cls } = def;
      const col = document.createElement("div");
      col.className = `dcol ${cls}`;
      col.dataset.sort = field;
      let indicator = "";
      if (state.sortField === field) {
        indicator = state.sortOrder === "asc" ? " ▲" : " ▼";
      } else if (state.sortField2 === field) {
        indicator = state.sortOrder2 === "asc" ? " ▲²" : " ▼²";
      }
      col.textContent = label + indicator;
      col.title = "Клик: сортировка, Shift+клик: вторичная";
      if (!def.custom) {
        const resizer = document.createElement("span");
        resizer.className = "col-resizer";
        resizer.addEventListener("mousedown", (e) => startColumnResize(e, field, col));
        resizer.addEventListener("click", (e) => e.stopPropagation());
        resizer.addEventListener("dblclick", (e) => {
          e.stopPropagation();
          autofitColumn(field);
        });
        col.appendChild(resizer);
        col.addEventListener("click", async (e) => {
          if (e.shiftKey && field !== state.sortField) {
            if (state.sortField2 === field) {
              state.sortOrder2 = state.sortOrder2 === "asc" ? "desc" : "asc";
            } else {
              state.sortField2 = field;
              state.sortOrder2 = "asc";
            }
          } else {
            if (state.sortField === field) {
              state.sortOrder = state.sortOrder === "asc" ? "desc" : "asc";
            } else {
              state.sortField = field;
              state.sortOrder =
                (field === "size" && state.sortSizeDescDefault) ||
                (field === "modified" && state.sortDateDescDefault)
                  ? "desc"
                  : "asc";
            }
            state.sortField2 = null;
          }
          const tab = activeTab(paneName);
          if (tab) {
            const ok = await navigatePane(paneName, tab.path, false);
            if (ok) {
              const viewEl = $(`view-${paneName}`);
              if (state.scrollTopAfterSort) viewEl.scrollTop = 0;
              else if (state.keepCurrentInView && state.panes[paneName].focusIndex >= 0)
                ensureVisible(paneName, state.panes[paneName].focusIndex);
            }
          }
        });
      }
      head.appendChild(col);
    }

    head.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const items = [];
      for (const field of state.columns.order) {
        const def = columnDef(field);
        if (!def) continue;
        const visible = !!state.columns.visible[field];
        items.push({
          label: (visible ? "✓ " : "   ") + def.label,
          disabled: field === "name",
          action: () => toggleColumnVisibility(field),
        });
      }
      items.push({ sep: true });
      const groupOptions = [
        ["none", "Без группировки"],
        ["type", "Группировать по типу"],
        ["name", "Группировать по имени"],
        ["date", "Группировать по дате"],
        ["size", "Группировать по размеру"],
        ["label", "Группировать по метке"],
      ];
      const currentGroup = state.detailsGroupBy || "none";
      for (const [id, label] of groupOptions) {
        items.push({
          label: (currentGroup === id ? "✓ " : "   ") + label,
          action: () => {
            state.detailsGroupBy = id;
            renderPane("left");
            if (state.splitView) renderPane("right");
            scheduleSaveSession();
          },
        });
      }
      items.push({ sep: true });
      if (state.sortField2) {
        items.push({
          label: `Сбросить вторичную сортировку (${columnDef(state.sortField2)?.label || state.sortField2})`,
          action: () => {
            state.sortField2 = null;
            const tab = activeTab(state.activePane);
            if (tab) navigatePane(state.activePane, tab.path, false);
          },
        });
      }
      items.push({ label: "Автоподбор ширины колонок", action: autofitAllColumns });
      items.push({ label: "Сбросить ширины", action: resetAllColumnWidths });
      renderContextMenu(items, e.clientX, e.clientY);
    });

    const content = document.createElement("div");
    content.className = "v-content";
    const win = document.createElement("div");
    win.className = "v-window";
    content.appendChild(win);

    const groupedRows = buildGroupedRows(items, state.detailsGroupBy);
    if (groupedRows) {
      const lastRow = groupedRows[groupedRows.length - 1];
      content.style.height = Math.max(0, lastRow ? lastRow.top + lastRow.height : 0) + "px";
    } else {
      content.style.height = Math.max(0, items.length * 24) + "px";
    }

    view.appendChild(head);
    view.appendChild(content);
    if (!items.length && state.showEmptyListMessage !== false) {
      const empty = document.createElement("div");
      empty.className = "preview-empty details-empty";
      empty.textContent = "Папка пуста";
      view.appendChild(empty);
    }

    state.panes[paneName].vc = {
      mode: "details",
      items,
      rowH: Math.round(24 * (state.lineSpacing || 1)),
      cols: 1,
      win,
      view,
      headerH: 26,
      lastStart: -1,
      lastEnd: -1,
      groupedRows,
      rowTopByIndex: groupedRows
        ? new Map(groupedRows.filter((r) => r.entry).map((r) => [r.index, r.top]))
        : null,
    };
  }

  const DETAILS_GROUP_H = 26;

  function groupKeyFor(entry, mode) {
    switch (mode) {
      case "type":
        return (entry.extension || "без расширения").toUpperCase();
      case "name": {
        const ch = (entry.name || "?")[0].toUpperCase();
        return /[A-ZА-Я0-9]/.test(ch) ? ch : "#";
      }
      case "date":
        return entry.modifiedMs ? formatDate(entry.modifiedMs).split(" ")[0] : "без даты";
      case "size": {
        if (entry.isDir) return "Папки";
        const s = entry.size || 0;
        if (s < 1024) return "< 1 КБ";
        if (s < 1024 ** 2) return "< 1 МБ";
        if (s < 10 * 1024 ** 2) return "1–10 МБ";
        if (s < 100 * 1024 ** 2) return "10–100 МБ";
        if (s < 1024 ** 3) return "100 МБ–1 ГБ";
        return "> 1 ГБ";
      }
      case "label":
        return entry.color ? LABEL_NAME[entry.color] || entry.color : "Без метки";
      default:
        return "";
    }
  }

  function buildGroupedRows(items, mode) {
    if (!mode || mode === "none") return null;
    const groups = new Map();
    items.forEach((entry, index) => {
      const key = groupKeyFor(entry, mode);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ entry, index });
    });
    const keys = [...groups.keys()].sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true })
    );
    const rows = [];
    const itemH = Math.round(24 * (state.lineSpacing || 1));
    let top = 0;
    for (const key of keys) {
      const list = groups.get(key);
      rows.push({ header: `${key} (${list.length})`, top, height: DETAILS_GROUP_H });
      top += DETAILS_GROUP_H;
      for (const item of list) {
        rows.push({ entry: item.entry, index: item.index, top, height: itemH });
        top += itemH;
      }
    }
    return rows;
  }

  const DEFAULT_COLUMN_WIDTHS = {
    name: null,
    size: 105,
    extension: 90,
    modified: 155,
    label: 90,
    tags: 170,
    attributes: 90,
    fullpath: 260,
    created: 155,
    dimensions: 120,
    owner: 140,
    exifdate: 160,
    accessed: 155,
    duration: 100,
    comment: 180,
    linktarget: 220,
    fileversion: 100,
  };

  const COLUMN_DEFS = {
    name: { label: "Имя", cls: "dcol-name", fixed: true },
    size: { label: "Размер", cls: "dcol-size" },
    extension: { label: "Тип", cls: "dcol-type" },
    modified: { label: "Изменён", cls: "dcol-date" },
    label: { label: "Метка", cls: "dcol-label" },
    tags: { label: "Теги", cls: "dcol-tags" },
    attributes: { label: "Атрибуты", cls: "dcol-attributes" },
    fullpath: { label: "Полный путь", cls: "dcol-fullpath" },
    created: { label: "Создан", cls: "dcol-created" },
    dimensions: { label: "Размер изображения", cls: "dcol-dimensions" },
    owner: { label: "Владелец", cls: "dcol-owner" },
    exifdate: { label: "EXIF-дата", cls: "dcol-exif" },
    accessed: { label: "Доступ", cls: "dcol-accessed" },
    duration: { label: "Длительность", cls: "dcol-duration" },
    comment: { label: "Комментарий", cls: "dcol-comment" },
    linktarget: { label: "Ссылка на", cls: "dcol-link" },
    fileversion: { label: "Версия", cls: "dcol-version" },
  };

  function visibleColumns() {
    return state.columns.order.filter(
      (field) => state.columns.visible[field] && columnDef(field)
    );
  }

  function columnDef(field, customList = state.customColumns) {
    if (COLUMN_DEFS[field]) return COLUMN_DEFS[field];
    if (field.startsWith("custom:")) {
      const custom = customList.find((c) => "custom:" + c.id === field);
      if (custom) return { label: custom.name, cls: "dcol-custom", custom: true };
    }
    return null;
  }

  function relativeAge(ms) {
    if (!ms) return "";
    if (state.showAgeMaxHours > 0 && (Date.now() - ms) / 3600000 > state.showAgeMaxHours)
      return "";
    const seconds = Math.max(0, (Date.now() - ms) / 1000);
    for (const [scale, suffix] of [
      [31536000, "г."],
      [2592000, "мес."],
      [86400, "дн."],
      [3600, "ч."],
      [60, "мин"],
    ]) {
      if (seconds >= scale) return `${Math.floor(seconds / scale)} ${suffix}`;
    }
    return "< 1 мин";
  }

  function renderColumnTemplate(template, entry) {
    return String(template || "").replace(/\{(\w+)\}/g, (whole, key) => {
      switch (key.toLowerCase()) {
        case "name":
          return entry.name || "";
        case "stem": {
          const name = entry.name || "";
          const dot = name.lastIndexOf(".");
          return dot > 0 ? name.slice(0, dot) : name;
        }
        case "extension":
        case "ext":
          return entry.extension || "";
        case "size":
          return entry.isDir ? dirSizeLabel(entry) : formatBytes(entry.size);
        case "path":
          return entry.path || "";
        case "parent": {
          const path = entry.path || "";
          const index = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
          return index > 0 ? path.slice(0, index) : "";
        }
        case "drive": {
          const match = String(entry.path || "").match(/^[A-Za-z]:/);
          return match ? match[0] + "\\" : "";
        }
        case "modified":
          return formatDate(entry.modifiedMs);
        case "created":
          return formatDate(entry.createdMs);
        case "age":
          return relativeAge(entry.modifiedMs);
        case "label":
          return entry.color ? LABEL_NAME[entry.color] || entry.color : "";
        case "attributes":
        case "attrs":
          return entry.attributes || "";
        case "color":
          return entry.color || "";
        case "tags":
          return (entry.tags || []).join(", ");
        case "type":
          return entry.isDir ? "Папка" : entry.extension || "Файл";
        case "isdir":
          return entry.isDir ? "1" : "0";
        default:
          return whole;
      }
    });
  }

  function applyColumnWidths() {
    const host = $("center-panes");
    const w = state.columnWidths;
    host.style.setProperty("--col-size", (w.size || 105) + "px");
    host.style.setProperty("--col-type", (w.extension || 90) + "px");
    host.style.setProperty("--col-date", (w.modified || 155) + "px");
    host.style.setProperty("--col-label", (w.label || 90) + "px");
    host.style.setProperty("--col-tags", (w.tags || 170) + "px");
    host.style.setProperty("--col-attributes", (w.attributes || 90) + "px");
    host.style.setProperty("--col-fullpath", (w.fullpath || 260) + "px");
    host.style.setProperty("--col-created", (w.created || 155) + "px");
    host.style.setProperty("--col-dimensions", (w.dimensions || 120) + "px");
    host.style.setProperty("--col-owner", (w.owner || 140) + "px");
    host.style.setProperty("--col-exif", (w.exifdate || 160) + "px");
    host.style.setProperty("--col-accessed", (w.accessed || 155) + "px");
    host.style.setProperty("--col-duration", (w.duration || 100) + "px");
    host.style.setProperty("--col-comment", (w.comment || 180) + "px");
    host.style.setProperty("--col-link", (w.linktarget || 220) + "px");
    host.style.setProperty("--col-version", (w.fileversion || 100) + "px");
    const nameFixed = typeof w.name === "number";
    host.classList.toggle("name-fixed", nameFixed);
    if (nameFixed) host.style.setProperty("--col-name", w.name + "px");
  }

  function setColumnWidth(field, width) {
    const clamped = Math.round(Math.max(48, Math.min(1400, width)));
    state.columnWidths[field] = clamped;
    applyColumnWidths();
    scheduleSaveSession();
  }

  function resetColumnWidth(field) {
    state.columnWidths[field] = DEFAULT_COLUMN_WIDTHS[field];
    applyColumnWidths();
    scheduleSaveSession();
  }

  function resetAllColumnWidths() {
    state.columnWidths = { ...DEFAULT_COLUMN_WIDTHS };
    applyColumnWidths();
    scheduleSaveSession();
  }

  function toggleColumnVisibility(field) {
    if (field === "name") return;
    state.columns.visible[field] = !state.columns.visible[field];
    applyColumnWidths();
    renderPane("left");
    if (state.splitView) renderPane("right");
    scheduleSaveSession();
  }

  // Measures a column by building real detail rows for a sample of ALL
  // entries (the list is virtualized, so measuring the rendered window
  // would underestimate widths for off-screen long values).
  function measureColumnWidth(field, def) {
    let max = 60;
    const head = document.querySelector(`.details-head .${def.cls}`);
    if (head) max = Math.max(max, head.scrollWidth + 18);
    const host = document.createElement("div");
    host.style.cssText =
      "position:absolute;visibility:hidden;left:-9999px;top:0;width:max-content;pointer-events:none;";
    document.body.appendChild(host);
    try {
      for (const paneName of ["left", "right"]) {
        const items = state.panes[paneName].vc?.items || [];
        for (const [idx, entry] of items.slice(0, 500).entries()) {
          const row = buildDetailRow(paneName, entry, idx);
          host.appendChild(row);
          const cell = row.querySelector("." + def.cls);
          if (cell) max = Math.max(max, cell.scrollWidth + 18);
          row.remove();
        }
      }
    } finally {
      host.remove();
    }
    return max;
  }

  function autofitColumn(field) {
    const def = columnDef(field);
    if (!def) return;
    setColumnWidth(
      field,
      Math.min(state.autosizeMaxWidth > 0 ? state.autosizeMaxWidth : 700, measureColumnWidth(field, def))
    );
  }

  function autofitAllColumns() {
    const widths = {};
    for (const field of visibleColumns()) {
      if (field === "name") continue; // name stays flexible and fills the rest
      const def = columnDef(field);
      if (!def) continue;
      widths[field] = Math.min(
        state.autosizeMaxWidth > 0 ? state.autosizeMaxWidth : 700,
        measureColumnWidth(field, def)
      );
    }
    const count = Object.keys(widths).length;
    if (!count) return;
    state.columnWidths = { ...state.columnWidths, ...widths };
    applyColumnWidths();
    scheduleSaveSession();
    toast(`Ширина подобрана для ${count} колонок`, "ok", 1400);
  }

  function startColumnResize(e, field, col) {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = col.getBoundingClientRect().width;
    document.body.classList.add("col-resizing");
    const onMove = (ev) => setColumnWidth(field, startW + ev.clientX - startX);
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.classList.remove("col-resizing");
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  function renderWindow(paneName, force = false) {
    const pane = state.panes[paneName];
    const vc = pane.vc;
    if (!vc) return;
    // Never rebuild the window under an in-progress inline rename: the
    // input would be destroyed mid-edit (scroll / watcher refresh).
    if (vc.win.querySelector(".inline-rename")) return;
    const view = vc.view;
    const scrollTop = view.scrollTop;
    const viewportH = view.clientHeight;
    const overscan = 3;
    let start;
    let end;

    if (vc.mode === "details" && vc.groupedRows) {
      const rows = vc.groupedRows;
      const effectiveH = Math.max(20, viewportH - vc.headerH);
      let lo = 0;
      let hi = rows.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (rows[mid].top + rows[mid].height <= scrollTop) lo = mid + 1;
        else hi = mid;
      }
      start = Math.max(0, lo - overscan);
      let endIdx = lo;
      while (endIdx < rows.length && rows[endIdx].top < scrollTop + effectiveH) endIdx++;
      end = Math.min(rows.length, endIdx + overscan);
      if (!force && start === vc.lastStart && end === vc.lastEnd) return;
      vc.lastStart = start;
      vc.lastEnd = end;
      vc.win.style.top = (rows[start]?.top || 0) + "px";
      const frag = document.createDocumentFragment();
      for (const row of rows.slice(start, end)) {
        if (row.header) {
          const head = document.createElement("div");
          head.className = "details-group-head";
          head.textContent = row.header;
          frag.appendChild(head);
        } else {
          frag.appendChild(buildDetailRow(paneName, row.entry, row.index));
        }
      }
      vc.win.innerHTML = "";
      vc.win.appendChild(frag);
      return;
    }

    if (vc.mode === "thumbs") {
      const totalRows = Math.ceil(vc.items.length / vc.cols);
      start = Math.max(0, Math.floor(scrollTop / vc.rowH) - overscan);
      end = Math.min(totalRows, Math.ceil((scrollTop + viewportH) / vc.rowH) + overscan);
    } else {
      const effectiveH = Math.max(20, viewportH - vc.headerH);
      start = Math.max(0, Math.floor(scrollTop / vc.rowH) - overscan);
      end = Math.min(vc.items.length, Math.ceil((scrollTop + effectiveH) / vc.rowH) + overscan);
    }

    if (!force && start === vc.lastStart && end === vc.lastEnd) return;
    vc.lastStart = start;
    vc.lastEnd = end;

    const startIndex = vc.mode === "thumbs" ? start * vc.cols : start;
    const endIndex =
      vc.mode === "thumbs" ? Math.min(vc.items.length, end * vc.cols) : end;
    vc.win.style.top = start * vc.rowH + "px";

    const frag = document.createDocumentFragment();
    for (let i = startIndex; i < endIndex; i++) {
      const entry = vc.items[i];
      frag.appendChild(
        vc.mode === "thumbs"
          ? buildThumbCard(paneName, entry, i)
          : vc.mode === "list"
            ? buildListRow(paneName, entry, i)
            : buildDetailRow(paneName, entry, i)
      );
      if (vc.mode === "thumbs") enqueueThumb(entry, paneName);
      else if (!entry.isDir && (vc.mode !== "details" || state.detailsWithThumbs !== false))
        enqueueThumb(entry, paneName);
    }
    if (vc.mode === "thumbs" && state.thCreateAll)
      for (const e of vc.items) enqueueThumb(e, paneName);
    vc.win.innerHTML = "";
    vc.win.appendChild(frag);
  }

  function buildThumbCard(paneName, entry, index) {
    const pane = state.panes[paneName];
    const card = document.createElement("div");
    card.className =
      "thumb-card" +
      (pane.selected.has(entry.path) ? " selected" : "") +
      (pane.focusIndex === index ? " focused" : "");
    if (state.checkboxSelection) {
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.className = "cb-select";
      cb.checked = pane.selected.has(entry.path);
      cb.addEventListener("click", (e) => e.stopPropagation());
      cb.addEventListener("change", () => {
        if (cb.checked) pane.selected.add(entry.path);
        else pane.selected.delete(entry.path);
        pane.anchorIndex = index;
        pane.focusIndex = index;
        updateSelectionUi(paneName);
        updateStatusBar();
        syncUiState();
      });
      card.appendChild(cb);
    }
    card.dataset.index = String(index);
    card.title = entry.path;
    const cardFilter = colorForEntry(entry);
    if (cardFilter) card.classList.add("filter-" + cardFilter);

    const box = document.createElement("div");
    box.className = "thumb-box";
    if (entry.isDir) {
      const folderThumb = state.thShowFolder === true ? getValidThumb(entry) : null;
      if (folderThumb) {
        const fimg = document.createElement("img");
        fimg.src = folderThumb;
        fimg.alt = entry.name;
        fimg.decoding = "async";
        box.appendChild(fimg);
      } else {
        box.innerHTML =
          entry.icon && state.customIconsEnabled !== false
            ? `<span class="thumb-folder-icon">${escapeHtml(entry.icon)}</span>`
            : folderSvg();
      }
    } else {
      const thumb = getValidThumb(entry);
      if (thumb) {
        const img = document.createElement("img");
        img.src = thumb;
        img.alt = entry.name;
        img.decoding = "async";
        box.appendChild(img);
        const extLower2 = (entry.extension || "").toLowerCase();
        if (state.thFilmStrip !== false && THUMB_VIDEO_EXTS.has(extLower2)) {
          const strip = document.createElement("div");
          strip.className = "filmstrip-overlay";
          box.appendChild(strip);
        }
        if (state.thShowFileIcon) {
          const badgeIcon = document.createElement("span");
          badgeIcon.className = "thumb-file-icon";
          badgeIcon.innerHTML = `<svg class="icon"><use href="#i-file"/></svg>`;
          box.appendChild(badgeIcon);
        }
        if (state.thShowDimensions && !entry.isDir) {
          const meta = state.metaCache?.get(entry.path);
          if (meta?.width && meta?.height) {
            const dims = document.createElement("div");
            dims.className = "thumb-dims";
            dims.textContent = `${meta.width}×${meta.height}`;
            box.appendChild(dims);
          } else {
            ensureFileMeta(entry);
          }
        }
      } else {
        const badge = document.createElement("div");
        badge.className = "file-badge";
        const icon = document.createElement("span");
        icon.className = "badge-icon";
        icon.innerHTML = `<svg class="icon"><use href="#i-file"/></svg>`;
        const ext = document.createElement("span");
        ext.textContent = (entry.extension || "FILE").toUpperCase();
        badge.append(icon, ext);
        box.appendChild(badge);
      }
    }
    if (entry.tags && entry.tags.length) {
      const strip = document.createElement("div");
      strip.className = "thumb-tags";
      for (const t of entry.tags.slice(0, 3)) strip.appendChild(makeTagChip(t));
      if (entry.tags.length > 3) {
        strip.appendChild(makeTagChip(`+${entry.tags.length - 3}`, "more"));
      }
      box.appendChild(strip);
    }
    const name = document.createElement("div");
    name.className = "thumb-name";
    if (entry.color) {
      const dot = document.createElement("span");
      dot.className = "label-dot label-" + entry.color;
      name.appendChild(dot);
    }
    {
      const thumbNameSpan = document.createElement("span");
      appendHighlightedText(thumbNameSpan, entry.name);
      name.appendChild(thumbNameSpan);
    }
    const cardSyncBadge = makeSyncBadge(entry);
    if (cardSyncBadge) name.appendChild(cardSyncBadge);
    const sub = document.createElement("div");
    sub.className = "thumb-sub";
    sub.textContent = entry.isDir ? dirSizeLabel(entry) : formatBytes(entry.size);
    card.appendChild(box);
    card.appendChild(name);
    card.appendChild(sub);
    applyEntryMeta(card, entry);
    return card;
  }

  function renderEntryIcon(container, entry) {
    container.dataset.iconPath = entry.path;
    const thumb =
      entry.isDir || state.detailsWithThumbs === false ? null : getValidThumb(entry);
    if (thumb) {
      container.innerHTML = "";
      const img = document.createElement("img");
      img.src = thumb;
      img.alt = entry.name;
      container.appendChild(img);
    } else {
      container.innerHTML = `<svg class="icon"><use href="#${entry.isDir ? "i-folder" : "i-file"}"/></svg>`;
    }
  }

  function buildDetailRow(paneName, entry, index) {
    const pane = state.panes[paneName];
    const row = document.createElement("div");
    if (pane.vc?.rowH) row.style.height = pane.vc.rowH + "px";
    row.className =
      "details-row" +
      (pane.selected.has(entry.path) ? " selected" : "") +
      (pane.focusIndex === index ? " focused" : "");
    row.dataset.index = String(index);
    row.title = entry.path;
    const rowFilter = colorForEntry(entry);
    if (rowFilter) row.classList.add("filter-" + rowFilter);

    const mk = (cls, text) => {
      const d = document.createElement("div");
      d.className = "dcol " + cls;
      d.textContent = text;
      return d;
    };
    const name = document.createElement("div");
    name.className = "dcol dcol-name";
    if (state.branchView && pane.branchEntries) {
      const depth = Math.max(0, entry.name.split(/[\\/]/).length - 1);
      if (depth)
        name.style.paddingLeft =
          depth * (Math.max(1, Math.min(64, Number(state.branchLevelIndentPx) || 12))) + "px";
    }
    if (state.checkboxSelection) {
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.className = "cb-select";
      cb.checked = pane.selected.has(entry.path);
      cb.addEventListener("click", (e) => e.stopPropagation());
      cb.addEventListener("change", () => {
        if (cb.checked) pane.selected.add(entry.path);
        else pane.selected.delete(entry.path);
        pane.anchorIndex = index;
        pane.focusIndex = index;
        updateSelectionUi(paneName);
        updateStatusBar();
        syncUiState();
      });
      name.appendChild(cb);
    }
    const icon = document.createElement("span");
    icon.className = "entry-icon";
    renderEntryIcon(icon, entry);
    const nameText = document.createElement("span");
    appendHighlightedText(nameText, entry.name);
    name.appendChild(icon);
    if (entry.color) {
      const dot = document.createElement("span");
      dot.className = "label-dot label-" + entry.color;
      name.appendChild(dot);
    }
    name.appendChild(nameText);
    const rowSyncBadge = makeSyncBadge(entry);
    if (rowSyncBadge) name.appendChild(rowSyncBadge);
    for (const t of (entry.tags || []).slice(0, 3)) name.appendChild(makeTagChip(t));
    if ((entry.tags || []).length > 3) {
      name.appendChild(makeTagChip(`+${entry.tags.length - 3}`, "more"));
    }

    const cells = {
      name: () => name,
      size: () => mk("dcol-size", entry.isDir ? dirSizeLabel(entry) : formatBytes(entry.size)),
      extension: () => mk("dcol-type", entry.extension),
      modified: () => mk("dcol-date", formatDate(entry.modifiedMs)),
      label: () => {
        const cell = document.createElement("div");
        cell.className = "dcol dcol-label";
        if (entry.color) {
          const dot = document.createElement("span");
          dot.className = "label-dot label-" + entry.color;
          const text = document.createElement("span");
          text.textContent = LABEL_NAME[entry.color] || entry.color;
          cell.append(dot, text);
        }
        return cell;
      },
      tags: () => {
        const cell = document.createElement("div");
        cell.className = "dcol dcol-tags";
        for (const t of entry.tags || []) cell.appendChild(makeTagChip(t));
        return cell;
      },
      attributes: () => mk("dcol-attributes", entry.attributes || ""),
      fullpath: () => mk("dcol-fullpath", entry.path),
      created: () => mk("dcol-created", formatDate(entry.createdMs)),
      dimensions: () => mk("dcol-dimensions", dimensionsLabel(entry)),
      owner: () => mk("dcol-owner", ownerLabel(entry)),
      exifdate: () => mk("dcol-exif", exifDateLabel(entry)),
      accessed: () => mk("dcol-accessed", accessedLabel(entry)),
      duration: () => mk("dcol-duration", durationLabel(entry)),
      comment: () => mk("dcol-comment", entry.comment || ""),
      linktarget: () => mk("dcol-link", linkTargetLabel(entry)),
      fileversion: () => mk("dcol-version", fileVersionLabel(entry)),
    };
    for (const custom of state.customColumns) {
      cells["custom:" + custom.id] = () =>
        mk("dcol-custom", renderColumnTemplate(custom.template, entry));
    }
    for (const field of visibleColumns()) row.appendChild(cells[field]());
    applyEntryMeta(row, entry);
    return row;
  }

  function ensureVisible(paneName, index) {
    const vc = state.panes[paneName].vc;
    if (!vc) return;
    const view = vc.view;
    const cols = vc.mode === "thumbs" ? vc.cols : 1;
    const row = Math.floor(index / cols);
    const top = vc.rowTopByIndex ? vc.rowTopByIndex.get(index) ?? 0 : row * vc.rowH;
    const visibleTop = view.scrollTop;
    const visibleBottom = visibleTop + view.clientHeight - vc.headerH;
    if (top < visibleTop) view.scrollTop = top;
    else if (top + vc.rowH > visibleBottom) {
      view.scrollTop = top + vc.rowH - view.clientHeight + vc.headerH;
    }
  }

  // ---------------------------------------------------------------- Selection
  function selectRange(paneName, from, to) {
    const pane = state.panes[paneName];
    const items = pane.vc ? pane.vc.items : [];
    const [a, b] = from <= to ? [from, to] : [to, from];
    pane.selected = new Set(items.slice(a, b + 1).map((x) => x.path));
  }

  function startRubberBand(paneName, e) {
    const view = $(`view-${paneName}`);
    const pane = state.panes[paneName];
    const vc = pane.vc;
    if (!vc) return;
    const viewRect = view.getBoundingClientRect();
    // Ignore scrollbar and drags that start on an item or the header.
    if (e.clientX > viewRect.left + view.clientWidth) return;
    if (e.target.closest("[data-index]") || e.target.closest(".details-head")) return;

    e.preventDefault();
    view.focus({ preventScroll: true });

    const mode = e.shiftKey ? "range" : e.ctrlKey ? "add" : "replace";
    const base = new Set(pane.selected);
    const anchor = pane.anchorIndex;
    const startX = e.clientX;
    const startY = e.clientY;
    const band = document.createElement("div");
    band.className = "rubber-band";
    band.style.left = startX + "px";
    band.style.top = startY + "px";
    band.style.width = "0px";
    band.style.height = "0px";
    document.body.appendChild(band);
    let lastHits = [];

    const apply = (hits) => {
      const items = vc.items;
      if (mode === "replace") {
        pane.selected = new Set(hits.map((i) => items[i]?.path).filter(Boolean));
      } else if (mode === "add") {
        pane.selected = new Set(base);
        hits.forEach((i) => {
          const path = items[i]?.path;
          if (path) pane.selected.add(path);
        });
      } else if (anchor >= 0 && hits.length) {
        const min = Math.min(...hits);
        const max = Math.max(...hits);
        selectRange(
          paneName,
          Math.min(anchor, min),
          Math.max(anchor, max)
        );
      } else {
        pane.selected = new Set(hits.map((i) => items[i]?.path).filter(Boolean));
      }
      if (hits.length) pane.focusIndex = hits[hits.length - 1];
      updateSelectionUi(paneName);
    };

    const onMove = (ev) => {
      const x1 = Math.min(startX, ev.clientX);
      const y1 = Math.min(startY, ev.clientY);
      const x2 = Math.max(startX, ev.clientX);
      const y2 = Math.max(startY, ev.clientY);
      band.style.left = x1 + "px";
      band.style.top = y1 + "px";
      band.style.width = x2 - x1 + "px";
      band.style.height = y2 - y1 + "px";

      const hits = [];
      for (const child of vc.win.children) {
        const index = Number(child.dataset.index);
        if (Number.isNaN(index)) continue;
        const r = child.getBoundingClientRect();
        if (r.right < x1 || r.left > x2 || r.bottom < y1 || r.top > y2) continue;
        hits.push(index);
      }
      lastHits = hits;
      apply(hits);
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      band.remove();
      if (mode === "replace" && lastHits.length) {
        pane.anchorIndex = lastHits[0];
      }
      updateStatusBar();
      syncUiState();
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  function updateSelectionUi(paneName) {
    if (state.checkboxSelection) {
      const vc0 = state.panes[paneName].vc;
      if (vc0) {
        for (const cb of vc0.win.querySelectorAll(".cb-select")) {
          const host = cb.closest("[data-index]");
          const en = host && vc0.items[Number(host.dataset.index)];
          if (en) cb.checked = state.panes[paneName].selected.has(en.path);
        }
      }
    }
    const pane = state.panes[paneName];
    const vc = pane.vc;
    if (!vc) return;
    for (const el of vc.win.children) {
      const idx = Number(el.dataset.index);
      const entry = vc.items[idx];
      if (!entry) continue;
      el.classList.toggle("selected", pane.selected.has(entry.path));
      el.classList.toggle("focused", pane.focusIndex === idx);
    }
  }

  let lastSingleOpen = { path: "", t: 0 };

  function handleItemClick(paneName, index, e) {
    const pane = state.panes[paneName];
    const items = pane.vc ? pane.vc.items : [];
    const entry = items[index];
    if (!entry) return;
    setActivePane(paneName);
    $(`view-${paneName}`).focus({ preventScroll: true });

    if (e.shiftKey && pane.anchorIndex >= 0) {
      selectRange(paneName, pane.anchorIndex, index);
    } else if (e.ctrlKey) {
      if (pane.selected.has(entry.path)) pane.selected.delete(entry.path);
      else pane.selected.add(entry.path);
      pane.anchorIndex = index;
    } else {
      pane.selected = new Set([entry.path]);
      pane.anchorIndex = index;
    }
    pane.focusIndex = index;

    // Update in place: rebuilding the DOM here would break double-clicks
    // (the second click would land on a brand-new element).
    updateSelectionUi(paneName);
    updateStatusBar();
    syncUiState();
    showEntryInfo(entry);
    if (
      state.singleClickOpen &&
      !e.ctrlKey &&
      !e.shiftKey &&
      !e.altKey &&
      (!state.singleClickIconOnly || e.target.closest(".entry-icon, .thumb-box"))
    ) {
      lastSingleOpen = { path: entry.path, t: Date.now() };
      openEntry(entry);
    }
  }

  function selectAll() {
    const pane = activePaneState();
    const items = pane.vc ? pane.vc.items : pane.entries;
    pane.selected = new Set(items.map((e) => e.path));
    renderPane(state.activePane);
    updateStatusBar();
    syncUiState();
    refreshInfoForSelection();
  }

  function clearSelection() {
    const pane = activePaneState();
    pane.selected.clear();
    pane.focusIndex = -1;
    pane.anchorIndex = -1;
    renderPane(state.activePane);
    updateStatusBar();
    syncUiState();
    refreshInfoForSelection();
  }

  function selectOnly(kind) {
    const pane = activePaneState();
    const items = getFilteredEntries(state.activePane);
    pane.selected = new Set(
      items
        .filter((e) => (kind === "dirs" ? e.isDir : !e.isDir))
        .map((e) => e.path)
    );
    pane.anchorIndex = -1;
    updateSelectionUi(state.activePane);
    updateStatusBar();
    syncUiState();
    refreshInfoForSelection();
  }

  function selectByMask() {
    modalPrompt("Выделить по маске (glob)", "*.txt").then((mask) => {
      if (!mask) return;
      const pane = activePaneState();
      const items = getFilteredEntries(state.activePane);
      pane.selected = new Set(
        items.filter((e) => globMatch(mask, e.name)).map((e) => e.path)
      );
      pane.anchorIndex = -1;
      updateSelectionUi(state.activePane);
      updateStatusBar();
      syncUiState();
    });
  }

  function invertSelection() {
    const pane = activePaneState();
    const items = getFilteredEntries(state.activePane);
    const inverted = new Set();
    for (const entry of items) {
      if (!pane.selected.has(entry.path)) inverted.add(entry.path);
    }
    pane.selected = inverted;
    pane.anchorIndex = -1;
    updateSelectionUi(state.activePane);
    updateStatusBar();
    syncUiState();
    refreshInfoForSelection();
  }

  // ---------------------------------------------------------------- Keyboard in file view
  const typeAhead = { buffer: "", timer: null, pane: null };

  function handleTypeAhead(paneName, ch) {
    if (typeAhead.timer) clearTimeout(typeAhead.timer);
    if (typeAhead.pane !== paneName) typeAhead.buffer = "";
    typeAhead.pane = paneName;
    typeAhead.buffer += ch.toLowerCase();
    typeAhead.timer = setTimeout(() => {
      typeAhead.buffer = "";
      typeAhead.timer = null;
    }, 800);

    const pane = state.panes[paneName];
    const vc = pane.vc;
    if (!vc || vc.items.length === 0) return;

    // Repeating one letter cycles through the entries starting with it.
    let needle = typeAhead.buffer;
    if (needle.length > 1 && [...needle].every((c) => c === needle[0])) {
      needle = needle[0];
    }
    const foldTA = (s) =>
      state.taIgnoreDiacritics ? foldForFilter(s) : s.toLowerCase();
    const needleFold = foldTA(needle);
    const start = pane.focusIndex >= 0 ? pane.focusIndex + 1 : 0;
    let match = -1;
    for (let k = 0; k < vc.items.length; k++) {
      const index = (start + k) % vc.items.length;
      const hay = foldTA(vc.items[index].name);
      const hit =
        state.taMatchMode === "contains"
          ? hay.includes(needleFold)
          : hay.startsWith(needleFold);
      if (hit) {
        match = index;
        break;
      }
    }
    if (match < 0) return;

    pane.selected = new Set([vc.items[match].path]);
    pane.focusIndex = match;
    pane.anchorIndex = match;
    ensureVisible(paneName, match);
    updateSelectionUi(paneName);
    updateStatusBar();
    syncUiState();
    if (state.showPreview) showEntryInfo(vc.items[match]);
    if (state.taHighlight !== false) {
      const rowEl = vc.win.querySelector(`[data-index="${match}"]`);
      if (rowEl) {
        rowEl.classList.add("ta-highlight");
        setTimeout(() => rowEl.classList.remove("ta-highlight"), 1200);
      }
    }
  }

  function handleViewKey(paneName, e) {
    const pane = state.panes[paneName];
    const vc = pane.vc;
    if (!vc || vc.items.length === 0) return;
    // Printable characters go to type-ahead before the navigation keys.
    if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key.length === 1 && e.key !== " ") {
      if (state.taRedirectToFilter) {
        e.preventDefault();
        e.stopPropagation();
        elFilter.focus();
        const caret = elFilter.selectionStart ?? elFilter.value.length;
        elFilter.value =
          elFilter.value.slice(0, caret) + e.key + elFilter.value.slice(caret);
        elFilter.selectionStart = elFilter.selectionEnd = caret + 1;
        elFilter.dispatchEvent(new Event("input"));
        return;
      }
      if (state.taEnabled === false) return;
      e.preventDefault();
      e.stopPropagation();
      handleTypeAhead(paneName, e.key);
      return;
    }
    const view = vc.view;
    const cols = vc.mode === "thumbs" ? vc.cols : 1;
    let idx = pane.focusIndex >= 0 ? pane.focusIndex : 0;

    if (e.key === " ") {
      e.preventDefault();
      const entry = vc.items[idx];
      if (!entry) return;
      if (!state.showPreview) {
        setPreviewVisible(true);
        showEntryInfo(entry);
      } else if (state.currentPreviewEntry && state.currentPreviewEntry.path === entry.path) {
        setPreviewVisible(false);
      } else {
        showEntryInfo(entry);
      }
      return;
    }
    const page = Math.max(1, Math.floor((view.clientHeight - vc.headerH) / vc.rowH));
    let next = idx;

    switch (e.key) {
      case "ArrowDown":
        next = Math.min(vc.items.length - 1, idx + cols);
        break;
      case "ArrowUp":
        next = Math.max(0, idx - cols);
        break;
      case "ArrowRight":
        if (vc.mode !== "thumbs") return;
        next = Math.min(vc.items.length - 1, idx + 1);
        break;
      case "ArrowLeft":
        if (vc.mode !== "thumbs") return;
        next = Math.max(0, idx - 1);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = vc.items.length - 1;
        break;
      case "PageDown":
        next = Math.min(vc.items.length - 1, idx + cols * page);
        break;
      case "PageUp":
        next = Math.max(0, idx - cols * page);
        break;
      case "Enter": {
        e.preventDefault();
        const entry = vc.items[idx];
        if (entry) openEntry(entry);
        return;
      }
      case "Escape":
        clearSelection();
        return;
      default:
        return;
    }

    e.preventDefault();
    if (e.shiftKey && pane.anchorIndex >= 0) {
      selectRange(paneName, pane.anchorIndex, next);
    } else if (!e.ctrlKey) {
      pane.selected = new Set([vc.items[next].path]);
      pane.anchorIndex = next;
    }
    pane.focusIndex = next;
    ensureVisible(paneName, next);
    updateSelectionUi(paneName);
    updateStatusBar();
    syncUiState();
    // The preview follows keyboard focus, like XYplorer's quick view.
    if (state.showPreview) showEntryInfo(vc.items[next]);
  }

  // ---------------------------------------------------------------- Actions
  // ---------------------------------------------------------------- Archive mode
  async function enterArchive(paneName, zipPath) {
    const paneEarly = state.panes[paneName];
    const archiveToken = (paneEarly.archiveToken = (paneEarly.archiveToken || 0) + 1);
    try {
      const extension = (zipPath.split(".").pop() || "").toLowerCase();
      const res =
        extension === "zip"
          ? await invoke("zip_list", { path: zipPath })
          : await invoke("external_list", { path: zipPath });
      if (paneEarly.archiveToken !== archiveToken) return;
      const pane = paneEarly;
      pane.archive = { zipPath, innerPath: "", all: res.entries || [] };
      pane.selected.clear();
      pane.focusIndex = -1;
      pane.anchorIndex = -1;
      renderArchiveListing(paneName);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function archiveParentPath(innerPath) {
    const parts = innerPath.split("/").filter(Boolean);
    parts.pop();
    return parts.join("/");
  }

  function renderArchiveListing(paneName) {
    const pane = state.panes[paneName];
    const archive = pane.archive;
    if (!archive) return;
    const prefix = archive.innerPath ? archive.innerPath.replace(/\/?$/, "/") : "";
    const children = new Map();
    for (const item of archive.all) {
      if (!item.name.startsWith(prefix)) continue;
      const rest = item.name.slice(prefix.length);
      if (!rest) continue;
      const slash = rest.indexOf("/");
      const childName = slash >= 0 ? rest.slice(0, slash) : rest;
      const key = prefix + childName;
      const isDir = slash >= 0 || item.isDir;
      if (!children.has(key)) children.set(key, { name: childName, full: key, isDir, size: 0 });
      const child = children.get(key);
      if (isDir) child.isDir = true;
      else child.size += item.size;
    }
    const entries = [...children.values()]
      .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name))
      .map((child) => ({
        name: child.name,
        path: archive.zipPath + "\\" + child.full.split("/").join("\\"),
        archiveName: child.full + (child.isDir ? "/" : ""),
        archive: true,
        isDir: child.isDir,
        isHidden: false,
        size: child.size,
        modifiedMs: 0,
        createdMs: 0,
        attributes: "",
        extension: child.isDir ? "" : (child.name.split(".").pop() || "").toLowerCase(),
      }));
    if (archive.innerPath) {
      entries.unshift({
        name: "..",
        path: archive.zipPath + "\\" + archive.innerPath + "\\..",
        archive: true,
        parent: true,
        isDir: true,
        isHidden: false,
        size: 0,
        modifiedMs: 0,
        createdMs: 0,
        attributes: "",
        extension: "",
      });
    }
    pane.archiveEntries = entries;
    renderPane(paneName);
    updateStatusBar();
  }

  function archiveUp(paneName) {
    const pane = state.panes[paneName];
    if (!pane.archive) return;
    if (!pane.archive.innerPath) {
      exitArchive(paneName);
      return;
    }
    pane.archive.innerPath = archiveParentPath(pane.archive.innerPath);
    pane.selected.clear();
    pane.focusIndex = -1;
    renderArchiveListing(paneName);
  }

  function exitArchive(paneName) {
    const pane = state.panes[paneName];
    pane.archive = null;
    pane.archiveEntries = null;
    const tab = activeTab(paneName);
    if (tab) navigatePane(paneName, tab.path, false);
  }

  const EXTERNAL_ARCHIVE_EXTS = ["7z", "rar", "tar", "gz", "tgz", "xz", "bz2", "cab", "iso", "lzma", "zst"];

  async function extractArchiveSelection(destDir) {
    const pane = activePaneState();
    if (!pane.archive) return;
    const names = [...pane.selected]
      .map((path) => pane.archiveEntries.find((entry) => entry.path === path))
      .filter((entry) => entry && !entry.parent)
      .map((entry) => entry.archiveName.replace(/\/$/, ""));
    if (!names.length) {
      toast("Выберите элементы для распаковки", "error", 1600);
      return;
    }
    try {
      const isZip = pane.archive.zipPath.toLowerCase().endsWith(".zip");
      const result = isZip
        ? await invoke("zip_extract", {
            zipPath: pane.archive.zipPath,
            destDir,
            names,
          })
        : await invoke("sevenzip_extract", {
            archive: pane.archive.zipPath,
            destDir,
            names,
          });
      toast(
        isZip ? `Распаковано: ${result.extracted}` : "Распаковано выбранное (7-Zip)",
        "ok",
        1800
      );
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function showArchiveContextMenu(entry, x, y) {
    const pane = activePaneState();
    const other = activeTab(state.activePane === "left" ? "right" : "left")?.path;
    const items = [];
    if (!entry || entry.parent) {
      if (pane.archive?.innerPath) {
        items.push({ label: "Вверх", action: () => archiveUp(state.activePane) });
      }
      items.push({ label: "Выйти из архива", action: () => exitArchive(state.activePane) });
    } else {
      if (entry.isDir) items.push({ label: "Открыть", action: () => openEntry(entry) });
      if (other) {
        items.push({
          label: "Распаковать в другую панель",
          action: () => extractArchiveSelection(other),
        });
      }
      items.push({
        label: "Распаковать в текущую папку",
        action: () => extractArchiveSelection(parentPath(pane.archive.zipPath)),
      });
      items.push({ sep: true });
      items.push({ label: "Выйти из архива", action: () => exitArchive(state.activePane) });
    }
    renderContextMenu(items, x, y);
  }

  // Portable file associations: user-defined "open with" rules per mask.
  function pfaFor(entry) {
    const name = String(entry.name || "").toLowerCase();
    for (const rule of state.pfa) {
      if (rule.enabled === false || !rule.pattern || !rule.command) continue;
      for (const raw of String(rule.pattern).split(/[;,]/)) {
        const pat = raw.trim().toLowerCase();
        if (!pat) continue;
        const normalized = /[*?]/.test(pat) ? pat : pat.includes(".") ? "*" + pat : "*." + pat;
        if (globMatch(normalized, name)) return rule;
      }
    }
    return null;
  }

  function openWithPfa(rule, entry) {
    invoke("run_with", { program: rule.command, path: entry.path }).catch((err) =>
      toast(err.message, "error")
    );
  }

  // Registry-backed "open with" list, cached per extension.
  const openWithCache = new Map();

  function openWithAppItem(app, entry) {
    return {
      label: `Открыть через ${app.label}`,
      action: () =>
        invoke("run_with", { program: app.command, path: entry.path }).catch((err) =>
          toast(err.message, "error")
        ),
    };
  }

  async function extendOpenWith(entry) {
    const ext = (entry.extension || "").toLowerCase();
    let apps = openWithCache.get(ext);
    if (!apps) {
      try {
        apps = (await invoke("open_with_apps", { path: entry.path })).apps || [];
      } catch (_) {
        apps = [];
      }
      openWithCache.set(ext, apps);
    }
    const marker = elCtxMenu.querySelector('[data-marker="openwith"]');
    if (!marker || marker.dataset.path !== entry.path) return;
    for (const app of apps.slice(0, 8)) {
      const row = document.createElement("div");
      row.className = "ctx-item";
      row.innerHTML = `<span>Открыть через ${escapeHtml(app.label)}</span>`;
      row.onclick = () => {
        elCtxMenu.classList.add("hidden");
        invoke("run_with", { program: app.command, path: entry.path }).catch((err) =>
          toast(err.message, "error")
        );
      };
      marker.parentNode.insertBefore(row, marker);
    }
    marker.remove();
  }

  function openEntry(entry) {
    if (entry.parent) {
      archiveUp(state.activePane);
      return;
    }
    if (entry.archive) {
      const pane = activePaneState();
      if (entry.isDir) {
        pane.archive.innerPath = entry.archiveName.replace(/\/$/, "");
        pane.selected.clear();
        renderArchiveListing(state.activePane);
      } else {
        const other = activeTab(state.activePane === "left" ? "right" : "left")?.path;
        extractArchiveSelection(other || parentPath(pane.archive.zipPath));
      }
      return;
    }
    if (entry.isDir) {
      navigatePane(state.activePane, entry.path, true);
    } else {
      const rule = pfaFor(entry);
      if (rule) {
        openWithPfa(rule, entry);
        return;
      }
      if (
        entry.extension === "zip" ||
        (state.sevenZip && EXTERNAL_ARCHIVE_EXTS.includes(entry.extension))
      ) {
        enterArchive(state.activePane, entry.path);
      } else {
        invoke("open_external", { path: entry.path }).catch((err) =>
          toast(err.message, "error")
        );
      }
    }
  }

  async function copySelection(cut) {
    const sources = Array.from(activePaneState().selected);
    if (!sources.length) return;
    state.clipboard = { sources, cut: !!cut };
    try {
      await invoke("clipboard_set_files", { paths: sources, cut: !!cut });
    } catch (_) {
      // Internal clipboard still works if the system clipboard is locked.
    }
    toast(`${cut ? "Вырезано" : "Скопировано"}: ${sources.length}`, "ok", 1500);
    refreshClipMarkers();
    if (state.clipLogEnabled) {
      const entry = { paths: [...sources], cut: !!cut, ts: Date.now() };
      const sig = (x) => x.paths.join("|") + (x.cut ? "|cut" : "|copy");
      state.clipHistory = [
        entry,
        ...(state.clipHistory || []).filter((x) => sig(x) !== sig(entry)),
      ].slice(0, 20);
      scheduleSaveSession();
    }
  }

  async function openClipHistoryMenu(anchorEl) {
    const hist = state.clipHistory || [];
    if (!hist.length) {
      toast("Журнал буфера обмена пуст (включите в настройках)", "error", 1800);
      return;
    }
    const items = hist.map((h) => ({
      label: `${h.cut ? "Вырезать" : "Копировать"}: ${h.paths.length} — ${baseName(h.paths[0] || "")}${h.paths.length > 1 ? "…" : ""} (${new Date(h.ts).toLocaleTimeString()})`,
      action: async () => {
        const existing =
          (await invoke("entries_for_paths", { paths: h.paths }).catch(() => null))
            ?.entries || [];
        if (!existing.length) {
          toast("Все пути из журнала больше не существуют", "error", 2200);
          return;
        }
        const paths = existing.map((e) => e.path);
        state.clipboard = { sources: paths, cut: !!h.cut };
        try {
          await invoke("clipboard_set_files", { paths, cut: !!h.cut });
        } catch (_) {}
        refreshClipMarkers();
        toast("Буфер обмена восстановлен из журнала", "ok", 1600);
      },
    }));
    items.push(
      { sep: true },
      {
        label: "Очистить журнал буфера",
        action: () => {
          state.clipHistory = [];
          scheduleSaveSession();
        },
      }
    );
    const r = anchorEl.getBoundingClientRect();
    renderContextMenu(items, r.left, r.bottom + 2);
  }

  async function pasteClipboard() {
    const tab = activeTab();
    if (!tab) return;

    let clip = null;
    try {
      const sys = await invoke("clipboard_get_files");
      if (sys && sys.paths && sys.paths.length) {
        clip = { sources: sys.paths, cut: !!sys.cut };
      }
    } catch (_) {
      // Fall through to the internal clipboard.
    }
    if (!clip) clip = state.clipboard;
    if (!clip || !clip.sources.length) return;

    const sel = selectedEntries();
    const dest =
      state.pasteToSelectedFolder !== false && sel.length === 1 && sel[0].isDir
        ? sel[0].path
        : tab.path;
    const result = await transferWithConflicts(clip.cut ? "move" : "copy", clip.sources, dest);
    if (!result.cancelled && !result.error && clip.cut) {
      state.clipboard = null;
      invoke("clipboard_clear").catch(() => {});
      refreshClipMarkers();
    }
  }

  async function refreshQueueDialog() {
    try {
      const status = await invoke("transfer_status");
      $("queue-summary").textContent =
        `Текущая: ${status.current ? "#" + status.current : "нет"} • в очереди: ${status.queued} • ${status.paused ? "пауза" : "выполняется"}`;
      $("queue-pause").textContent = status.paused ? "Продолжить" : "Пауза";
      $("queue-cancel-current").disabled = !status.current;
      const list = $("queue-list");
      list.innerHTML = "";
      if (!(status.jobs || []).length) {
        list.innerHTML = '<span class="tag-empty">Очередь пуста</span>';
      }
      for (const job of status.jobs || []) {
        const row = document.createElement("div");
        row.className = "queue-row";
        row.title = job.firstSource;
        const text = document.createElement("span");
        text.textContent = `#${job.id} ${job.mode === "move" ? "перемещение" : "копирование"} • ${job.items} элем. → ${job.destDir}`;
        const cancel = document.createElement("button");
        cancel.textContent = "✕";
        cancel.title = "Отменить эту задачу";
        cancel.onclick = () =>
          invoke("cancel_queued_job", { id: job.id })
            .then(() => refreshQueueDialog())
            .catch((err) => toast(err.message, "error"));
        row.append(text, cancel);
        list.appendChild(row);
      }
    } catch (err) {
      $("queue-summary").textContent = err.message;
    }
  }

  function openQueueDialog() {
    const bd = $("queue-backdrop");
    bd.classList.toggle("modal", state.foProgressModeless === false);
    bd.classList.remove("hidden");
    refreshQueueDialog();
  }

  async function checkForUpdates() {
    if (!state.updateUrl) {
      toast("Укажите источник манифеста в настройках", "error");
      return;
    }
    try {
      const info = await invoke("check_update", { source: state.updateUrl });
      const rows = [
        `<p>Текущая версия: <b>${escapeHtml(info.current)}</b></p>`,
        `<p>Последняя версия: <b>${escapeHtml(info.latest)}</b></p>`,
      ];
      if (info.updateAvailable) {
        rows.unshift("<p><b>Доступно обновление!</b></p>");
        if (info.url) rows.push(`<p>Скачать: ${escapeHtml(info.url)}</p>`);
        if (info.notes) rows.push(`<pre>${escapeHtml(info.notes)}</pre>`);
      } else {
        rows.unshift("<p>У вас последняя версия.</p>");
      }
      modalInfo("Проверка обновлений", rows.join(""));
    } catch (err) {
      toast(err.message, "error");
    }
  }

  // Smart rules: sort the current folder into category subfolders.
  const DEFAULT_SMART_RULES = () => [
    { id: "books", name: "Книги", target: "Книги", extensions: ["fb2", "epub", "pdf", "mobi", "djvu"], enabled: true },
    { id: "video", name: "Видео", target: "Видео", extensions: ["mp4", "mkv", "avi", "mov", "webm", "wmv", "m4v", "ts"], enabled: true },
    { id: "images", name: "Изображения", target: "Изображения", extensions: ["jpg", "jpeg", "jfif", "png", "gif", "webp", "bmp", "svg", "ico"], enabled: true },
    { id: "archives", name: "Архивы", target: "Архивы", extensions: ["zip", "7z", "rar", "tar", "gz", "bz2", "xz"], enabled: true },
  ];

  function smartRules() {
    if (!Array.isArray(state.smartRules)) state.smartRules = DEFAULT_SMART_RULES();
    return state.smartRules;
  }

  function openSmartSort() {
    const tab = activeTab(state.activePane);
    if (!tab || state.panes[state.activePane].archive) {
      toast("Откройте обычную папку", "error", 1800);
      return;
    }
    $("smart-backdrop").classList.remove("hidden");
    renderSmartRules();
    refreshSmartPreview();
  }

  function closeSmartSort() {
    $("smart-backdrop").classList.add("hidden");
    scheduleSaveSession();
  }

  function renderSmartRules() {
    const host = $("smart-rules");
    host.innerHTML = "";
    smartRules().forEach((rule, index) => {
      const row = document.createElement("div");
      row.className = "smart-rule";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = rule.enabled !== false;
      cb.title = "Правило включено";
      cb.onchange = () => {
        rule.enabled = cb.checked;
        scheduleSmartPreview();
        scheduleSaveSession();
      };
      const target = document.createElement("input");
      target.type = "text";
      target.value = rule.target || "";
      target.placeholder = "Папка";
      target.title = "Папка назначения";
      target.oninput = () => {
        rule.target = target.value;
        scheduleSmartPreview();
        scheduleSaveSession();
      };
      const exts = document.createElement("input");
      exts.type = "text";
      exts.value = (rule.extensions || []).join(", ");
      exts.placeholder = "pdf, epub, ...";
      exts.title = "Расширения через запятую";
      exts.oninput = () => {
        rule.extensions = exts.value
          .split(",")
          .map((s) => s.trim().replace(/^\./, ""))
          .filter(Boolean);
        scheduleSmartPreview();
        scheduleSaveSession();
      };
      const del = document.createElement("button");
      del.textContent = "×";
      del.title = "Удалить правило";
      del.onclick = () => {
        smartRules().splice(index, 1);
        renderSmartRules();
        scheduleSmartPreview();
        scheduleSaveSession();
      };
      row.append(cb, target, exts, del);
      host.appendChild(row);
    });
  }

  let smartPreviewTimer = null;
  function scheduleSmartPreview() {
    if (smartPreviewTimer) clearTimeout(smartPreviewTimer);
    smartPreviewTimer = setTimeout(refreshSmartPreview, 250);
  }

  let smartPreviewToken = 0;
  let smartPreviewDir = "";
  async function refreshSmartPreview() {
    const tab = activeTab(state.activePane);
    if (!tab) return;
    const token = ++smartPreviewToken;
    smartPreviewDir = tab.path;
    try {
      const res = await invoke("smart_sort_plan", { dir: tab.path, rules: smartRules() });
      if (token !== smartPreviewToken) return;
      const items = res.items || [];
      $("smart-summary").textContent =
        `${tab.path} • ${items.length} ${plural(items.length, "файл", "файла", "файлов")} к раскладке`;
      const host = $("smart-preview");
      host.innerHTML = "";
      if (!items.length) {
        host.innerHTML = '<span class="tag-empty">Нечего сортировать</span>';
        $("smart-run").disabled = true;
        return;
      }
      for (const item of items) {
        const row = document.createElement("div");
        row.className = "smart-row";
        row.title = item.source;
        const from = document.createElement("span");
        from.className = "smart-from";
        from.textContent = baseName(item.source);
        const to = document.createElement("span");
        to.className = "smart-to";
        to.textContent = "→ " + baseName(item.targetDir) + "\\";
        const rule = document.createElement("span");
        rule.className = "smart-tag";
        rule.textContent = item.rule || "";
        row.append(from, to, rule);
        host.appendChild(row);
      }
      $("smart-run").disabled = false;
    } catch (err) {
      if (token !== smartPreviewToken) return;
      $("smart-summary").textContent = err.message;
    }
  }

  async function runSmartSort() {
    const dir = smartPreviewDir || activeTab(state.activePane)?.path;
    if (!dir || $("smart-run").disabled) return;
    $("smart-run").disabled = true;
    try {
      const res = await invoke("smart_sort_execute", { dir, rules: smartRules() });
      if (res.errors && res.errors.length) {
        toast(`Разложено: ${res.processed}, ошибок: ${res.errors.length}`, "error", 4000);
      } else {
        toast(`Разложено: ${res.processed}`, "ok", 1600);
      }
      refreshBothPanes(true);
      refreshSmartPreview();
      scheduleSaveSession();
    } catch (err) {
      $("smart-run").disabled = false;
      toast(err.message, "error");
    }
  }

  async function emptyRecycleBin() {
    const confirmed = await modalConfirm(
      "Очистить корзину",
      "Все файлы из корзины будут удалены безвозвратно. Продолжить?"
    );
    if (!confirmed) return;
    try {
      await invoke("empty_recycle_bin");
      toast("Корзина очищена", "ok", 1400);
      refreshRecycleDialog();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  // Recycle bin browser (list / restore / purge).
  function openRecycleDialog() {
    $("recycle-backdrop").classList.remove("hidden");
    $("recycle-all").checked = false;
    refreshRecycleDialog();
  }

  let recycleToken = 0;
  async function refreshRecycleDialog() {
    if ($("recycle-backdrop").classList.contains("hidden")) return;
    const token = ++recycleToken;
    const list = $("recycle-list");
    try {
      const res = await invoke("recycle_list");
      if (token !== recycleToken) return;
      const items = res.items || [];
      list.innerHTML = "";
      $("recycle-summary").textContent = items.length
        ? `${items.length} ${plural(items.length, "элемент", "элемента", "элементов")} • ${formatBytes(
            items.reduce((sum, i) => sum + (i.size || 0), 0)
          )}`
        : "Корзина пуста";
      for (const item of items) {
        const row = document.createElement("label");
        row.className = "recycle-row";
        row.title = item.originalPath;
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.dataset.id = item.id;
        cb.className = "recycle-check";
        const icon = document.createElement("span");
        icon.className = "entry-icon";
        icon.innerHTML = `<svg class="icon"><use href="#${item.isDir ? "i-folder" : "i-file"}"/></svg>`;
        const name = document.createElement("span");
        name.className = "recycle-name";
        name.textContent = item.name;
        const path = document.createElement("span");
        path.className = "recycle-path";
        path.textContent = item.originalPath;
        const date = document.createElement("span");
        date.className = "recycle-date";
        date.textContent = item.deletedMs ? formatDate(item.deletedMs) : "";
        const size = document.createElement("span");
        size.className = "recycle-size";
        size.textContent = formatBytes(item.size);
        row.append(cb, icon, name, path, date, size);
        list.appendChild(row);
      }
      $("recycle-restore").disabled = !items.length;
      $("recycle-purge").disabled = !items.length;
    } catch (err) {
      if (token !== recycleToken) return;
      list.innerHTML = "";
      $("recycle-summary").textContent = err.message;
    }
  }

  function recycleCheckedIds() {
    return [...document.querySelectorAll("#recycle-list input[type=checkbox]:checked")].map(
      (c) => c.dataset.id
    );
  }

  async function restoreRecycleSelection() {
    const ids = recycleCheckedIds();
    if (!ids.length) {
      toast("Отметьте элементы для восстановления", "error", 1800);
      return;
    }
    $("recycle-restore").disabled = true;
    $("recycle-purge").disabled = true;
    try {
      const res = await invoke("recycle_restore", { ids });
      const failed = (res.results || []).filter((r) => r.error);
      if (failed.length) {
        toast(`Не восстановлено: ${failed.length} • ${failed[0].error}`, "error", 5000);
      } else {
        toast(`Восстановлено: ${ids.length}`, "ok", 1600);
      }
      refreshRecycleDialog();
      refreshBothPanes(true);
    } catch (err) {
      $("recycle-restore").disabled = false;
      $("recycle-purge").disabled = false;
      toast(err.message, "error");
    }
  }

  async function purgeRecycleSelection() {
    const ids = recycleCheckedIds();
    if (!ids.length) {
      toast("Отметьте элементы для удаления", "error", 1800);
      return;
    }
    const confirmed = await modalConfirm(
      "Удалить навсегда",
      `${ids.length} ${plural(ids.length, "элемент", "элемента", "элементов")} будет удалено из корзины безвозвратно. Продолжить?`
    );
    if (!confirmed) return;
    $("recycle-restore").disabled = true;
    $("recycle-purge").disabled = true;
    try {
      const res = await invoke("recycle_purge", { ids });
      const failed = (res.results || []).filter((r) => r.error);
      if (failed.length) {
        toast(`Не удалено: ${failed.length} • ${failed[0].error}`, "error", 5000);
      } else {
        toast(`Удалено навсегда: ${ids.length}`, "ok", 1600);
      }
      refreshRecycleDialog();
    } catch (err) {
      $("recycle-restore").disabled = false;
      $("recycle-purge").disabled = false;
      toast(err.message, "error");
    }
  }

  async function wipeSelected() {
    const entries = actionEntries();
    if (!entries.length) return;
    const confirmed = await modalConfirm(
      "Стереть без возможности восстановления",
      `Содержимое ${entries.length} элемент(ов) будет перезаписано и удалено. Продолжить?`
    );
    if (!confirmed) return;
    try {
      const res = await invoke("wipe", { paths: entries.map((e) => e.path), passes: 2 });
      toast(
        `Стёрто: ${res.files} файл(ов), ${res.dirs} папок${res.errors ? `, ошибок: ${res.errors}` : ""}`,
        res.errors ? "error" : "ok",
        2000
      );
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  let suppressAutoRefreshUntil = 0;

  function removeDeletedLocally(paths) {
    const removed = new Set(paths.map((p) => String(p).toLowerCase()));
    for (const pName of ["left", "right"]) {
      const pState = state.panes[pName];
      if (!pState) continue;
      if (Array.isArray(pState.entries)) {
        pState.entries = pState.entries.filter((e) => !removed.has(e.path.toLowerCase()));
      }
      if (pState.selected) {
        for (const s of [...pState.selected]) {
          if (removed.has(s.toLowerCase())) pState.selected.delete(s);
        }
      }
      pState.focusIndex = -1;
      pState.anchorIndex = -1;
      if (pState.vc) renderPane(pName);
    }
    updateStatusBar();
    suppressAutoRefreshUntil = Date.now() + 1500;
  }

  async function deleteSelected() {
    const paths = Array.from(activePaneState().selected);
    if (!paths.length) return;
    const suppress = state.foSuppressDeleteConfirm === true;
    if (state.deleteToRecycleBin === false) {
      if (!suppress) {
        const ok = await modalConfirm(
          "Безвозвратное удаление",
          `Удалить ${paths.length} ${plural(paths.length, "элемент", "элемента", "элементов")} безвозвратно? Отменить будет нельзя.`
        );
        if (!ok) return;
      }
      try {
        const res = await invoke("delete_permanent", { paths });
        reportOp(res, "Удалено");
        if (!res?.errors?.length) removeDeletedLocally(paths);
        else refreshBothPanes(true);
      } catch (err) {
        toast(err.message, "error");
      }
      return;
    }
    if (state.confirmDelete && !suppress) {
      const ok = await modalConfirm(
        "Удаление в корзину",
        `Удалить ${paths.length} ${plural(paths.length, "элемент", "элемента", "элементов")}?`
      );
      if (!ok) return;
    }
    try {
      const res = await invoke("delete_to_trash", { paths });
      reportOp(res, "В корзину");
      if (!res?.errors?.length) removeDeletedLocally(paths);
      else refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function sanitizeRename(name) {
    return state.renameAutoReplaceInvalid
      ? String(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
      : name;
  }

  function batchRenameModal(entries) {
    return new Promise((resolve) => {
      const backdrop = $("batch-backdrop");
      const templateInput = $("batch-template");
      const regexRow = $("batch-regex-row");
      const patternInput = $("batch-regex-pattern");
      const replacementInput = $("batch-regex-replacement");
      const preview = $("batch-preview");
      const modeRadios = [...document.querySelectorAll('input[name="batch-mode"]')];

      templateInput.value = "{name} ({n}){ext}";
      backdrop.classList.remove("hidden");
      templateInput.focus();
      templateInput.select();

      const mode = () => modeRadios.find((r) => r.checked)?.value || "template";

      const computeNames = () => {
        if (mode() === "regex") {
          let regex = null;
          try {
            regex = patternInput.value ? new RegExp(patternInput.value, "g") : null;
          } catch (_) {
            regex = null;
          }
          if (!regex) return entries.map((entry) => entry.name);
          return entries.map((entry) =>
            sanitizeRename(entry.name.replace(regex, replacementInput.value))
          );
        }
        return entries.map((entry, index) => {
          const dot = entry.name.lastIndexOf(".");
          const stem = dot > 0 ? entry.name.slice(0, dot) : entry.name;
          const ext = dot > 0 ? entry.name.slice(dot) : "";
          return sanitizeRename(templateInput.value.replace(/\{name\}|\{ext\}|\{nn\}|\{n\}/gi, (m) => {
            const k = m.toLowerCase();
            if (k === "{name}") return stem;
            if (k === "{ext}") return ext;
            if (k === "{nn}") return String(index + 1).padStart(2, "0");
            return String(index + 1);
          }));
        });
      };

      const render = () => {
        const names = computeNames();
        const regexMode = mode() === "regex";
        let regexInvalid = false;
        if (regexMode && patternInput.value) {
          try {
            new RegExp(patternInput.value, "g");
          } catch (_) {
            regexInvalid = true;
          }
        }
        const seen = new Set();
        let anyInvalid = regexInvalid;
        preview.innerHTML = "";
        entries.forEach((entry, index) => {
          const newName = names[index].trim();
          const key = newName.toLowerCase();
          const duplicate = !newName || seen.has(key) || regexInvalid;
          if (duplicate) anyInvalid = true;
          seen.add(key);
          const row = document.createElement("div");
          row.className = "batch-row" + (duplicate ? " invalid" : "");
          row.textContent = `${entry.name}  →  ${newName || "(пусто)"}${duplicate ? "  !" : ""}`;
          preview.appendChild(row);
        });
        $("batch-ok").disabled = anyInvalid;
      };

      const syncMode = () => {
        templateInput.classList.toggle("hidden", mode() !== "template");
        regexRow.classList.toggle("hidden", mode() !== "regex");
        render();
      };

      const done = (value) => {
        backdrop.classList.add("hidden");
        templateInput.oninput = null;
        templateInput.onkeydown = null;
        patternInput.oninput = null;
        patternInput.onkeydown = null;
        replacementInput.oninput = null;
        replacementInput.onkeydown = null;
        modeRadios.forEach((r) => (r.onchange = null));
        $("batch-ok").onclick = null;
        $("batch-cancel").onclick = null;
        resolve(value);
      };

      modeRadios.forEach((r) => (r.onchange = syncMode));
      templateInput.oninput = render;
      patternInput.oninput = render;
      replacementInput.oninput = render;
      syncMode();
      $("batch-ok").onclick = () => done(computeNames());
      $("batch-cancel").onclick = () => done(null);
      const onKey = (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          done(computeNames());
        } else if (e.key === "Escape") {
          e.stopPropagation();
          done(null);
        }
      };
      templateInput.onkeydown = onKey;
      patternInput.onkeydown = onKey;
      replacementInput.onkeydown = onKey;
    });
  }

  function conflictModal(conflicts) {
    return new Promise((resolve) => {
      const backdrop = $("conflict-backdrop");
      const list = $("conflict-list");
      const renameInput = $("conflict-rename");
      const renameLabel = $("conflict-rename-label");
      const single = conflicts.length === 1;
      $("conflict-subtitle").textContent = `Совпадают имена: ${conflicts.length}. Выбор применится ко всем конфликтам этой операции.`;
      list.innerHTML = "";
      conflicts.slice(0, 300).forEach((c) => {
        const row = document.createElement("div");
        row.className = "conflict-row";
        row.textContent = `${c.source}  →  ${c.target}`;
        list.appendChild(row);
      });
      const radios = Array.from(document.querySelectorAll('input[name="conflict-choice"]'));
      radios.forEach((r) => (r.checked = r.value === "keepBoth"));
      renameLabel.classList.toggle("hidden", !single);
      renameInput.classList.toggle("hidden", !single);
      renameInput.disabled = !single;
      if (single) renameInput.value = baseName(conflicts[0].target);
      backdrop.classList.remove("hidden");

      let doneCalled = false;
      const done = (value) => {
        if (doneCalled) return;
        doneCalled = true;
        backdrop.classList.add("hidden");
        $("conflict-ok").onclick = null;
        $("conflict-cancel").onclick = null;
        renameInput.onkeydown = null;
        backdrop.onkeydown = null;
        resolve(value);
      };
      $("conflict-ok").onclick = () => {
        const choice = radios.find((r) => r.checked)?.value || "keepBoth";
        if (choice === "rename") {
          const name = renameInput.value.trim();
          if (!name) {
            renameInput.focus();
            return;
          }
          done({ conflict: "keepBoth", renameTo: name });
        } else {
          done({ conflict: choice, renameTo: null });
        }
      };
      $("conflict-cancel").onclick = () => done(null);
      renameInput.onkeydown = (e) => {
        if (e.key === "Enter") $("conflict-ok").click();
      };
      backdrop.onkeydown = (e) => {
        if (e.key === "Escape") done(null);
      };
    });
  }

  async function transferWithConflicts(mode, sources, destDir, conflictOverride) {
    if (!sources || !sources.length || !destDir) return { cancelled: true };
    if (state.confirmCopyMove) {
      const ok = await modalConfirm(
        "Подтверждение операции",
        `${mode === "copy" ? "Копировать" : "Переместить"} ${sources.length} элем. в ${destDir}?`
      );
      if (!ok) return { cancelled: true };
    }
    if (state.foExternalHandler && state.foExternalHandler !== "none") {
      try {
        await invoke("external_copy", {
          handler: state.foExternalHandler,
          mode,
          sources,
          destDir,
        });
        toast(
          state.foExternalHandler === "teracopy"
            ? "Задача передана в TeraCopy (выполняется в его окне)"
            : `${mode === "copy" ? "Копирование" : "Перемещение"} выполнено внешним обработчиком`,
          "ok",
          1800
        );
        refreshBothPanes(true);
        return { done: true };
      } catch (err) {
        toast(err.message, "error");
        return { error: err };
      }
    }
    const conflict = conflictOverride || state.defaultConflictPolicy || "ask";
    const renameTo = null;
    const bgApplies =
      state.foBackground !== false &&
      (state.foBackgroundScope === "all" ||
        !state.foBackgroundScope ||
        state.foBackgroundScope === mode);
    if (!bgApplies || state.foQueue === false) {
      try {
        const res = await invoke(mode === "copy" ? "copy_items" : "move_items", {
          sources,
          destDir,
          conflict,
          renameTo,
        });
        markRecentlyMoved(sources, destDir);
        reportOp(res, mode === "copy" ? "Копирование" : "Перемещение");
        suppressAutoRefreshUntil = Date.now() + 1500;
        refreshBothPanes(true);
        return { done: true };
      } catch (err) {
        toast(err.message, "error");
        return { error: err };
      }
    }
    try {
      const enqueueRes = await invoke("enqueue_transfer", {
        mode,
        sources,
        destDir,
        conflict,
        renameTo,
      });
      markRecentlyMoved(sources, destDir);
      const driveLetter = (p) => {
        const m = String(p).match(/^[a-zA-Z]:/);
        return m ? m[0].toLowerCase() : "\0";
      };
      const sameDriveT = driveLetter(sources[0]) === driveLetter(destDir);
      if (enqueueRes?.jobId) (state._jobModes ||= {})[enqueueRes.jobId] = mode;
      const suppressProgress =
        state.foCustomCopyUse &&
        ((mode === "copy" &&
          state.foCustomCopyAllCopy !== false &&
          state.foCustomCopyNoProgressDup) ||
          (mode === "move" &&
            state.foCustomCopyAllMove !== false &&
            state.foCustomCopyNoProgressIntra &&
            sameDriveT &&
            state.foCustomCopyCrossOnly !== true));
      if (suppressProgress && enqueueRes?.jobId)
        (state._suppressProgressJobs ||= new Map()).set(enqueueRes.jobId, Date.now());
      toast(
        `${mode === "copy" ? "Копирование" : "Перемещение"} поставлено в очередь`,
        "ok",
        1400
      );
      return { queued: true };
    } catch (err) {
      toast(err.message, "error");
      return { error: err };
    }
  }

  function findRenderedItem(path) {
    for (const paneName of ["left", "right"]) {
      const vc = state.panes[paneName].vc;
      if (!vc) continue;
      for (const el of vc.win.children) {
        const entry = vc.items[Number(el.dataset.index)];
        if (entry && entry.path === path) return { el, paneName };
      }
    }
    return null;
  }

  function focusAndRevealPath(paneName, targetPath) {
    const pane = state.panes[paneName];
    if (!pane || !pane.vc) return false;
    const lower = targetPath.toLowerCase();
    const idx = pane.vc.items.findIndex((x) => x.path.toLowerCase() === lower);
    if (idx < 0) return false;
    const exactPath = pane.vc.items[idx].path;
    pane.selected.clear();
    pane.selected.add(exactPath);
    pane.focusIndex = idx;
    pane.anchorIndex = idx;
    const vc = pane.vc;
    const view = vc.view;
    const cols = vc.mode === "thumbs" ? vc.cols : 1;
    const row = Math.floor(idx / cols);
    const top = vc.rowTopByIndex ? vc.rowTopByIndex.get(idx) ?? 0 : row * vc.rowH;
    const centerTop = Math.max(0, top - Math.max(0, (view.clientHeight - vc.headerH - vc.rowH) / 2));
    view.scrollTop = centerTop;
    renderPane(paneName);
    view.dispatchEvent(new Event("scroll"));
    updateStatusBar();
    return true;
  }

  function startInlineRename(path) {
    const found = state.renameUseDialog ? null : findRenderedItem(path);
    if (!found) {
      modalPrompt("Переименовать", baseName(path)).then(async (newName) => {
        if (newName && newName !== baseName(path)) {
          try {
            await invoke("rename_item", { path, newName });
            const newPath = path.replace(/[\\/][^\\/]*$/, "") + "\\" + newName;
            const paneName = state.activePane;
            const tab = activeTab(paneName);
            if (tab) {
              await navigatePane(paneName, tab.path, false, { resetScroll: false });
              if (state.splitView) {
                const otherPane = paneName === "left" ? "right" : "left";
                const ot = activeTab(otherPane);
                if (ot) navigatePane(otherPane, ot.path, false, { resetScroll: false });
              }
              focusAndRevealPath(paneName, newPath);
            } else {
              refreshBothPanes(true);
            }
          } catch (err) {
            toast(err.message, "error");
          }
        }
      });
      return;
    }
    const { el, paneName } = found;
    const nameEl = el.querySelector(".thumb-name") || el.querySelector(".dcol-name");
    if (!nameEl || nameEl.querySelector("input")) return;
    const originalName = baseName(path);
    const input = document.createElement("input");
    input.className = "inline-rename";
    input.value =
      state.renameHideExtension && originalName.lastIndexOf(".") > 0
        ? originalName.slice(0, originalName.lastIndexOf("."))
        : originalName;
    nameEl.innerHTML = "";
    nameEl.appendChild(input);
    if (state.renameShowLength) {
      const lenSpan = document.createElement("span");
      lenSpan.className = "rename-length";
      lenSpan.textContent = String(input.value.length);
      nameEl.appendChild(lenSpan);
      input.addEventListener("input", () => {
        lenSpan.textContent = String(input.value.length);
      });
    }
    input.focus();
    const dot = originalName.lastIndexOf(".");
    input.setSelectionRange(
      0,
      state.renameExcludeExt === false ? originalName.length : dot > 0 ? dot : originalName.length
    );

    let finished = false;
    const finish = async (commit) => {
      if (finished) return;
      finished = true;
      const typed = input.value.trim();
      let newName = typed;
      if (state.renameHideExtension && dot > 0 && typed)
        newName = typed + originalName.slice(dot);
      if (!commit || !typed || !newName || newName === originalName) {
        renderPane(paneName);
        return;
      }
      const entryBefore = state.panes[paneName].vc?.items.find((en) => en.path === path);
      try {
        await invoke("rename_item", { path, newName });
        const newPath = path.replace(/[\\/][^\\/]*$/, "") + "\\" + newName;
        if (state.renameArchiveOnFolder && entryBefore?.isDir) {
          const attrs = entryBefore.attributes || "";
          invoke("set_attributes", {
            paths: [newPath],
            readonly: attrs.includes("R"),
            hidden: attrs.includes("H"),
            system: attrs.includes("S"),
            archive: true,
          }).catch(() => {});
        }
        if (state.renameResortAfter === false) {
          const pane = state.panes[paneName];
          for (const list of [pane.entries, pane.vc?.items]) {
            const en = (list || []).find((x) => x.path === path);
            if (en) {
              en.name = newName;
              en.path = newPath;
            }
          }
          pane.selected = new Set([...pane.selected].map((p) => (p === path ? newPath : p)));
          renderPane(paneName);
        } else {
          const tab = activeTab(paneName);
          if (tab) {
            await navigatePane(paneName, tab.path, false, { resetScroll: false });
            if (state.splitView) {
              const otherPane = paneName === "left" ? "right" : "left";
              const ot = activeTab(otherPane);
              if (ot) navigatePane(otherPane, ot.path, false, { resetScroll: false });
            }
            focusAndRevealPath(paneName, newPath);
          } else {
            await refreshBothPanes(true);
          }
        }
      } catch (err) {
        toast(err.message, "error");
        renderPane(paneName);
      }
    };

    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        finish(true);
      } else if (
        (e.key === "ArrowUp" || e.key === "ArrowDown") &&
        state.renameSerialUpDown !== false
      ) {
        e.preventDefault();
        const items = state.panes[paneName].vc?.items || [];
        const idx = items.findIndex((en) => en.path === path);
        const target = e.key === "ArrowUp" ? items[idx - 1] : items[idx + 1];
        finish(true).then(() => {
          if (target) startInlineRename(target.path);
        });
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      }
    });
    input.addEventListener("click", (e) => e.stopPropagation());
    input.addEventListener("blur", () => finish(true));
  }

  async function renameSelected() {
    const pane = activePaneState();
    const sel = Array.from(pane.selected);

    if (sel.length > 1) {
      const entries = (pane.vc?.items || pane.entries).filter((e) =>
        sel.includes(e.path)
      );
      const newNames = await batchRenameModal(entries);
      if (!newNames) return;
      if (state.confirmBatch) {
        const ok = await modalConfirm(
          "Пакетное переименование",
          `Переименовать ${entries.length} ${plural(entries.length, "элемент", "элемента", "элементов")}?`
        );
        if (!ok) return;
      }
      try {
        const res = await invoke("batch_rename", {
          items: entries.map((e, i) => ({ path: e.path, newName: newNames[i] })),
        });
        reportOp(res, "Переименовано");
        pane.selected.clear();
        pane.focusIndex = -1;
        clearPreview();
        refreshBothPanes(true);
      } catch (err) {
        toast(err.message, "error");
      }
      return;
    }

    if (sel.length !== 1) {
      toast("Выберите один или несколько элементов для переименования", "error", 1800);
      return;
    }
    startInlineRename(sel[0]);
  }

  async function newFolder() {
    const paneName = state.activePane;
    const pane = state.panes[paneName];
    const tab = activeTab(paneName);
    if (!tab) return;
    const existing = new Set((pane.entries || []).map((e) => (e.name || "").toLowerCase()));
    const base = "Новая папка";
    let name = base;
    let n = 2;
    while (existing.has(name.toLowerCase())) {
      name = `${base} (${n++})`;
    }
    try {
      await invoke("create_dir", { parent: tab.path, name });
      const createdPath = tab.path.replace(/[\\/]+$/, "") + "\\" + name;
      await navigatePane(paneName, tab.path, false, { resetScroll: false });
      if (state.splitView) {
        const otherPane = paneName === "left" ? "right" : "left";
        const ot = activeTab(otherPane);
        if (ot && ot.path.toLowerCase() === tab.path.toLowerCase()) {
          navigatePane(otherPane, ot.path, false, { resetScroll: false });
        }
      }
      if (focusAndRevealPath(paneName, createdPath)) {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            focusAndRevealPath(paneName, createdPath);
            startInlineRename(createdPath);
          });
        });
      }
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function newFile() {
    const tab = activeTab();
    if (!tab) return;
    const name = await modalPrompt("Новый файл", "New File.txt");
    if (!name) return;
    try {
      await invoke("create_file", { parent: tab.path, name });
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function swapPanes() {
    const l = state.panes.left;
    const r = state.panes.right;
    saveActiveTabViewState("left");
    saveActiveTabViewState("right");
    [l.tabs, r.tabs] = [r.tabs, l.tabs];
    [l.activeTabId, r.activeTabId] = [r.activeTabId, l.activeTabId];
    resetPaneTransientState("left");
    resetPaneTransientState("right");
    const leftPath = activeTab("left")?.path;
    const rightPath = activeTab("right")?.path;
    if (leftPath) {
      const ok = await navigatePane("left", leftPath, false);
      if (ok) {
        applyTabViewState("left");
        updateSelectionUi("left");
      }
    }
    if (rightPath) {
      const ok = await navigatePane("right", rightPath, false);
      if (ok) {
        applyTabViewState("right");
        updateSelectionUi("right");
      }
    }
    watchDirs();
    scheduleSaveSession();
    updateStatusBar();
  }

  function formatActionAge(ms) {
    if (ms == null || !Number.isFinite(ms)) return "";
    if (state.undoLabelFormat === "empty") return "";
    if (state.undoLabelFormat === "datetime")
      return new Date(Date.now() - ms).toLocaleString();
    const sec = Math.round(ms / 1000);
    if (sec < 60) return `${sec} сек назад`;
    const min = Math.round(sec / 60);
    if (min < 60) return `${min} мин назад`;
    const h = Math.round(min / 60);
    if (h < 24) return `${h} ч назад`;
    return `${Math.round(h / 24)} дн назад`;
  }

  async function undoAction(redo = false) {
    try {
      if (state.undoLogEnabled === false) {
        toast("Журнал действий отключён в настройках", "error", 2200);
        return;
      }
      const hist = await invoke("undo_history").catch(() => null);
      const ages = redo ? hist?.agesRedo : hist?.agesUndo;
      const ageMs = Array.isArray(ages) && ages.length ? ages[0] : null;
      const label = redo ? hist?.nextRedo : hist?.nextUndo;
      const mode = state.undoPromptMode || "10min";
      const needPrompt =
        mode === "always" || (mode === "10min" && ageMs != null && ageMs > 600000);
      if (needPrompt) {
        const ok = await modalConfirm(
          redo ? "Повторить действие" : "Отменить действие",
          `${label || "Действие"}${ageMs != null ? ` (${formatActionAge(ageMs)})` : ""}. Продолжить?`
        );
        if (!ok) return;
      }
      const res = await invoke(redo ? "redo" : "undo");
      toast(res.message, "ok", 1800);
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function openUndoMenu(anchorEl) {
    if (state.undoShowLastActions === false) {
      undoAction(false);
      return;
    }
    let hist = null;
    try {
      hist = await invoke("undo_history");
    } catch (_) {}
    const withAge = (label, ages) =>
      label +
      (Array.isArray(ages) && ages.length && formatActionAge(ages[0])
        ? ` — ${formatActionAge(ages[0])}`
        : "");
    const items = [
      {
        label: hist?.nextUndo ? withAge("Отменить: " + hist.nextUndo, hist.agesUndo) : "Отменить: нечего",
        disabled: !hist?.nextUndo,
        action: () => undoAction(false),
      },
      {
        label: hist?.nextRedo ? withAge("Повторить: " + hist.nextRedo, hist.agesRedo) : "Повторить: нечего",
        disabled: !hist?.nextRedo,
        action: () => undoAction(true),
      },
    ];
    if (state.undoSingleStepMode === "single") {
      items.push({ label: "Только одиночный шаг: меню не отменяет старые действия", disabled: true });
    } else if (hist) {
      (hist.undo || []).slice(1, 6).forEach((label, i) => {
        items.push({
          label: `Отменить выборочно: ${label}`,
          action: async () => {
            try {
              const r = await invoke("undo_specific", { index: i + 1 });
              toast(r.message, "ok", 1800);
              refreshBothPanes(true);
            } catch (err) {
              toast(err.message, "error");
            }
          },
        });
      });
    }
    items.push({ sep: true }, { label: "История операций...", action: showUndoHistory });
    if (state.undoShowOptions !== false)
      items.push({
        label: "Настройки отмены...",
        action: () => {
          openSettings();
          requestAnimationFrame(() => {
            $("set-undo-log")?.scrollIntoView({ block: "center" });
          });
        },
      });
    const r = anchorEl.getBoundingClientRect();
    renderContextMenu(items, r.left, r.bottom + 2);
  }

  async function showUndoHistory() {
    try {
      const res = await invoke("undo_history");
      const row = (text, cls) => `<div class="history-row ${cls}">${escapeHtml(text)}</div>`;
      let html = "";
      if (!(res.undo || []).length && !(res.redo || []).length) {
        html = `<div class="preview-empty">История пуста</div>`;
      } else {
        if ((res.redo || []).length) {
          html += `<div class="history-title">Повторить (сверху ближайшее):</div>`;
          html += res.redo
            .map(
              (text, i) =>
                row(
                  text +
                    (res.agesRedo?.[i] != null && formatActionAge(res.agesRedo[i])
                      ? ` (${formatActionAge(res.agesRedo[i])})`
                      : ""),
                  "redo"
                )
            )
            .join("");
        }
        if ((res.undo || []).length) {
          html += `<div class="history-title">Отменить (сверху ближайшее):</div>`;
          html += res.undo
            .map(
              (text, i) =>
                row(
                  text +
                    (res.agesUndo?.[i] != null && formatActionAge(res.agesUndo[i])
                      ? ` (${formatActionAge(res.agesUndo[i])})`
                      : ""),
                  "undo"
                )
            )
            .join("");
        }
      }
      modalInfo("История операций", `<div class="history-list">${html}</div>`);
      if (state.undoSingleStepMode === "multi") {
        document
          .querySelectorAll(".history-list .history-row.undo")
          .forEach((el, i) => {
            el.style.cursor = "pointer";
            el.title =
              "Нажмите, чтобы отменить именно это действие (непоследовательно)";
            el.addEventListener("click", async () => {
              $("modal-ok")?.click();
              await new Promise((r) => setTimeout(r, 30));
              const ok = await modalConfirm(
                "Отменить действие",
                "Отменить выбранное действие вне очереди? Более поздние шаги могут ему помешать."
              );
              if (!ok) return;
              try {
                const r = await invoke("undo_specific", { index: i });
                toast(r.message, "ok", 1800);
                refreshBothPanes(true);
              } catch (err) {
                toast(err.message, "error");
              }
            });
          });
      }
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function extractZip(entry, destDir) {
    if (!destDir) return;
    try {
      const result = await invoke("zip_extract", { zipPath: entry.path, destDir });
      toast(`Распаковано файлов: ${result.extracted}`, "ok", 1800);
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function extractZipToOtherPane(entry) {
    const other = state.activePane === "left" ? "right" : "left";
    return extractZip(entry, activeTab(other)?.path);
  }

  function extractZipHere(entry) {
    return extractZip(entry, parentPath(entry.path));
  }

  async function createShortcutForSelection() {
    const paths = actionEntries().map((entry) => entry.path);
    if (!paths.length) return;
    try {
      const result = await invoke("create_shortcut", { paths });
      if (result.errors && result.errors.length) {
        toast(result.errors[0], "error", 3000);
      } else {
        toast(`Создано ярлыков: ${result.created.length}`, "ok", 1800);
      }
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function splitSelectedFile() {
    const entries = actionEntries().filter((e) => !e.isDir);
    if (!entries.length) return;
    const entry = entries[0];
    const defaultMb = Math.max(1, Math.round(entry.size / 1024 / 1024 / 2) || 1);
    const value = await modalPrompt(
      `Разбить «${entry.name}» на части (размер части, МБ)`,
      String(defaultMb)
    );
    if (!value) return;
    const partSize = Math.round(parseFloat(value) * 1024 * 1024);
    if (!partSize || Number.isNaN(partSize)) {
      toast("Некорректный размер части", "error");
      return;
    }
    try {
      const res = await invoke("split_file", { path: entry.path, partSize });
      toast(`Создано частей: ${(res.parts || []).length}`, "ok", 1500);
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function joinSelectedFiles() {
    const entries = actionEntries().filter((e) => !e.isDir);
    if (entries.length < 2) {
      toast("Выделите части файла (.001, .002, ...)", "error");
      return;
    }
    const stem = entries[0].name.replace(/\.\d+$/, "") || "joined.bin";
    const name = await modalPrompt("Имя объединённого файла", stem);
    if (!name) return;
    const tab = activeTab();
    if (!tab) return;
    try {
      const res = await invoke("join_files", {
        paths: entries.map((e) => e.path),
        dest: joinPath(tab.path, name),
      });
      toast(`Объединено: ${formatBytes(res.bytes || 0)}`, "ok", 1500);
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function extractWith7zip(entry, toOtherPane, destOverride, password) {
    const paneName = toOtherPane
      ? state.activePane === "left"
        ? "right"
        : "left"
      : state.activePane;
    const dest = destOverride || activeTab(paneName)?.path;
    if (!dest) return;
    try {
      await invoke("sevenzip_extract", {
        archive: entry.path,
        destDir: dest,
        password: password || null,
      });
      toast("Распаковано (7-Zip)", "ok", 1400);
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function extractWith7zipPassword(entry, toOtherPane) {
    const password = await modalPrompt(`Пароль для «${entry.name}»`, "");
    if (!password) return;
    await extractWith7zip(entry, toOtherPane, null, password);
  }

  async function addSelectionToArchive(archiveEntry) {
    const sources = actionEntries()
      .filter((e) => e.path !== archiveEntry.path)
      .map((e) => e.path);
    if (!sources.length) {
      toast("Выделите файлы вместе с архивом", "error");
      return;
    }
    try {
      await invoke("sevenzip_create", { sources, archive: archiveEntry.path });
      toast(`Добавлено в архив: ${sources.length}`, "ok", 1500);
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function create7zArchive({ password = null, volumeMb = 0 } = {}) {
    const entries = actionEntries();
    if (!entries.length) return;
    const tab = activeTab();
    if (!tab) return;
    const stem =
      entries.length === 1
        ? baseName(entries[0].path).replace(/\.[^.]+$/, "")
        : baseName(tab.path);
    const archive = joinPath(tab.path, (stem || "archive") + ".7z");
    try {
      await invoke("sevenzip_create", {
        sources: entries.map((e) => e.path),
        archive,
        password,
        volumeSize: volumeMb ? `${volumeMb}m` : null,
      });
      toast(volumeMb ? "7z-архив по томам создан" : "7z-архив создан", "ok", 1400);
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function create7zWithPassword() {
    const password = await modalPrompt("Пароль архива", "");
    if (!password) return;
    await create7zArchive({ password });
  }

  async function create7zWithVolumes() {
    const value = await modalPrompt("Размер тома, МБ", "10");
    if (!value) return;
    const volumeMb = Math.round(parseFloat(value));
    if (!volumeMb || Number.isNaN(volumeMb)) {
      toast("Некорректный размер тома", "error");
      return;
    }
    await create7zArchive({ volumeMb });
  }

  async function createZipFromSelection() {
    const entries = actionEntries();
    if (!entries.length) return;
    const sources = entries.map((entry) => entry.path);
    const parent = parentPath(sources[0]);
    const stem = baseName(sources[0]).replace(/\.[^.]+$/, "") || "archive";
    const zipPath = `${parent}\\${stem}.zip`;
    try {
      const result = await invoke("zip_create", { sources, zipPath });
      toast(`ZIP создан: ${result.files} файл(ов)`, "ok", 1800);
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function compareSelectedFiles() {
    const entries = actionEntries().filter((e) => !e.isDir);
    if (entries.length !== 2) {
      toast("Выделите ровно два файла для сравнения", "error");
      return;
    }
    try {
      const res = await invoke("compare_files", {
        left: entries[0].path,
        right: entries[1].path,
      });
      const lines = res.lines || [];
      const shown = lines.slice(0, 3000);
      const rows = shown
        .map((line) => {
          const prefix = line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " ";
          const text = escapeHtml(prefix + " " + line.text) || "&nbsp;";
          return `<div class="diff-line diff-${line.kind}">${text}</div>`;
        })
        .join("");
      const changes = lines.filter((l) => l.kind !== "same").length;
      const head =
        `<div class="diff-head">${escapeHtml(res.leftName)} → ${escapeHtml(res.rightName)} • ` +
        `${changes} отличий${lines.length > shown.length ? ` (показаны первые ${shown.length})` : ""}</div>`;
      modalInfo("Сравнение файлов", head + `<div class="diff-view">${rows}</div>`);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function showFileHashes(algo) {
    const entries = actionEntries().filter((entry) => !entry.isDir);
    if (!entries.length) {
      toast("Выделите файлы для подсчёта хеша", "error");
      return;
    }
    try {
      const res = await invoke("file_hash", { paths: entries.map((e) => e.path), algo });
      const rows = (res.results || [])
        .map((r) => {
          const name = escapeHtml(baseName(r.path));
          if (r.error) {
            return `<div style="color:#e57373;margin:4px 0">${name}: ${escapeHtml(r.error)}</div>`;
          }
          return (
            `<div style="margin:4px 0"><span style="color:#b39ddb">${name}</span><br>` +
            `<span style="font-family:Consolas,monospace;word-break:break-all">${escapeHtml(r.hash)}</span></div>`
          );
        })
        .join("");
      modalInfo(
        `Контрольная сумма ${res.algorithm || algo.toUpperCase()}`,
        `<div style="max-height:50vh;overflow:auto;user-select:text">${rows}</div>`
      );
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function moveSelectionToNewSubfolder(mode = "move") {
    const entries = actionEntries();
    if (!entries.length) return;
    const name = await modalPrompt(
      mode === "move" ? "Переместить в новую подпапку" : "Копировать в новую подпапку",
      "Новая папка"
    );
    if (!name) return;
    const tab = activeTab();
    if (!tab) return;
    try {
      const created = await invoke("create_dir", { parent: tab.path, name });
      const dest = created?.newPath || joinPath(tab.path, name);
      await transferWithConflicts(mode, entries.map((e) => e.path), dest);
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function duplicateSelection() {
    const entries = actionEntries();
    if (!entries.length) return;
    const byDir = new Map();
    for (const entry of entries) {
      const dir = parentPath(entry.path);
      if (!byDir.has(dir)) byDir.set(dir, []);
      byDir.get(dir).push(entry.path);
    }
    for (const [dir, paths] of byDir) {
      await transferWithConflicts("copy", paths, dir, "keepBoth");
    }
    refreshBothPanes(true);
  }

  async function copyToOtherPane(isCopy) {
    const other = state.activePane === "left" ? "right" : "left";
    const dest = activeTab(other)?.path;
    const sources = Array.from(activePaneState().selected);
    if (!dest || !sources.length) return;
    await transferWithConflicts(isCopy ? "copy" : "move", sources, dest);
  }

  // Resolves a drop event to file paths, trusting data only from the
  // drag that is actually in flight: external File objects, or an
  // internal files-drag whose text payload matches the live dragPayload.
  // Stale payloads (drag cancelled / released outside) and non-file
  // drags (tabs, tree sections set text/plain too) yield no paths.
  function extractDropPaths(e) {
    const dt = e?.dataTransfer;
    if (!dt) return [];
    if (tabDrag || treeSectionDrag) return [];
    const files = [...(dt.files || [])].map((f) => f.path).filter(Boolean);
    if (files.length) {
      state.dragPayload = null;
      return files;
    }
    const textPaths = (dt.getData("text/plain") || "").split(/\r?\n/).filter(Boolean);
    const payload = state.dragPayload;
    if (payload && payload.kind === "files" && payload.sources?.length) {
      const matches =
        textPaths.length === payload.sources.length &&
        textPaths.every((p) => payload.sources.includes(p));
      state.dragPayload = null;
      return matches || !textPaths.length ? payload.sources : [];
    }
    // No live internal drag: accept only absolute-looking text paths.
    return textPaths.filter((p) => /^[a-zA-Z]:[\\/]|^\\\\/.test(p));
  }

  async function handleDropInto(destDir, isCopy, e, explicitSources = null) {
    const rawSources = explicitSources || extractDropPaths(e);
    if (!rawSources.length) return;
    if (e && !e.ctrlKey && !e.shiftKey && !isCopy) {
      const driveOf = (p) => {
        const m = String(p).match(/^[a-zA-Z]:/);
        return m ? m[0].toLowerCase() : "\0";
      };
      const sameDrive = driveOf(rawSources[0]) === driveOf(destDir);
      const action = sameDrive
        ? state.dndSameDrive || "move"
        : state.dndDiffDrive || "copy";
      if (action === "copy") isCopy = true;
      else if (action === "ask") {
        const ok = await modalConfirm(
          "Перетаскивание",
          "Копировать элементы? (Отмена — переместить)"
        );
        isCopy = ok;
      } else isCopy = false;
    }
    const normDir = (p) => String(p || "").replace(/[\\/]+$/, "").toLowerCase();
    const destNorm = normDir(destDir);
    const sources = isCopy
      ? rawSources
      : rawSources.filter((src) => normDir(parentPath(src) || "") !== destNorm);
    if (!sources.length) return;
    if (state.confirmDragDrop) {
      const ok = await modalConfirm(
        "Перетаскивание",
        `${isCopy ? "Копировать" : "Переместить"} ${sources.length} элем. в ${destDir}?`
      );
      if (!ok) return;
    }
    await transferWithConflicts(isCopy ? "copy" : "move", sources, destDir);
  }

  // ---------------------------------------------------------------- File drag & drop
  // File items use pointer-based dragging instead of HTML5 DnD. Chromium
  // owns the HTML5 drag session while it runs, which would prevent starting
  // the native OLE drag-out until the HTML5 drag ends. With pointer tracking
  // we can perform internal drops ourselves and switch to DoDragDrop as soon
  // as the pointer leaves the viewport (or Alt is held).
  function isOutsideViewport(x, y) {
    return (
      x < 0 ||
      y < 0 ||
      x >= window.innerWidth ||
      y >= window.innerHeight
    );
  }

  function startNativeFileDrag(sources) {
    if (!sources || !sources.length) return;
    state.dragPayload = null;
    if (state.dragShowStatus !== false) elStatusThumbs.textContent = "";
    invoke("drag_out", { paths: sources }).catch((err) =>
      toast(err.message, "error")
    );
  }

  function fileDropTargetAt(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el || !el.closest) return null;
    const tabEl = el.closest(".tab");
    if (tabEl && tabEl.dataset.tabId) {
      const barId = tabEl.closest(".tab-bar")?.id || "";
      const paneName = barId === "tabs-right" ? "right" : "left";
      const tab = state.panes[paneName].tabs.find((t) => t.id === tabEl.dataset.tabId);
      if (tab)
        return {
          kind: "tab",
          destDir: tab.path,
          el: tabEl,
          tabPane: paneName,
          tabId: tab.id,
        };
    }
    const treeRow = el.closest(".tree-row");
    if (treeRow) {
      if (treeRow.dataset.kind === "paper") {
        const paperId =
          treeRow.dataset.paperId ||
          String(treeRow.dataset.path || "").replace(/^paper:\/\//, "");
        if (paperId) return { kind: "paper", paperId, el: treeRow };
      } else if (treeRow.dataset.path && treeRow.dataset.kind !== "file") {
        return { kind: "tree", destDir: treeRow.dataset.path, el: treeRow };
      }
    }
    const stackEl = el.closest("#btn-drop-stack");
    if (stackEl) return { kind: "dropstack", el: stackEl };
    const view = el.closest(".file-view");
    if (view) {
      const paneName = view.id === "view-right" ? "right" : "left";
      const itemEl = el.closest("[data-index]");
      const vc = state.panes[paneName].vc;
      const entry = itemEl && vc ? vc.items[Number(itemEl.dataset.index)] : null;
      const destDir =
        entry && entry.isDir ? entry.path : activeTab(paneName)?.path || "";
      if (!destDir) return null;
      return {
        kind: "view",
        paneName,
        destDir,
        el: entry && entry.isDir ? itemEl : view,
      };
    }
    return null;
  }

  async function performFileDropOnTarget(target, sources, e) {
    if (!target || !sources || !sources.length) return;
    if (target.kind === "dropstack") {
      addToDropStack(sources);
      return;
    }
    if (target.kind === "paper") {
      addPathsToPaperFolder(target.paperId, sources);
      return;
    }
    if (!target.destDir) return;
    await handleDropInto(target.destDir, !!(e && e.ctrlKey), e, sources);
  }

  function updateFileDropHighlight(target) {
    const d = filePointerDrag;
    if (!d) return;
    const nextEl = target?.el || null;
    if (d.highlightEl !== nextEl) {
      if (d.highlightEl) d.highlightEl.classList.remove("drag-over");
      if (nextEl) nextEl.classList.add("drag-over");
      d.highlightEl = nextEl;
    }
    if (target?.kind === "tab") {
      const paneName = target.tabPane;
      const pane = state.panes[paneName];
      if (
        state.tabDragAutoSelect !== false &&
        target.tabId !== pane.activeTabId &&
        (paneName === state.activePane || state.tabDragInactivePane !== false)
      ) {
        const key = paneName + ":" + target.tabId;
        if (tabAutoSelectKey !== key) {
          clearTabAutoSelect();
          tabAutoSelectKey = key;
          const delay = Math.max(0, Number(state.tabDragDelayMs) || 1000);
          tabAutoSelectTimer = setTimeout(() => {
            clearTabAutoSelect();
            switchToTab(paneName, target.tabId);
          }, delay);
        }
      } else {
        clearTabAutoSelect();
      }
    } else {
      clearTabAutoSelect();
    }
  }

  function stopFilePointerDrag() {
    const d = filePointerDrag;
    if (!d) return null;
    filePointerDrag = null;
    if (d.highlightEl) {
      d.highlightEl.classList.remove("drag-over");
      d.highlightEl = null;
    }
    clearTabAutoSelect();
    if (d.active) {
      if (d.captureEl && d.captureEl.hasPointerCapture?.(d.pointerId)) {
        try {
          d.captureEl.releasePointerCapture(d.pointerId);
        } catch (_) {}
      }
      if (state.dragShowStatus !== false) elStatusThumbs.textContent = "";
      state.dragPayload = null;
      suppressViewClick = true;
      setTimeout(() => {
        suppressViewClick = false;
      }, 120);
    }
    return d;
  }

  function activateFilePointerDrag(e) {
    const d = filePointerDrag;
    if (!d || d.active) return;
    d.active = true;
    cancelHoldTimers();
    if (isOutsideViewport(e.clientX, e.clientY) || e.altKey) {
      const sources = d.sources;
      stopFilePointerDrag();
      startNativeFileDrag(sources);
      return;
    }
    try {
      if (d.captureEl?.setPointerCapture) d.captureEl.setPointerCapture(d.pointerId);
    } catch (_) {}
    if (state.dragShowStatus !== false)
      elStatusThumbs.textContent = `Перетаскивание: ${d.sources.length}`;
    updateFileDropHighlight(fileDropTargetAt(e.clientX, e.clientY));
  }

  async function goBack() {
    const tab = activeTab();
    if (tab && tab.histIndex > 0) {
      const target = tab.history[tab.histIndex - 1];
      const tabIdBefore = tab.id;
      const ok = await navigatePane(state.activePane, target, false, {
        skipViewStateSave: true,
      });
      if (ok && activeTab()?.id === tabIdBefore) {
        tab.histIndex--;
        if (state.historyRetainsSelections) {
          applyTabViewState(state.activePane);
          updateSelectionUi(state.activePane);
        }
      }
    }
  }

  async function goForward() {
    const tab = activeTab();
    if (tab && tab.histIndex < tab.history.length - 1) {
      const target = tab.history[tab.histIndex + 1];
      const tabIdBefore = tab.id;
      const ok = await navigatePane(state.activePane, target, false, {
        skipViewStateSave: true,
      });
      if (ok && activeTab()?.id === tabIdBefore) {
        tab.histIndex++;
        if (state.historyRetainsSelections) {
          applyTabViewState(state.activePane);
          updateSelectionUi(state.activePane);
        }
      }
    }
  }

  function goUp() {
    if (activePaneState().archive) {
      archiveUp(state.activePane);
      return;
    }
    const tab = activeTab();
    if (!tab) return;
    const parent = parentPath(tab.path);
    if (parent && parent !== tab.path) navigatePane(state.activePane, parent, true);
  }

  function showTabHistoryMenu(paneName, anchor) {
    const tab = activeTab(paneName);
    if (!tab) return;
    const items = [];
    for (let index = tab.history.length - 1; index >= 0; index--) {
      const path = tab.history[index];
      const isCurrent = index === tab.histIndex;
      items.push({
        label: (isCurrent ? "● " : "   ") + path,
        disabled: isCurrent,
        action: async () => {
          const ok = await navigatePane(paneName, path, false, {
            skipViewStateSave: true,
          });
          if (ok && activeTab(paneName)?.id === tab.id) {
            tab.histIndex = index;
            if (state.historyRetainsSelections) {
              applyTabViewState(paneName);
              updateSelectionUi(paneName);
            }
          }
        },
      });
    }
    if (!items.length) items.push({ label: "История пуста", disabled: true });
    const rect = anchor.getBoundingClientRect();
    renderContextMenu(items, rect.left, rect.bottom);
  }

  function applyZoom(val) {
    const cardMin = clamp(Number(val) || 185, 105, 280);
    const thumbH = Math.round(cardMin * 0.72);
    const root = document.documentElement.style;
    root.setProperty("--card-min", cardMin + "px");
    root.setProperty("--thumb-h", thumbH + "px");
    root.setProperty("--card-h", thumbH + 60 + "px");
    elZoomSlider.value = String(cardMin);
    renderPane("left");
    if (state.splitView) renderPane("right");
    scheduleSaveSession();
  }

  function applyTheme() {
    document.documentElement.dataset.theme = state.theme === "light" ? "light" : "dark";
  }

  function toggleTheme() {
    state.theme = state.theme === "light" ? "dark" : "light";
    applyTheme();
    scheduleSaveSession();
  }

  function currentViewConfig() {
    return {
      viewMode: state.viewMode,
      sortField: state.sortField,
      sortOrder: state.sortOrder,
      columns: JSON.parse(JSON.stringify(state.columns)),
      columnWidths: { ...state.columnWidths },
      zoom: Number(elZoomSlider.value),
      theme: state.theme,
    };
  }

  function saveViewPreset(name) {
    const preset = {
      id: "vp_" + Date.now().toString(36),
      name,
      config: currentViewConfig(),
    };
    const existing = state.viewPresets.findIndex(
      (p) => p.name.toLowerCase() === name.toLowerCase()
    );
    if (existing >= 0) state.viewPresets[existing] = preset;
    else state.viewPresets.push(preset);
    scheduleSaveSession();
  }

  function deleteViewPreset(id) {
    state.viewPresets = state.viewPresets.filter((p) => p.id !== id);
    scheduleSaveSession();
  }

  function applyViewPreset(preset) {
    if (preset && preset.config) applyViewConfig(preset.config);
  }

  function applyViewConfigState(config) {
    if (!config) return;
    state.viewMode = config.viewMode === "details" ? "details" : "thumbs";
    state.sortField =
      BACKEND_SORT_FIELDS.has(config.sortField) ||
      CLIENT_SORT_FIELDS.has(config.sortField)
        ? config.sortField
        : "name";
    state.sortOrder = config.sortOrder === "desc" ? "desc" : "asc";
    state.sortField2 = config.sortField2 || null;
    state.sortOrder2 = config.sortOrder2 === "desc" ? "desc" : "asc";
    if (config.columns) {
      state.columns = JSON.parse(JSON.stringify(config.columns));
      state.columns.visible.name = true;
    }
    if (config.columnWidths) {
      state.columnWidths = { ...state.columnWidths, ...config.columnWidths };
    }
    if (config.theme === "light" || config.theme === "dark") state.theme = config.theme;
    const zoom = clamp(Number(config.zoom) || 185, 105, 280);
    elZoomSlider.value = String(zoom);
    const thumbH = Math.round(zoom * 0.72);
    const style = document.documentElement.style;
    style.setProperty("--card-min", zoom + "px");
    style.setProperty("--thumb-h", thumbH + "px");
    style.setProperty("--card-h", thumbH + 60 + "px");
    applyTheme();
    applyColumnWidths();
    applyTogglesToDom();
  }

  function applyViewConfig(config) {
    if (!config) return;
    applyViewConfigState(config);
    refreshBothPanes(false);
    scheduleSaveSession();
  }

  function builtinViewDefaults() {
    return {
      viewMode: "thumbs",
      sortField: "name",
      sortOrder: "asc",
      columns: {
        order: [
          "name",
          "size",
          "extension",
          "modified",
          "label",
          "tags",
          "attributes",
          "fullpath",
          "created",
        ],
        visible: {
          name: true,
          size: true,
          extension: true,
          modified: true,
          label: false,
          tags: false,
          attributes: false,
          fullpath: false,
          created: false,
        },
      },
      columnWidths: { ...DEFAULT_COLUMN_WIDTHS },
      zoom: 185,
      theme: "dark",
    };
  }

  function folderKey(path) {
    return (path || "").toLowerCase();
  }

  let skipNextFolderViewCapture = false;

  const folderScrollMemory = new Map();
  function rememberFolderScroll(path, scrollTop) {
    if (!path) return;
    if (folderScrollMemory.size > 2000) {
      const oldest = folderScrollMemory.keys().next().value;
      if (oldest !== undefined) folderScrollMemory.delete(oldest);
    }
    const key = folderKey(path);
    folderScrollMemory.delete(key);
    folderScrollMemory.set(key, Math.max(0, Number(scrollTop) || 0));
  }
  function getFolderScroll(path) {
    if (!path) return 0;
    return folderScrollMemory.get(folderKey(path)) || 0;
  }

  function captureFolderView(path) {
    if (state.listStylesGlobal) return;
    if (skipNextFolderViewCapture) {
      skipNextFolderViewCapture = false;
      return;
    }
    if (!path) return;
    const key = folderKey(path);
    const exists = Object.prototype.hasOwnProperty.call(state.folderViews, key);
    if (!exists && Object.keys(state.folderViews).length >= 2000) {
      const oldest = Object.keys(state.folderViews)[0];
      delete state.folderViews[oldest];
    }
    state.folderViews[key] = {
      viewMode: state.viewMode,
      sortField: state.sortField,
      sortOrder: state.sortOrder,
      sortField2: state.sortField2,
      sortOrder2: state.sortOrder2,
      columns: JSON.parse(JSON.stringify(state.columns)),
      columnWidths: { ...state.columnWidths },
      zoom: Number(elZoomSlider.value),
    };
  }

  function applyFolderView(path) {
    if (state.listStylesGlobal) return false;
    const config = state.folderViews[folderKey(path)];
    if (!config) return false;
    applyViewConfigState(config);
    return true;
  }

  function resetFolderView(path = activeTab()?.path) {
    if (!path) return;
    const key = folderKey(path);
    const existed = Object.prototype.hasOwnProperty.call(state.folderViews, key);
    delete state.folderViews[key];
    applyViewConfigState(state.viewDefaults);
    const tab = activeTab();
    if (tab) navigatePane(state.activePane, tab.path, false);
    scheduleSaveSession();
    toast(existed ? "Вид папки сброшен" : "Вид папки приведён к умолчанию", "ok", 1400);
  }

  function clearAllFolderViews() {
    state.folderViews = {};
    skipNextFolderViewCapture = true;
    scheduleSaveSession();
    toast("Все сохранённые виды папок очищены", "ok", 1600);
  }

  function setViewMode(mode) {
    state.viewMode = mode;
    $("btn-view-thumbs").classList.toggle("active", mode === "thumbs" || mode === "list");
    $("btn-view-details").classList.toggle("active", mode === "details");
    renderPane("left");
    if (state.splitView) renderPane("right");
    scheduleSaveSession();
  }

  function setSplitView(visible) {
    if (!visible && state.dpKeepFirst === true) {
      toast("Первая панель всегда видима (настройка Dual Pane)", "error", 1800);
      return;
    }
    state.splitView = visible;
    $("btn-split").classList.toggle("active", visible);
    $("pane-right").classList.toggle("hidden", !visible);
    $("splitter-panes").classList.toggle("hidden", !visible);
    applyPaneSplit(state.paneSplit);
    if (!visible) setActivePane("left");
    watchDirs();
    scheduleSaveSession();
  }

  function setPreviewVisible(visible) {
    state.showPreview = visible;
    if (!visible) {
      const videoEl = elPreviewContent.querySelector("video");
      if (videoEl && !state.previewKeepPlayingHidden) videoEl.pause();
      const audioEl = elPreviewContent.querySelector("audio");
      if (audioEl && !state.previewAudioWhenHidden) audioEl.pause();
    }
    $("btn-preview-toggle").classList.toggle("active", visible);
    $("preview-pane").classList.toggle("hidden", !visible);
    $("splitter-preview").classList.toggle("hidden", !visible);
    scheduleSaveSession();
  }

  function setShowHidden(show) {
    state.showHidden = show;
    $("btn-hidden").classList.toggle("active", show);
    refreshBothPanes(true);
    scheduleSaveSession();
  }

  // ---------------------------------------------------------------- Watcher
  function watchDirs() {
    if (watchTimer) clearTimeout(watchTimer);
    watchTimer = setTimeout(() => {
      watchTimer = null;
      const paths = [];
      const l = activeTab("left");
      const netOk = (p) => state.refreshIncludeNetwork !== false || !p.startsWith("\\");
      if (l && netOk(l.path)) paths.push(l.path);
      if (state.splitView) {
        const r = activeTab("right");
        if (r && netOk(r.path)) paths.push(r.path);
      }
      invoke("watch_dirs", { paths }).catch(() => {});
    }, 120);
  }

  let transferInFlight = false;

  function scheduleAutoRefresh() {
    if (state.autoRefresh === false) return;
    if (Date.now() < suppressAutoRefreshUntil) return;
    if (!$("modal-backdrop").classList.contains("hidden")) return;
    if (autoRefreshTimer) clearTimeout(autoRefreshTimer);
    // If the user navigates while the debounce runs, the refresh must not
    // navigate the pane back to the directory it saw earlier.
    const leftAt = activeTab("left")?.path || "";
    const rightAt = activeTab("right")?.path || "";
    autoRefreshTimer = setTimeout(() => {
      autoRefreshTimer = null;
      if ((activeTab("left")?.path || "") !== leftAt) return;
      if ((activeTab("right")?.path || "") !== rightAt) return;
      if (state.refreshDuringOps === false && transferInFlight) return;
      if (document.querySelector(".inline-rename")) return;
      refreshBothPanes(true);
    }, 350);
  }

  onEvent("dir-changed", () => scheduleAutoRefresh());

  onEvent("transfer", (ev) => {
    if (!ev) return;
    transferInFlight = ev.kind === "progress";
    if (ev.kind === "conflict") {
      if (ev.requestId != null) {
        (state._answeredConflicts ||= new Set());
        if (state._answeredConflicts.has(ev.requestId)) return;
        state._answeredConflicts.add(ev.requestId);
        setTimeout(() => state._answeredConflicts?.delete(ev.requestId), 60000);
      }
      const jobMode = state._jobModes?.[ev.id];
      const modeAllowsRepeat =
        jobMode !== "copy" || state.foCustomCopyAllCopy !== false;
      const modeAllowsRepeatMove =
        jobMode !== "move" || state.foCustomCopyAllMove !== false;
      if (
        state.foDefaultRepeat &&
        state._lastConflictAction &&
        state.foCustomCopyUse &&
        modeAllowsRepeat &&
        modeAllowsRepeatMove
      ) {
        invoke("resolve_conflict", {
          requestId: ev.requestId,
          conflict: state._lastConflictAction || "replace",
          renameTo: null,
        }).catch(() => {});
        return;
      }
      conflictModal(ev.conflicts || []).then((choice) => {
        if (!choice) {
          invoke("cancel_transfer").catch(() => {});
          return;
        }
        if (choice.conflict) state._lastConflictAction = choice.conflict;
        const action = choice.renameTo ? "keepBoth" : choice.conflict;
        invoke("resolve_conflict", {
          requestId: ev.requestId,
          conflict: action,
          renameTo: choice.renameTo || null,
        }).catch(() => {});
      });
      return;
    }
    const bar = $("transfer-progress");
    const text = $("status-transfer");
    const cancel = $("btn-cancel-transfer");
    const pause = $("btn-pause-transfer");
    const suppressTs = ev.id ? state._suppressProgressJobs?.get(ev.id) : undefined;
    if (suppressTs && Date.now() - suppressTs > 600000)
      state._suppressProgressJobs.delete(ev.id);
    if (
      ev.kind === "progress" &&
      suppressTs &&
      Date.now() - suppressTs <= 600000
    ) {
      bar.classList.add("hidden");
      text.classList.add("hidden");
      return;
    }
    if (ev.kind === "progress") {
      bar.classList.remove("hidden");
      text.classList.remove("hidden");
      cancel.classList.remove("hidden");
      cancel.disabled = false;
      pause.classList.remove("hidden");
      const ratio =
        ev.bytesTotal > 0
          ? ev.bytesDone / ev.bytesTotal
          : ev.totalItems
            ? ev.doneItems / ev.totalItems
            : 0;
      const pct = Math.min(100, Math.round(ratio * 100));
      bar.value = pct;
      const verb = ev.mode === "move" ? "Перемещение" : "Копирование";
      text.textContent = `${verb} ${pct}%: ${ev.doneItems}/${ev.totalItems} • ${formatBytes(ev.bytesDone)}${ev.bytesTotal ? " / " + formatBytes(ev.bytesTotal) : ""}`;
      text.title = ev.current || "";
    } else {
      if (ev.id) state._suppressProgressJobs?.delete(ev.id);
      if (ev.id && state._jobModes) delete state._jobModes[ev.id];
      bar.classList.add("hidden");
      text.classList.add("hidden");
      cancel.classList.add("hidden");
      cancel.disabled = false;
      pause.classList.add("hidden");
      pause.textContent = "⏸";
      pause.classList.remove("active");
      state.queuePaused = false;
      text.title = "";
      if (ev.kind === "finished") {
        const extras = [];
        if (ev.replaced) extras.push(`заменено: ${ev.replaced}`);
        if (ev.renamed) extras.push(`переименовано: ${ev.renamed}`);
        if (ev.skipped) extras.push(`пропущено: ${ev.skipped}`);
        const suffix = extras.length ? " • " + extras.join(" • ") : "";
        if (ev.cancelled) {
          toast(`Операция отменена: ${ev.processed} обработано${suffix}`, "", 2600);
        } else if (ev.errors && ev.errors.length) {
          toast(
            `Готово с ошибками: ${ev.processed} ok, ${ev.errors.length} ошибок${suffix}`,
            "error",
            4000
          );
        } else {
          toast(`Готово: ${ev.processed} элемент(ов)${suffix}`, "ok", 2000);
        }
      } else if (ev.kind === "failed") {
        toast(ev.error || "Операция не удалась", "error", 4000);
      }
      suppressAutoRefreshUntil = Date.now() + 1500;
      refreshBothPanes(true);
    }
  });

  onEvent("refresh-all", () => refreshBothPanes(true));
  onEvent("shell-rename", () => renameSelected());
  onEvent("shell-created", async (ev) => {
    const createdPath = ev?.path;
    if (!createdPath) return;
    const paneName = state.activePane;
    const tab = activeTab(paneName);
    if (!tab) return;
    await navigatePane(paneName, tab.path, false, { resetScroll: false });
    if (focusAndRevealPath(paneName, createdPath)) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          focusAndRevealPath(paneName, createdPath);
          startInlineRename(createdPath);
        });
      });
    }
  });
  onEvent("agent-navigate", async (ev) => {
    try {
      if (ev?.fromSecondInstance && state.cliPathNewTab)
        openInNewTab(state.activePane, ev.path);
      else if (ev?.path) await navigatePane(ev.pane || state.activePane, ev.path, true);
    } catch (err) {
      toast("agent-navigate: " + err.message, "error", 8000);
    }
  });

  window.addEventListener("error", (e) => {
    toast("JS error: " + e.message, "error", 8000);
  });
  window.addEventListener("unhandledrejection", (e) => {
    const reason = e.reason;
    toast("JS error: " + (reason?.message || String(reason)), "error", 8000);
  });

  // ---------------------------------------------------------------- Tree
  const QA_ICONS = {
    home: "i-home",
    desktop: "i-desktop",
    downloads: "i-download",
    documents: "i-file",
    pictures: "i-image",
    music: "i-music",
    videos: "i-video",
  };

  function pathChain(path) {
    const raw = String(path || "");
    const isUnc = raw.startsWith("\\\\") || raw.startsWith("//");
    const parts = raw.split(/[\\/]/).filter(Boolean);
    const out = [];
    let acc = "";
    parts.forEach((part, index) => {
      if (isUnc && index === 0) acc = "\\\\" + part;
      else if (isUnc && index === 1) acc = acc + "\\" + part;
      else acc = index === 0 ? part + "\\" : acc.replace(/[\\/]$/, "") + "\\" + part;
      out.push(acc);
    });
    return out;
  }

  let revealedTreePath = "";

  // Expands and loads the tree branch leading to `path` so the current folder
  // is always visible in the tree (both normal and mini tree modes), unless
  // the user disabled automatic tree expansion to the active folder.
  async function ensureTreeBranch(path) {
    if (!path) return;
    if (state.startupExpandTree === false) {
      renderTree();
      return;
    }
    if (path !== revealedTreePath) {
      revealedTreePath = path;
      for (const dir of pathChain(path)) {
        state.treeExpanded.add(dir);
        if (!state.treeChildren.has(dir)) {
          try {
            const res = await invoke("list_dir", {
              path: dir,
              showHidden: state.showHidden,
              sortField: "name",
              sortOrder: "asc",
            });
            state.treeChildren.set(
              dir,
              res.entries.filter((e) => e.isDir)
            );
          } catch (_) {
            // leave uncached: a later expand retries the load
          }
        }
      }
    }
    renderTree();
  }

  function setMiniTree(on) {
    state.miniTree = !!on;
    $("btn-mini-tree").classList.toggle("active", state.miniTree);
    scheduleSaveSession();
    if (state.miniTree) ensureTreeBranch(activeTab()?.path || "");
    else renderTree();
  }

  function expandAlias(path) {
    const match = String(path).match(/^([^\\/:*?"<>|\s]+)(.*)$/);
    if (!match) return path;
    const key = match[1].toLowerCase();
    const hit = Object.keys(state.aliases).find((k) => k.toLowerCase() === key);
    if (!hit) return path;
    const rest = match[2].replace(/^[\\/]+/, "");
    return rest ? joinPath(state.aliases[hit], rest) : state.aliases[hit];
  }

  function favoriteLabel(path) {
    const key = Object.keys(state.favoriteLabels).find(
      (k) => k.toLowerCase() === String(path).toLowerCase()
    );
    return key ? state.favoriteLabels[key] : "";
  }

  async function setFavoriteLabel(path, reset = false) {
    if (reset) {
      for (const key of Object.keys(state.favoriteLabels)) {
        if (key.toLowerCase() === path.toLowerCase()) delete state.favoriteLabels[key];
      }
      renderTree();
      scheduleSaveSession();
      return;
    }
    const label = await modalPrompt("Подпись в избранном", favoriteLabel(path) || baseName(path));
    if (label === null) return;
    for (const key of Object.keys(state.favoriteLabels)) {
      if (key.toLowerCase() === path.toLowerCase()) delete state.favoriteLabels[key];
    }
    if (label) state.favoriteLabels[path] = label;
    renderTree();
    scheduleSaveSession();
  }

  function renderTree() {
    elTreeRoot.innerHTML = "";

    if (state.miniTree) {
      const current = activeTab()?.path || "";
      const rootPath = pathChain(current)[0] || "";
      const drive = state.drives.find(
        (d) => d.path.toLowerCase() === rootPath.toLowerCase()
      );
      renderTreeNode(
        {
          name: drive ? drive.name : rootPath,
          path: drive ? drive.path : rootPath,
          free: drive ? drive.freeBytes : undefined,
        },
        0
      );
      applyTreeFilter();
      return;
    }

    const renderers = {
      catalog: () => {
        if (state.featCatalog === false) return;
        renderTreeSection("catalog", "Каталог", () => {
          state.catalog.forEach((category) => renderCatalogCategory(category));
        });
      },
      paper: () =>
        renderTreeSection("paper", "Бумажные папки", () => {
          state.paperFolders.forEach((folder) =>
            renderTreeNode(
              {
                name: folder.name,
                path: `paper://${folder.id}`,
                icon: "i-file",
                paperId: folder.id,
              },
              0
            )
          );
        }),
      favorites: () =>
        renderTreeSection("favorites", "Избранное", () => {
          state.favorites.forEach((path) =>
            renderTreeNode(
              { name: favoriteLabel(path) || baseName(path), path, icon: "i-star" },
              0
            )
          );
        }),
      quick: () =>
        renderTreeSection("quick", "Quick Access", () => {
          if (state.quickAccess.length) {
            state.quickAccess.forEach((f) =>
              renderTreeNode(
                { name: f.name, path: f.path, icon: QA_ICONS[f.kind] || "i-folder" },
                0
              )
            );
          } else if (state.homeDir) {
            const quick = [
              ["i-home", "Домашняя папка", state.homeDir],
              ["i-desktop", "Рабочий стол", joinPath(state.homeDir, "Desktop")],
              ["i-download", "Загрузки", joinPath(state.homeDir, "Downloads")],
              ["i-file", "Документы", joinPath(state.homeDir, "Documents")],
              ["i-image", "Изображения", joinPath(state.homeDir, "Pictures")],
              ["i-music", "Музыка", joinPath(state.homeDir, "Music")],
              ["i-video", "Видео", joinPath(state.homeDir, "Videos")],
            ];
            quick.forEach(([icon, name, path]) => renderTreeNode({ name, path, icon }, 0));
          }
        }),
      recent: () =>
        renderTreeSection("recent", "Недавние", () => {
          state.recent.slice(0, 10).forEach((path) =>
            renderTreeNode({ name: baseName(path) || path, path, icon: "i-clock" }, 0)
          );
        }),
      drives: () =>
        renderTreeSection("drives", "Диски", () => {
          state.drives.forEach((d) =>
            renderTreeNode({ name: d.name, path: d.path, free: d.freeBytes }, 0)
          );
        }),
    };
    for (const key of state.treeOrder) {
      if (renderers[key]) renderers[key]();
    }
    applyTreeFilter();
  }

  // Hides tree rows that do not match the quick filter, keeping the ancestors
  // of matching rows visible.
  function applyTreeFilter() {
    const query = String(state.treeFilter || "").trim().toLowerCase();
    const rows = [...elTreeRoot.querySelectorAll(".tree-row")];
    if (!query) {
      rows.forEach((row) => (row.style.display = ""));
      return;
    }
    const depths = rows.map((row) => parseInt(row.style.paddingLeft, 10) || 0);
    const keep = rows.map(
      (row) => (row.querySelector(".tree-name")?.textContent || "").toLowerCase().includes(query)
    );
    for (let i = 0; i < rows.length; i++) {
      if (!keep[i]) continue;
      let depth = depths[i];
      for (let j = i - 1; j >= 0 && depth > 0; j--) {
        if (depths[j] < depth) {
          keep[j] = true;
          depth = depths[j];
        }
      }
    }
    rows.forEach((row, i) => (row.style.display = keep[i] ? "" : "none"));
  }

  function renderTreeSection(key, title, renderRows) {
    if (state.treeSections[key] === false) return;
    const collapsed = !!state.treeCollapsed[key];
    const cap = document.createElement("div");
    cap.className = "tree-caption";
    cap.textContent = (collapsed ? "▸ " : "▾ ") + title;
    cap.addEventListener("click", () => {
      state.treeCollapsed[key] = !collapsed;
      renderTree();
      scheduleSaveSession();
    });
    cap.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      renderContextMenu(
        [
          {
            label: collapsed ? "Развернуть секцию" : "Свернуть секцию",
            action: () => {
              state.treeCollapsed[key] = !collapsed;
              renderTree();
              scheduleSaveSession();
            },
          },
          {
            label: "Скрыть секцию",
            action: () => {
              state.treeSections[key] = false;
              renderTree();
              scheduleSaveSession();
            },
          },
          { sep: true },
          { label: "Обновить дерево", action: refreshTree },
        ],
        e.clientX,
        e.clientY
      );
    });
    elTreeRoot.appendChild(cap);
    if (!collapsed) renderRows();

    cap.draggable = true;
    cap.dataset.section = key;
    cap.title = "Перетащите, чтобы изменить порядок секций";
    cap.addEventListener("dragstart", (e) => {
      treeSectionDrag = key;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", key);
      cap.classList.add("dragging");
    });
    cap.addEventListener("dragend", () => {
      treeSectionDrag = null;
      cap.classList.remove("dragging");
      document
        .querySelectorAll(".tree-caption.drop-before, .tree-caption.drop-after")
        .forEach((c) => c.classList.remove("drop-before", "drop-after"));
    });
    cap.addEventListener("dragover", (e) => {
      if (!treeSectionDrag || treeSectionDrag === key) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const rect = cap.getBoundingClientRect();
      const before = e.clientY < rect.top + rect.height / 2;
      cap.classList.toggle("drop-before", before);
      cap.classList.toggle("drop-after", !before);
    });
    cap.addEventListener("dragleave", () => {
      cap.classList.remove("drop-before", "drop-after");
    });
    cap.addEventListener("drop", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const before = cap.classList.contains("drop-before");
      const source = treeSectionDrag || e.dataTransfer.getData("text/plain");
      treeSectionDrag = null;
      cap.classList.remove("drop-before", "drop-after");
      reorderTreeSection(source, key, before);
    });
  }

  function reorderTreeSection(source, target, before) {
    if (!source || source === target) return;
    const order = state.treeOrder.filter((key) => key !== source);
    const index = order.indexOf(target);
    if (index < 0) return;
    order.splice(before ? index : index + 1, 0, source);
    state.treeOrder = order;
    renderTree();
    scheduleSaveSession();
  }

  async function renameTreeFolder(path) {
    const current = baseName(path);
    const name = await modalPrompt("Переименовать папку", current);
    if (!name || name === current) return;
    try {
      await invoke("rename_item", { path, newName: name });
      refreshTree();
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function newFolderIn(parent) {
    const name = await modalPrompt("Имя новой папки", "Новая папка");
    if (!name) return;
    try {
      await invoke("create_dir", { parent, name });
      refreshTree();
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function deleteTreeFolder(path) {
    const ok = await modalConfirm("Удалить в корзину", `Удалить «${baseName(path)}»?`);
    if (!ok) return;
    try {
      await invoke("delete_to_trash", { paths: [path] });
      refreshTree();
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function refreshTree() {
    state.treeChildren.clear();
    renderTree();
    for (const path of Array.from(state.treeExpanded)) {
      try {
        const res = await invoke("list_dir", {
          path,
          showHidden: state.showHidden,
          sortField: "name",
          sortOrder: "asc",
        });
        state.treeChildren.set(
          path,
          res.entries.filter((x) => x.isDir)
        );
      } catch (_) {
        // leave uncached: a later expand retries the load
      }
    }
    renderTree();
    toast("Дерево обновлено", "ok", 1200);
  }

  function isFavorite(path) {
    const key = (path || "").toLowerCase();
    return state.favorites.some((p) => p.toLowerCase() === key);
  }

  function toggleFavorite(path) {
    if (!path) return;
    const key = path.toLowerCase();
    const wasFavorite = isFavorite(path);
    if (wasFavorite) {
      state.favorites = state.favorites.filter((p) => p.toLowerCase() !== key);
    } else {
      state.favorites = [path, ...state.favorites.filter((p) => p.toLowerCase() !== key)];
    }
    renderTree();
    scheduleSaveSession();
    toast(wasFavorite ? "Убрано из избранного" : "Добавлено в избранное", "ok", 1400);
  }

  function removeRecent(path) {
    const key = (path || "").toLowerCase();
    state.recent = state.recent.filter((p) => p.toLowerCase() !== key);
    renderTree();
    scheduleSaveSession();
  }

  function pushRecent(path) {
    if (!path) return;
    const key = path.toLowerCase();
    if (state.recent[0]?.toLowerCase() === key) return;
    state.recent = [path, ...state.recent.filter((p) => p.toLowerCase() !== key)].slice(0, 20);
    renderTree();
    scheduleSaveSession();
  }

  function newCatalogId() {
    return "cat_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function catalogEntries() {
    return state.catalog.flatMap((category) =>
      category.items.map((item) => ({ ...item, categoryId: category.id }))
    );
  }

  function isInCatalog(path) {
    const key = (path || "").toLowerCase();
    return catalogEntries().some((item) => item.path.toLowerCase() === key);
  }

  function ensureCatalogCategory(name = "Общее") {
    if (!state.catalog.length) {
      state.catalog.push({ id: newCatalogId(), name, items: [] });
    }
    return state.catalog[0];
  }

  function addToCatalog(path, name, isDir, categoryId) {
    if (!path || isInCatalog(path)) return;
    const category = categoryId
      ? state.catalog.find((c) => c.id === categoryId)
      : ensureCatalogCategory();
    if (!category) return;
    category.items.push({ path, name: name || baseName(path), isDir: !!isDir });
    renderTree();
    scheduleSaveSession();
  }

  function removeFromCatalog(path) {
    const key = (path || "").toLowerCase();
    for (const category of state.catalog) {
      category.items = category.items.filter((item) => item.path.toLowerCase() !== key);
    }
    renderTree();
    scheduleSaveSession();
  }

  function addCatalogCategory(name) {
    state.catalog.push({ id: newCatalogId(), name: name || "Новая категория", items: [] });
    renderTree();
    scheduleSaveSession();
  }

  function removeCatalogCategory(categoryId) {
    state.catalog = state.catalog.filter((c) => c.id !== categoryId);
    renderTree();
    scheduleSaveSession();
  }

  function addSelectionToCatalog(paneName = state.activePane, categoryId) {
    const entries = selectedEntries(paneName);
    if (entries.length) {
      entries.forEach((entry) => addToCatalog(entry.path, entry.name, entry.isDir, categoryId));
    } else {
      const tab = activeTab(paneName);
      if (tab) addToCatalog(tab.path, baseName(tab.path), true, categoryId);
    }
  }

  function renderCatalogCategory(category) {
    const key = "catalog:" + category.id;
    const collapsed = !!state.treeCollapsed[key];
    const row = document.createElement("div");
    row.className = "tree-row tree-category";
    row.dataset.categoryId = category.id;
    row.style.paddingLeft = "20px";
    row.innerHTML =
      `<span class="tree-toggle">${collapsed ? "▸" : "▾"}</span>` +
      `<svg class="icon tree-icon"><use href="#i-folder"/></svg>` +
      `<span class="tree-name">${escapeHtml(category.name)}</span>` +
      `<span class="catalog-count">${category.items.length}</span>`;
    row.querySelector(".tree-toggle").addEventListener("click", (e) => {
      e.stopPropagation();
      state.treeCollapsed[key] = !collapsed;
      renderTree();
      scheduleSaveSession();
    });
    row.addEventListener("click", () => {
      state.treeCollapsed[key] = !collapsed;
      renderTree();
      scheduleSaveSession();
    });
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      renderContextMenu(
        [
          {
            label: "Добавить текущую папку",
            action: () => {
              const tab = activeTab();
              if (tab) addToCatalog(tab.path, baseName(tab.path), true, category.id);
            },
          },
          { label: "Добавить выделенное", action: () => addSelectionToCatalog(state.activePane, category.id) },
          { sep: true },
          {
            label: "Новая категория...",
            action: async () => {
              const name = await modalPrompt("Новая категория каталога", "Категория");
              if (name) addCatalogCategory(name);
            },
          },
          {
            label: "Переименовать категорию...",
            action: async () => {
              const name = await modalPrompt("Имя категории", category.name);
              if (name) {
                category.name = name;
                renderTree();
                scheduleSaveSession();
              }
            },
          },
          { label: "Удалить категорию", action: () => removeCatalogCategory(category.id) },
        ],
        e.clientX,
        e.clientY
      );
    });
    elTreeRoot.appendChild(row);
    if (!collapsed) {
      category.items.forEach((item) =>
        renderTreeNode(
          {
            name: item.name || baseName(item.path),
            path: item.path,
            isFile: !item.isDir,
            isCatalog: true,
            icon: item.isDir ? "i-folder" : "i-file",
          },
          1
        )
      );
    }
  }

  function renderTreeNode(node, depth) {
    const row = document.createElement("div");
    const curTab = activeTab();
    const paperActive =
      node.paperId && state.panes[state.activePane].paperMode?.id === node.paperId;
    const isActive =
      paperActive ||
      (!node.paperId && curTab && curTab.path.toLowerCase() === node.path.toLowerCase());
    row.className = "tree-row" + (isActive ? " active" : "");
    row.dataset.path = node.path;
    row.style.paddingLeft = `${6 + depth * 14}px`;

    const expanded = state.treeExpanded.has(node.path);
    const icon = node.emoji
      ? `<span class="tree-emoji">${escapeHtml(node.emoji)}</span>`
      : node.icon
        ? `<svg class="icon tree-icon"><use href="#${node.icon}"/></svg>`
        : miniFolderSvg();
    const toggle = node.paperId ? "" : expanded ? "▾" : "▸";
    row.innerHTML = `<span class="tree-toggle">${toggle}</span>${icon}<span class="tree-name">${escapeHtml(node.name)}</span>`;

    if (node.free !== undefined) {
      const free = document.createElement("span");
      free.className = "drive-free";
      free.textContent = formatBytes(node.free);
      row.appendChild(free);
    }

    row.querySelector(".tree-toggle").addEventListener("click", async (e) => {
      e.stopPropagation();
      if (node.paperId) return;
      if (state.treeExpanded.has(node.path)) {
        state.treeExpanded.delete(node.path);
      } else {
        state.treeExpanded.add(node.path);
        if (!state.treeChildren.has(node.path)) {
          try {
            const res = await invoke("list_dir", {
              path: node.path,
              showHidden: state.showHidden,
              sortField: "name",
              sortOrder: "asc",
            });
            state.treeChildren.set(
              node.path,
              res.entries.filter((x) => x.isDir)
            );
          } catch (_) {
            // leave uncached: a later expand retries the load
          }
        }
      }
      renderTree();
      scheduleSaveSession();
    });

    row.addEventListener("click", () => {
      if (node.paperId) {
        openPaperFolder(node.paperId);
        return;
      }
      if (node.isFile) {
        invoke("open_external", { path: node.path }).catch((err) =>
          toast(err.message, "error")
        );
        return;
      }
      navigatePane(state.activePane, node.path, true);
    });

    row.addEventListener("dragover", (e) => {
      e.preventDefault();
      row.classList.add("drag-over");
    });
    row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
    row.addEventListener("drop", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      row.classList.remove("drag-over");
      if (node.paperId) {
        const paths = extractDropPaths(e);
        if (paths.length) addPathsToPaperFolder(node.paperId, paths);
        return;
      }
      await handleDropInto(node.path, e.ctrlKey, e);
    });

    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (node.paperId) {
        renderContextMenu(
          [
            { label: "Открыть", action: () => openPaperFolder(node.paperId) },
            { label: "Переименовать...", action: () => renamePaperFolder(node.paperId) },
            {
              label: "Добавить текущую папку",
              action: () =>
                addPathsToPaperFolder(
                  node.paperId,
                  [activeTab()?.path].filter(Boolean)
                ),
            },
            { sep: true },
            { label: "Удалить коллекцию", action: () => removePaperFolder(node.paperId) },
          ],
          e.clientX,
          e.clientY
        );
        return;
      }
      const items = [
        {
          label: isFavorite(node.path) ? "Убрать из избранного" : "Добавить в избранное",
          action: () => toggleFavorite(node.path),
        },
        {
          label: isInCatalog(node.path) ? "Убрать из каталога" : "Добавить в каталог",
          action: () =>
            isInCatalog(node.path)
              ? removeFromCatalog(node.path)
              : addToCatalog(node.path, node.name, !node.isFile),
        },
        { label: "Открыть в новой вкладке", action: () => openInNewTab(state.activePane, node.path) },
        { label: "Открыть в другой панели", action: () => navigatePane(state.activePane === "left" ? "right" : "left", node.path, true) },
      ];
      if (state.favorites.some((f) => f.toLowerCase() === node.path.toLowerCase())) {
        items.push(
          { label: "Задать подпись...", action: () => setFavoriteLabel(node.path) },
          { label: "Сбросить подпись", action: () => setFavoriteLabel(node.path, true) }
        );
      }
      if (!node.isFile) {
        items.push(
          { sep: true },
          { label: "Переименовать...", action: () => renameTreeFolder(node.path) },
          { label: "Новая папка внутри", action: () => newFolderIn(node.path) },
          { label: "Удалить в корзину", action: () => deleteTreeFolder(node.path) }
        );
      }
      if (state.recent.some((p) => p.toLowerCase() === node.path.toLowerCase())) {
        items.push({ sep: true }, { label: "Убрать из недавних", action: () => removeRecent(node.path) });
      }
      renderContextMenu(items, e.clientX, e.clientY);
    });

    row.dataset.kind = node.paperId ? "paper" : node.isFile ? "file" : "dir";
    if (node.paperId) row.dataset.paperId = node.paperId;
    row.dataset.catalog = node.isCatalog ? "1" : "0";

    elTreeRoot.appendChild(row);

    if (expanded) {
      let children = state.treeChildren.get(node.path) || [];
      if (state.miniTree) {
        const chain = pathChain(activeTab()?.path || "").map((p) => p.toLowerCase());
        const index = chain.indexOf(node.path.toLowerCase());
        const next = index >= 0 && index < chain.length - 1 ? chain[index + 1] : null;
        if (next) children = children.filter((c) => c.path.toLowerCase() === next);
      }
      children.forEach((c) =>
        renderTreeNode({ name: c.name, path: c.path, emoji: c.icon }, depth + 1)
      );
    }
  }

  // ---------------------------------------------------------------- User commands
  const HOTKEY_ACTIONS = [
    ["refresh", "Обновить панели"],
    ["new-folder", "Новая папка"],
    ["new-file", "Новый файл"],
    ["new-tab", "Новая вкладка"],
    ["close-tab", "Закрыть вкладку"],
    ["toggle-preview", "Панель предпросмотра"],
    ["toggle-split", "Две панели"],
    ["toggle-hidden", "Скрытые файлы"],
    ["toggle-theme", "Сменить тему"],
    ["invert-selection", "Инвертировать выделение"],
    ["reopen-tab", "Восстановить закрытую вкладку"],
    ["open-settings", "Настройки"],
  ];

  function comboFromEvent(e) {
    if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) return null;
    const parts = [];
    if (e.ctrlKey) parts.push("Ctrl");
    if (e.altKey) parts.push("Alt");
    if (e.shiftKey) parts.push("Shift");
    let key = e.key;
    if (key === " ") key = "Space";
    if (key.length === 1) key = key.toUpperCase();
    parts.push(key);
    return parts.join("+");
  }

  // `input <var> <prompt>` asks the user first; the answers are then available
  // as {var} placeholders while planning the rest of the script.
  async function collectScriptInputs(body) {
    const inputVars = {};
    for (const raw of String(body || "").split(/\r?\n/)) {
      const match = raw.trim().match(/^input\s+(\w+)\s+(.+)$/i);
      if (!match) continue;
      const value = await modalPrompt(stripQuotes(match[2]), inputVars[match[1]] || "");
      if (value === null) return null;
      inputVars[match[1]] = value;
    }
    return inputVars;
  }

  async function runScriptBody(body) {
    const inputVars = await collectScriptInputs(body);
    if (inputVars === null) {
      toast("Скрипт отменён", "", 1200);
      return;
    }
    const plan = planUserScript(body, activePaneState().entries, {
      dir: activeTab()?.path || "",
      selection: new Set(activePaneState().selected),
      vars: inputVars,
    });
    if (!plan.actions.length) {
      toast(plan.errors.join("; ") || "Нет действий", "error", 3000);
      return;
    }
    const lines = await executeUserScript(plan);
    toast(lines.join("  "), "", 3000);
  }

  function runHotkeyAction(actionId) {
    if (actionId.startsWith("script:")) {
      const script = state.scripts.find((s) => s.id === actionId.slice(7));
      if (script) runScriptBody(script.body);
      return;
    }
    switch (actionId) {
      case "refresh":
        refreshBothPanes(false);
        break;
      case "new-folder":
        newFolder();
        break;
      case "new-file":
        newFile();
        break;
      case "new-tab":
        newTab(state.activePane);
        break;
      case "close-tab":
        closeActiveTab(state.activePane);
        break;
      case "toggle-preview":
        setPreviewVisible(!state.showPreview);
        break;
      case "toggle-split":
        setSplitView(!state.splitView);
        break;
      case "toggle-hidden":
        setShowHidden(!state.showHidden);
        break;
      case "toggle-theme":
        toggleTheme();
        break;
      case "invert-selection":
        invertSelection();
        break;
      case "reopen-tab":
        reopenClosedTab();
        break;
      case "open-settings":
        openSettings();
        break;
      default:
        break;
    }
  }

  const stripQuotes = (value) => value.trim().replace(/^"|"$/g, "");

  function toolbarActionMeta(actionId) {
    if (actionId.startsWith("script:")) {
      const script = state.scripts.find((s) => "script:" + s.id === actionId);
      return script ? { id: actionId, label: "Скрипт: " + script.name } : null;
    }
    const hit = HOTKEY_ACTIONS.find(([id]) => id === actionId);
    return hit ? { id: actionId, label: hit[1] } : null;
  }

  const TOOLBAR_ICONS = {
    refresh: "i-refresh",
    "new-folder": "i-new-folder",
    "new-file": "i-file",
    "new-tab": "i-split",
    "close-tab": "i-delete",
    "toggle-preview": "i-preview",
    "toggle-split": "i-split",
    "toggle-hidden": "i-eye",
    "toggle-theme": "i-ai",
    "open-settings": "i-gear",
  };

  function renderCustomToolbar() {
    const host = $("custom-toolbar");
    if (!host) return;
    host.innerHTML = "";
    for (const item of state.customToolbar) {
      const meta = toolbarActionMeta(item.actionId);
      if (!meta) continue;
      const btn = document.createElement("button");
      btn.title = meta.label;
      if (item.actionId.startsWith("script:")) {
        btn.textContent = "⚡";
      } else {
        const icon = TOOLBAR_ICONS[item.actionId];
        btn.innerHTML = icon ? `<svg class="icon"><use href="#${icon}"/></svg>` : "★";
      }
      btn.addEventListener("click", () => runHotkeyAction(item.actionId));
      host.appendChild(btn);
    }
  }

  let paletteItems = [];
  let paletteIndex = 0;

  async function openOpenWithMenu(anchorEl) {
    const entry = selectedEntries()[0] || selectedEntry();
    if (!entry) {
      toast("Выберите файл", "error", 1500);
      return;
    }
    let apps = [];
    try {
      apps = (await invoke("open_with_apps", { path: entry.path })).apps || [];
    } catch (_) {}
    const items = apps.slice(0, 12).map((a) => ({
      label: a.label,
      action: () =>
        invoke("run_with", { program: a.command, path: entry.path }).catch((e) =>
          toast(e.message, "error")
        ),
    }));
    items.push(
      { sep: true },
      {
        label: "Открыть с помощью... (системный диалог)",
        action: () =>
          invoke("open_with", { path: entry.path }).catch((e) => toast(e.message, "error")),
      }
    );
    const r = anchorEl.getBoundingClientRect();
    renderContextMenu(items, r.left, r.bottom + 2);
  }

  async function openRecentLocationsMenu(anchorEl) {
    const paths = state.recent || [];
    if (!paths.length) {
      toast("Нет недавних мест", "error", 1500);
      return;
    }
    let existing = new Set(paths);
    try {
      const res = await invoke("entries_for_paths", { paths });
      existing = new Set((res.entries || []).map((e) => e.path));
    } catch (_) {}
    const items = paths.map((p) => ({
      label: existing.has(p) ? p : "? " + p,
      action: () => navigatePane(state.activePane, p, true),
    }));
    const r = anchorEl.getBoundingClientRect();
    renderContextMenu(items, r.left, r.bottom + 2);
  }

  function openGoMenu(anchorEl, paneName = state.activePane) {
    const items = [];
    for (const qa of state.quickAccess || []) {
      if (!qa?.path) continue;
      items.push({
        label: qa.name || qa.path,
        action: () => navigatePane(paneName, qa.path, true),
      });
    }
    if (items.length) items.push({ sep: true });
    for (const d of state.drives || []) {
      const label = d.label ? `${d.path} - ${d.label}` : d.path;
      items.push({ label, action: () => navigatePane(paneName, d.path, true) });
    }
    items.push(
      { sep: true },
      { label: "Корзина...", action: openRecycleDialog }
    );
    const r = anchorEl.getBoundingClientRect();
    renderContextMenu(items, r.left, r.bottom + 2);
  }

  async function copySelectedSizeBytes() {
    const entry = selectedEntries()[0] || selectedEntry();
    if (!entry || entry.isDir) {
      toast("Выберите файл", "error", 1500);
      return;
    }
    await copyTextToClipboard(String(entry.size));
    toast(`Размер скопирован: ${entry.size} байт`, "ok", 1600);
  }

  async function appendToFilenames(kind) {
    const sel = selectedEntries();
    if (!sel.length) {
      toast("Выделите файлы", "error", 1500);
      return;
    }
    let doneCount = 0;
    const errs = [];
    for (const entry of sel) {
      let suffix = "";
      if (kind === "date") {
        if (!entry.modifiedMs) continue;
        const d = new Date(entry.modifiedMs);
        const pad = (n) => String(n).padStart(2, "0");
        suffix = ` ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      } else {
        if (entry.isDir) continue;
        try {
          const meta = await invoke("file_meta", { path: entry.path });
          if (meta?.width && meta?.height) suffix = ` ${meta.width}x${meta.height}`;
        } catch (_) {}
      }
      if (!suffix) continue;
      const dot = entry.name.lastIndexOf(".");
      const newName =
        dot > 0 ? entry.name.slice(0, dot) + suffix + entry.name.slice(dot) : entry.name + suffix;
      try {
        await invoke("rename_item", { path: entry.path, newName });
        doneCount++;
      } catch (err) {
        errs.push(err.message);
      }
    }
    if (doneCount) refreshBothPanes(true);
    toast(
      errs.length
        ? `Переименовано: ${doneCount}, ошибок: ${errs.length}`
        : `Переименовано: ${doneCount}`,
      errs.length ? "error" : "ok",
      2200
    );
  }

  let findSyncTimer = null;

  function toggleFindPanel(force) {
    const open = force !== undefined ? force : !state.findPanelOpen;
    state.findPanelOpen = open;
    $("find-panel").classList.toggle("hidden", !open);
    $("btn-find-panel")?.classList.toggle("active", open);
    if (open) {
      const loc = $("find-location");
      if (!loc.value.trim() || state.findAutoSync)
        loc.value = activeTab(state.activePane)?.path || loc.value;
    }
    scheduleSaveSession();
  }

  function maybeSyncFindPanel(path) {
    if (!state.findPanelOpen || !state.findAutoSync) return;
    $("find-location").value = path;
    if (findSyncTimer) clearTimeout(findSyncTimer);
    findSyncTimer = setTimeout(() => runFindFiles(), 350);
  }

  function foldDiacritics(s, ignore) {
    return ignore
      ? s.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      : s;
  }

  function resetFindFilters() {
    $("find-name").value = "";
    $("find-mode").value = "standard";
    $("find-types").value = "all";
    $("find-matchcase").checked = false;
    $("find-diacritics").checked = true;
    $("find-invert").checked = false;
    $("find-hidden").checked = false;
    $("find-subfolders").checked = true;
    $("find-follow-links").checked = false;
    $("find-autosync").checked = false;
    state.findAutoSync = false;
    $("find-location").value = activeTab(state.activePane)?.path || "";
    $("find-min-size").value = "";
    $("find-max-size").value = "";
    $("find-after").value = "";
    $("find-before").value = "";
    ["r", "h", "s", "a"].forEach((k) => ($("find-attr-" + k).checked = false));
    $("find-tag").value = "";
    $("find-content-pattern").value = "";
    $("find-content-exts").value = "";
    $("find-excluded").value = "";
    $("find-use-name").checked = true;
    ["size", "date", "attrs", "tags", "contents", "dupes", "excluded"].forEach(
      (k) => ($("find-use-" + k).checked = false)
    );
  }

  async function runFindFiles() {
    const paneName = state.activePane;
    const pane = state.panes[paneName];
    const findToken = (pane.findToken = (pane.findToken || 0) + 1);
    if (state.findShowResultsIn === "locked-tab") ensureSearchResultsTab(paneName);
    const location = $("find-location").value.trim() || activeTab(paneName)?.path || "";
    if (!location) {
      toast("Не указано расположение для поиска", "error", 1800);
      return;
    }
    const useName = $("find-use-name").checked;
    const useSize = $("find-use-size").checked;
    const useDate = $("find-use-date").checked;
    const useAttrs = $("find-use-attrs").checked;
    const useTags = $("find-use-tags").checked;
    const useContents = $("find-use-contents").checked;
    const useDupes = $("find-use-dupes").checked;
    const useExcluded = $("find-use-excluded").checked;
    const pattern = $("find-name").value.trim();
    const mode = $("find-mode").value;
    const matchCase = $("find-matchcase").checked;
    const ignoreDia = $("find-diacritics").checked;
    const invert = $("find-invert").checked;
    const findHidden = $("find-hidden").checked;
    const includeSub = $("find-subfolders").checked;
    const typePresets = {
      images: ["jpg", "jpeg", "jfif", "png", "gif", "bmp", "webp", "ico", "svg"],
      audio: ["mp3", "wav", "ogg", "flac", "m4a"],
      video: ["mp4", "mkv", "avi", "mov", "wmv", "webm", "m4v", "ts"],
      docs: ["txt", "md", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt"],
    };
    const extensions = typePresets[$("find-types").value] || [];
    const unitMul = (sel) => ({ b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 })[$(sel).value] || 1;
    let minSize = null;
    let maxSize = null;
    if (useSize) {
      const mn = parseFloat($("find-min-size").value);
      if (Number.isFinite(mn)) minSize = Math.round(mn * unitMul("find-min-size-unit"));
      const mx = parseFloat($("find-max-size").value);
      if (Number.isFinite(mx)) maxSize = Math.round(mx * unitMul("find-max-size-unit"));
    }
    let afterMs = null;
    let beforeMs = null;
    if (useDate) {
      const a = $("find-after").value;
      if (a) afterMs = new Date(a).getTime();
      const b = $("find-before").value;
      if (b) beforeMs = new Date(b).getTime();
    }
    try {
      let entries;
      if (useDupes) {
        const res = await invoke("find_duplicates", {
          root: location,
          pattern: "",
          extensions,
          maxResults: 10000,
          maxDepth: includeSub ? 128 : 0,
          showHidden: findHidden,
          matchCase,
          maxGroups: 500,
          minSize,
          maxSize,
          modifiedAfterMs: afterMs,
          modifiedBeforeMs: beforeMs,
        });
        const paths = [...new Set((res.groups || []).flatMap((g) => (g.files || []).map((f) => f.path)))];
        entries = paths.length
          ? (await invoke("entries_for_paths", { paths })).entries || []
          : [];
      } else if (useContents) {
        const cpat = $("find-content-pattern").value.trim();
        if (!cpat) {
          toast("Укажите образец для поиска по содержимому", "error", 2000);
          return;
        }
        const cext = $("find-content-exts").value
          .split(",")
          .map((s) => s.trim().replace(/^\./, ""))
          .filter(Boolean);
        const cres = await invoke("search_contents", {
          root: location,
          pattern: cpat,
          extensions: cext,
          maxResults: 2000,
          maxFiles: 50000,
          maxDepth: includeSub ? 128 : 0,
          maxDurationMs: 30000,
          showHidden: findHidden,
          matchCase,
        });
        const cpaths = [...new Set((cres.matches || []).map((m) => m.path))];
        entries = cpaths.length
          ? (await invoke("entries_for_paths", { paths: cpaths })).entries || []
          : [];
      } else {
        const simpleBackend =
          useName &&
          mode === "standard" &&
          !ignoreDia &&
          !invert &&
          !/[*?]/.test(pattern) &&
          !pattern.startsWith("re:");
        const res = await invoke("search_files", {
          root: location,
          pattern: simpleBackend ? pattern : "",
          extensions,
          maxResults: 10000,
          maxDepth: includeSub ? 128 : 0,
          showHidden: findHidden,
          matchCase,
          minSize,
          maxSize,
          modifiedAfterMs: afterMs,
          modifiedBeforeMs: beforeMs,
          followLinks: $("find-follow-links").checked,
        });
        entries = res.entries || [];
      }

      // JS post-filters (name modes the backend cannot express, attrs, tags, excluded)
      if (useName && pattern) {
        const fold = (s) => foldDiacritics(matchCase ? s : s.toLowerCase(), ignoreDia);
        entries = entries.filter((entry) => {
          const hayRaw = mode === "path" ? entry.path : entry.name;
          let m;
          if (mode === "words") {
            m = fold(hayRaw)
              .split(/[^a-z0-9\u0400-\u04ff]+/i)
              .filter(Boolean)
              .includes(fold(pattern).trim());
          } else if (mode === "path") {
            m = fold(hayRaw).includes(fold(pattern));
          } else if (pattern.startsWith("re:")) {
            try {
              m = new RegExp(pattern.slice(3), matchCase ? "" : "i").test(entry.name);
            } catch (_) {
              m = false;
            }
          } else if (/[*?]/.test(pattern)) {
            m = globMatch(pattern, entry.name);
          } else {
            m = fold(entry.name).includes(fold(pattern));
          }
          return invert ? !m : m;
        });
      }
      if (useSize)
        entries = entries.filter(
          (e) =>
            e.isDir ||
            ((minSize == null || e.size >= minSize) && (maxSize == null || e.size <= maxSize))
        );
      if (useDate)
        entries = entries.filter(
          (e) =>
            e.isDir ||
            ((afterMs == null || (e.modifiedMs || 0) >= afterMs) &&
              (beforeMs == null || (e.modifiedMs || 0) <= beforeMs))
        );
      if (useAttrs) {
        const letters = [
          $("find-attr-r").checked ? "R" : "",
          $("find-attr-h").checked ? "H" : "",
          $("find-attr-s").checked ? "S" : "",
          $("find-attr-a").checked ? "A" : "",
        ].filter(Boolean);
        if (letters.length)
          entries = entries.filter((e) => letters.every((L) => (e.attributes || "").includes(L)));
      }
      if (useTags) {
        const want = $("find-tag").value.trim().toLowerCase();
        if (want)
          entries = entries.filter((e) =>
            (e.tags || []).some((tg) => tg.toLowerCase().includes(want))
          );
      }
      if (useExcluded) {
        const subs = $("find-excluded").value
          .split(/\r?\n/)
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        if (subs.length)
          entries = entries.filter(
            (e) => !subs.some((sub) => e.path.toLowerCase().includes(sub))
          );
      }

      if (pane.findToken !== findToken) return;
      pane.searchEntries = entries;
      pane.searchToken++;
      pane.findMode = true;
      pane.duplicatesMode = false;
      pane.paperMode = null;
      state.searchMode = true;
      renderPane(paneName);
      updateStatusBar();
      toast(`Найдено: ${entries.length}`, "ok", 1500);
    } catch (err) {
      toast("Поиск: " + err.message, "error", 3000);
    }
  }

  function openViewsMenu(anchorEl) {
    const view = state.viewMode;
    const mark = (cond) => (cond ? "✓ " : "   ");
    const zoomItem = (label, active, zoom) => ({
      label: mark(active) + label,
      action: () => {
        setViewMode("thumbs");
        applyZoom(zoom);
      },
    });
    const items = [
      {
        label: mark(view === "details" && !state.detailsWithThumbs) + "Details",
        action: () => {
          state.detailsWithThumbs = false;
          setViewMode("details");
        },
      },
      {
        label:
          mark(view === "details" && state.detailsWithThumbs) +
          "Details with Thumbnails",
        action: () => {
          state.detailsWithThumbs = true;
          setViewMode("details");
        },
      },
      { label: mark(view === "list") + "List", action: () => setViewMode("list") },
      { sep: true },
      zoomItem(
        "Small Icons",
        view === "thumbs" && Number(elZoomSlider.value) <= Math.max(96, Number(state.thSize1W) || 64),
        Math.max(96, Number(state.thSize1W) || 64)
      ),
      zoomItem(
        "Large Icons",
        view === "thumbs" && Number(elZoomSlider.value) >= Math.round(0.85 * (Number(state.thSize3W) || 300)),
        Math.max(96, Number(state.thSize3W) || 300)
      ),
      zoomItem("Small Tiles (160)", view === "thumbs" && Number(elZoomSlider.value) === 160, 160),
      zoomItem(
        "Large Tiles",
        view === "thumbs" && Number(elZoomSlider.value) === Math.max(96, Number(state.thSize2W) || 192),
        Math.max(96, Number(state.thSize2W) || 192)
      ),
      { sep: true },
      zoomItem(
        `Thumbnails #1 (${Number(state.thSize1W) || 64}x${Number(state.thSize1H) || 64})`,
        view === "thumbs" && Number(elZoomSlider.value) === Math.max(96, Number(state.thSize1W) || 64),
        Math.max(96, Number(state.thSize1W) || 64)
      ),
      zoomItem(
        `Thumbnails #2 (${Number(state.thSize2W) || 192}x${Number(state.thSize2H) || 192})`,
        view === "thumbs" && Number(elZoomSlider.value) === Math.max(96, Number(state.thSize2W) || 192),
        Math.max(96, Number(state.thSize2W) || 192)
      ),
      zoomItem(
        `Thumbnails #3 (${Number(state.thSize3W) || 300}x${Number(state.thSize3H) || 200})`,
        view === "thumbs" && Number(elZoomSlider.value) === Math.max(96, Number(state.thSize3W) || 300),
        Math.max(96, Number(state.thSize3W) || 300)
      ),
      { sep: true },
      {
        label: "Configure Thumbnails...",
        action: () => {
          openSettings();
          requestAnimationFrame(() => {
            $("set-zoom")?.scrollIntoView({ block: "center" });
          });
        },
      },
    ];
    const r = anchorEl.getBoundingClientRect();
    renderContextMenu(items, r.left, r.bottom + 2);
  }

  function paletteActions() {
    const actions = HOTKEY_ACTIONS.map(([id, label]) => ({
      label,
      run: () => runHotkeyAction(id),
    }));
    if (state.featScripting !== false) {
      for (const script of state.scripts) {
        actions.push({ label: "Скрипт: " + script.name, run: () => runScriptBody(script.body) });
      }
    }
    for (const folder of state.paperFolders) {
      actions.push({
        label: "Бумажная папка: " + folder.name,
        run: () => openPaperFolder(folder.id),
      });
    }
    actions.push(
      { label: "Поменять панели местами", run: swapPanes },
      { label: "Ветка: все файлы из подпапок", run: () => setBranchView(!state.branchView) },
      { label: "Мини-дерево", run: () => setMiniTree(!state.miniTree) },
      { label: "Синхронизация панелей", run: () => setSyncPanes(!state.syncPanes) },
      { label: "Синхр.: копировать различия слева → справа", run: () => reconcilePanes("left-to-right") },
      { label: "Синхр.: копировать различия справа → слева", run: () => reconcilePanes("right-to-left") },
      { label: "Синхр.: сравнить по содержимому", run: comparePanesByContent },
      { label: "Пакетное переименование", run: renameSelected },
      { label: "Дублировать выделенное", run: duplicateSelection },
      { label: "Разбить файл на части...", run: splitSelectedFile },
      { label: "Объединить части...", run: joinSelectedFiles },
      { label: "Корзина...", run: openRecycleDialog },
      { label: "Очистить корзину...", run: emptyRecycleBin },
      { label: "Очередь операций...", run: openQueueDialog },
      { label: "Умная сортировка...", run: openSmartSort },
      { label: "История операций...", run: showUndoHistory },
      { label: "Найти дубликаты", run: () => findDuplicates(state.activePane) },
      { label: "Хеш SHA-256 выделенного", run: () => showFileHashes("sha256") },
      { label: "Сравнить два файла...", run: compareSelectedFiles },
      { label: "Стереть выделенное без восстановления...", run: wipeSelected },
      { label: "Атрибуты и время...", run: () => { const entry = actionEntries()[0]; if (entry) openAttrsDialog(entry); } },
      { label: "Drop Stack: добавить выделенное", run: () => addToDropStack(actionEntries().map((e) => e.path)) },
      { label: "Drop Stack: очистить", run: clearDropStack },
      { label: "Сохранить выделение как бумажную папку...", run: createPaperFolderFromSelection },
      { label: "Hotlist (быстрый переход)", run: openHotlist },
      { label: "Сбросить вид этой папки", run: () => resetFolderView() },
      { label: "Сохранить список в CSV...", run: exportListingCsv },
      { label: "Переместить в новую подпапку...", run: () => moveSelectionToNewSubfolder("move") },
      { label: "Копировать в... (выбрать папку)", run: () => openHotlistForTransfer("copy") },
      { label: "Переместить в... (выбрать папку)", run: () => openHotlistForTransfer("move") },
      { label: "Выделить всё", run: selectAll },
      { label: "Выделить по маске...", run: selectByMask },
      { label: "Выделить только файлы", run: () => selectOnly("files") },
      { label: "Выделить только папки", run: () => selectOnly("dirs") },
      { label: "Снять выделение", run: clearSelection },
      { label: "Автоподбор ширины колонок", run: autofitAllColumns },
      { label: "Копировать размер файла в байтах", run: copySelectedSizeBytes },
      {
        label: "Восстановить буфер обмена из журнала...",
        run: () => openClipHistoryMenu($("btn-copy-clip")),
      },
      { label: "Дописать дату изменения к имени", run: () => appendToFilenames("date") },
      { label: "Дописать размер изображения к имени", run: () => appendToFilenames("dims") },
      { label: "Найти файлы (панель)", run: () => toggleFindPanel() }
    );
    return actions;
  }

  function renderPalette(query) {
    const q = String(query || "").trim().toLowerCase();
    const all = paletteActions();
    paletteItems = (q ? all.filter((a) => a.label.toLowerCase().includes(q)) : all).slice(0, 50);
    paletteIndex = 0;
    const list = $("palette-list");
    list.innerHTML = "";
    paletteItems.forEach((item, index) => {
      const row = document.createElement("div");
      row.className = "palette-row" + (index === 0 ? " active" : "");
      row.textContent = item.label;
      row.addEventListener("mousedown", (e) => {
        e.preventDefault();
        runPaletteItem(index);
      });
      list.appendChild(row);
    });
  }

  function highlightPalette() {
    [...$("palette-list").children].forEach((row, index) =>
      row.classList.toggle("active", index === paletteIndex)
    );
    $("palette-list").children[paletteIndex]?.scrollIntoView({ block: "nearest" });
  }

  function runPaletteItem(index) {
    const item = paletteItems[index];
    closeCommandPalette();
    if (!item) return;
    try {
      item.run();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function closeCommandPalette() {
    $("palette-backdrop").classList.add("hidden");
    $("palette-list").innerHTML = "";
    paletteItems = [];
    paletteIndex = 0;
  }

  function openCommandPalette() {
    const input = $("palette-input");
    input.value = "";
    $("palette-backdrop").classList.remove("hidden");
    renderPalette("");
    input.focus();
    input.oninput = () => renderPalette(input.value);
    input.onkeydown = (e) => {
      if (e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        paletteIndex = Math.min(paletteItems.length - 1, paletteIndex + 1);
        highlightPalette();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        paletteIndex = Math.max(0, paletteIndex - 1);
        highlightPalette();
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        runPaletteItem(paletteIndex);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeCommandPalette();
      }
    };
  }

  // ---------------------------------------------------------------- Hotlist
  let hotlistItems = [];
  let hotlistIndex = 0;
  let hotlistTransfer = null; // { mode, sources } while picking a destination

  function hotlistLocations() {
    const out = [];
    const seen = new Set();
    const push = (label, sub, path, run) => {
      const key = (path || "paper:" + label).toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ label, sub, path, run });
    };
    for (const path of state.favorites) {
      push(
        favoriteLabel(path) || baseName(path) || path,
        path,
        path,
        () => navigatePane(state.activePane, path, true)
      );
    }
    for (const path of state.recent) {
      push(baseName(path) || path, path, path, () => navigatePane(state.activePane, path, true));
    }
    for (const drive of state.drives) {
      push(drive.name, drive.path, drive.path, () => navigatePane(state.activePane, drive.path, true));
    }
    for (const folder of state.paperFolders) {
      push(
        "Бумажная: " + folder.name,
        `${folder.paths.length} элем.`,
        null,
        () => openPaperFolder(folder.id)
      );
    }
    return out;
  }

  function renderHotlist(query) {
    const q = String(query || "").trim().toLowerCase();
    let all = hotlistLocations();
    if (hotlistTransfer) all = all.filter((item) => item.path);
    hotlistItems = q
      ? all.filter((item) => (item.label + " " + item.sub).toLowerCase().includes(q))
      : all;
    hotlistIndex = 0;
    const list = $("hotlist-list");
    list.innerHTML = "";
    hotlistItems.forEach((item, index) => {
      const row = document.createElement("div");
      row.className = "palette-row" + (index === 0 ? " active" : "");
      row.innerHTML = `<span>${escapeHtml(item.label)}</span><span class="row-sub">${escapeHtml(item.sub)}</span>`;
      row.addEventListener("mousedown", (e) => {
        e.preventDefault();
        runHotlistItem(index, e.ctrlKey);
      });
      list.appendChild(row);
    });
  }

  function highlightHotlist() {
    [...$("hotlist-list").children].forEach((row, index) =>
      row.classList.toggle("active", index === hotlistIndex)
    );
    $("hotlist-list").children[hotlistIndex]?.scrollIntoView({ block: "nearest" });
  }

  function runHotlistItem(index, otherPane) {
    const item = hotlistItems[index];
    const transfer = hotlistTransfer;
    hotlistTransfer = null;
    closeHotlist();
    if (!item) return;
    if (transfer) {
      if (!item.path) return;
      transferWithConflicts(transfer.mode, transfer.sources, item.path).then(() =>
        refreshBothPanes(true)
      );
      return;
    }
    if (otherPane) setActivePane(state.activePane === "left" ? "right" : "left");
    item.run();
  }

  function closeHotlist() {
    $("hotlist-backdrop").classList.add("hidden");
    $("hotlist-list").innerHTML = "";
    hotlistItems = [];
    hotlistIndex = 0;
    hotlistTransfer = null;
  }

  function openHotlistForTransfer(mode) {
    const entries = actionEntries();
    if (!entries.length) return;
    hotlistTransfer = { mode, sources: entries.map((e) => e.path) };
    openHotlist();
  }

  function openHotlist() {
    const input = $("hotlist-input");
    input.value = "";
    input.placeholder = hotlistTransfer
      ? hotlistTransfer.mode === "move"
        ? "Переместить в..."
        : "Копировать в..."
      : "Перейти к месту (избранное, недавние, диски, коллекции)...";
    $("hotlist-backdrop").classList.remove("hidden");
    renderHotlist("");
    input.focus();
    input.oninput = () => renderHotlist(input.value);
    input.onkeydown = (e) => {
      if (e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        hotlistIndex = Math.min(hotlistItems.length - 1, hotlistIndex + 1);
        highlightHotlist();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        hotlistIndex = Math.max(0, hotlistIndex - 1);
        highlightHotlist();
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        runHotlistItem(hotlistIndex, e.ctrlKey);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeHotlist();
      }
    };
  }

  function parseUserScript(text) {
    const commands = [];
    const errors = [];
    let openIfs = 0;
    let openFors = 0;
    String(text || "")
      .split(/\r?\n/)
      .forEach((raw, index) => {
        const line = raw.trim();
        if (!line || line.startsWith("#")) return;
        let match = line.match(/^if\s+(not\s+)?(.+)$/i);
        if (match) {
          openIfs++;
          commands.push({ line: index + 1, op: "if", mask: stripQuotes(match[2]), negate: !!match[1] });
          return;
        }
        if (/^else$/i.test(line)) {
          commands.push({ line: index + 1, op: "else" });
          return;
        }
        if (/^endif$/i.test(line)) {
          openIfs--;
          commands.push({ line: index + 1, op: "endif" });
          return;
        }
        match = line.match(/^for\s+(.+)$/i);
        if (match) {
          openFors++;
          commands.push({ line: index + 1, op: "for", mask: stripQuotes(match[1]) });
          return;
        }
        if (/^endfor$/i.test(line)) {
          openFors--;
          commands.push({ line: index + 1, op: "endfor" });
          return;
        }
        match = line.match(/^on\s+error\s+(stop|continue)$/i);
        if (match) {
          commands.push({ line: index + 1, op: "onerror", mode: match[1].toLowerCase() });
          return;
        }
        match = line.match(/^log\s+(.+)$/i);
        if (match) {
          commands.push({ line: index + 1, op: "log", text: stripQuotes(match[1]) });
          return;
        }
        match = line.match(/^sort\s+(\w+)(?:\s+(asc|desc))?$/i);
        if (match) {
          commands.push({
            line: index + 1,
            op: "sort",
            field: match[1].toLowerCase(),
            desc: (match[2] || "asc").toLowerCase() === "desc",
          });
          return;
        }
        match = line.match(/^set\s+(\w+)\s+(.+)$/i);
        if (match) {
          commands.push({ line: index + 1, op: "set", name: match[1], value: stripQuotes(match[2]) });
          return;
        }
        match = line.match(/^input\s+(\w+)\s+(.+)$/i);
        if (match) {
          commands.push({ line: index + 1, op: "input", name: match[1], prompt: stripQuotes(match[2]) });
          return;
        }
        match = line.match(/^(open|select|filter)\s+(.+)$/i);
        if (match) {
          commands.push({ line: index + 1, op: match[1].toLowerCase(), arg: stripQuotes(match[2]) });
          return;
        }
        match = line.match(/^(mkdir)\s+(.+)$/i);
        if (match) {
          commands.push({ line: index + 1, op: "mkdir", target: stripQuotes(match[2]) });
          return;
        }
        match = line.match(/^(goto)\s+(.+)$/i);
        if (match) {
          commands.push({ line: index + 1, op: "goto", target: stripQuotes(match[2]) });
          return;
        }
        match = line.match(/^(run)\s+(.+)$/i);
        if (match) {
          commands.push({ line: index + 1, op: "run", target: stripQuotes(match[2]) });
          return;
        }
        match = line.match(/^(delete|trash)\s+(.+)$/i);
        if (match) {
          commands.push({ line: index + 1, op: "delete", mask: stripQuotes(match[2]) });
          return;
        }
        match = line.match(/^(zip|unzip)\s+(.+?)\s+(?:->|to)\s+(.+)$/i);
        if (match) {
          commands.push({
            line: index + 1,
            op: match[1].toLowerCase(),
            mask: stripQuotes(match[2]),
            target: stripQuotes(match[3]),
          });
          return;
        }
        match = line.match(/^(copy|move|backup|rename|tag|color)\s+(.+?)\s+(?:->|to)\s+(.+)$/i);
        if (match) {
          commands.push({
            line: index + 1,
            op: match[1].toLowerCase(),
            mask: stripQuotes(match[2]),
            target: stripQuotes(match[3]),
          });
          return;
        }
        errors.push(
          `Строка ${index + 1}: ожидается "copy|move|backup|rename|tag|color|zip|unzip <маска> -> <цель>", "mkdir|goto|run <путь>", "input <имя> <подсказка>", "delete <маска>", "log <текст>", "if/else/endif" или "on error stop|continue"`
        );
      });
    if (openIfs !== 0) errors.push("Незакрытый if: не хватает endif");
    if (openFors !== 0) errors.push("Незакрытый for: не хватает endfor");
    return { commands, errors };
  }

  function resolveScriptVars(value, context) {
    const now = new Date();
    const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const time = `${String(now.getHours()).padStart(2, "0")}-${String(now.getMinutes()).padStart(2, "0")}-${String(now.getSeconds()).padStart(2, "0")}`;
    const dir = context.dir || "";
    const parent = dir
      ? dir.replace(/[\\/]+$/, "").split(/[\\/]/).slice(0, -1).join("\\")
      : "";
    return String(value || "").replace(/\{([\w-]+)\}/g, (whole, key) => {
      const lower = key.toLowerCase();
      if (lower === "dir") return dir;
      if (lower === "parent") return parent;
      if (lower === "date") return date;
      if (lower === "time") return time;
      const vars = context.vars || {};
      const hit = Object.keys(vars).find((k) => k.toLowerCase() === lower);
      return hit ? vars[hit] : whole;
    });
  }

  function scriptMatches(mask, entries, context) {
    if (mask.trim().toLowerCase() === "{selection}") {
      return entries.filter((entry) => context.selection.has(entry.path));
    }
    return entries.filter((entry) => globMatch(mask, entry.name));
  }

  function substituteLoopVars(command, vars) {
    const out = { ...command };
    for (const key of Object.keys(out)) {
      if (typeof out[key] !== "string") continue;
      out[key] = out[key].replace(
        /\{itempath\}|\{item\}|\{index\}|\{count\}/gi,
        (m) => {
          const k = m.toLowerCase();
          if (k === "{itempath}") return vars.itempath;
          if (k === "{item}") return vars.item;
          if (k === "{index}") return String(vars.index);
          return String(vars.count);
        }
      );
    }
    return out;
  }

  function expandScriptLoops(commands, entries, context) {
    const result = [];
    let index = 0;
    while (index < commands.length) {
      const command = commands[index];
      if (command.op !== "for") {
        result.push(command);
        index++;
        continue;
      }
      let depth = 1;
      let end = index + 1;
      while (end < commands.length && depth > 0) {
        if (commands[end].op === "for") depth++;
        else if (commands[end].op === "endfor") depth--;
        if (depth > 0) end++;
      }
      if (depth !== 0) {
        // Unterminated loop: the parser already reported the error.
        result.push(command);
        index++;
        continue;
      }
      const body = commands.slice(index + 1, end);
      const matches = scriptMatches(command.mask, entries, context).slice(0, 500);
      for (let i = 0; i < matches.length; i++) {
        const entry = matches[i];
        const substituted = body.map((c) =>
          substituteLoopVars(c, {
            item: entry.name,
            itempath: entry.path,
            index: i + 1,
            count: matches.length,
          })
        );
        result.push(...expandScriptLoops(substituted, entries, context));
      }
      index = end + 1;
    }
    return result;
  }

  function planUserScript(text, rootEntries, context = {}) {
    context = { dir: "", selection: new Set(), vars: {}, ...context };
    context.vars = { ...(context.vars || {}) };
    const { commands, errors } = parseUserScript(text);
    const entries = (rootEntries || []).slice();
    const sortCommand = commands.find((cmd) => cmd.op === "sort");
    if (sortCommand) {
      const direction = sortCommand.desc ? -1 : 1;
      entries.sort((a, b) => {
        let compare = 0;
        if (sortCommand.field === "size") {
          compare = (a.size || 0) - (b.size || 0);
        } else if (sortCommand.field === "date" || sortCommand.field === "modified") {
          compare = (a.modifiedMs || 0) - (b.modifiedMs || 0);
        } else if (sortCommand.field === "extension" || sortCommand.field === "type") {
          compare = String(a.extension || "").localeCompare(String(b.extension || ""));
        } else {
          compare = String(a.name || "").localeCompare(String(b.name || ""), undefined, {
            numeric: true,
            sensitivity: "base",
          });
        }
        return compare * direction;
      });
    }
    const actions = [];
    const stack = [];
    let stopOnError = false;
    const isActive = () =>
      stack.every((frame) => (frame.inElse ? !frame.condition : frame.condition));

    const expandedCommands = expandScriptLoops(commands, entries, context);
    for (const cmd of expandedCommands) {
      if (cmd.op === "sort" || cmd.op === "input") continue;
      if (cmd.op === "if") {
        const condition = scriptMatches(cmd.mask, entries, context).length > 0;
        stack.push({ condition: cmd.negate ? !condition : condition, inElse: false });
        continue;
      }
      if (cmd.op === "else") {
        if (!stack.length) {
          errors.push(`Строка ${cmd.line}: else без if`);
          continue;
        }
        stack[stack.length - 1].inElse = true;
        continue;
      }
      if (cmd.op === "endif") {
        if (!stack.length) {
          errors.push(`Строка ${cmd.line}: endif без if`);
          continue;
        }
        stack.pop();
        continue;
      }
      if (!isActive()) continue;
      if (cmd.op === "onerror") {
        stopOnError = cmd.mode === "stop";
        continue;
      }
      if (cmd.op === "log") {
        const message = resolveScriptVars(cmd.text, context);
        actions.push({ op: "log", text: message, label: `Запись: ${message}` });
        continue;
      }
      if (cmd.op === "set") {
        context.vars[cmd.name] = resolveScriptVars(cmd.value, context);
        continue;
      }
      if (cmd.op === "filter") {
        const text = resolveScriptVars(cmd.arg, context);
        actions.push({ op: "filter", text, label: `Фильтр: ${text}` });
        continue;
      }
      if (cmd.op === "open" || cmd.op === "select") {
        const matches = scriptMatches(cmd.arg, entries, context);
        if (!matches.length) {
          errors.push(`Строка ${cmd.line}: нет совпадений для "${cmd.arg}"`);
          continue;
        }
        if (cmd.op === "open") {
          matches.forEach((entry) =>
            actions.push({ op: "open", path: entry.path, label: `Открыть ${entry.name}` })
          );
        } else {
          actions.push({
            op: "select",
            paths: matches.map((e) => e.path),
            label: `Выделить ${matches.length} элем.`,
          });
        }
        continue;
      }
      if (cmd.op === "mkdir") {
        const target = resolveScriptVars(cmd.target, context);
        actions.push({ op: "mkdir", path: target, label: `Создать папку ${target}` });
        continue;
      }
      if (cmd.op === "goto") {
        const target = resolveScriptVars(cmd.target, context);
        actions.push({ op: "goto", path: target, label: `Перейти: ${target}` });
        continue;
      }
      if (cmd.op === "run") {
        const target = resolveScriptVars(cmd.target, context);
        actions.push({ op: "run", target, label: `Запустить: ${target}` });
        continue;
      }
      if (cmd.op === "zip" || cmd.op === "unzip") {
        const matches = scriptMatches(cmd.mask, entries, context);
        if (!matches.length) {
          errors.push(`Строка ${cmd.line}: нет совпадений для "${cmd.mask}"`);
          continue;
        }
        const target = resolveScriptVars(cmd.target, context);
        if (cmd.op === "zip") {
          actions.push({
            op: "zip",
            sources: matches.map((e) => e.path),
            dest: target,
            label: `Архив ${target}: ${matches.length} элем.`,
          });
        } else {
          matches.forEach((entry) =>
            actions.push({
              op: "unzip",
              path: entry.path,
              destDir: target,
              label: `Распаковать ${entry.name} → ${target}`,
            })
          );
        }
        continue;
      }
      const matches = scriptMatches(cmd.mask, entries, context);
      if (!matches.length) {
        errors.push(`Строка ${cmd.line}: нет совпадений для "${cmd.mask}"`);
        continue;
      }
      matches.forEach((entry, index) => {
        if (cmd.op === "rename") {
          const dot = entry.name.lastIndexOf(".");
          const stem = dot > 0 ? entry.name.slice(0, dot) : entry.name;
          const ext = dot > 0 ? entry.name.slice(dot) : "";
          const newName = sanitizeRename(cmd.target.replace(/\{name\}|\{ext\}|\{nn\}|\{n\}/gi, (m) => {
            const k = m.toLowerCase();
            if (k === "{name}") return stem;
            if (k === "{ext}") return ext;
            if (k === "{nn}") return String(index + 1).padStart(2, "0");
            return String(index + 1);
          }));
          actions.push({
            op: "rename",
            path: entry.path,
            newName,
            label: `Переименовать ${entry.name} → ${newName}`,
          });
        } else if (cmd.op === "backup") {
          const destBase = resolveScriptVars(cmd.target, context);
          const stamp = resolveScriptVars("backup-{date}_{time}", context);
          const destDir = joinPath(destBase, stamp);
          actions.push({
            op: "backup",
            path: entry.path,
            destDir,
            label: `Резервная копия ${entry.name} → ${destDir}`,
          });
        } else if (cmd.op === "copy" || cmd.op === "move") {
          const destDir = resolveScriptVars(cmd.target, context);
          actions.push({
            op: cmd.op,
            path: entry.path,
            destDir,
            label: `${cmd.op === "copy" ? "Копировать" : "Переместить"} ${entry.name} → ${destDir}`,
          });
        } else if (cmd.op === "tag") {
          const tag = resolveScriptVars(cmd.target, context).toLowerCase();
          actions.push({
            op: "tag",
            path: entry.path,
            tag,
            label: `Пометить ${entry.name} тегом «${tag}»`,
          });
        } else if (cmd.op === "color") {
          const color = resolveScriptVars(cmd.target, context).toLowerCase();
          actions.push({
            op: "color",
            path: entry.path,
            color,
            label: `Метка ${color} для ${entry.name}`,
          });
        } else if (cmd.op === "delete") {
          actions.push({ op: "delete", path: entry.path, label: `Удалить в корзину ${entry.name}` });
        }
      });
    }
    return { actions, errors, stopOnError };
  }

  async function executeUserScript(plan) {
    const lines = [];
    for (const action of plan.actions) {
      if (action.op === "log") {
        lines.push("• " + action.text);
        continue;
      }
      try {
        if (action.op === "rename") {
          await invoke("rename_item", { path: action.path, newName: action.newName });
        } else if (action.op === "mkdir") {
          const separator = Math.max(action.path.lastIndexOf("\\"), action.path.lastIndexOf("/"));
          let parent = separator > 0 ? action.path.slice(0, separator) : ".";
          if (/^[A-Za-z]:$/.test(parent)) parent += "\\";
          const name = action.path.slice(separator + 1) || "New Folder";
          await invoke("create_dir", { parent, name });
        } else if (action.op === "delete") {
          await invoke("delete_to_trash", { paths: [action.path] });
        } else if (action.op === "tag") {
          await invoke("add_tag", { paths: [action.path], tag: action.tag });
        } else if (action.op === "color") {
          await invoke("set_color", { paths: [action.path], color: action.color });
        } else if (action.op === "open") {
          await invoke("open_external", { path: action.path });
        } else if (action.op === "goto") {
          await navigatePane(state.activePane, action.path, true);
        } else if (action.op === "run") {
          await invoke("open_external", { path: action.target });
        } else if (action.op === "select") {
          const pane = activePaneState();
          pane.selected = new Set(action.paths);
          renderPane(state.activePane);
          updateStatusBar();
        } else if (action.op === "filter") {
          const field = $("filter-input");
          field.value = action.text;
          field.dispatchEvent(new Event("input"));
        } else if (action.op === "zip") {
          await invoke("zip_create", { sources: action.sources, zipPath: action.dest });
        } else if (action.op === "unzip") {
          await invoke("zip_extract", { zipPath: action.path, destDir: action.destDir });
        } else if (action.op === "backup") {          const separator = Math.max(
            action.destDir.lastIndexOf("\\"),
            action.destDir.lastIndexOf("/")
          );
          const parent = separator > 0 ? action.destDir.slice(0, separator) : ".";
          const name = action.destDir.slice(separator + 1);
          await invoke("create_dir", { parent, name }).catch(() => {});
          await invoke("enqueue_transfer", {
            mode: "copy",
            sources: [action.path],
            destDir: action.destDir,
            conflict: "keepBoth",
          });
        } else {
          await invoke("enqueue_transfer", {
            mode: action.op,
            sources: [action.path],
            destDir: action.destDir,
            conflict: "keepBoth",
          });
        }
        lines.push("✓ " + action.label);
      } catch (err) {
        lines.push("✗ " + action.label + ": " + err.message);
        if (plan.stopOnError) break;
      }
    }
    refreshBothPanes(true);
    return lines;
  }

  // ---------------------------------------------------------------- Modal
  // Only the generic prompt/confirm pair (and the conflict dialog) count:
  // other dialogs legitimately stack confirmations on top of themselves
  // (e.g. purge confirmation over the recycle bin browser), and global
  // shortcuts must keep working while those are open.
  function anyModalOpen() {
    return (
      !$("modal-backdrop").classList.contains("hidden") ||
      !$("conflict-backdrop").classList.contains("hidden")
    );
  }

  function modalPrompt(title, defaultValue = "") {
    if (anyModalOpen()) return Promise.resolve(null);
    return new Promise((resolve) => {
      const backdrop = $("modal-backdrop");
      const input = $("modal-input");
      const textEl = $("modal-text");
      $("modal-title").textContent = title;
      textEl.classList.add("hidden");
      input.classList.remove("hidden");
      $("modal-cancel").classList.remove("hidden");
      input.value = defaultValue;
      backdrop.classList.remove("hidden");
      input.focus();
      input.select();

      const cleanup = (val) => {
        backdrop.classList.add("hidden");
        $("modal-ok").onclick = null;
        $("modal-cancel").onclick = null;
        input.onkeydown = null;
        resolve(val);
      };
      $("modal-ok").onclick = () => cleanup(input.value.trim());
      $("modal-cancel").onclick = () => cleanup(null);
      input.onkeydown = (e) => {
        if (e.key === "Enter") cleanup(input.value.trim());
        if (e.key === "Escape") cleanup(null);
      };
    });
  }

  function modalConfirm(title, message) {
    if (anyModalOpen()) return Promise.resolve(false);
    return new Promise((resolve) => {
      const backdrop = $("modal-backdrop");
      const input = $("modal-input");
      const textEl = $("modal-text");
      $("modal-title").textContent = title;
      textEl.textContent = message;
      textEl.classList.remove("hidden");
      input.classList.add("hidden");
      $("modal-cancel").classList.remove("hidden");
      backdrop.classList.remove("hidden");
      const done = (value) => {
        backdrop.classList.add("hidden");
        $("modal-ok").onclick = null;
        $("modal-cancel").onclick = null;
        resolve(value);
      };
      $("modal-ok").onclick = () => done(true);
      $("modal-cancel").onclick = () => done(false);
    });
  }

  function formatCacheInfo(info) {
    return `Занято: ${formatBytes(info.bytes)} • файлов: ${info.count} • лимит: ${formatBytes(info.limitBytes)}`;
  }

  const SETTINGS_SNAPSHOT_KEYS = [
    "showHidden",
    "showPreview",
    "splitView",
    "viewMode",
    "detailsWithThumbs",
    "sortField",
    "sortOrder",
    "theme",
    "columns",
    "columnWidths",
    "customColumns",
    "confirmDelete",
    "confirmBatch",
    "defaultConflictPolicy",
    "thumbCacheLimitMb",
    "treeSections",
    "treeCollapsed",
    "treeOrder",
    "favorites",
    "recent",
    "catalog",
    "viewPresets",
    "viewDefaults",
    "useViewDefaultsForNewTabs",
    "folderViews",
    "colorFilters",
    "scripts",
    "hotkeys",
    "customToolbar",
    "miniTree",
    "branchView",
    "syncPanes",
    "aiProvider",
    "aiModel",
    "aiEndpoint",
    "aliases",
    "pfa",
    "smartRules",
    "foldersFirst",
    "dateFormat",
    "updateUrl",
    "contentSearchExtensions",
    "wineHotkey",
    "previewHoldMs",
    "previewAutoplay",
    "previewPlayMode",
    "previewFirstSeconds",
    "previewKeepPlayingHidden",
    "previewAudioWhenHidden",
    "previewStaticSkipMs",
    "previewZoomFit",
    "previewBorderStyle",
    "previewHighQuality",
    "previewAutoRotate",
    "previewTransparency",
    "previewTransparencyColor1",
    "previewTransparencyColor2",
    "previewOverlayZoomFit",
    "previewOverlayTopAlign",
    "previewOverlayBg",
    "previewBlowUp",
    "previewTabSpaces",
    "previewUtf8Detect",
    "previewDelayMs",
    "foldersAlwaysAsc",
    "mixedSortDate",
    "sortByBaseName",
    "sortSizeDescDefault",
    "sortDateDescDefault",
    "keepCurrentInView",
    "scrollTopAfterSort",
    "showSortHeaders",
    "renameExcludeExt",
    "renameHideExtension",
    "renameSerialUpDown",
    "renameShowLength",
    "renameUseDialog",
    "renameAutoReplaceInvalid",
    "renameResortAfter",
    "renameArchiveOnFolder",
    "autoRefresh",
    "refreshIncludeNetwork",
    "refreshDuringOps",
    "dimSelectedIcons",
    "genericIconsFast",
    "genericIconsOnlyNetwork",
    "customIconsEnabled",
    "historyNoDuplicates",
    "historyRetainsSelections",
    "singleClickOpen",
    "singleClickIconOnly",
    "pointToSelect",
    "pointToSelectIconOnly",
    "hoverHighlight",
    "dragShowStatus",
    "disallowDragFromList",
    "confirmDragDrop",
    "confirmCopyMove",
    "deleteOnKeyUp",
    "copyTrailingSlash",
    "pasteToSelectedFolder",
    "showEmptyListMessage",
    "showVersionInStatus",
    "startupPath",
    "startupExpandTree",
    "startupPane",
    "startupWindowState",
    "cliPathNewTab",
    "trayOnClose",
    "minimizeToTrayStart",
    "checkUpdatesOnStartup",
    "backupSessionOnSave",
    "keepPaneDataPrivate",
    "accentColor",
    "listStylesGlobal",
    "semiGrid",
    "underlineSelected",
    "stickyCheckbox",
    "lineSpacing",
    "showAgeMaxHours",
    "clipDimmedIcons",
    "clipColoredLines",
    "verticalGridLines",
    "nameColMinWidth",
    "autosizeMaxWidth",
    "fontMain",
    "fontButtons",
    "fontToolbar",
    "fontCode",
    "fontEdit",
    "zoomByWheel",
    "deleteToRecycleBin",
    "foBackground",
    "foQueue",
    "foSuppressDeleteConfirm",
    "foPreservePerms",
    "foProgressModeless",
    "undoLogEnabled",
    "undoRemember",
    "undoEvenWithoutSaving",
    "undoMaxEntries",
    "undoLabelFormat",
    "undoPromptMode",
    "undoShowLastActions",
    "undoSingleStepMode",
    "undoShowOptions",
    "clipLogEnabled",
    "findShowRelativePath",
    "findSyncTree",
    "findCacheResults",
    "findCacheMax",
    "findFollowJunctions",
    "findShowResultsIn",
    "findShowQuickInCurrent",
    "findShowInfoInList",
    "findInheritColumns",
    "findExtendedPattern",
    "findSmartBoolean",
    "branchPersistAcross",
    "branchToggleSameQuery",
    "branchAutoRefresh",
    "branchLevelIndentPx",
    "branchTreeSortDefault",
    "branchFoldersPassFilters",
    "branchMultiTop",
    "branchDefaultType",
    "vfFilesOnly",
    "vfPersistAcross",
    "vfToggleSameFilter",
    "vfIgnoreDiacritics",
    "vfExtendedPattern",
    "vfShowInfoInList",
    "vfShowInfoInTab",
    "lfHighlight",
    "lfAutoSelectFirst",
    "lfPersistent",
    "lfNavKeys",
    "lfDelayMs",
    "taEnabled",
    "taMatchMode",
    "taHighlight",
    "taIgnoreDiacritics",
    "taPasteAndFind",
    "taRedirectToFilter",
    "thSize1W",
    "thSize1H",
    "thSize2W",
    "thSize2H",
    "thSize3W",
    "thSize3H",
    "thCacheOnDisk",
    "thIncludeLocal",
    "thIncludeRemovable",
    "thIncludeSearchResults",
    "thCachedOnly",
    "thCreateAll",
    "thShowRaw",
    "thShowNonImages",
    "thShowFolder",
    "thShowInTiles",
    "thSmallSize",
    "thLargeSize",
    "thShowFileIcon",
    "thShowCaption",
    "thFilmStrip",
    "thShowDimensions",
    "thAlignBottom",
    "thZoomFill",
    "thQuality",
    "thTransparency",
    "thStyle",
    "thPadding",
    "thCaptionLines",
    "thUseBg",
    "thBgColor",
    "buWholeScreen",
    "buCentered",
    "buBorder",
    "buShrinkToFit",
    "buFitWidthOnly",
    "buAllowPanning",
    "buMovement",
    "buOnLeft",
    "buOnMiddle",
    "buOnRight",
    "buStayUp",
    "buFitToScreen",
    "buFitWidthPopup",
    "buByThumb",
    "buIconsToo",
    "buAudioPreview",
    "buAudioLoop",
    "buFolderPreview",
    "buFolderInTree",
    "buFolderInList",
    "buFolderLeftUp",
    "buFolderRightUp",
    "buFolderSort",
    "previewOverlayStatusBar",
    "tabNewPath",
    "tabOpenNext",
    "tabCloseActivate",
    "tabCycleMRU",
    "tabReuseExisting",
    "tabMaxCount",
    "tabMaxWidth",
    "tabShowIcons",
    "tabSelectedBold",
    "tabFlexibleWidth",
    "tabShowNewBtn",
    "tabShowListBtn",
    "tabPromptLocked",
    "tabDragAutoSelect",
    "tabDragDelayMs",
    "tabDragInactivePane",
    "tabCaptions",
    "tabCloseMode",
    "tabVisualStyle",
    "tabYellowHighlight",
    "tabAutosaveTabsets",
    "tabHomeRestoresLayout",
    "dpTabKey",
    "dpResizeMode",
    "dpKeepFirst",
    "dpSyncRelative",
    "shellScope",
    "shellAsDefault",
    "dndUseStandard",
    "dndSameDrive",
    "dndDiffDrive",
    "featTagging",
    "featUserCommands",
    "featScripting",
    "featDualPane",
    "featTabsets",
    "featCatalog",
    "featShortcuts",
    "foBackgroundScope",
    "foCustomCopyUse",
    "foCustomCopyAllCopy",
    "foCustomCopyNoProgressDup",
    "foCustomCopyAllMove",
    "foCustomCopyCrossOnly",
    "foCustomCopyNoProgressIntra",
    "foDefaultRepeat",
    "foExternalHandler",
    "foBackupReplace",
    "foBackupReplacePath",
    "checkboxSelection",
    "treePathTracing",
    "showFolderSizes",
    "findPanelOpen",
    "findAutoSync",
    "paperFolders",
    "dropStack",
  ];

  function collectSettingsSnapshot() {
    const settings = {};
    for (const key of SETTINGS_SNAPSHOT_KEYS) {
      try {
        settings[key] = JSON.parse(JSON.stringify(state[key]));
      } catch (_) {}
    }
    settings.aiProvider = $("ai-provider").value;
    settings.aiModel = $("ai-model").value;
    settings.zoom = Number(elZoomSlider.value);
    settings.treeWidth = Math.round($("tree-pane").getBoundingClientRect().width);
    settings.previewWidth = Math.round($("preview-pane").getBoundingClientRect().width);
    return {
      version: 1,
      app: "XRplorer",
      exportedAt: new Date().toISOString(),
      settings,
    };
  }

  function applySettingsSnapshot(snapshot) {
    const settings = snapshot && (snapshot.settings || snapshot);
    if (!settings || typeof settings !== "object") {
      throw new Error("Неверный формат файла настроек");
    }
    for (const key of SETTINGS_SNAPSHOT_KEYS) {
      if (settings[key] === undefined) continue;
      const current = state[key];
      if (Array.isArray(current)) {
        if (Array.isArray(settings[key])) state[key] = JSON.parse(JSON.stringify(settings[key]));
      } else if (current && typeof current === "object") {
        if (
          settings[key] &&
          typeof settings[key] === "object" &&
          !Array.isArray(settings[key])
        ) {
          // Merge over current defaults: an imported {} must not wipe
          // nested fields (e.g. columns.order/visible).
          state[key] = { ...current, ...JSON.parse(JSON.stringify(settings[key])) };
        }
      } else if (typeof settings[key] === typeof current) {
        state[key] = settings[key];
      }
    }
    if (typeof settings.aiProvider === "string") $("ai-provider").value = settings.aiProvider;
    if (typeof settings.aiModel === "string") $("ai-model").value = settings.aiModel;
    if (
      !Array.isArray(state.columns.order) ||
      !state.columns.visible ||
      typeof state.columns.visible !== "object"
    ) {
      state.columns = {
        order: Array.isArray(state.columns.order)
          ? state.columns.order
          : Object.keys(COLUMN_DEFS),
        visible:
          state.columns.visible && typeof state.columns.visible === "object"
            ? state.columns.visible
            : {},
      };
    }
    if (Number(settings.zoom) > 0) {
      const zoom = clamp(Number(settings.zoom), 105, 280);
      elZoomSlider.value = String(zoom);
      const thumbH = Math.round(zoom * 0.72);
      const style = document.documentElement.style;
      style.setProperty("--card-min", zoom + "px");
      style.setProperty("--thumb-h", thumbH + "px");
      style.setProperty("--card-h", thumbH + 60 + "px");
    }
    if (Number(settings.treeWidth) > 0) {
      $("tree-pane").style.width = settings.treeWidth + "px";
    }
    if (Number(settings.previewWidth) > 0) {
      $("preview-pane").style.width = settings.previewWidth + "px";
    }
    applyTheme();
    applyColumnWidths();
    applyTogglesToDom();
    renderTree();
    renderCustomToolbar();
    refreshBothPanes(false);
    scheduleSaveSession();
  }

  function openSettings() {
    const backdrop = $("settings-backdrop");
    $("settings-search").value = "";
    for (const node of $("settings-box").children) node.style.display = "";
    $("set-show-hidden").checked = state.showHidden;
    $("set-folders-first").checked = state.foldersFirst !== false;
    $("set-show-preview").checked = state.showPreview;
    $("set-theme").value = state.theme;
    $("set-language").value = state.uiLanguage || "";
    $("set-date-format").value = state.dateFormat || "system";
    $("set-hold-ms").value = String(state.previewHoldMs || 180);
    $("set-pv-autoplay").checked = state.previewAutoplay !== false;
    $("set-pv-blowup").checked = state.previewBlowUp !== false;
    $("set-pv-playmode").value = state.previewPlayMode || "loop";
    $("set-pv-first-seconds").value = String(state.previewFirstSeconds || 0);
    $("set-pv-static-skip").value = String(state.previewStaticSkipMs || 0);
    $("set-pv-delay").value = String(state.previewDelayMs || 0);
    $("set-pv-keep-playing").checked = !!state.previewKeepPlayingHidden;
    $("set-pv-audio-hidden").checked = !!state.previewAudioWhenHidden;
    $("set-pv-zoom-fit").checked = state.previewZoomFit !== false;
    document
      .querySelectorAll('input[name="set-pv-border"]')
      .forEach((r) => (r.checked = r.value === (state.previewBorderStyle || "shadow")));
    $("set-pv-hq").checked = state.previewHighQuality !== false;
    $("set-pv-rotate").checked = state.previewAutoRotate !== false;
    $("set-pv-transparency").value = state.previewTransparency || "grid";
    $("set-pv-trans-c1").value = state.previewTransparencyColor1 || "#ffffff";
    $("set-pv-trans-c2").value = state.previewTransparencyColor2 || "#d7d7d7";
    $("set-pv-overlay-zoomfit").checked = state.previewOverlayZoomFit !== false;
    $("set-pv-overlay-topalign").checked = !!state.previewOverlayTopAlign;
    $("set-pv-overlay-bg").value = state.previewOverlayBg || "darkgray";
    $("set-pv-tab-spaces").value = String(state.previewTabSpaces || 0);
    $("set-pv-utf8").checked = state.previewUtf8Detect !== false;
    $("set-sort-folders-asc").checked = !!state.foldersAlwaysAsc;
    $("set-sort-mixed-date").checked = !!state.mixedSortDate;
    $("set-sort-by-base").checked = !!state.sortByBaseName;
    $("set-sort-size-desc").checked = state.sortSizeDescDefault !== false;
    $("set-sort-date-desc").checked = state.sortDateDescDefault !== false;
    $("set-sort-keep-current").checked = state.keepCurrentInView !== false;
    $("set-sort-scroll-top").checked = state.scrollTopAfterSort !== false;
    $("set-sort-headers").checked = !!state.showSortHeaders;
    $("set-rename-exclude-ext").checked = state.renameExcludeExt !== false;
    $("set-rename-hide-ext").checked = !!state.renameHideExtension;
    $("set-rename-serial").checked = state.renameSerialUpDown !== false;
    $("set-rename-show-length").checked = !!state.renameShowLength;
    $("set-rename-use-dialog").checked = !!state.renameUseDialog;
    $("set-rename-auto-replace").checked = !!state.renameAutoReplaceInvalid;
    $("set-rename-resort").checked = state.renameResortAfter !== false;
    $("set-rename-archive-folder").checked = !!state.renameArchiveOnFolder;
    $("set-auto-refresh").checked = state.autoRefresh !== false;
    $("set-refresh-network").checked = state.refreshIncludeNetwork !== false;
    $("set-refresh-during-ops").checked = state.refreshDuringOps !== false;
    $("set-dim-selected-icons").checked = !!state.dimSelectedIcons;
    $("set-generic-icons-fast").checked = !!state.genericIconsFast;
    $("set-generic-icons-network-only").checked = !!state.genericIconsOnlyNetwork;
    $("set-custom-icons-enabled").checked = state.customIconsEnabled !== false;
    $("set-history-no-dup").checked = !!state.historyNoDuplicates;
    $("set-history-retain-selection").checked = !!state.historyRetainsSelections;
    $("set-single-click-open").checked = !!state.singleClickOpen;
    $("set-single-click-icon-only").checked = !!state.singleClickIconOnly;
    $("set-point-to-select").checked = !!state.pointToSelect;
    $("set-point-to-select-icon-only").checked = !!state.pointToSelectIconOnly;
    $("set-hover-highlight").checked = state.hoverHighlight !== false;
    $("set-drag-show-status").checked = state.dragShowStatus !== false;
    $("set-disallow-drag-list").checked = !!state.disallowDragFromList;
    $("set-confirm-drag-drop").checked = !!state.confirmDragDrop;
    $("set-confirm-copy-move").checked = !!state.confirmCopyMove;
    $("set-delete-on-keyup").checked = !!state.deleteOnKeyUp;
    $("set-copy-trailing-slash").checked = !!state.copyTrailingSlash;
    $("set-paste-to-selected").checked = state.pasteToSelectedFolder !== false;
    $("set-empty-list-message").checked = state.showEmptyListMessage !== false;
    $("set-status-version").checked = !!state.showVersionInStatus;
    $("set-startup-path").value = state.startupPath || "";
    $("set-startup-expand-tree").checked = state.startupExpandTree !== false;
    $("set-startup-pane").value = state.startupPane || "last";
    $("set-startup-window-state").value = state.startupWindowState || "last";
    $("set-cli-path-new-tab").checked = !!state.cliPathNewTab;
    $("set-tray-on-close").checked = state.trayOnClose !== false;
    $("set-minimize-tray-start").checked = !!state.minimizeToTrayStart;
    $("set-check-updates-startup").checked = !!state.checkUpdatesOnStartup;
    $("set-backup-session").checked = state.backupSessionOnSave !== false;
    $("set-keep-pane-private").checked = !!state.keepPaneDataPrivate;
    $("set-accent-color").value = state.accentColor || "#7c4dff";
    $("set-st-global").checked = !!state.listStylesGlobal;
    $("set-st-semi-grid").checked = !!state.semiGrid;
    $("set-st-underline-selected").checked = !!state.underlineSelected;
    $("set-st-sticky-checkbox").checked = !!state.stickyCheckbox;
    $("set-st-line-spacing").value = String(state.lineSpacing || 1);
    $("set-st-age-max-hours").value = String(state.showAgeMaxHours || 0);
    $("set-st-clip-dimmed").checked = state.clipDimmedIcons !== false;
    $("set-st-clip-colored").checked = !!state.clipColoredLines;
    $("set-st-vertical-grid").checked = state.verticalGridLines !== false;
    $("set-st-name-min-width").value = String(state.nameColMinWidth || 0);
    $("set-st-autosize-max").value = String(state.autosizeMaxWidth || 0);
    $("set-font-main").value = state.fontMain || "";
    $("set-font-buttons").value = state.fontButtons || "";
    $("set-font-toolbar").value = state.fontToolbar || "";
    $("set-font-code").value = state.fontCode || "";
    $("set-font-edit").value = state.fontEdit || "";
    $("set-zoom-wheel").checked = state.zoomByWheel !== false;
    $("set-fo-background").checked = state.foBackground === true;
    $("set-fo-queue").checked = state.foQueue === true;
    $("set-fo-suppress-delete").checked = !!state.foSuppressDeleteConfirm;
    $("set-fo-preserve-perms").checked = state.foPreservePerms === true;
    $("set-fo-progress-modeless").checked = state.foProgressModeless === true;
    $("set-undo-log").checked = state.undoLogEnabled === true;
    $("set-undo-remember").checked = state.undoRemember === true;
    $("set-undo-even-exit").checked = state.undoEvenWithoutSaving === true;
    $("set-undo-max").value = String(state.undoMaxEntries ?? 100);
    $("set-undo-label-format").value = state.undoLabelFormat || "age";
    $("set-undo-prompt-mode").value = state.undoPromptMode || "10min";
    $("set-undo-show-last").checked = state.undoShowLastActions === true;
    $("set-undo-single-step").value = state.undoSingleStepMode || "single";
    $("set-undo-show-options").checked = state.undoShowOptions === true;
    $("set-clip-log").checked = !!state.clipLogEnabled;
    $("set-find-relative-path").checked = state.findShowRelativePath === true;
    $("set-find-sync-tree").checked = state.findSyncTree === true;
    $("set-find-cache").checked = !!state.findCacheResults;
    $("set-find-cache-max").value = String(state.findCacheMax ?? 1000);
    $("set-find-follow-junctions").checked = !!state.findFollowJunctions;
    $("set-find-results-in").value = state.findShowResultsIn || "current";
    $("set-find-quick-current").checked = state.findShowQuickInCurrent === true;
    $("set-find-show-info").checked = state.findShowInfoInList === true;
    $("set-find-inherit-cols").checked = state.findInheritColumns === true;
    $("set-find-extended").checked = state.findExtendedPattern === true;
    $("set-find-smart-bool").checked = !!state.findSmartBoolean;
    $("set-branch-persist").checked = !!state.branchPersistAcross;
    $("set-branch-toggle-same").checked = !!state.branchToggleSameQuery;
    $("set-branch-autorefresh").checked = state.branchAutoRefresh === true;
    $("set-branch-indent").value = String(state.branchLevelIndentPx ?? 12);
    $("set-branch-tree-sort").checked = !!state.branchTreeSortDefault;
    $("set-branch-folders-pass").checked = !!state.branchFoldersPassFilters;
    $("set-branch-multi-top").checked = !!state.branchMultiTop;
    $("set-branch-type").value = state.branchDefaultType || "all";
    $("set-vf-files-only").checked = !!state.vfFilesOnly;
    $("set-vf-persist").checked = !!state.vfPersistAcross;
    $("set-vf-toggle-same").checked = !!state.vfToggleSameFilter;
    $("set-vf-ignore-diacritics").checked = state.vfIgnoreDiacritics === true;
    $("set-vf-extended").checked = state.vfExtendedPattern === true;
    $("set-vf-show-info").checked = state.vfShowInfoInList === true;
    $("set-vf-show-tab").checked = !!state.vfShowInfoInTab;
    $("set-lf-highlight").checked = !!state.lfHighlight;
    $("set-lf-autoselect").checked = !!state.lfAutoSelectFirst;
    $("set-lf-persistent").checked = !!state.lfPersistent;
    $("set-lf-navkeys").checked = !!state.lfNavKeys;
    $("set-lf-delay").value = String(state.lfDelayMs ?? 0);
    $("set-ta-enable").checked = state.taEnabled === true;
    $("set-ta-match-mode").value = state.taMatchMode || "beginning";
    $("set-ta-highlight").checked = state.taHighlight === true;
    $("set-ta-ignore-diacritics").checked = !!state.taIgnoreDiacritics;
    $("set-ta-paste").checked = !!state.taPasteAndFind;
    $("set-ta-redirect").checked = !!state.taRedirectToFilter;
    $("set-th-size1-w").value = String(state.thSize1W ?? 64);
    $("set-th-size1-h").value = String(state.thSize1H ?? 64);
    $("set-th-size2-w").value = String(state.thSize2W ?? 192);
    $("set-th-size2-h").value = String(state.thSize2H ?? 192);
    $("set-th-size3-w").value = String(state.thSize3W ?? 300);
    $("set-th-size3-h").value = String(state.thSize3H ?? 200);
    $("set-th-cache-disk").checked = state.thCacheOnDisk === true;
    $("set-th-include-local").checked = state.thIncludeLocal === true;
    $("set-th-include-removable").checked = state.thIncludeRemovable === true;
    $("set-th-include-search").checked = !!state.thIncludeSearchResults;
    $("set-th-cached-only").checked = !!state.thCachedOnly;
    $("set-th-create-all").checked = !!state.thCreateAll;
    $("set-th-show-raw").checked = state.thShowRaw === true;
    $("set-th-show-nonimages").checked = state.thShowNonImages === true;
    $("set-th-show-folder").checked = !!state.thShowFolder;
    $("set-th-show-tiles").checked = state.thShowInTiles === true;
    $("set-th-small-size").value = String(state.thSmallSize ?? 64);
    $("set-th-large-size").value = String(state.thLargeSize ?? 192);
    $("set-th-show-icon").checked = !!state.thShowFileIcon;
    $("set-th-show-caption").checked = state.thShowCaption === true;
    $("set-th-filmstrip").checked = state.thFilmStrip === true;
    $("set-th-show-dims").checked = !!state.thShowDimensions;
    $("set-th-align-bottom").checked = !!state.thAlignBottom;
    $("set-th-zoom-fill").checked = !!state.thZoomFill;
    $("set-th-quality").value = state.thQuality || "highspeed";
    $("set-th-transparency").value = state.thTransparency || "white";
    $("set-th-style").value = state.thStyle || "frame";
    $("set-th-padding").value = String(state.thPadding ?? 5);
    $("set-th-caption-lines").value = String(state.thCaptionLines ?? 4);
    $("set-th-use-bg").checked = !!state.thUseBg;
    $("set-th-bg-color").value = state.thBgColor || "#f9f9f9";
    $("set-bu-wholescreen").checked = state.buWholeScreen === true;
    $("set-bu-centered").checked = !!state.buCentered;
    $("set-bu-border").checked = !!state.buBorder;
    $("set-bu-shrink").checked = state.buShrinkToFit === true;
    $("set-bu-fitwidth").checked = !!state.buFitWidthOnly;
    $("set-bu-panning").checked = !!state.buAllowPanning;
    $("set-bu-movement").value = state.buMovement || "loupe";
    $("set-bu-on-left").checked = state.buOnLeft === true;
    $("set-bu-on-middle").checked = !!state.buOnMiddle;
    $("set-bu-on-right").checked = !!state.buOnRight;
    $("set-bu-stayup").checked = !!state.buStayUp;
    $("set-bu-fitoscreen").checked = !!state.buFitToScreen;
    $("set-bu-fitwidthpopup").checked = !!state.buFitWidthPopup;
    $("set-bu-bythumb").checked = state.buByThumb === true;
    $("set-bu-iconstoo").checked = !!state.buIconsToo;
    $("set-bu-audiopreview").checked = !!state.buAudioPreview;
    $("set-bu-audioloop").checked = state.buAudioLoop === true;
    $("set-bu-folderpreview").checked = !!state.buFolderPreview;
    $("set-bu-folder-tree").checked = state.buFolderInTree === true;
    $("set-bu-folder-list").checked = state.buFolderInList === true;
    $("set-bu-folder-left").checked = state.buFolderLeftUp === true;
    $("set-bu-folder-right").checked = !!state.buFolderRightUp;
    $("set-bu-folder-sort").value = state.buFolderSort || "name";
    $("set-pv-overlay-statusbar").checked = !!state.previewOverlayStatusBar;
    $("set-tab-new-path").value = state.tabNewPath || "";
    $("set-tab-open-next").value = state.tabOpenNext || "next";
    $("set-tab-close-activate").value = state.tabCloseActivate || "right";
    $("set-tab-cycle-mru").checked = !!state.tabCycleMRU;
    $("set-tab-reuse").checked = !!state.tabReuseExisting;
    $("set-tab-max-count").value = String(state.tabMaxCount ?? 0);
    $("set-tab-max-width").value = String(state.tabMaxWidth ?? 0);
    $("set-tab-show-icons").checked = state.tabShowIcons === true;
    $("set-tab-selected-bold").checked = state.tabSelectedBold === true;
    $("set-tab-flexible").checked = state.tabFlexibleWidth === true;
    $("set-tab-show-new").checked = state.tabShowNewBtn === true;
    $("set-tab-show-list").checked = state.tabShowListBtn === true;
    $("set-tab-prompt-locked").checked = !!state.tabPromptLocked;
    $("set-tab-drag-autoselect").checked = state.tabDragAutoSelect === true;
    $("set-tab-drag-delay").value = String(state.tabDragDelayMs ?? 1000);
    $("set-tab-drag-inactive").checked = state.tabDragInactivePane === true;
    $("set-tab-captions").value = state.tabCaptions || "name";
    $("set-tab-close-mode").value = state.tabCloseMode || "selected";
    $("set-tab-visual-style").value = state.tabVisualStyle || "windows";
    $("set-tab-yellow").checked = !!state.tabYellowHighlight;
    $("set-tab-autosave-tabsets").checked = !!state.tabAutosaveTabsets;
    $("set-tab-home-layout").checked = !!state.tabHomeRestoresLayout;
    $("set-dp-tabkey").value = state.dpTabKey || "panes";
    $("set-dp-resize").value = state.dpResizeMode || "both";
    $("set-dp-keep-first").checked = !!state.dpKeepFirst;
    $("set-dp-sync-relative").checked = state.dpSyncRelative === true;
    $("set-shell-scope").value = state.shellScope || "user";
    $("set-shell-default").checked = !!state.shellAsDefault;
    $("set-dnd-standard").checked = state.dndUseStandard === true;
    $("set-dnd-same").value = state.dndSameDrive || "move";
    $("set-dnd-diff").value = state.dndDiffDrive || "copy";
    $("set-feat-tagging").checked = state.featTagging === true;
    $("set-feat-usercmd").checked = state.featUserCommands === true;
    $("set-feat-scripting").checked = state.featScripting === true;
    $("set-feat-dual").checked = state.featDualPane === true;
    $("set-feat-tabsets").checked = state.featTabsets === true;
    $("set-feat-catalog").checked = state.featCatalog === true;
    $("set-feat-shortcuts").checked = state.featShortcuts === true;
    $("set-delete-to-recycle").checked = state.deleteToRecycleBin !== false;
    $("set-fo-background-scope").value = state.foBackgroundScope || "all";
    $("set-fo-custom-use").checked = !!state.foCustomCopyUse;
    $("set-fo-custom-allcopy").checked = state.foCustomCopyAllCopy === true;
    $("set-fo-custom-noprogressdup").checked = !!state.foCustomCopyNoProgressDup;
    $("set-fo-custom-allmove").checked = state.foCustomCopyAllMove === true;
    $("set-fo-custom-crossonly").checked = !!state.foCustomCopyCrossOnly;
    $("set-fo-custom-noprogressintra").checked = !!state.foCustomCopyNoProgressIntra;
    $("set-fo-default-repeat").checked = !!state.foDefaultRepeat;
    $("set-fo-external-handler").value = state.foExternalHandler || "none";
    $("set-fo-backup-replace").checked = !!state.foBackupReplace;
    $("set-fo-backup-path").value = state.foBackupReplacePath || "";
    refreshCopyHandlersList();
    renderTextFormatsList();
    $("set-zoom").value = String(Number(elZoomSlider.value));
    $("set-zoom-value").textContent = elZoomSlider.value + " px";
    $("set-confirm-delete").checked = !!state.confirmDelete;
    $("set-confirm-batch").checked = !!state.confirmBatch;
    $("set-conflict-policy").value = state.defaultConflictPolicy || "ask";
    $("set-content-extensions").value = state.contentSearchExtensions || "";
    $("set-cache-limit").value = String(state.thumbCacheLimitMb);
    $("set-tree-favorites").checked = state.treeSections.favorites !== false;
    $("set-tree-catalog").checked = state.treeSections.catalog !== false;
    $("set-tree-quick").checked = state.treeSections.quick !== false;
    $("set-tree-recent").checked = state.treeSections.recent !== false;
    $("set-tree-drives").checked = state.treeSections.drives !== false;
    $("set-ai-endpoint").value = state.aiEndpoint;
    $("set-ai-key").value = state.aiApiKey;
    $("set-wine-hotkey").checked = !!state.wineHotkey;
    $("set-shell-context").checked = false;
    invoke("integration_status")
      .then((st) => {
        $("set-shell-context").checked = !!st.contextMenu;
        if (
          typeof st.defaultManager === "boolean" ||
          typeof st.defaultManagerMachine === "boolean"
        )
          state.shellAsDefault = !!(st.defaultManager || st.defaultManagerMachine);
        const defCb = $("set-shell-default");
        if (defCb) defCb.checked = !!state.shellAsDefault;
        $("set-wine-hotkey").checked = !!st.wineHotkey;
      })
      .catch(() => {});
    $("set-cache-info").textContent = "…";
    $("set-services").textContent = "…";
    backdrop.classList.remove("hidden");

    invoke("thumbs_cache_info")
      .then((info) => {
        $("set-cache-info").textContent = formatCacheInfo(info);
      })
      .catch((err) => {
        $("set-cache-info").textContent = err.message;
      });

    invoke("system_details")
      .then((details) => {
        $("set-services").textContent =
          `Everything: ${details.everythingRunning ? "запущен — размеры папок из индекса" : "не найден — размеры считаются обходом"} • ` +
          `MCP/agent bridge: ${details.agentPort ? `127.0.0.1:${details.agentPort}` : "выключен"}`;
      })
      .catch((err) => {
        $("set-services").textContent = err.message;
      });

    $("set-zoom").oninput = () => {
      $("set-zoom-value").textContent = $("set-zoom").value + " px";
    };

    const draftOrder = [...state.columns.order];
    const draftVisible = { ...state.columns.visible };
    let draftCustomColumns = JSON.parse(JSON.stringify(state.customColumns));
    const renderColumnSettings = () => {
      const host = $("set-columns");
      host.innerHTML = "";
      draftOrder.forEach((field, index) => {
        const def = columnDef(field, draftCustomColumns);
        if (!def) return;
        const row = document.createElement("div");
        row.className = "settings-row column-row";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = !!draftVisible[field];
        cb.disabled = !!def.fixed;
        cb.onchange = () => {
          draftVisible[field] = cb.checked;
        };
        const label = document.createElement("span");
        label.textContent = def.label;
        label.style.flex = "1";
        const up = document.createElement("button");
        up.textContent = "↑";
        up.disabled = index === 0;
        up.onclick = () => {
          [draftOrder[index - 1], draftOrder[index]] = [draftOrder[index], draftOrder[index - 1]];
          renderColumnSettings();
        };
        const down = document.createElement("button");
        down.textContent = "↓";
        down.disabled = index === draftOrder.length - 1;
        down.onclick = () => {
          [draftOrder[index + 1], draftOrder[index]] = [draftOrder[index], draftOrder[index + 1]];
          renderColumnSettings();
        };
        row.append(cb, label, up, down);
        if (def.custom) {
          const del = document.createElement("button");
          del.textContent = "✕";
          del.title = "Удалить колонку";
          del.onclick = () => {
            draftCustomColumns = draftCustomColumns.filter((c) => "custom:" + c.id !== field);
            draftOrder.splice(index, 1);
            delete draftVisible[field];
            renderColumnSettings();
          };
          row.appendChild(del);
        }
        host.appendChild(row);
      });
    };
    renderColumnSettings();
    $("set-custom-col-add").onclick = () => {
      const name = $("set-custom-col-name").value.trim();
      const template = $("set-custom-col-template").value.trim();
      if (!name || !template) {
        toast("Укажите имя и шаблон колонки", "error");
        return;
      }
      const id = "cc_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      draftCustomColumns.push({ id, name, template });
      const field = "custom:" + id;
      draftOrder.push(field);
      draftVisible[field] = true;
      $("set-custom-col-name").value = "";
      $("set-custom-col-template").value = "";
      renderColumnSettings();
    };

    let draftPresets = JSON.parse(JSON.stringify(state.viewPresets));
    const renderPresets = () => {
      const host = $("set-presets");
      host.innerHTML = "";
      if (!draftPresets.length) {
        host.innerHTML = '<span class="tag-empty">Пресетов нет</span>';
        return;
      }
      for (const preset of draftPresets) {
        const row = document.createElement("div");
        row.className = "settings-row preset-row";
        const name = document.createElement("span");
        name.textContent = preset.name;
        name.style.flex = "1";
        const apply = document.createElement("button");
        apply.textContent = "Применить";
        apply.onclick = () => {
          backdrop.classList.add("hidden");
          applyViewPreset(preset);
          toast(`Пресет «${preset.name}» применён`, "ok", 1500);
        };
        const del = document.createElement("button");
        del.textContent = "Удалить";
        del.onclick = () => {
          draftPresets = draftPresets.filter((p) => p.id !== preset.id);
          renderPresets();
        };
        row.append(name, apply, del);
        host.appendChild(row);
      }
    };
    renderPresets();
    $("set-preset-save").onclick = () => {
      const name = $("set-preset-name").value.trim();
      if (!name) {
        toast("Введите имя пресета", "error");
        return;
      }
      const preset = {
        id: "vp_" + Date.now().toString(36),
        name,
        config: currentViewConfig(),
      };
      const existingPreset = draftPresets.findIndex(
        (p) => p.name.toLowerCase() === name.toLowerCase()
      );
      if (existingPreset >= 0) draftPresets[existingPreset] = preset;
      else draftPresets.push(preset);
      $("set-preset-name").value = "";
      renderPresets();
      toast(`Пресет «${name}» сохранён`, "ok", 1400);
    };

    let draftViewDefaults = JSON.parse(JSON.stringify(state.viewDefaults || {}));
    let draftClearFolderViews = false;
    const renderDefaults = () => {
      const d = draftViewDefaults || {};
      $("set-defaults-summary").textContent =
        `${d.viewMode === "details" ? "Таблица" : "Миниатюры"} • сортировка ${d.sortField || "name"} ${d.sortOrder || "asc"} • зум ${d.zoom || 185} • тема ${d.theme === "light" ? "светлая" : "тёмная"}`;
      $("set-defaults-newtabs").checked = !!state.useViewDefaultsForNewTabs;
    };
    renderDefaults();
    $("set-defaults-save").onclick = () => {
      draftViewDefaults = currentViewConfig();
      renderDefaults();
      toast("Текущий вид сохранён как вид по умолчанию", "ok", 1500);
    };
    $("set-defaults-reset").onclick = () => {
      draftViewDefaults = builtinViewDefaults();
      renderDefaults();
    };
    $("set-clear-folder-views").onclick = () => {
      draftClearFolderViews = true;
      toast("Виды папок будут очищены при сохранении настроек", "ok", 1600);
    };

    let draftCatalog = JSON.parse(JSON.stringify(state.catalog));
    const renderCatalogSettings = () => {
      const host = $("set-catalog");
      host.innerHTML = "";
      if (!draftCatalog.length) {
        host.innerHTML = '<span class="tag-empty">Каталог пуст</span>';
        return;
      }
      draftCatalog.forEach((category, categoryIndex) => {
        const head = document.createElement("div");
        head.className = "settings-row catalog-category-row";
        const title = document.createElement("span");
        title.textContent = "📂 " + category.name;
        title.style.flex = "1";
        title.style.fontWeight = "600";
        const delCategory = document.createElement("button");
        delCategory.textContent = "✕";
        delCategory.title = "Удалить категорию";
        delCategory.onclick = () => {
          draftCatalog.splice(categoryIndex, 1);
          renderCatalogSettings();
        };
        head.append(title, delCategory);
        host.appendChild(head);

        category.items.forEach((item, itemIndex) => {
          const row = document.createElement("div");
          row.className = "settings-row catalog-row";
          const name = document.createElement("span");
          name.textContent = "  " + (item.isDir ? "📁 " : "📄 ") + (item.name || item.path);
          name.title = item.path;
          name.style.flex = "1";
          name.style.overflow = "hidden";
          name.style.textOverflow = "ellipsis";
          const del = document.createElement("button");
          del.textContent = "✕";
          del.title = "Убрать из категории";
          del.onclick = () => {
            category.items.splice(itemIndex, 1);
            renderCatalogSettings();
          };
          row.append(name, del);
          host.appendChild(row);
        });
      });
    };
    renderCatalogSettings();
    $("set-catalog-add").onclick = () => {
      const tab = activeTab();
      if (!tab) return;
      if (!draftCatalog.length) {
        draftCatalog.push({ id: newCatalogId(), name: "Общее", items: [] });
      }
      const key = tab.path.toLowerCase();
      if (draftCatalog.some((c) => c.items.some((i) => i.path.toLowerCase() === key))) return;
      draftCatalog[0].items.push({ path: tab.path, name: baseName(tab.path), isDir: true });
      renderCatalogSettings();
    };
    $("set-catalog-add-category").onclick = async () => {
      const name = await modalPrompt("Новая категория каталога", `Категория ${draftCatalog.length + 1}`);
      if (!name) return;
      draftCatalog.push({ id: newCatalogId(), name, items: [] });
      renderCatalogSettings();
    };
    $("set-catalog-export").onclick = async () => {
      const path = $("set-catalog-path").value.trim();
      if (!path) {
        toast("Укажите путь к файлу каталога", "error");
        return;
      }
      try {
        const data = JSON.stringify({ categories: draftCatalog }, null, 2);
        await invoke("save_backup", { path, data });
        toast("Каталог экспортирован", "ok", 1400);
      } catch (err) {
        toast(err.message, "error");
      }
    };
    $("set-catalog-import").onclick = async () => {
      const path = $("set-catalog-path").value.trim();
      if (!path) {
        toast("Укажите путь к файлу каталога", "error");
        return;
      }
      try {
        const result = await invoke("load_backup", { path });
        const data = JSON.parse(result.text);
        const categories = Array.isArray(data) ? data : data.categories;
        if (!Array.isArray(categories)) throw new Error("неверный формат каталога");
        draftCatalog = categories
          .filter((c) => c && Array.isArray(c.items))
          .map((c) => ({
            id: c.id || newCatalogId(),
            name: c.name || "Категория",
            items: c.items
              .filter((i) => i && typeof i.path === "string")
              .map((i) => ({
                path: i.path,
                name: i.name || baseName(i.path),
                isDir: i.isDir !== false,
              })),
          }));
        renderCatalogSettings();
        toast(`Каталог импортирован: ${draftCatalog.length} категорий`, "ok", 1600);
      } catch (err) {
        toast(err.message, "error");
      }
    };

    let draftScripts = JSON.parse(JSON.stringify(state.scripts));
    let loadedScriptId = null;
    const renderScripts = () => {
      const host = $("set-scripts");
      host.innerHTML = "";
      if (!draftScripts.length) {
        host.innerHTML = '<span class="tag-empty">Скриптов нет</span>';
        return;
      }
      for (const script of draftScripts) {
        const row = document.createElement("div");
        row.className = "settings-row preset-row";
        const name = document.createElement("span");
        name.textContent = script.name;
        name.style.flex = "1";
        const load = document.createElement("button");
        load.textContent = "Загрузить";
        load.onclick = () => {
          loadedScriptId = script.id;
          $("set-script-editor").value = script.body;
          $("set-script-name").value = script.name;
        };
        const del = document.createElement("button");
        del.textContent = "Удалить";
        del.onclick = () => {
          draftScripts = draftScripts.filter((s) => s.id !== script.id);
          if (loadedScriptId === script.id) loadedScriptId = null;
          renderScripts();
        };
        row.append(name, load, del);
        host.appendChild(row);
      }
    };
    renderScripts();
    if (draftScripts.length) {
      loadedScriptId = draftScripts[0].id;
      $("set-script-editor").value = draftScripts[0].body;
      $("set-script-name").value = draftScripts[0].name;
    } else {
      $("set-script-editor").value = "";
    }
    $("set-script-new").onclick = () => {
      loadedScriptId = null;
      $("set-script-editor").value = "";
      $("set-script-name").value = "";
      $("set-script-editor").focus();
    };
    $("set-script-save").onclick = () => {
      const name = $("set-script-name").value.trim() || "Скрипт";
      const body = $("set-script-editor").value;
      if (!body.trim()) {
        toast("Скрипт пуст", "error");
        return;
      }
      if (loadedScriptId) {
        const script = draftScripts.find((s) => s.id === loadedScriptId);
        if (script) {
          script.name = name;
          script.body = body;
        }
      } else {
        const id = "script_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        draftScripts.push({ id, name, body });
        loadedScriptId = id;
      }
      renderScripts();
      toast(`Скрипт «${name}» сохранён`, "ok", 1400);
    };
    const scriptContext = () => ({
      dir: activeTab()?.path || "",
      selection: new Set(activePaneState().selected),
    });
    $("set-script-example").onclick = () => {
      $("set-script-editor").value =
        "# Пример: разложить файлы\ncopy *.mp4 -> {dir}\\Video\nmkdir {dir}\\Sorted\ntag *.txt -> done";
    };
    $("set-script-plan").onclick = () => {
      const plan = planUserScript(
        $("set-script-editor").value,
        activePaneState().entries,
        scriptContext()
      );
      const lines = [...plan.errors, ...plan.actions.map((a) => "• " + a.label)];
      $("set-script-result").textContent = lines.join("\n") || "Нет действий";
    };
    $("set-script-run").onclick = async () => {
      const body = $("set-script-editor").value;
      const inputVars = await collectScriptInputs(body);
      if (inputVars === null) {
        $("set-script-result").textContent = "Отменено";
        return;
      }
      const plan = planUserScript(body, activePaneState().entries, {
        ...scriptContext(),
        vars: inputVars,
      });
      if (!plan.actions.length) {
        $("set-script-result").textContent = [...plan.errors, "Нет действий"].join("\n");
        return;
      }
      $("set-script-result").textContent = "Выполняю...";
      const lines = await executeUserScript(plan);
      $("set-script-result").textContent = [...plan.errors, ...lines].join("\n");
    };

    let draftToolbar = JSON.parse(JSON.stringify(state.customToolbar));
    const toolbarCatalog = () => [
      ...HOTKEY_ACTIONS,
      ...draftScripts.map((s) => ["script:" + s.id, "Скрипт: " + s.name]),
    ];
    const renderToolbarSettings = () => {
      const select = $("set-toolbar-action");
      const previous = select.value;
      select.innerHTML = "";
      for (const [id, label] of toolbarCatalog()) {
        const option = document.createElement("option");
        option.value = id;
        option.textContent = label;
        select.appendChild(option);
      }
      if (previous) select.value = previous;
      const host = $("set-toolbar-items");
      host.innerHTML = "";
      if (!draftToolbar.length) {
        host.innerHTML = '<span class="tag-empty">Кнопок нет</span>';
        return;
      }
      draftToolbar.forEach((item, index) => {
        const row = document.createElement("div");
        row.className = "settings-row toolbar-item-row";
        const name = document.createElement("span");
        name.textContent = toolbarActionMeta(item.actionId)?.label || item.actionId;
        name.style.flex = "1";
        const up = document.createElement("button");
        up.textContent = "↑";
        up.disabled = index === 0;
        up.onclick = () => {
          [draftToolbar[index - 1], draftToolbar[index]] = [draftToolbar[index], draftToolbar[index - 1]];
          renderToolbarSettings();
        };
        const down = document.createElement("button");
        down.textContent = "↓";
        down.disabled = index === draftToolbar.length - 1;
        down.onclick = () => {
          [draftToolbar[index + 1], draftToolbar[index]] = [draftToolbar[index], draftToolbar[index + 1]];
          renderToolbarSettings();
        };
        const del = document.createElement("button");
        del.textContent = "✕";
        del.onclick = () => {
          draftToolbar.splice(index, 1);
          renderToolbarSettings();
        };
        row.append(name, up, down, del);
        host.appendChild(row);
      });
    };
    renderToolbarSettings();
    $("set-toolbar-add").onclick = () => {
      const actionId = $("set-toolbar-action").value;
      if (!actionId) return;
      draftToolbar.push({
        id: "tb_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
        actionId,
      });
      renderToolbarSettings();
    };

    let draftHotkeys = { ...state.hotkeys };
    let capturingAction = null;
    const hotkeyActionList = () => [
      ...HOTKEY_ACTIONS,
      ...draftScripts.map((s) => ["script:" + s.id, "Скрипт: " + s.name]),
    ];
    const renderHotkeys = () => {
      const host = $("set-hotkeys");
      host.innerHTML = "";
      for (const [id, label] of hotkeyActionList()) {
        const row = document.createElement("div");
        row.className = "settings-row hotkey-row";
        const name = document.createElement("span");
        name.textContent = label;
        name.style.flex = "1";
        const combo = document.createElement("span");
        combo.className = "hotkey-combo";
        combo.textContent =
          capturingAction === id ? "Нажмите клавиши…" : draftHotkeys[id] || "—";
        const assign = document.createElement("button");
        assign.textContent = capturingAction === id ? "Отмена" : "Назначить";
        assign.onclick = () => {
          if (capturingAction === id) {
            capturingAction = null;
            hotkeyCapture = null;
            renderHotkeys();
            return;
          }
          capturingAction = id;
          hotkeyCapture = (comboValue) => {
            for (const key of Object.keys(draftHotkeys)) {
              if (draftHotkeys[key] === comboValue) delete draftHotkeys[key];
            }
            draftHotkeys[id] = comboValue;
            capturingAction = null;
            renderHotkeys();
          };
          renderHotkeys();
        };
        const clear = document.createElement("button");
        clear.textContent = "Очистить";
        clear.onclick = () => {
          delete draftHotkeys[id];
          renderHotkeys();
        };
        row.append(name, combo, assign, clear);
        host.appendChild(row);
      }
    };
    renderHotkeys();

    let draftFilters = JSON.parse(JSON.stringify(state.colorFilters));
    const renderColorFilters = () => {
      const host = $("set-color-filters");
      host.innerHTML = "";
      if (!draftFilters.length) {
        host.innerHTML = '<span class="tag-empty">Правил нет</span>';
        return;
      }
      draftFilters.forEach((rule, index) => {
        const row = document.createElement("div");
        row.className = "settings-row color-filter-row";
        const enabled = document.createElement("input");
        enabled.type = "checkbox";
        enabled.checked = rule.enabled !== false;
        enabled.title = "Включено";
        enabled.onchange = () => {
          rule.enabled = enabled.checked;
        };
        const pattern = document.createElement("input");
        pattern.type = "text";
        pattern.value = rule.pattern || "";
        pattern.placeholder = "*.mp4";
        pattern.oninput = () => {
          rule.pattern = pattern.value;
        };
        const color = document.createElement("select");
        for (const [id, name] of LABEL_COLORS) {
          const option = document.createElement("option");
          option.value = id;
          option.textContent = name;
          option.selected = rule.color === id;
          color.appendChild(option);
        }
        color.onchange = () => {
          rule.color = color.value;
        };
        const del = document.createElement("button");
        del.textContent = "✕";
        del.title = "Удалить правило";
        del.onclick = () => {
          draftFilters.splice(index, 1);
          renderColorFilters();
        };
        row.append(enabled, pattern, color, del);
        host.appendChild(row);
      });
    };
    renderColorFilters();
    $("set-color-filter-add").onclick = () => {
      draftFilters.push({
        id: "cf_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7),
        pattern: "*.txt",
        color: "blue",
        enabled: true,
      });
      renderColorFilters();
    };

    let draftPfa = JSON.parse(JSON.stringify(state.pfa));
    const renderPfa = () => {
      const host = $("set-pfa");
      host.innerHTML = "";
      if (!draftPfa.length) {
        host.innerHTML = '<span class="tag-empty">Ассоциаций нет</span>';
        return;
      }
      draftPfa.forEach((rule, index) => {
        const row = document.createElement("div");
        row.className = "settings-row";
        const pattern = document.createElement("input");
        pattern.type = "text";
        pattern.value = rule.pattern || "";
        pattern.placeholder = "*.txt или txt;md";
        pattern.style.flex = "1";
        pattern.oninput = () => {
          rule.pattern = pattern.value;
        };
        const command = document.createElement("input");
        command.type = "text";
        command.value = rule.command || "";
        command.placeholder = "C:\\Windows\\notepad.exe";
        command.style.flex = "2";
        command.oninput = () => {
          rule.command = command.value;
        };
        const del = document.createElement("button");
        del.textContent = "✕";
        del.title = "Удалить ассоциацию";
        del.onclick = () => {
          draftPfa.splice(index, 1);
          renderPfa();
        };
        row.append(pattern, command, del);
        host.appendChild(row);
      });
    };
    renderPfa();
    $("set-pfa-add").onclick = () => {
      draftPfa.push({ pattern: "*.log", command: "notepad.exe" });
      renderPfa();
    };

    let draftAliases = Object.entries(state.aliases).map(([name, path]) => ({ name, path }));
    const renderAliases = () => {
      const host = $("set-aliases");
      host.innerHTML = "";
      if (!draftAliases.length) {
        host.innerHTML = '<span class="tag-empty">Алиасов нет</span>';
        return;
      }
      draftAliases.forEach((alias, index) => {
        const row = document.createElement("div");
        row.className = "settings-row";
        const name = document.createElement("input");
        name.type = "text";
        name.value = alias.name;
        name.style.width = "90px";
        name.oninput = () => {
          alias.name = name.value.trim().toLowerCase();
        };
        const path = document.createElement("input");
        path.type = "text";
        path.value = alias.path;
        path.style.flex = "1";
        path.oninput = () => {
          alias.path = path.value;
        };
        const del = document.createElement("button");
        del.textContent = "✕";
        del.title = "Удалить алиас";
        del.onclick = () => {
          draftAliases.splice(index, 1);
          renderAliases();
        };
        row.append(name, path, del);
        host.appendChild(row);
      });
    };
    renderAliases();
    $("set-alias-add").onclick = () => {
      const name = $("set-alias-name").value.trim().toLowerCase();
      const path = $("set-alias-path").value.trim();
      if (!name || !path || /[\\/:*?"<>|\s]/.test(name)) {
        toast("Алиас без пробелов и спецсимволов, путь обязателен", "error");
        return;
      }
      draftAliases = draftAliases.filter((a) => a.name !== name);
      draftAliases.push({ name, path });
      $("set-alias-name").value = "";
      $("set-alias-path").value = "";
      renderAliases();
    };

    $("set-backup-path").value = state.backupPath || "";
    $("set-update-url").value = state.updateUrl || "";
    $("set-backup-result").textContent = "";
    $("set-backup-export").onclick = async () => {
      const path = $("set-backup-path").value.trim();
      if (!path) {
        $("set-backup-result").textContent = "Укажите путь к файлу";
        return;
      }
      state.backupPath = path;
      try {
        const snapshot = collectSettingsSnapshot();
        const result = await invoke("save_backup", {
          path,
          data: JSON.stringify(snapshot, null, 2),
        });
        $("set-backup-result").textContent = "Сохранено: " + result.path;
        scheduleSaveSession();
      } catch (err) {
        $("set-backup-result").textContent = "Ошибка: " + err.message;
      }
    };
    $("set-backup-import").onclick = async () => {
      const path = $("set-backup-path").value.trim();
      if (!path) {
        $("set-backup-result").textContent = "Укажите путь к файлу";
        return;
      }
      try {
        const result = await invoke("load_backup", { path });
        applySettingsSnapshot(JSON.parse(result.text));
        $("settings-backdrop").classList.add("hidden");
        toast("Настройки импортированы", "ok", 1800);
      } catch (err) {
        $("set-backup-result").textContent = "Ошибка: " + err.message;
      }
    };

    $("set-cache-clear").onclick = async () => {      try {
        const info = await invoke("thumbs_cache_clear");
        $("set-cache-info").textContent = formatCacheInfo(info);
        toast("Кэш миниатюр очищен", "ok", 1600);
      } catch (err) {
        toast(err.message, "error");
      }
    };
    $("settings-search").oninput = () => {
      const query = $("settings-search").value.trim().toLowerCase();
      const box = $("settings-box");
      let currentSection = null;
      let sectionHasMatch = false;
      const flushSection = () => {
        if (currentSection) {
          currentSection.style.display = !query || sectionHasMatch ? "" : "none";
        }
      };
      for (const node of box.children) {
        if (
          node.id === "settings-search" ||
          node.id === "settings-title" ||
          node.id === "settings-actions"
        ) {
          continue;
        }
        if (node.classList.contains("settings-section")) {
          flushSection();
          currentSection = node;
          sectionHasMatch = !query || node.textContent.toLowerCase().includes(query);
        } else if (!query) {
          node.style.display = "";
        } else if (node.textContent.toLowerCase().includes(query)) {
          node.style.display = "";
          sectionHasMatch = true;
        } else {
          node.style.display = "none";
        }
      }
      flushSection();
    };
    $("settings-cancel").onclick = () => {
      hotkeyCapture = null;
      backdrop.classList.add("hidden");
    };
    $("settings-ok").onclick = () => {
      const newHidden = $("set-show-hidden").checked;
      const newPreview = $("set-show-preview").checked;
      const newZoom = Number($("set-zoom").value);
      const newFoldersFirst = $("set-folders-first").checked;
      state.previewHoldMs = clamp(Number($("set-hold-ms").value) || 180, 80, 2000);
      state.previewAutoplay = $("set-pv-autoplay").checked;
      state.previewBlowUp = $("set-pv-blowup").checked;
      state.previewPlayMode = $("set-pv-playmode").value === "once" ? "once" : "loop";
      state.previewFirstSeconds = clamp(Number($("set-pv-first-seconds").value) || 0, 0, 3600);
      state.previewStaticSkipMs = clamp(Number($("set-pv-static-skip").value) || 0, 0, 60000);
      state.previewDelayMs = clamp(Number($("set-pv-delay").value) || 0, 0, 5000);
      state.previewKeepPlayingHidden = $("set-pv-keep-playing").checked;
      state.previewAudioWhenHidden = $("set-pv-audio-hidden").checked;
      state.previewZoomFit = $("set-pv-zoom-fit").checked;
      state.previewBorderStyle =
        document.querySelector('input[name="set-pv-border"]:checked')?.value || "none";
      state.previewHighQuality = $("set-pv-hq").checked;
      state.previewAutoRotate = $("set-pv-rotate").checked;
      state.previewTransparency = $("set-pv-transparency").value;
      state.previewTransparencyColor1 = $("set-pv-trans-c1").value;
      state.previewTransparencyColor2 = $("set-pv-trans-c2").value;
      state.previewOverlayZoomFit = $("set-pv-overlay-zoomfit").checked;
      state.previewOverlayTopAlign = $("set-pv-overlay-topalign").checked;
      state.previewOverlayBg = $("set-pv-overlay-bg").value;
      state.previewTabSpaces = clamp(Number($("set-pv-tab-spaces").value) || 0, 0, 8);
      state.previewUtf8Detect = $("set-pv-utf8").checked;
      state.foldersAlwaysAsc = $("set-sort-folders-asc").checked;
      state.mixedSortDate = $("set-sort-mixed-date").checked;
      state.sortByBaseName = $("set-sort-by-base").checked;
      state.sortSizeDescDefault = $("set-sort-size-desc").checked;
      state.sortDateDescDefault = $("set-sort-date-desc").checked;
      state.keepCurrentInView = $("set-sort-keep-current").checked;
      state.scrollTopAfterSort = $("set-sort-scroll-top").checked;
      state.showSortHeaders = $("set-sort-headers").checked;
      state.renameExcludeExt = $("set-rename-exclude-ext").checked;
      state.renameHideExtension = $("set-rename-hide-ext").checked;
      state.renameSerialUpDown = $("set-rename-serial").checked;
      state.renameShowLength = $("set-rename-show-length").checked;
      state.renameUseDialog = $("set-rename-use-dialog").checked;
      state.renameAutoReplaceInvalid = $("set-rename-auto-replace").checked;
      state.renameResortAfter = $("set-rename-resort").checked;
      state.renameArchiveOnFolder = $("set-rename-archive-folder").checked;
      state.autoRefresh = $("set-auto-refresh").checked;
      state.refreshIncludeNetwork = $("set-refresh-network").checked;
      state.refreshDuringOps = $("set-refresh-during-ops").checked;
      state.dimSelectedIcons = $("set-dim-selected-icons").checked;
      state.genericIconsFast = $("set-generic-icons-fast").checked;
      state.genericIconsOnlyNetwork = $("set-generic-icons-network-only").checked;
      state.customIconsEnabled = $("set-custom-icons-enabled").checked;
      state.historyNoDuplicates = $("set-history-no-dup").checked;
      state.historyRetainsSelections = $("set-history-retain-selection").checked;
      state.singleClickOpen = $("set-single-click-open").checked;
      state.singleClickIconOnly = $("set-single-click-icon-only").checked;
      state.pointToSelect = $("set-point-to-select").checked;
      state.pointToSelectIconOnly = $("set-point-to-select-icon-only").checked;
      state.hoverHighlight = $("set-hover-highlight").checked;
      state.dragShowStatus = $("set-drag-show-status").checked;
      state.disallowDragFromList = $("set-disallow-drag-list").checked;
      state.confirmDragDrop = $("set-confirm-drag-drop").checked;
      state.confirmCopyMove = $("set-confirm-copy-move").checked;
      state.deleteOnKeyUp = $("set-delete-on-keyup").checked;
      state.copyTrailingSlash = $("set-copy-trailing-slash").checked;
      state.pasteToSelectedFolder = $("set-paste-to-selected").checked;
      state.showEmptyListMessage = $("set-empty-list-message").checked;
      state.showVersionInStatus = $("set-status-version").checked;
      state.startupPath = $("set-startup-path").value.trim();
      state.startupExpandTree = $("set-startup-expand-tree").checked;
      state.startupPane = $("set-startup-pane").value;
      state.startupWindowState = $("set-startup-window-state").value;
      state.cliPathNewTab = $("set-cli-path-new-tab").checked;
      state.trayOnClose = $("set-tray-on-close").checked;
      state.minimizeToTrayStart = $("set-minimize-tray-start").checked;
      state.checkUpdatesOnStartup = $("set-check-updates-startup").checked;
      state.backupSessionOnSave = $("set-backup-session").checked;
      state.keepPaneDataPrivate = $("set-keep-pane-private").checked;
      state.accentColor = $("set-accent-color").value;
      state.listStylesGlobal = $("set-st-global").checked;
      state.semiGrid = $("set-st-semi-grid").checked;
      state.underlineSelected = $("set-st-underline-selected").checked;
      state.stickyCheckbox = $("set-st-sticky-checkbox").checked;
      state.lineSpacing = parseFloat($("set-st-line-spacing").value) || 1;
      state.showAgeMaxHours = Math.max(0, Number($("set-st-age-max-hours").value) || 0);
      state.clipDimmedIcons = $("set-st-clip-dimmed").checked;
      state.clipColoredLines = $("set-st-clip-colored").checked;
      state.verticalGridLines = $("set-st-vertical-grid").checked;
      state.nameColMinWidth = Math.max(0, Number($("set-st-name-min-width").value) || 0);
      state.autosizeMaxWidth = Math.max(0, Number($("set-st-autosize-max").value) || 0);
      state.fontMain = $("set-font-main").value.trim();
      state.fontButtons = $("set-font-buttons").value.trim();
      state.fontToolbar = $("set-font-toolbar").value.trim();
      state.fontCode = $("set-font-code").value.trim();
      state.fontEdit = $("set-font-edit").value.trim();
      state.zoomByWheel = $("set-zoom-wheel").checked;
      state.foBackground = $("set-fo-background").checked;
      state.foQueue = $("set-fo-queue").checked;
      state.foSuppressDeleteConfirm = $("set-fo-suppress-delete").checked;
      state.foPreservePerms = $("set-fo-preserve-perms").checked;
      state.foProgressModeless = $("set-fo-progress-modeless").checked;
      state.undoLogEnabled = $("set-undo-log").checked;
      state.undoRemember = $("set-undo-remember").checked;
      state.undoEvenWithoutSaving = $("set-undo-even-exit").checked;
      state.undoMaxEntries = Math.max(0, Number($("set-undo-max").value) || 100);
      state.undoLabelFormat = $("set-undo-label-format").value;
      state.undoPromptMode = $("set-undo-prompt-mode").value;
      state.undoShowLastActions = $("set-undo-show-last").checked;
      state.undoSingleStepMode = $("set-undo-single-step").value;
      state.undoShowOptions = $("set-undo-show-options").checked;
      state.clipLogEnabled = $("set-clip-log").checked;
      state.findShowRelativePath = $("set-find-relative-path").checked;
      state.findSyncTree = $("set-find-sync-tree").checked;
      state.findCacheResults = $("set-find-cache").checked;
      state.findCacheMax = Math.max(0, Number($("set-find-cache-max").value) || 1000);
      state.findFollowJunctions = $("set-find-follow-junctions").checked;
      state.findShowResultsIn = $("set-find-results-in").value;
      state.findShowQuickInCurrent = $("set-find-quick-current").checked;
      state.findShowInfoInList = $("set-find-show-info").checked;
      state.findInheritColumns = $("set-find-inherit-cols").checked;
      state.findExtendedPattern = $("set-find-extended").checked;
      state.findSmartBoolean = $("set-find-smart-bool").checked;
      state.branchPersistAcross = $("set-branch-persist").checked;
      state.branchToggleSameQuery = $("set-branch-toggle-same").checked;
      state.branchAutoRefresh = $("set-branch-autorefresh").checked;
      state.branchLevelIndentPx = Math.max(0, Number($("set-branch-indent").value) || 12);
      state.branchTreeSortDefault = $("set-branch-tree-sort").checked;
      state.branchFoldersPassFilters = $("set-branch-folders-pass").checked;
      state.branchMultiTop = $("set-branch-multi-top").checked;
      state.branchDefaultType = $("set-branch-type").value;
      state.vfFilesOnly = $("set-vf-files-only").checked;
      state.vfPersistAcross = $("set-vf-persist").checked;
      state.vfToggleSameFilter = $("set-vf-toggle-same").checked;
      state.vfIgnoreDiacritics = $("set-vf-ignore-diacritics").checked;
      state.vfExtendedPattern = $("set-vf-extended").checked;
      state.vfShowInfoInList = $("set-vf-show-info").checked;
      state.vfShowInfoInTab = $("set-vf-show-tab").checked;
      state.lfHighlight = $("set-lf-highlight").checked;
      state.lfAutoSelectFirst = $("set-lf-autoselect").checked;
      state.lfPersistent = $("set-lf-persistent").checked;
      state.lfNavKeys = $("set-lf-navkeys").checked;
      state.lfDelayMs = Math.max(0, Number($("set-lf-delay").value) || 0);
      state.taEnabled = $("set-ta-enable").checked;
      state.taMatchMode = $("set-ta-match-mode").value;
      state.taHighlight = $("set-ta-highlight").checked;
      state.taIgnoreDiacritics = $("set-ta-ignore-diacritics").checked;
      state.taPasteAndFind = $("set-ta-paste").checked;
      state.taRedirectToFilter = $("set-ta-redirect").checked;
      state.thSize1W = Math.max(0, Number($("set-th-size1-w").value) || 64);
      state.thSize1H = Math.max(0, Number($("set-th-size1-h").value) || 64);
      state.thSize2W = Math.max(0, Number($("set-th-size2-w").value) || 192);
      state.thSize2H = Math.max(0, Number($("set-th-size2-h").value) || 192);
      state.thSize3W = Math.max(0, Number($("set-th-size3-w").value) || 300);
      state.thSize3H = Math.max(0, Number($("set-th-size3-h").value) || 200);
      state.thCacheOnDisk = $("set-th-cache-disk").checked;
      state.thIncludeLocal = $("set-th-include-local").checked;
      state.thIncludeRemovable = $("set-th-include-removable").checked;
      state.thIncludeSearchResults = $("set-th-include-search").checked;
      state.thCachedOnly = $("set-th-cached-only").checked;
      state.thCreateAll = $("set-th-create-all").checked;
      state.thShowRaw = $("set-th-show-raw").checked;
      state.thShowNonImages = $("set-th-show-nonimages").checked;
      state.thShowFolder = $("set-th-show-folder").checked;
      state.thShowInTiles = $("set-th-show-tiles").checked;
      state.thSmallSize = Math.max(0, Number($("set-th-small-size").value) || 64);
      state.thLargeSize = Math.max(0, Number($("set-th-large-size").value) || 192);
      state.thShowFileIcon = $("set-th-show-icon").checked;
      state.thShowCaption = $("set-th-show-caption").checked;
      state.thFilmStrip = $("set-th-filmstrip").checked;
      state.thShowDimensions = $("set-th-show-dims").checked;
      state.thAlignBottom = $("set-th-align-bottom").checked;
      state.thZoomFill = $("set-th-zoom-fill").checked;
      state.thQuality = $("set-th-quality").value;
      state.thTransparency = $("set-th-transparency").value;
      state.thStyle = $("set-th-style").value;
      state.thPadding = Math.max(0, Number($("set-th-padding").value) || 5);
      state.thCaptionLines = Math.max(0, Number($("set-th-caption-lines").value) || 4);
      state.thUseBg = $("set-th-use-bg").checked;
      state.thBgColor = $("set-th-bg-color").value;
      state.buWholeScreen = $("set-bu-wholescreen").checked;
      state.buCentered = $("set-bu-centered").checked;
      state.buBorder = $("set-bu-border").checked;
      state.buShrinkToFit = $("set-bu-shrink").checked;
      state.buFitWidthOnly = $("set-bu-fitwidth").checked;
      state.buAllowPanning = $("set-bu-panning").checked;
      state.buMovement = $("set-bu-movement").value;
      state.buOnLeft = $("set-bu-on-left").checked;
      state.buOnMiddle = $("set-bu-on-middle").checked;
      state.buOnRight = $("set-bu-on-right").checked;
      state.buStayUp = $("set-bu-stayup").checked;
      state.buFitToScreen = $("set-bu-fitoscreen").checked;
      state.buFitWidthPopup = $("set-bu-fitwidthpopup").checked;
      state.buByThumb = $("set-bu-bythumb").checked;
      state.buIconsToo = $("set-bu-iconstoo").checked;
      state.buAudioPreview = $("set-bu-audiopreview").checked;
      state.buAudioLoop = $("set-bu-audioloop").checked;
      state.buFolderPreview = $("set-bu-folderpreview").checked;
      state.buFolderInTree = $("set-bu-folder-tree").checked;
      state.buFolderInList = $("set-bu-folder-list").checked;
      state.buFolderLeftUp = $("set-bu-folder-left").checked;
      state.buFolderRightUp = $("set-bu-folder-right").checked;
      state.buFolderSort = $("set-bu-folder-sort").value;
      state.previewOverlayStatusBar = $("set-pv-overlay-statusbar").checked;
      state.tabNewPath = $("set-tab-new-path").value;
      state.tabOpenNext = $("set-tab-open-next").value;
      state.tabCloseActivate = $("set-tab-close-activate").value;
      state.tabCycleMRU = $("set-tab-cycle-mru").checked;
      state.tabReuseExisting = $("set-tab-reuse").checked;
      state.tabMaxCount = Math.max(0, Number($("set-tab-max-count").value) || 0);
      state.tabMaxWidth = Math.max(0, Number($("set-tab-max-width").value) || 0);
      state.tabShowIcons = $("set-tab-show-icons").checked;
      state.tabSelectedBold = $("set-tab-selected-bold").checked;
      state.tabFlexibleWidth = $("set-tab-flexible").checked;
      state.tabShowNewBtn = $("set-tab-show-new").checked;
      state.tabShowListBtn = $("set-tab-show-list").checked;
      state.tabPromptLocked = $("set-tab-prompt-locked").checked;
      state.tabDragAutoSelect = $("set-tab-drag-autoselect").checked;
      state.tabDragDelayMs = Math.max(0, Number($("set-tab-drag-delay").value) || 1000);
      state.tabDragInactivePane = $("set-tab-drag-inactive").checked;
      state.tabCaptions = $("set-tab-captions").value;
      state.tabCloseMode = $("set-tab-close-mode").value;
      state.tabVisualStyle = $("set-tab-visual-style").value;
      state.tabYellowHighlight = $("set-tab-yellow").checked;
      state.tabAutosaveTabsets = $("set-tab-autosave-tabsets").checked;
      state.tabHomeRestoresLayout = $("set-tab-home-layout").checked;
      state.dpTabKey = $("set-dp-tabkey").value;
      state.dpResizeMode = $("set-dp-resize").value;
      state.dpKeepFirst = $("set-dp-keep-first").checked;
      state.dpSyncRelative = $("set-dp-sync-relative").checked;
      state.shellScope = $("set-shell-scope").value;
      state.shellAsDefault = $("set-shell-default").checked;
      state.dndUseStandard = $("set-dnd-standard").checked;
      state.dndSameDrive = $("set-dnd-same").value;
      state.dndDiffDrive = $("set-dnd-diff").value;
      state.featTagging = $("set-feat-tagging").checked;
      state.featUserCommands = $("set-feat-usercmd").checked;
      state.featScripting = $("set-feat-scripting").checked;
      state.featDualPane = $("set-feat-dual").checked;
      state.featTabsets = $("set-feat-tabsets").checked;
      state.featCatalog = $("set-feat-catalog").checked;
      state.featShortcuts = $("set-feat-shortcuts").checked;
      state.deleteToRecycleBin = $("set-delete-to-recycle").checked;
      state.foBackgroundScope = $("set-fo-background-scope").value;
      state.foCustomCopyUse = $("set-fo-custom-use").checked;
      state.foCustomCopyAllCopy = $("set-fo-custom-allcopy").checked;
      state.foCustomCopyNoProgressDup = $("set-fo-custom-noprogressdup").checked;
      state.foCustomCopyAllMove = $("set-fo-custom-allmove").checked;
      state.foCustomCopyCrossOnly = $("set-fo-custom-crossonly").checked;
      state.foCustomCopyNoProgressIntra = $("set-fo-custom-noprogressintra").checked;
      state.foDefaultRepeat = $("set-fo-default-repeat").checked;
      if (state._copyHandlersLoaded)
        state.foExternalHandler = $("set-fo-external-handler").value;
      state.foBackupReplace = $("set-fo-backup-replace").checked;
      state.foBackupReplacePath = $("set-fo-backup-path").value;
      applyXy4Settings(true);
      invoke("set_tray_on_close", { on: state.trayOnClose }).catch(() => {});
      applyAccentColor();
      applyTogglesToDom();
      state.theme = $("set-theme").value === "light" ? "light" : "dark";
      state.uiLanguage = $("set-language").value;
      applyLanguage();
      const newDateFormat = $("set-date-format").value;
      if (newDateFormat !== state.dateFormat) {
        state.dateFormat = newDateFormat;
        refreshBothPanes(true);
      }
      state.confirmDelete = $("set-confirm-delete").checked;
      state.confirmBatch = $("set-confirm-batch").checked;
      state.defaultConflictPolicy = $("set-conflict-policy").value;
      state.contentSearchExtensions = $("set-content-extensions").value;
      state.updateUrl = $("set-update-url").value.trim();
      state.thumbCacheLimitMb = clamp(
        Number($("set-cache-limit").value) || 512,
        16,
        20480
      );
      state.aiEndpoint = $("set-ai-endpoint").value.trim();
      state.aiApiKey = $("set-ai-key").value;
      state.wineHotkey = $("set-wine-hotkey").checked;
      invoke("set_context_menu", { enabled: $("set-shell-context").checked }).catch((e) =>
        toast(e.message, "error")
      );
      invoke("set_wine_hotkey", { enabled: state.wineHotkey }).catch((e) =>
        toast(e.message, "error")
      );
      hotkeyCapture = null;
      backdrop.classList.add("hidden");
      applyTheme();
      state.treeSections = {
        ...state.treeSections,
        favorites: $("set-tree-favorites").checked,
        catalog: $("set-tree-catalog").checked,
        quick: $("set-tree-quick").checked,
        recent: $("set-tree-recent").checked,
        drives: $("set-tree-drives").checked,
      };
      state.catalog = draftCatalog;
      renderTree();
      state.columns.order = [...draftOrder];
      state.columns.visible = { ...draftVisible, name: true };
      state.customColumns = draftCustomColumns;
      state.viewDefaults = draftViewDefaults;
      if (draftClearFolderViews) {
        state.folderViews = {};
        skipNextFolderViewCapture = true;
      }
      state.useViewDefaultsForNewTabs = $("set-defaults-newtabs").checked;
      state.scripts = draftScripts;
      state.hotkeys = draftHotkeys;
      for (const id of Object.keys(state.hotkeys)) {
        if (id.startsWith("script:") && !state.scripts.some((s) => "script:" + s.id === id)) {
          delete state.hotkeys[id];
        }
      }
      state.customToolbar = draftToolbar.filter(
        (item) =>
          !(
            item &&
            typeof item.actionId === "string" &&
            item.actionId.startsWith("script:") &&
            !state.scripts.some((s) => "script:" + s.id === item.actionId)
          )
      );
      renderCustomToolbar();
      state.colorFilters = draftFilters.filter((r) => (r.pattern || "").trim());
      state.pfa = draftPfa.filter((r) => (r.pattern || "").trim() && (r.command || "").trim());
      state.aliases = Object.fromEntries(
        draftAliases.filter((a) => a.name && a.path).map((a) => [a.name, a.path])
      );
      renderPane("left");
      if (state.splitView) renderPane("right");
      if (newPreview !== state.showPreview) setPreviewVisible(newPreview);
      if (state.currentPreview && state.currentPreviewEntry)
        renderPreview(state.currentPreview, state.currentPreviewEntry);
      if (newZoom !== Number(elZoomSlider.value)) applyZoom(newZoom);
      if (newHidden !== state.showHidden) setShowHidden(newHidden);
      if (newFoldersFirst !== state.foldersFirst) {
        state.foldersFirst = newFoldersFirst;
        refreshBothPanes(true);
      }
      invoke("thumbs_cache_set_limit", {
        limitBytes: state.thumbCacheLimitMb * 1024 * 1024,
      }).catch(() => {});
      scheduleSaveSession();
      toast("Настройки сохранены", "ok", 1400);
    };
  }

  let modalInfoClose = null;

  function modalInfo(title, html) {
    return new Promise((resolve) => {
      if (modalInfoClose) {
        const prev = modalInfoClose;
        modalInfoClose = null;
        prev();
      }
      const backdrop = $("modal-backdrop");
      const input = $("modal-input");
      const textEl = $("modal-text");
      $("modal-title").textContent = title;
      textEl.innerHTML = html;
      textEl.classList.remove("hidden");
      input.classList.add("hidden");
      $("modal-cancel").classList.add("hidden");
      backdrop.classList.remove("hidden");
      const close = () => {
        backdrop.classList.add("hidden");
        $("modal-ok").onclick = null;
        $("modal-cancel").onclick = null;
        if (modalInfoClose === close) modalInfoClose = null;
        resolve();
      };
      modalInfoClose = close;
      $("modal-ok").onclick = close;
      $("modal-cancel").onclick = close;
    });
  }

  // ---------------------------------------------------------------- Menus
  function closeMenus() {
    elMenuLayer.innerHTML = "";
    menuOpen = false;
  }

  function menuModel() {
    return {
      file: [
        { label: "Новая вкладка", shortcut: "Ctrl+T", action: () => newTab(state.activePane) },
        { label: "Новая папка", shortcut: "F7", action: newFolder },
        { label: "Новый файл", shortcut: "Ctrl+Shift+N", action: newFile },
        { sep: true },
        { label: "Переименовать", shortcut: "F2", action: renameSelected },
        { label: "Удалить в корзину", shortcut: "Del", action: deleteSelected },
        { sep: true },
        { label: "Новое окно", action: () => openInNewWindow() },
        { label: "Выход", action: () => invoke("exit_app").catch(() => {}) },
      ],
      edit: [
        { label: "Отменить", shortcut: "Ctrl+Z", action: () => undoAction(false) },
        { label: "Повторить", shortcut: "Ctrl+Y", action: () => undoAction(true) },
        { label: "История операций...", action: showUndoHistory },
        { sep: true },
        { label: "Копировать", shortcut: "Ctrl+C", action: () => copySelection(false) },
        { label: "Вырезать", shortcut: "Ctrl+X", action: () => copySelection(true) },
        {
          label: "Вставить",
          shortcut: "Ctrl+V",
          action: pasteClipboard,
          disabled: !state.clipboard,
        },
        { sep: true },
        { label: "Выделить всё", shortcut: "Ctrl+A", action: selectAll },
        { label: "Выделить по маске...", action: selectByMask },
        { label: "Выделить только файлы", action: () => selectOnly("files") },
        { label: "Выделить только папки", action: () => selectOnly("dirs") },
        { label: "Инвертировать выделение", shortcut: "Ctrl+Shift+I", action: invertSelection },
        { label: "Снять выделение", shortcut: "Esc", action: clearSelection },
        { sep: true },
        { label: "Копировать в другую панель", shortcut: "Ctrl+F5", action: () => copyToOtherPane(true) },
        { label: "Переместить в другую панель", shortcut: "F6", action: () => copyToOtherPane(false) },
        { sep: true },
        { label: "Восстановить закрытую вкладку", shortcut: "Ctrl+Alt+T", action: reopenClosedTab },
      ],
      view: [
        { label: "Миниатюры", action: () => setViewMode("thumbs") },
        { label: "Таблица", action: () => setViewMode("details") },
        { sep: true },
        { label: "Увеличить", shortcut: "Ctrl+Wheel", action: () => applyZoom(Number(elZoomSlider.value) + 15) },
        { label: "Уменьшить", action: () => applyZoom(Number(elZoomSlider.value) - 15) },
        { label: "Сбросить масштаб", action: () => applyZoom(185) },
        { sep: true },
        {
          label: (state.showHidden ? "Скрыть" : "Показать") + " скрытые файлы",
          shortcut: "Ctrl+H",
          action: () => setShowHidden(!state.showHidden),
        },
        {
          label: "Панель предпросмотра",
          shortcut: "F11",
          action: () => setPreviewVisible(!state.showPreview),
        },
        {
          label: "Сбросить ширину колонок",
          action: () => {
            state.columnWidths = { ...DEFAULT_COLUMN_WIDTHS };
            applyColumnWidths();
            scheduleSaveSession();
          },
        },
        {
          label: "Автоподбор ширины колонок",
          action: autofitAllColumns,
        },
        {
          label: state.theme === "light" ? "Тёмная тема" : "Светлая тема",
          action: toggleTheme,
        },
      ],
      go: [
        { label: "Назад", shortcut: "Alt+Left", action: goBack },
        { label: "Вперёд", shortcut: "Alt+Right", action: goForward },
        { label: "Вверх", shortcut: "Backspace", action: goUp },
        { sep: true },
        { label: "Домашняя папка", action: goHome },
        { label: "Hotlist...", shortcut: "Ctrl+J", action: openHotlist },
        { label: "Обновить", shortcut: "F5", action: () => refreshBothPanes(false) },
      ],
      panes: [
        { label: "Две панели", shortcut: "F10", action: () => setSplitView(!state.splitView) },
        {
          label: state.syncPanes
            ? "Выключить синхронизацию панелей"
            : "Синхронизация панелей (различия)",
          action: () => setSyncPanes(!state.syncPanes),
        },
        { label: "Поменять панели местами", shortcut: "Ctrl+Shift+X", action: swapPanes },
        { sep: true },
        {
          label: "Фокус в левую панель",
          action: () => {
            setActivePane("left");
            $("view-left").focus();
          },
        },
        {
          label: "Фокус в правую панель",
          action: () => {
            if (!state.splitView) setSplitView(true);
            setActivePane("right");
            $("view-right").focus();
          },
        },
        { sep: true },
        { label: "Новая вкладка слева", action: () => newTab("left") },
        { label: "Новая вкладка справа", action: () => newTab("right") },
        {
          label: "Дублировать вкладку",
          shortcut: "Ctrl+D",
          action: () => {
            const tab = activeTab(state.activePane);
            if (tab) duplicateTab(state.activePane, tab.id);
          },
        },
      ],
      tools: [
        { label: "Настройки...", action: openSettings },
        { sep: true },
        {
          label: "Корзина...",
          action: openRecycleDialog,
        },
        {
          label: "Очистить корзину...",
          action: emptyRecycleBin,
        },
        {
          label: "Найти файлы (панель)",
          action: () => toggleFindPanel(),
        },
        {
          label: "Копировать размер файла в байтах",
          action: copySelectedSizeBytes,
        },
        {
          label: "Дописать дату изменения к имени",
          action: () => appendToFilenames("date"),
        },
        {
          label: "Дописать размер изображения к имени",
          action: () => appendToFilenames("dims"),
        },
        {
          label: "Настроить ассоциации файлов...",
          action: () => {
            openSettings();
            requestAnimationFrame(() => {
              $("set-pfa")?.scrollIntoView({ block: "center" });
            });
          },
        },
        {
          label: "Очередь операций...",
          action: openQueueDialog,
        },
        {
          label: "Умная сортировка...",
          action: openSmartSort,
        },
        {
          label: "Показать в Проводнике",
          action: () => {
            const entry = selectedEntry();
            if (entry) invoke("reveal_in_explorer", { path: entry.path }).catch((e) => toast(e.message, "error"));
          },
        },
        {
          label: "Открыть с помощью...",
          action: () => {
            const entry = selectedEntry();
            if (entry) invoke("open_with", { path: entry.path }).catch((e) => toast(e.message, "error"));
          },
        },
        {
          label: "Открыть терминал здесь",
          action: () => {
            const entry = selectedEntry();
            if (entry) invoke("open_terminal", { path: entry.path }).catch((e) => toast(e.message, "error"));
          },
        },
        {
          label: "Свойства",
          action: () => {
            const entry = selectedEntry();
            if (entry) invoke("show_properties", { path: entry.path }).catch((e) => toast(e.message, "error"));
          },
        },
        {
          label: "Открыть внешним приложением",
          action: () => {
            const entry = selectedEntry();
            if (entry) invoke("open_external", { path: entry.path }).catch((e) => toast(e.message, "error"));
          },
        },
        ...(state.scripts.length ? [{ sep: true }] : []),
        ...state.scripts.map((script) => ({
          label: "▶ " + script.name,
          action: () => runScriptBody(script.body),
        })),
      ],
      agent: [
        {
          label: "AI-командная строка",
          shortcut: "Ctrl+Space",
          action: () => $("btn-ai-toggle").click(),
        },
        {
          label: "Агент-мост: " + (state.agentPort ? `127.0.0.1:${state.agentPort}` : "выключен"),
          disabled: true,
        },
        {
          label: "Копировать адрес моста",
          action: () =>
            copyTextToClipboard(`http://127.0.0.1:${state.agentPort || 47321}`),        },
      ],
      help: [
        { label: "О приложении", action: showAbout },
        { label: "Горячие клавиши", action: showShortcuts },
        { sep: true },
        { label: "Проверить обновления...", action: checkForUpdates },
      ],
    };
  }

  function showMenu(name, anchor) {
    closeMenus();
    const items = menuModel()[name] || [];
    const popup = document.createElement("div");
    popup.className = "menu-popup";

    items.forEach((item) => {
      if (item.sep) {
        const sep = document.createElement("div");
        sep.className = "menu-sep";
        popup.appendChild(sep);
        return;
      }
      const row = document.createElement("div");
      row.className = "menu-row" + (item.disabled ? " disabled" : "");
      row.innerHTML = `<span>${escapeHtml(item.label)}</span>` +
        (item.shortcut ? `<span class="menu-shortcut">${escapeHtml(item.shortcut)}</span>` : "");
      row.addEventListener("click", () => {
        if (item.disabled) return;
        closeMenus();
        if (item.action) item.action();
      });
      popup.appendChild(row);
    });

    elMenuLayer.appendChild(popup);
    const rect = anchor.getBoundingClientRect();
    const popupRect = popup.getBoundingClientRect();
    popup.style.left =
      Math.min(rect.left, window.innerWidth - popupRect.width - 6) + "px";
    popup.style.top = rect.bottom + "px";
    menuOpen = true;
  }

  function showAbout() {
    modalInfo(
      "XRplorer",
      `<p><b>XRplorer</b> ${escapeHtml("0.1.0")}</p>
       <p>Быстрый файловый менеджер для Windows в стиле XYplorer.</p>
       <p>Rust · Tao/Wry (WebView2) · Vanilla JS</p>
       <p>Агент-мост: ${state.agentPort ? `127.0.0.1:${state.agentPort}` : "выключен"}</p>`
    );
  }

  function showShortcuts() {
    const rows = [
      ["Alt+← / Alt+→", "Назад / Вперёд"],
      ["Кнопки мыши Back/Forward", "Назад / Вперёд"],
      ["Двойной клик по пустому месту", "Вверх на уровень"],
      ["Backspace", "Вверх на уровень"],
      ["Enter", "Открыть"],
      ["F2", "Переименовать"],
      ["F5", "Обновить"],
      ["F6", "Переместить в другую панель"],
      ["Ctrl+F5", "Копировать в другую панель"],
      ["F7", "Новая папка"],
      ["F10", "Две панели"],
      ["F11", "Панель предпросмотра"],
      ["Ctrl+T / Ctrl+W", "Новая вкладка / закрыть"],
      ["Ctrl+Tab / Ctrl+Shift+Tab", "Следующая / предыдущая вкладка"],
      ["Ctrl+D", "Дублировать вкладку"],
      ["Ctrl+Alt+T", "Восстановить закрытую вкладку"],
      ["Ctrl+Shift+I", "Инвертировать выделение"],
      ["Ctrl+1..7 / Ctrl+0", "Цветовая метка / снять"],
      ["Ctrl+Shift+T", "Метки и теги..."],
      ["Ctrl+C / X / V", "Копировать / вырезать / вставить"],
      ["Ctrl+Z / Ctrl+Y", "Отменить / повторить"],
      ["Ctrl+H", "Скрытые файлы"],
      ["Ctrl+F", "Фокус в фильтр"],
      ["Ctrl+L", "Редактировать путь"],
      ["Ctrl+Space", "AI-командная строка"],
      ["Ctrl+A", "Выделить всё"],
      ["↑ ↓ ← → / Pg / Home / End", "Навигация"],
      ["Shift+стрелки", "Диапазон выделения"],
      ["ЛКМ (удерживать)", "Полноэкранный предпросмотр"],
    ];
    modalInfo(
      "Горячие клавиши",
      `<table style="border-collapse:collapse">${rows
        .map(
          ([k, v]) =>
            `<tr><td style="padding:2px 12px 2px 0;color:#b39ddb;white-space:nowrap">${escapeHtml(
              k
            )}</td><td>${escapeHtml(v)}</td></tr>`
        )
        .join("")}</table>`
    );
  }

  // ---------------------------------------------------------------- Context menu
  function openInNewTab(paneName, path) {
    const pane = state.panes[paneName];
    saveActiveTabViewState(paneName);
    const tab = makeTab(path);
    pane.tabs.push(tab);
    pane.activeTabId = tab.id;
    setActivePane(paneName);
    navigatePane(paneName, path, false);
  }

  function openInNewWindow(path) {
    invoke("new_instance", { path: path || "" }).catch((err) => toast(err.message, "error"));
  }

  // ---------------------------------------------------------------- Drop stack
  // A temporary collection of paths gathered from anywhere; paste the whole
  // stack into a folder later (copy or move).
  function renderDropStack() {
    const badge = $("drop-stack-count");
    const button = $("btn-drop-stack");
    if (!badge || !button) return;
    badge.textContent = String(state.dropStack.length);
    badge.classList.toggle("hidden", state.dropStack.length === 0);
    button.classList.toggle("has-stack", state.dropStack.length > 0);
  }

  function addToDropStack(paths) {
    let added = 0;
    for (const path of paths) {
      if (path && !state.dropStack.includes(path)) {
        state.dropStack.push(path);
        added++;
      }
    }
    renderDropStack();
    scheduleSaveSession();
    toast(
      added ? `В Drop Stack добавлено: ${added}` : "Уже в Drop Stack",
      "ok",
      1200
    );
  }

  async function pasteDropStack(move) {
    if (!state.dropStack.length) return;
    const tab = activeTab(state.activePane);
    if (!tab) return;
    const sources = [...state.dropStack];
    try {
      await transferWithConflicts(move ? "move" : "copy", sources, tab.path);
      if (move) {
        state.dropStack = [];
        renderDropStack();
        scheduleSaveSession();
      }
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function clearDropStack() {
    state.dropStack = [];
    renderDropStack();
    scheduleSaveSession();
  }

  function openDropStackMenu() {
    const items = [];
    if (!state.dropStack.length) {
      items.push({ label: "Стек пуст", disabled: true });
      items.push({
        label: "Перетащите файлы на эту кнопку или добавьте их через Shift+ПКМ",
        disabled: true,
      });
    } else {
      items.push({ label: `В стеке: ${state.dropStack.length}`, disabled: true });
      items.push({ sep: true });
      items.push({ label: "Копировать стек в текущую папку", action: () => pasteDropStack(false) });
      items.push({ label: "Переместить стек в текущую папку", action: () => pasteDropStack(true) });
      items.push({ sep: true });
      items.push({ label: "Очистить стек", action: clearDropStack });
    }
    const rect = $("btn-drop-stack").getBoundingClientRect();
    renderContextMenu(items, rect.left, rect.bottom);
  }

  // ---------------------------------------------------------------- Attributes
  let attrsDialogEntries = [];

  function toDatetimeLocal(ms) {
    const date = new Date(ms);
    if (!ms || Number.isNaN(date.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return (
      `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
      `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    );
  }

  function fromDatetimeLocal(value) {
    if (!value) return null;
    const ms = new Date(value).getTime();
    return Number.isNaN(ms) ? null : ms;
  }

  function openAttrsDialog(entry) {
    attrsDialogEntries = actionEntries(entry);
    const attrs = entry.attributes || "";
    $("attrs-target").textContent =
      attrsDialogEntries.length > 1
        ? `${attrsDialogEntries.length} элементов: ${entry.path}`
        : entry.path;
    $("attr-readonly").checked = attrs.includes("R");
    $("attr-hidden").checked = attrs.includes("H");
    $("attr-system").checked = attrs.includes("S");
    $("attr-archive").checked = attrs.includes("A");
    const single = attrsDialogEntries.length === 1;
    $("attr-created").disabled = !single;
    $("attr-modified").disabled = !single;
    $("attr-created").value = single ? toDatetimeLocal(entry.createdMs) : "";
    $("attr-modified").value = single ? toDatetimeLocal(entry.modifiedMs) : "";
    $("attrs-note").classList.toggle("hidden", single);
    $("attrs-backdrop").classList.remove("hidden");
  }

  function closeAttrsDialog() {
    $("attrs-backdrop").classList.add("hidden");
  }

  async function applyAttrsDialog() {
    const entries = attrsDialogEntries;
    if (!entries.length) return;
    try {
      await invoke("set_attributes", {
        paths: entries.map((e) => e.path),
        readonly: $("attr-readonly").checked,
        hidden: $("attr-hidden").checked,
        system: $("attr-system").checked,
        archive: $("attr-archive").checked,
      });
      if (entries.length === 1) {
        const entry = entries[0];
        const createdMs = fromDatetimeLocal($("attr-created").value);
        const modifiedMs = fromDatetimeLocal($("attr-modified").value);
        const changedCreated = createdMs !== null && createdMs !== entry.createdMs;
        const changedModified = modifiedMs !== null && modifiedMs !== entry.modifiedMs;
        if (changedCreated || changedModified) {
          await invoke("set_file_times", {
            path: entry.path,
            createdMs: changedCreated ? createdMs : null,
            modifiedMs: changedModified ? modifiedMs : null,
          });
        }
      }
      closeAttrsDialog();
      toast("Атрибуты обновлены", "ok", 1200);
      refreshBothPanes(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function showContextMenu(x, y, paneName, entry) {
    const otherPane = paneName === "left" ? "right" : "left";
    const otherPath = activeTab(otherPane)?.path;
    const selected = Array.from(state.panes[paneName].selected);
    const items = [];

    if (entry.isDir) {
      items.push({ label: "Открыть", action: () => navigatePane(paneName, entry.path, true) });
      items.push({
        label: "Открыть в новой вкладке",
        action: () => openInNewTab(paneName, entry.path),
      });
      items.push({
        label: "Открыть в новом окне",
        action: () => openInNewWindow(entry.path),
      });
      items.push({
        label: isFavorite(entry.path) ? "Убрать из избранного" : "Добавить в избранное",
        action: () => toggleFavorite(entry.path),
      });
    } else {
      items.push({ label: "Открыть", action: () => invoke("open_external", { path: entry.path }).catch((e) => toast(e.message, "error")) });
      const pfa = pfaFor(entry);
      if (pfa) {
        items.push({
          label: `Открыть через ${baseName(pfa.command) || pfa.command}`,
          action: () => openWithPfa(pfa, entry),
        });
      }
    }
    items.push({
      label: isInCatalog(entry.path) ? "Убрать из каталога" : "Добавить в каталог",
      action: () =>
        isInCatalog(entry.path)
          ? removeFromCatalog(entry.path)
          : addToCatalog(entry.path, entry.name, entry.isDir),
    });
    if (entry.extension === "zip") {
      items.push({ sep: true });
      items.push({
        label: "Распаковать в другую панель",
        action: () => extractZipToOtherPane(entry),
      });
      items.push({ label: "Распаковать здесь", action: () => extractZipHere(entry) });
      items.push({
        label: "Распаковать в подпапку",
        action: () => {
          const tab = activeTab();
          if (tab) {
            extractZip(entry, joinPath(tab.path, entry.name.replace(/\.zip$/i, "") || "archive"));
          }
        },
      });
    }
    if (state.sevenZip && EXTERNAL_ARCHIVE_EXTS.includes(entry.extension)) {
      items.push({ sep: true });
      items.push({ label: "Распаковать здесь (7-Zip)", action: () => extractWith7zip(entry, false) });
      items.push({
        label: "Распаковать в другую панель (7-Zip)",
        action: () => extractWith7zip(entry, true),
      });
      items.push({
        label: "Распаковать в подпапку (7-Zip)",
        action: () => {
          const tab = activeTab();
          if (tab) {
            extractWith7zip(
              entry,
              false,
              joinPath(tab.path, baseName(entry.path).replace(/\.[^.]+$/, "") || "archive")
            );
          }
        },
      });
      items.push({
        label: "Распаковать с паролем (7-Zip)...",
        action: () => extractWith7zipPassword(entry, false),
      });
      items.push({
        label: "Открыть в 7-Zip",
        action: () =>
          invoke("sevenzip_open_gui", { archive: entry.path }).catch((err) =>
            toast(err.message, "error")
          ),
      });
    }
    if (
      state.sevenZip &&
      ["zip", "7z"].includes(entry.extension) &&
      actionEntries(entry).length > 1
    ) {
      items.push({
        label: "Добавить выделенное в этот архив (7-Zip)",
        action: () => addSelectionToArchive(entry),
      });
    }
    items.push({ label: "Создать ярлык", action: createShortcutForSelection });
    items.push({ label: "Создать ZIP-архив", action: createZipFromSelection });
    if (state.sevenZip) items.push({ label: "Создать 7z-архив", action: () => create7zArchive() });
    if (state.sevenZip) items.push({ label: "Создать 7z-архив с паролем...", action: create7zWithPassword });
    if (state.sevenZip) items.push({ label: "Создать 7z-архив по томам...", action: create7zWithVolumes });
    items.push({ label: "Разбить файл на части...", action: splitSelectedFile });
    if (actionEntries(entry).length > 1) {
      items.push({ label: "Объединить части...", action: joinSelectedFiles });
    }
    items.push({
      label: "Добавить в Drop Stack",
      action: () => addToDropStack(actionEntries(entry).map((e) => e.path)),
    });
    items.push({
      label: "Сохранить как бумажную папку...",
      action: createPaperFolderFromSelection,
    });
    if (otherPath) {
      items.push({ sep: true });
      items.push({
        label: "Переместить в другую панель",
        shortcut: "F6",
        action: () => copyToOtherPane(false),
      });
      items.push({
        label: "Копировать в другую панель",
        shortcut: "Ctrl+F5",
        action: () => copyToOtherPane(true),
      });
    }
    items.push({ sep: true });
    items.push({
      label: "Переместить в новую подпапку...",
      action: () => moveSelectionToNewSubfolder("move"),
    });
    items.push({
      label: "Копировать в новую подпапку...",
      action: () => moveSelectionToNewSubfolder("copy"),
    });
    items.push({ label: "Копировать в...", action: () => openHotlistForTransfer("copy") });
    items.push({ label: "Переместить в...", action: () => openHotlistForTransfer("move") });
    items.push({ sep: true });
    items.push({
      label: "Копировать путь",
      action: () => copyTextToClipboard(selected.join("\n")),
    });
    items.push({
      label: "Копировать имя",
      action: () => copyTextToClipboard(entry.name),
    });
    items.push({ label: "Хеш SHA-256...", action: () => showFileHashes("sha256") });
    items.push({ label: "Хеш SHA-512...", action: () => showFileHashes("sha512") });
    if (!entry.isDir && actionEntries(entry).length === 2) {
      items.push({ label: "Сравнить файлы...", action: compareSelectedFiles });
    }
    items.push({ sep: true });
    items.push({
      colors: true,
      current: entry.color || null,
      onPick: (color) => applyColor(actionEntries(entry), color),
    });
    items.push({
      label: "Метка и теги...",
      shortcut: "Ctrl+Shift+T",
      action: () => openTagDialog(entry),
    });
    items.push({
      label: entry.comment ? "Комментарий..." : "Добавить комментарий...",
      action: async () => {
        const comment = await modalPrompt("Комментарий", entry.comment || "");
        if (comment === null) return;
        invoke("set_file_comment", { path: entry.path, comment: comment.trim() || null })
          .then(() => refreshBothPanes(true))
          .catch((err) => toast(err.message, "error"));
      },
    });
    items.push({ sep: true });
    items.push({ label: "Переименовать", shortcut: "F2", action: renameSelected });
    items.push({ label: "Дублировать", action: duplicateSelection });
    items.push({ label: "Удалить в корзину", shortcut: "Del", action: deleteSelected });
    items.push({ label: "Стереть без восстановления...", action: wipeSelected });
    items.push({ sep: true });
    items.push({
      label: "Показать в Проводнике",
      action: () => invoke("reveal_in_explorer", { path: entry.path }).catch((e) => toast(e.message, "error")),
    });
    items.push({
      label: "Перейти к папке файла",
      action: () => navigatePane(paneName, parentPath(entry.path), true),
    });
    items.push({
      label: "Открыть с помощью...",
      action: () => invoke("open_with", { path: entry.path }).catch((e) => toast(e.message, "error")),
    });
    let needsOpenWith = false;
    if (!entry.isDir) {
      const cachedApps = openWithCache.get((entry.extension || "").toLowerCase());
      if (cachedApps?.length) {
        for (const app of cachedApps.slice(0, 8)) items.push(openWithAppItem(app, entry));
      } else {
        items.push({
          label: "Открыть через: загрузка...",
          disabled: true,
          marker: "openwith",
          path: entry.path,
        });
        needsOpenWith = true;
      }
    }
    items.push({
      label: "Открыть терминал здесь",
      action: () => invoke("open_terminal", { path: entry.path }).catch((e) => toast(e.message, "error")),
    });
    items.push({
      label: "Атрибуты и время...",
      action: () => openAttrsDialog(entry),
    });
    if (entry.isDir) {
      items.push({
        label: "Иконка папки...",
        action: async () => {
          const icon = await modalPrompt(
            "Иконка папки (эмодзи или текст, пустое — сброс)",
            entry.icon || ""
          );
          if (icon === null) return;
          invoke("set_file_icon", { path: entry.path, icon: icon.trim() || null })
            .then(() => {
              refreshBothPanes(true);
              refreshTree();
            })
            .catch((err) => toast(err.message, "error"));
        },
      });
    }
    items.push({
      label: "Свойства",
      action: () => invoke("show_properties", { path: entry.path }).catch((e) => toast(e.message, "error")),
    });

    renderContextMenu(items, x, y);
    if (needsOpenWith) extendOpenWith(entry);
  }

  function showBackgroundMenu(x, y, paneName) {
    const tab = activeTab(paneName);
    const items = [];
    if (tab) {
      items.push({
        label: isFavorite(tab.path) ? "Убрать из избранного" : "Добавить в избранное",
        action: () => toggleFavorite(tab.path),
      });
      items.push({
        label: isInCatalog(tab.path) ? "Убрать из каталога" : "Добавить в каталог",
        action: () =>
          isInCatalog(tab.path) ? removeFromCatalog(tab.path) : addToCatalog(tab.path, baseName(tab.path), true),
      });
      items.push({ sep: true });
    }
    items.push(
      { label: "Новая папка", shortcut: "F7", action: newFolder },
      { label: "Новый файл", shortcut: "Ctrl+Shift+N", action: newFile },
      {
        label: "Вставить",
        shortcut: "Ctrl+V",
        action: pasteClipboard,
      },
      { label: "Обновить", shortcut: "F5", action: () => refreshBothPanes(false) },
      {
        label: "Сортировка…",
        action: () => {
          const sortFields = [
            ["name", "По имени"],
            ["extension", "По типу"],
            ["size", "По размеру"],
            ["modified", "По дате изменения"],
            ["created", "По дате создания"],
            ["recent", "По недавнему переносу"],
            ["label", "По метке"],
            ["tags", "По тегам"],
          ];
          const applySort = (field, order) => {
            state.sortField = field;
            if (order) state.sortOrder = order;
            else if (field === "recent" || field === "modified" || field === "created" || field === "size") {
              state.sortOrder = "desc";
            } else {
              state.sortOrder = "asc";
            }
            if (BACKEND_SORT_FIELDS.has(field)) refreshBothPanes(true);
            else {
              renderPane("left");
              if (state.splitView) renderPane("right");
            }
            scheduleSaveSession();
          };
          const sortItems = sortFields.map(([id, label]) => ({
            label: (state.sortField === id ? "✓ " : "   ") + label,
            action: () => applySort(id),
          }));
          sortItems.push(
            { sep: true },
            {
              label: (state.sortOrder === "asc" ? "✓ " : "   ") + "По возрастанию",
              action: () => applySort(state.sortField, "asc"),
            },
            {
              label: (state.sortOrder === "desc" ? "✓ " : "   ") + "По убыванию",
              action: () => applySort(state.sortField, "desc"),
            },
            { sep: true },
            {
              label: (state.foldersFirst !== false ? "✓ " : "   ") + "Папки сверху",
              action: () => {
                state.foldersFirst = state.foldersFirst === false;
                refreshBothPanes(true);
                scheduleSaveSession();
              },
            }
          );
          setTimeout(() => renderContextMenu(sortItems, x, y), 0);
        },
      },
      {
        label: "Группировка…",
        action: () => {
          const groupOptions = [
            ["none", "Без группировки"],
            ["type", "По типу"],
            ["name", "По имени"],
            ["date", "По дате"],
            ["size", "По размеру"],
            ["label", "По метке"],
          ];
          const currentGroup = state.detailsGroupBy || "none";
          const groupItems = groupOptions.map(([id, label]) => ({
            label: (currentGroup === id ? "✓ " : "   ") + label,
            action: () => {
              state.detailsGroupBy = id;
              if (id !== "none" && state.viewMode !== "details") {
                setViewMode("details");
              } else {
                renderPane("left");
                if (state.splitView) renderPane("right");
              }
              scheduleSaveSession();
            },
          }));
          setTimeout(() => renderContextMenu(groupItems, x, y), 0);
        },
      },
      { label: "Найти дубликаты в папке", action: () => findDuplicates(paneName) },
      { label: "Сбросить вид этой папки", action: () => resetFolderView(tab?.path) },
      { label: "Сохранить список в CSV...", action: exportListingCsv },
      { sep: true },
      ...(state.dropStack.length
        ? [
            { label: `Вставить Drop Stack (копировать): ${state.dropStack.length}`, action: () => pasteDropStack(false) },
            { label: "Вставить Drop Stack (переместить)", action: () => pasteDropStack(true) },
            { label: "Очистить Drop Stack", action: clearDropStack },
            { sep: true },
          ]
        : []),
      { label: "Отменить", shortcut: "Ctrl+Z", action: () => undoAction(false) },
      { label: "Повторить", shortcut: "Ctrl+Y", action: () => undoAction(true) },
      { sep: true },
      {
        label: "Показать в Проводнике",
        action: () => tab && invoke("reveal_in_explorer", { path: tab.path }).catch((e) => toast(e.message, "error")),
      },
      {
        label: "Открыть с помощью...",
        action: () => tab && invoke("open_with", { path: tab.path }).catch((e) => toast(e.message, "error")),
      },
      {
        label: "Открыть терминал здесь",
        action: () => tab && invoke("open_terminal", { path: tab.path }).catch((e) => toast(e.message, "error")),
      },
      {
        label: "Свойства папки",
        action: () => tab && invoke("show_properties", { path: tab.path }).catch((e) => toast(e.message, "error")),
      }
    );
    renderContextMenu(items, x, y);
  }

  function renderContextMenu(items, x, y) {
    ctxMenuOpenedAt = Date.now();
    elCtxMenu.innerHTML = "";
    items.forEach((it) => {
      if (it.sep) {
        const s = document.createElement("div");
        s.className = "ctx-sep";
        elCtxMenu.appendChild(s);
        return;
      }
      if (it.colors) {
        const strip = document.createElement("div");
        strip.className = "ctx-colors";
        for (const [id, name] of LABEL_COLORS) {
          const dot = document.createElement("span");
          dot.className = "ctx-color label-" + id + (it.current === id ? " active" : "");
          dot.title = name;
          dot.onclick = () => {
            elCtxMenu.classList.add("hidden");
            it.onPick(id);
          };
          strip.appendChild(dot);
        }
        const none = document.createElement("span");
        none.className = "ctx-color none" + (!it.current ? " active" : "");
        none.title = "Без метки";
        none.textContent = "×";
        none.onclick = () => {
          elCtxMenu.classList.add("hidden");
          it.onPick(null);
        };
        strip.appendChild(none);
        elCtxMenu.appendChild(strip);
        return;
      }
      const row = document.createElement("div");
      row.className = "ctx-item" + (it.disabled ? " disabled" : "");
      if (it.marker) {
        row.dataset.marker = it.marker;
        if (it.path) row.dataset.path = it.path;
      }
      row.innerHTML =
        `<span>${escapeHtml(it.label)}</span>` +
        (it.shortcut ? `<span class="ctx-shortcut">${escapeHtml(it.shortcut)}</span>` : "");
      row.onclick = () => {
        if (it.disabled) return;
        elCtxMenu.classList.add("hidden");
        if (it.action) it.action();
      };
      elCtxMenu.appendChild(row);
    });

    elCtxMenu.classList.remove("hidden");
    const rect = elCtxMenu.getBoundingClientRect();
    elCtxMenu.style.left = Math.max(4, Math.min(x, window.innerWidth - rect.width - 8)) + "px";
    elCtxMenu.style.top = Math.max(4, Math.min(y, window.innerHeight - rect.height - 8)) + "px";
  }

  // ---------------------------------------------------------------- Preview
  function isPreviewEntryInVisiblePane(navigatingPane = null) {
    const entry = state.currentPreviewEntry;
    if (!entry || !entry.path) return false;
    const entryPath = entry.path.toLowerCase();
    const entryDir = (parentPath(entry.path) || "").replace(/[\\/]+$/, "").toLowerCase();
    const visiblePanes = state.splitView ? ["left", "right"] : [state.activePane];
    for (const pName of visiblePanes) {
      const t = activeTab(pName);
      if (t && t.path) {
        const tabDir = t.path.replace(/[\\/]+$/, "").toLowerCase();
        if (tabDir === entryDir) return true;
      }
      if (pName !== navigatingPane) {
        const pState = state.panes[pName];
        if (pState && Array.isArray(pState.entries) && pState.entries.some((e) => e.path.toLowerCase() === entryPath)) {
          return true;
        }
      }
    }
    return false;
  }

  function releasePreviewMedia() {
    if (!elPreviewContent) return;
    for (const m of elPreviewContent.querySelectorAll("video, audio")) {
      try {
        m.pause();
        m.removeAttribute("src");
        m.load();
      } catch (_) {}
    }
  }

  function clearPreview() {
    previewToken++;
    state.currentPreview = null;
    state.currentPreviewEntry = null;
    invoke("cancel_remux").catch(() => {});
    releasePreviewMedia();
    elPreviewContent.innerHTML = `<div class="preview-empty">Выберите файл</div>`;
    elPreviewMeta.textContent = "";
  }

  async function loadFolderPreview(entry) {
    const token = ++previewToken;
    state.currentPreviewEntry = entry;
    state.currentPreview = null;
    elPreviewMeta.textContent = entry.name;
    elPreviewContent.innerHTML = `<div class="preview-folder">${folderSvg()}<div class="preview-folder-name">${escapeHtml(entry.name)}</div><div class="preview-empty">Подсчёт размера...</div></div>`;
    try {
      const stats = await getDirStats(entry);
      if (token !== previewToken) return;
      if (stats.error) {
        elPreviewContent.innerHTML = `<div class="preview-empty">${escapeHtml(stats.error)}</div>`;
        return;
      }
      elPreviewMeta.textContent = `${entry.name} • ${formatBytes(stats.size)}`;
      const line = elPreviewContent.querySelector(".preview-empty");
      if (line) {
        line.textContent = stats.indexed
          ? `${formatBytes(stats.size)} • из индекса Everything`
          : `${stats.files} ${plural(stats.files, "файл", "файла", "файлов")}, ${stats.dirs} ${plural(stats.dirs, "папка", "папки", "папок")} • ${formatBytes(stats.size)}${stats.truncated ? " (частично)" : ""}`;
      }
    } catch (err) {
      if (token !== previewToken) return;
      elPreviewContent.innerHTML = `<div class="preview-empty">${escapeHtml(err.message)}</div>`;
    }
  }

  function showEntryInfo(entry) {
    if (!entry || entry.archive) return;
    if (state.infoTab === "properties") {
      const selected = selectedEntries();
      if (selected.length > 1 && selected.some((e) => e.path === entry.path)) {
        renderSelectionSummary(selected);
      } else {
        renderProperties(entry);
      }
      return;
    }
    if (entry.isDir) loadFolderPreview(entry);
    else loadPreview(entry);
  }

  function renderSelectionSummary(entries) {
    previewToken++;
    state.currentPreviewEntry = null;
    state.currentPreview = null;
    elPreviewMeta.textContent = `${entries.length} выделено`;

    const files = entries.filter((e) => !e.isDir);
    const dirs = entries.filter((e) => e.isDir);
    const totalSize = files.reduce((sum, e) => sum + (e.size || 0), 0);

    let common = parentPath(entries[0].path) || "";
    for (const entry of entries) {
      const dir = parentPath(entry.path) || "";
      while (common && !dir.toLowerCase().startsWith(common.toLowerCase())) {
        common = common.slice(0, -1);
      }
    }
    common = common.replace(/[\\/]+$/, "");

    const extCounts = new Map();
    for (const entry of files) {
      const ext = (entry.extension || "без расширения").toLowerCase();
      extCounts.set(ext, (extCounts.get(ext) || 0) + 1);
    }
    const extSummary = [...extCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([ext, count]) => `${ext}×${count}`)
      .join(", ");

    const rows = [
      ["count", "Выделено", `${entries.length} элем.`],
      ["kinds", "Состав", `${files.length} файл(ов) • ${dirs.length} папок`],
      ["size", "Суммарный размер", formatBytes(totalSize)],
      ["parent", "Общая папка", common || "разные расположения"],
      ["exts", "Расширения", extSummary || "—"],
    ];
    elPreviewContent.innerHTML =
      `<div class="preview-props"><table class="props-table">` +
      rows
        .map(
          ([key, label, value]) =>
            `<tr><th>${escapeHtml(label)}</th><td data-prop="${key}">${escapeHtml(String(value))}</td></tr>`
        )
        .join("") +
      `</table></div>`;
  }

  function refreshInfoForSelection() {
    if (state.infoTab !== "properties") return;
    const selected = selectedEntries();
    if (!selected.length) {
      state.currentPreviewEntry = null;
      elPreviewContent.innerHTML = '<div class="preview-empty">Выберите файл</div>';
      elPreviewMeta.textContent = "";
      return;
    }
    if (selected.length > 1) renderSelectionSummary(selected);
    else showEntryInfo(selected[0]);
  }

  function setInfoTab(tab) {
    state.infoTab = tab === "properties" ? "properties" : "preview";
    $("preview-tab-preview").classList.toggle("active", state.infoTab === "preview");
    $("preview-tab-props").classList.toggle("active", state.infoTab === "properties");
    const entry = state.currentPreviewEntry;
    if (entry) {
      showEntryInfo(entry);
    } else if (state.infoTab === "properties") {
      elPreviewContent.innerHTML = '<div class="preview-empty">Выберите файл</div>';
      elPreviewMeta.textContent = "";
    }
  }

  async function renderProperties(entry) {
    const token = ++previewToken;
    state.currentPreviewEntry = entry;
    state.currentPreview = null;
    elPreviewMeta.textContent = entry.name;

    const rows = [
      ["name", "Имя", entry.name],
      ["path", "Путь", entry.path],
      ["type", "Тип", entry.isDir ? "Папка" : entry.extension ? "." + entry.extension : "Файл"],
      ["size", "Размер", entry.isDir ? "…" : formatBytes(entry.size)],
      ["modified", "Изменён", entry.modifiedMs ? formatDate(entry.modifiedMs) : "—"],
      ["created", "Создан", entry.createdMs ? formatDate(entry.createdMs) : "—"],
      ["attributes", "Атрибуты", entry.attributes || "—"],
      ["comment", "Комментарий", entry.comment || "—"],
      ["label", "Метка", entry.color ? LABEL_NAME[entry.color] || entry.color : "—"],
      ["tags", "Теги", (entry.tags || []).join(", ") || "—"],
    ];
    let dirSizeText = null;

    const render = (extra = []) => {
      const all = [...rows, ...extra].map((row) =>
        row[0] === "size" && dirSizeText !== null ? ["size", row[1], dirSizeText] : row
      );
      return (
        `<div class="preview-props"><table class="props-table">` +
        all
          .map(
            ([key, label, value]) =>
              `<tr><th>${escapeHtml(label)}</th><td data-prop="${key}">${escapeHtml(String(value))}</td></tr>`
          )
          .join("") +
        `</table></div>`
      );
    };

    elPreviewContent.innerHTML = render();
    if (entry.isDir) {
      getDirStats(entry)
        .then((stats) => {
          if (token !== previewToken) return;
          dirSizeText = stats.error
            ? stats.error
            : formatBytes(stats.size) + (stats.truncated ? " (частично)" : "");
          const cell = elPreviewContent.querySelector('[data-prop="size"]');
          if (cell) cell.textContent = dirSizeText;
        })
        .catch(() => {});
    }
    try {
      const meta = await invoke("file_meta", { path: entry.path });
      if (token !== previewToken) return;
      const extra = [
        ["accessed", "Доступ", meta.accessedMs ? formatDate(meta.accessedMs) : "—"],
        ["owner", "Владелец", meta.owner || "—"],
      ];
      if (meta.width && meta.height) {
        extra.push(["dimensions", "Изображение", `${meta.width}×${meta.height}`]);
      }
      if (meta.durationSecs) extra.push(["duration", "Длительность", durationText(meta.durationSecs)]);
      if (meta.exifDate) extra.push(["exif", "EXIF-дата", meta.exifDate]);
      if (meta.linkTarget) extra.push(["link", "Ссылка на", meta.linkTarget]);
      if (meta.version) {
        const v = meta.version;
        if (v.fileVersion) extra.push(["version", "Версия", v.fileVersion]);
        if (v.fileDescription) extra.push(["description", "Описание", v.fileDescription]);
        if (v.productName) extra.push(["product", "Продукт", v.productName]);
        if (v.companyName) extra.push(["company", "Компания", v.companyName]);
      }
      elPreviewContent.innerHTML = render(extra);
    } catch (_) {}
  }

  async function loadPreview(entry) {    const token = ++previewToken;
    state.currentPreviewEntry = entry;
    elPreviewMeta.textContent = `${entry.name} • ${formatBytes(entry.size)}`;
    if (state.previewDelayMs > 0) {
      await new Promise((r) => setTimeout(r, state.previewDelayMs));
      if (token !== previewToken) return;
    }
    try {
      const data = await invoke("inspect_file", {
        path: entry.path,
        utf8Detect: state.previewUtf8Detect !== false,
      });
      if (token !== previewToken) return;
      state.currentPreview = data;
      renderPreview(data, entry);
    } catch (err) {
      if (token !== previewToken) return;
      elPreviewContent.innerHTML = `<div class="preview-empty">${escapeHtml(err.message)}</div>`;
    }
  }

  function renderPreview(data, entry) {
    releasePreviewMedia();
    elPreviewContent.innerHTML = "";
    if (
      data.kind === "text" &&
      (state.textPreviewDisabled || []).includes(
        (entry.extension || "").toLowerCase()
      )
    ) {
      const d = document.createElement("div");
      d.className = "preview-empty";
      d.textContent = `Текстовое предпросмотр для *.${(
        entry.extension || ""
      ).toLowerCase()} отключён в настройках «Просматриваемые форматы»`;
      elPreviewContent.appendChild(d);
      return;
    }
    if (data.kind === "image") {
      const wrap = document.createElement("div");
      wrap.className = "preview-image-wrap";
      if (state.previewZoomFit === false) wrap.classList.add("preview-nofit");
      if (state.previewBorderStyle) wrap.classList.add("pv-border-" + state.previewBorderStyle);
      const img = document.createElement("img");
      // Transparency background belongs to the image box itself, not the
      // whole preview area: letterbox space around the picture stays the
      // pane background instead of becoming a giant checkerboard.
      if (state.previewTransparency === "solid") {
        img.style.background = state.previewTransparencyColor1 || "#ffffff";
      } else if (state.previewTransparency !== "none") {
        const c1 = state.previewTransparencyColor1 || "#ffffff";
        const c2 = state.previewTransparencyColor2 || "#d7d7d7";
        img.style.backgroundImage = `conic-gradient(${c1} 25%, ${c2} 0 50%, ${c1} 0 75%, ${c2} 0)`;
        img.style.backgroundSize = "16px 16px";
      }
      img.draggable = false;
      img.style.imageRendering = state.previewHighQuality === false ? "pixelated" : "";
      img.style.imageOrientation = state.previewAutoRotate === false ? "none" : "";
      img.alt = entry.name;
      img.onerror = () => {
        if (state.currentPreviewEntry === entry) {
          elPreviewContent.innerHTML = `<div class="preview-empty">Не удалось загрузить изображение</div>`;
        }
      };
      img.onload = () => {
        if (state.currentPreviewEntry === entry) {
          elPreviewMeta.textContent = `${entry.name} • ${formatBytes(entry.size)} • ${img.naturalWidth}×${img.naturalHeight}`;
          if (img.naturalWidth > 0 && img.naturalHeight > img.naturalWidth * 3) {
            wrap.style.display = "block";
            wrap.style.overflowY = "auto";
            wrap.style.overflowX = "hidden";
            img.style.display = "block";
            img.style.width = "100%";
            img.style.height = "auto";
            img.style.maxHeight = "none";
            img.style.maxWidth = "100%";
            img.style.transform = "";
            zoom = 1;
            rotation = 0;
            wrap.scrollTop = 0;
          }
        }
      };

      let zoom = 1;
      let rotation = 0;
      const apply = () => {
        if (zoom === 1 && rotation === 0) img.style.transform = "";
        else img.style.transform = `scale(${zoom}) rotate(${rotation}deg)`;
      };
      const controls = document.createElement("div");
      controls.className = "preview-image-controls";
      const addButton = (label, title, fn) => {
        const button = document.createElement("button");
        button.textContent = label;
        button.title = title;
        button.onclick = (e) => {
          e.stopPropagation();
          fn();
          apply();
        };
        controls.appendChild(button);
      };
      addButton("−", "Уменьшить", () => {
        zoom = Math.max(0.1, zoom / 1.25);
      });
      addButton("+", "Увеличить", () => {
        zoom = Math.min(8, zoom * 1.25);
      });
      addButton("↺", "Повернуть влево", () => {
        rotation -= 90;
      });
      addButton("↻", "Повернуть вправо", () => {
        rotation += 90;
      });
      addButton("1:1", "Сбросить", () => {
        zoom = 1;
        rotation = 0;
      });
      wrap.addEventListener(
        "wheel",
        (e) => {
          if (!e.ctrlKey) return;
          e.preventDefault();
          zoom = clamp(zoom * (e.deltaY < 0 ? 1.15 : 0.87), 0.1, 8);
          apply();
        },
        { passive: false }
      );
      img.src = data.url;
      apply();
      wrap.append(img, controls);
      elPreviewContent.appendChild(wrap);
    } else if (data.kind === "video") {
      const video = document.createElement("video");
      video.src = data.url;
      video.controls = true;
      video.autoplay = state.previewAutoplay !== false;
      video.loop = state.previewPlayMode === "loop";
      if (state.previewStaticSkipMs > 0) {
        video.addEventListener(
          "loadedmetadata",
          () => {
            try {
              video.currentTime = Math.min(
                state.previewStaticSkipMs / 1000,
                Math.max(0, (video.duration || 0) - 0.1)
              );
            } catch (_) {}
          },
          { once: true }
        );
      }
      if (state.previewFirstSeconds > 0) {
        setTimeout(() => {
          if (document.contains(video) && !video.paused) video.pause();
        }, state.previewFirstSeconds * 1000);
      }
      video.playsInline = true;
      const savedVolume = Number(localStorage.getItem("rx.volume") ?? "NaN");
      if (!Number.isNaN(savedVolume)) video.volume = clamp(savedVolume, 0, 1);
      video.addEventListener("volumechange", () =>
        localStorage.setItem("rx.volume", String(video.volume))
      );
      const extLower = (entry?.extension || "").toLowerCase();
      if (["ts", "mts", "m2ts", "avi", "wmv", "flv", "mkv"].includes(extLower)) {
        const statusEl = document.createElement("div");
        statusEl.className = "preview-empty";
        statusEl.style.padding = "6px 10px";
        statusEl.style.fontSize = "12px";
        statusEl.textContent = "Подготовка видео для предпросмотра (ffmpeg)…";
        const hideStatus = () => statusEl.remove();
        video.addEventListener("loadeddata", hideStatus, { once: true });
        video.addEventListener("canplay", hideStatus, { once: true });
        video.addEventListener("error", () => {
          statusEl.textContent = "Не удалось подготовить видео для предпросмотра";
        }, { once: true });
        elPreviewContent.appendChild(statusEl);
      }
      elPreviewContent.appendChild(video);
    } else if (data.kind === "audio") {
      const audio = document.createElement("audio");
      audio.src = data.url;
      audio.controls = true;
      audio.autoplay = state.previewAutoplay !== false;
      audio.loop = state.previewPlayMode === "loop";
      if (state.previewFirstSeconds > 0) {
        setTimeout(() => {
          if (document.contains(audio) && !audio.paused) audio.pause();
        }, state.previewFirstSeconds * 1000);
      }
      elPreviewContent.appendChild(audio);
    } else if (data.kind === "pdf") {
      // WebView2 has the built-in PDF viewer; the media server supports the
      // Range requests it needs for fast page navigation.
      const frame = document.createElement("iframe");
      frame.className = "preview-pdf";
      frame.title = entry.name;
      frame.src = data.url;
      elPreviewContent.appendChild(frame);
    } else if (data.kind === "text") {
      const textExt = (entry.extension || "").toLowerCase();
      const displayContent =
        state.previewTabSpaces > 0
          ? data.content.replace(/\t/g, " ".repeat(state.previewTabSpaces))
          : data.content;
      const isMarkdown = textExt === "md";
      if (data.isHtml || isMarkdown) {
        const bar = document.createElement("div");
        bar.className = "preview-toolbar";
        const codeBtn = document.createElement("button");
        codeBtn.textContent = "Код";
        const viewBtn = document.createElement("button");
        viewBtn.textContent = "Просмотр";
        bar.append(codeBtn, viewBtn);
        const body = document.createElement("div");
        body.style.cssText = "flex:1;min-height:0;width:100%;overflow:auto;";
        elPreviewContent.append(bar, body);

        const showCode = () => {
          codeBtn.classList.add("active");
          viewBtn.classList.remove("active");
          body.innerHTML = "";
          const pre = document.createElement("pre");
          pre.textContent = displayContent + (data.truncated ? "\n\n... [обрезано]" : "");
          body.appendChild(pre);
        };
        const showHtml = () => {
          viewBtn.classList.add("active");
          codeBtn.classList.remove("active");
          body.innerHTML = "";
          const frame = document.createElement("iframe");
          frame.setAttribute("sandbox", "allow-popups allow-popups-to-escape-sandbox");
          frame.srcdoc = isMarkdown
            ? markdownDocument(renderMarkdown(data.content))
            : data.content;
          body.appendChild(frame);
        };
        codeBtn.onclick = showCode;
        viewBtn.onclick = showHtml;
        if (isMarkdown || ["docx", "xlsx", "pptx"].includes(textExt)) showHtml();
        else showCode();
      } else {
        const ext = (entry.extension || "").toLowerCase();
        const suffix = data.truncated ? "\n\n... [обрезано]" : "";
        if (codeLanguage(ext)) {
          elPreviewContent.appendChild(renderHighlightedCode(displayContent + suffix, ext));
        } else {
          const pre = document.createElement("pre");
          pre.textContent = displayContent + suffix;
          elPreviewContent.appendChild(pre);
        }
      }
    } else if (data.kind === "hex") {
      const pre = document.createElement("pre");
      pre.className = "preview-hex";
      pre.textContent = data.content + (data.truncated ? "... [обрезано]\n" : "");
      elPreviewContent.appendChild(pre);
    } else if (data.kind === "zip") {
      const head = document.createElement("div");
      head.className = "zip-head";
      head.textContent = `${data.total} элемент(ов)${data.entries.length < data.total ? ` (показаны первые ${data.entries.length})` : ""}`;
      const list = document.createElement("div");
      list.className = "zip-list";
      data.entries.forEach((z) => {
        const row = document.createElement("div");
        row.className = "zip-row";
        const name = document.createElement("span");
        name.className = "zip-name";
        name.innerHTML = `<svg class="icon"><use href="#${z.isDir ? "i-folder" : "i-file"}"/></svg>`;
        name.appendChild(document.createTextNode(z.name));
        const size = document.createElement("span");
        size.textContent = formatBytes(z.size);
        row.append(name, size);
        list.appendChild(row);
      });
      elPreviewContent.append(head, list);
    } else {
      elPreviewContent.innerHTML = `<div class="preview-empty">${escapeHtml(data.reason || "Нет предпросмотра")}</div>`;
    }
  }

  // Hold-LMB preview overlay
  let previewHoldTimer = null;
  let thumbHoldTimer = null;
  let holdMoveListener = null;
  let holdActive = false;
  let holdGeneration = 0;
  let heldMedia = null;
  let previewWasPlaying = false;
  let previewHoldStartedAt = 0;
  let previewHoldStartTime = 0;
  let suppressPreviewClick = false;

  function openOverlay(media) {
    invoke("preview_overlay", { on: true, media }).catch(() => {});
  }

  function closeOverlay() {
    invoke("preview_overlay", { on: false }).catch(() => {});
  }

  function fitMediaSize(width, height) {
    const maxW = window.screen.width || 1920;
    const maxH = window.screen.height || 1080;
    if (!width || !height) return { width: 640, height: 480 };
    // Ultra-tall strips (webtoons/manhwa): fit width cleanly and scroll
    // vertically from the top instead of squashing to a thin sliver.
    if (height > width * 3) {
      return {
        width: Math.max(80, Math.round(Math.min(width, maxW * 0.9))),
        height: maxH,
        tallStrip: true,
      };
    }
    const scale =
      state.previewOverlayZoomFit === false
        ? Math.min(1, maxW / width, maxH / height)
        : Math.min(maxW / width, maxH / height);
    return {
      width: Math.max(80, Math.round(width * scale)),
      height: Math.max(60, Math.round(height * scale)),
    };
  }

  function measureMedia(kind, url) {
    return new Promise((resolve) => {
      if (kind === "image") {
        const img = new Image();
        img.onload = () => resolve(fitMediaSize(img.naturalWidth, img.naturalHeight));
        img.onerror = () => resolve(fitMediaSize(0, 0));
        img.src = url;
      } else {
        const video = document.createElement("video");
        video.preload = "metadata";
        video.onloadedmetadata = () =>
          resolve(fitMediaSize(video.videoWidth, video.videoHeight));
        video.onerror = () => resolve(fitMediaSize(0, 0));
        video.src = url;
      }
    });
  }

  function openFullscreenFromPreview() {
    const media = elPreviewContent.querySelector("img, video");
    if (!media) return;
    heldMedia = media;
    previewWasPlaying = media.tagName === "VIDEO" ? !media.paused : false;
    previewHoldStartedAt = performance.now();
    previewHoldStartTime = media.tagName === "VIDEO" ? media.currentTime || 0 : 0;
    const naturalW = media.tagName === "VIDEO" ? media.videoWidth : media.naturalWidth;
    const naturalH = media.tagName === "VIDEO" ? media.videoHeight : media.naturalHeight;
    const anchorRect = elPreviewContent.getBoundingClientRect();
    const payload = {
      kind: media.tagName === "VIDEO" ? "video" : "image",
      url: media.currentSrc || media.src,
      time: media.currentTime || 0,
      volume: media.volume,
      muted: media.muted,
      anchor: {
        left: anchorRect.left,
        top: anchorRect.top,
        right: anchorRect.right,
        bottom: anchorRect.bottom,
      },
      topAlign: !!state.previewOverlayTopAlign,
      bg: state.previewOverlayBg || "darkgray",
      border: state.buBorder === true,
      fitWidthOnly: state.buFitWidthOnly === true || state.buFitWidthPopup === true,
      shrinkToFit: state.buShrinkToFit !== false,
      centered: state.buCentered === true,
      panning: state.buAllowPanning === true,
      statusBar: state.previewOverlayStatusBar === true,
      loop: state.buAudioLoop !== false,
      wholeScreen: state.buWholeScreen !== false,
      movement: state.buMovement || "loupe",
      ...fitMediaSize(naturalW, naturalH),
    };
    if (media.tagName === "VIDEO") media.pause();
    media.style.visibility = "hidden";
    suppressPreviewClick = true;
    openOverlay(payload);
    holdActive = true;
  }

  async function showOverlayMedia(kind, url) {
    const generation = holdGeneration;
    const dims = await measureMedia(kind, url);
    if (generation !== holdGeneration) return;
    holdActive = true;
    openOverlay({
      kind,
      url,
      muted: kind === "video",
      volume: kind === "video" ? 0 : 1,
      topAlign: !!state.previewOverlayTopAlign,
      bg: state.previewOverlayBg || "darkgray",
      border: state.buBorder === true,
      fitWidthOnly: state.buFitWidthOnly === true || state.buFitWidthPopup === true,
      shrinkToFit: state.buShrinkToFit !== false,
      centered: state.buCentered === true,
      panning: state.buAllowPanning === true,
      statusBar: state.previewOverlayStatusBar === true,
      loop: state.buAudioLoop !== false,
      wholeScreen: state.buWholeScreen !== false,
      movement: state.buMovement || "loupe",
      ...dims,
    });
  }

  function closeFullscreen() {
    if (heldMedia) {
      heldMedia.style.visibility = "";
      if (heldMedia.tagName === "VIDEO" && previewWasPlaying) {
        const elapsed = Math.max(0, (performance.now() - previewHoldStartedAt) / 1000);
        const rate = heldMedia.playbackRate || 1;
        let nextTime = previewHoldStartTime + elapsed * rate;
        const dur = heldMedia.duration;
        if (Number.isFinite(dur) && dur > 0) {
          nextTime = heldMedia.loop ? nextTime % dur : Math.min(dur, nextTime);
        }
        try {
          heldMedia.currentTime = nextTime;
        } catch (_) {}
        heldMedia.play().catch(() => {});
      }
      heldMedia = null;
    }
    closeOverlay();
    holdActive = false;
    if (suppressPreviewClick) {
      setTimeout(() => {
        suppressPreviewClick = false;
      }, 150);
    }
  }

  function cancelHoldTimers() {
    holdGeneration++;
    if (previewHoldTimer) {
      clearTimeout(previewHoldTimer);
      previewHoldTimer = null;
    }
    if (thumbHoldTimer) {
      clearTimeout(thumbHoldTimer);
      thumbHoldTimer = null;
    }
    if (holdMoveListener) {
      window.removeEventListener("mousemove", holdMoveListener);
      holdMoveListener = null;
    }
  }

  elPreviewContent.addEventListener(
    "click",
    (e) => {
      if (!suppressPreviewClick) return;
      suppressPreviewClick = false;
      e.preventDefault();
      e.stopPropagation();
    },
    true
  );

  elPreviewContent.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || !state.currentPreview) return;
    if (state.previewBlowUp === false) return;
    const kind = state.currentPreview.kind;
    if (kind !== "image" && kind !== "video") return;
    if (kind === "video") {
      const rect = elPreviewContent.getBoundingClientRect();
      if (rect.bottom - e.clientY < 48) return;
    }
    e.preventDefault();
    const originX = e.clientX;
    const originY = e.clientY;
    holdMoveListener = (ev) => {
      if (Math.abs(ev.clientX - originX) > 5 || Math.abs(ev.clientY - originY) > 5) {
        cancelHoldTimers();
      }
    };
    window.addEventListener("mousemove", holdMoveListener);
    previewHoldTimer = setTimeout(() => {
      previewHoldTimer = null;
      openFullscreenFromPreview();
    }, state.previewHoldMs || 180);
  });

  window.addEventListener(
    "wheel",
    (e) => {
      if (!holdActive) return;
      e.preventDefault();
      invoke("overlay_scroll", { deltaY: e.deltaY }).catch(() => {});
    },
    { passive: false, capture: true }
  );

  window.addEventListener("mouseup", () => {
    cancelHoldTimers();
    if (holdActive && state.buStayUp && !window._buStayArmed) {
      window._buStayArmed = true;
      return;
    }
    window._buStayArmed = false;
    if (holdActive) closeFullscreen();
  });
  window.addEventListener("blur", () => {
    // Do not close an active hold-preview here: showing the (no-activate)
    // overlay can itself produce a blur, which used to make it blink once.
    if (filePointerDrag) stopFilePointerDrag();
    state.dragPayload = null;
    cancelHoldTimers();
    // Showing the hold overlay blurs this window; a synthetic mouseup
    // here would close it instantly (blink). Only unstick plain drags.
    if (!holdActive) window.dispatchEvent(new MouseEvent("mouseup"));
  });

  window.addEventListener(
    "pointermove",
    (e) => {
      const d = filePointerDrag;
      if (!d || e.pointerId !== d.pointerId) return;
      if (!d.active) {
        if ((e.buttons & 1) === 0) {
          stopFilePointerDrag();
          return;
        }
        if (
          Math.abs(e.clientX - d.startX) <= 6 &&
          Math.abs(e.clientY - d.startY) <= 6
        )
          return;
        activateFilePointerDrag(e);
        return;
      }
      if ((e.buttons & 1) === 0) {
        stopFilePointerDrag();
        return;
      }
      if (isOutsideViewport(e.clientX, e.clientY)) {
        const sources = d.sources;
        stopFilePointerDrag();
        startNativeFileDrag(sources);
        return;
      }
      if (e.cancelable) e.preventDefault();
      updateFileDropHighlight(fileDropTargetAt(e.clientX, e.clientY));
    },
    true
  );

  window.addEventListener(
    "pointerup",
    (e) => {
      const d = filePointerDrag;
      if (!d || e.pointerId !== d.pointerId) return;
      if (!d.active) {
        stopFilePointerDrag();
        return;
      }
      const outside = isOutsideViewport(e.clientX, e.clientY);
      const target = outside ? null : fileDropTargetAt(e.clientX, e.clientY);
      const sources = d.sources;
      stopFilePointerDrag();
      if (outside) return;
      if (target) performFileDropOnTarget(target, sources, e);
    },
    true
  );

  window.addEventListener(
    "pointercancel",
    (e) => {
      if (filePointerDrag && e.pointerId === filePointerDrag.pointerId)
        stopFilePointerDrag();
    },
    true
  );

  window.addEventListener(
    "lostpointercapture",
    (e) => {
      if (filePointerDrag && e.pointerId === filePointerDrag.pointerId)
        stopFilePointerDrag();
    },
    true
  );

  window.addEventListener(
    "click",
    (e) => {
      if (!suppressViewClick) return;
      suppressViewClick = false;
      e.preventDefault();
      e.stopPropagation();
    },
    true
  );

  // ---------------------------------------------------------------- View events
  async function showFolderContentsMenu(path, x, y) {
    const token = (state._folderPreviewToken = (state._folderPreviewToken || 0) + 1);
    let entries = [];
    try {
      const res = await invoke("list_dir", {
        path,
        showHidden: state.showHidden,
        sortField: state.buFolderSort || "name",
        sortOrder: "asc",
      });
      entries = res.entries || [];
      if (token !== state._folderPreviewToken) return;
    } catch (err) {
      toast(err.message, "error");
      return;
    }
    const items = entries.slice(0, 30).map((entry) => ({
      label: (entry.isDir ? "📁 " : "") + entry.name,
      action: () => {
        if (entry.isDir) navigatePane(state.activePane, entry.path, true);
        else
          invoke("open_external", { path: entry.path }).catch((err) =>
            toast(err.message, "error")
          );
      },
    }));
    if (!items.length) items.push({ label: "Папка пуста", disabled: true });
    renderContextMenu(items, x, y);
  }

  function setupViewEvents(paneName) {
    const view = $(`view-${paneName}`);

    view.addEventListener("mouseover", (e) => {
      if (state.pointToSelect !== true || e.buttons !== 0) return;
      const el = e.target.closest("[data-index]");
      if (!el) return;
      if (state.pointToSelectIconOnly && !e.target.closest(".entry-icon, .thumb-box")) return;
      const vc = state.panes[paneName].vc;
      if (!vc) return;
      const idx = Number(el.dataset.index);
      const entry = vc.items[idx];
      if (!entry) return;
      const pane = state.panes[paneName];
      if (pane.focusIndex === idx && pane.selected.has(entry.path)) return;
      pane.selected = new Set([entry.path]);
      pane.focusIndex = idx;
      pane.anchorIndex = idx;
      updateSelectionUi(paneName);
      updateStatusBar();
      syncUiState();
      if (state.showPreview) showEntryInfo(entry);
    });

    view.addEventListener("scroll", () => {
      if (state.panes[paneName]._raf) return;
      state.panes[paneName]._raf = requestAnimationFrame(() => {
        state.panes[paneName]._raf = null;
        renderWindow(paneName);
      });
    });

    view.addEventListener("mousedown", (e) => {
      setActivePane(paneName);
      state._viewDownPos = { x: e.clientX, y: e.clientY };
      const blowButton =
        e.button === 0 ||
        (e.button === 1 && state.buOnMiddle) ||
        (e.button === 2 && state.buOnRight);
      if (!blowButton) return;
      if (e.button === 1) e.preventDefault();
      if (e.button === 2) {
        e.preventDefault();
      }
      if (e.button === 0) startRubberBand(paneName, e);
      const card = e.target.closest(".thumb-card");
      const iconHost =
        !card && state.buIconsToo ? e.target.closest("[data-index]") : null;
      if (!card && !(iconHost && e.target.closest(".entry-icon"))) return;
      const vc = state.panes[paneName].vc;
      if (!vc) return;
      const entry = vc.items[Number((card || iconHost).dataset.index)];
      if (!entry || entry.isDir) return;
      if (state.previewBlowUp === false) return;
      if (state.showPreview !== false) return;
      if (e.button === 2) state._suppressCtxMenuUntil = Date.now() + 500;
      cancelHoldTimers();
      const originX = e.clientX;
      const originY = e.clientY;
      holdMoveListener = (ev) => {
        if (Math.abs(ev.clientX - originX) > 5 || Math.abs(ev.clientY - originY) > 5) {
          cancelHoldTimers();
        }
      };
      window.addEventListener("mousemove", holdMoveListener);
      thumbHoldTimer = setTimeout(async () => {
        thumbHoldTimer = null;
        const generation = holdGeneration;
        try {
          const data = await invoke("inspect_file", { path: entry.path });
          if (generation !== holdGeneration) return;
          if (
            data.kind === "image" ||
            data.kind === "video" ||
            (data.kind === "audio" && state.buAudioPreview)
          )
            showOverlayMedia(data.kind, data.url);
        } catch (_) {}
      }, state.previewHoldMs || 180);
    });

    view.addEventListener("paste", (e) => {
      if (state.taPasteAndFind !== true || state.taEnabled === false) return;
      const text = (e.clipboardData?.getData("text") || "").replace(/[\r\n]/g, "");
      if (!text.trim()) return;
      e.preventDefault();
      typeAhead.buffer = "";
      for (const ch of text) handleTypeAhead(paneName, ch);
    });

    view.addEventListener("mouseup", (e) => {
      if (state.buFolderPreview !== true || state.buFolderInList === false) return;
      const dp = state._viewDownPos;
      if (dp && (Math.abs(e.clientX - dp.x) > 6 || Math.abs(e.clientY - dp.y) > 6))
        return;
      const host = e.target.closest("[data-index]");
      if (!host || !e.target.closest(".entry-icon, .thumb-box")) return;
      const vc2 = state.panes[paneName].vc;
      const entry = vc2?.items[Number(host.dataset.index)];
      if (!entry?.isDir) return;
      const leftOk = e.button === 0 && state.buFolderLeftUp !== false;
      const rightOk = e.button === 2 && state.buFolderRightUp === true;
      if (!leftOk && !rightOk) return;
      showFolderContentsMenu(entry.path, e.clientX, e.clientY);
    });

    view.addEventListener("click", (e) => {
      if (suppressViewClick) return;
      const el = e.target.closest("[data-index]");
      if (!el) return;
      handleItemClick(paneName, Number(el.dataset.index), e);
    });

    view.addEventListener("auxclick", (e) => {
      if (e.button !== 1) return;
      const el = e.target.closest("[data-index]");
      if (!el) return;
      const vc = state.panes[paneName].vc;
      const entry = vc && vc.items[Number(el.dataset.index)];
      if (!entry || entry.archive) return;
      e.preventDefault();
      if (entry.isDir) openInNewTab(paneName, entry.path);
    });

    view.addEventListener("dblclick", (e) => {
      const el = e.target.closest("[data-index]");
      const vc = state.panes[paneName].vc;
      if (!el) {
        // XYplorer behavior: double-click on empty space goes up one level.
        const pane = state.panes[paneName];
        if (pane.archive) return;
        setActivePane(paneName);
        if (pane.duplicatesMode || pane.paperMode) exitDuplicatesMode();
        else goUp();
        return;
      }
      const entry = vc && vc.items[Number(el.dataset.index)];
      if (
        entry &&
        !(
          state.singleClickOpen &&
          lastSingleOpen.path === entry.path &&
          Date.now() - lastSingleOpen.t < 600
        )
      )
        openEntry(entry);
    });

    view.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (
        state._suppressCtxMenuUntil &&
        Date.now() < state._suppressCtxMenuUntil
      )
        return;
      const el = e.target.closest("[data-index]");
      const vc = state.panes[paneName].vc;
      const entry = el && vc ? vc.items[Number(el.dataset.index)] : null;
      const pane = state.panes[paneName];

      if (pane.archive) {
        showArchiveContextMenu(entry, e.clientX, e.clientY);
        return;
      }

      if (!entry) {
        if (e.shiftKey) {
          const tab = activeTab(paneName);
          if (tab) {
            invoke("shell_context_menu", {
              paths: [tab.path],
              x: e.clientX,
              y: e.clientY,
              background: true,
            });
          }
          return;
        }
        showBackgroundMenu(e.clientX, e.clientY, paneName);
        return;
      }

      setActivePane(paneName);
      if (!pane.selected.has(entry.path)) {
        pane.selected.clear();
        pane.selected.add(entry.path);
        pane.focusIndex = Number(el.dataset.index);
        updateSelectionUi(paneName);
        updateStatusBar();
      }

      if (e.shiftKey) {
        showContextMenu(e.clientX, e.clientY, paneName, entry);
        return;
      }
      invoke("shell_context_menu", {
        paths: Array.from(pane.selected),
        x: e.clientX,
        y: e.clientY,
        background: false,
      });
    });

    view.addEventListener("keydown", (e) => handleViewKey(paneName, e));

    view.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.isPrimary === false) return;
      if (state.disallowDragFromList) return;
      if (filePointerDrag) return;
      if (e.target.closest(".cb-select, .details-head")) return;
      const el = e.target.closest("[data-index]");
      const vc = state.panes[paneName].vc;
      if (!el || !vc) return;
      const entry = vc.items[Number(el.dataset.index)];
      if (!entry) return;
      if (vc.mode === "thumbs" && state.buByThumb === false) return;
      const pane = state.panes[paneName];
      const sources = pane.selected.has(entry.path)
        ? Array.from(pane.selected)
        : [entry.path];
      filePointerDrag = {
        paneName,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        sources,
        view,
        captureEl: view,
        active: false,
        highlightEl: null,
      };
    });

    // File drags are handled by the pointer gesture above; prevent Chromium
    // from starting an HTML5 drag session that would swallow mouse events.
    view.addEventListener("dragstart", (e) => {
      e.preventDefault();
    });

    view.addEventListener("dragover", (e) => {
      e.preventDefault();
      view.classList.add("drag-over");
    });
    view.addEventListener("dragleave", () => view.classList.remove("drag-over"));
    view.addEventListener("drop", async (e) => {
      const files = [...(e.dataTransfer?.files || [])];
      if (files.length) {
        e.preventDefault();
        e.stopPropagation();
        const paths = files.map((f) => f.path).filter(Boolean);
        if (paths.length) {
          const tab = activeTab(paneName);
          if (tab) transferWithConflicts(e.ctrlKey ? "copy" : "move", paths, tab.path);
        } else {
          toast(
            `Внешний drop: ${files.length} файл(ов), но WebView2 не отдаёт путь`,
            "error",
            6000
          );
        }
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      view.classList.remove("drag-over");
      const el = e.target.closest("[data-index]");
      const vc = state.panes[paneName].vc;
      const entry = el && vc ? vc.items[Number(el.dataset.index)] : null;
      const tab = activeTab(paneName);
      const dest = entry && entry.isDir ? entry.path : tab ? tab.path : "";
      if (dest) await handleDropInto(dest, e.ctrlKey, e);
    });
  }

  // ---------------------------------------------------------------- Session
  function scheduleSaveSession() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveSessionNow, 350);
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
      saveSessionNow();
    }
  });

  function saveSessionNow() {
      captureFolderView(activeTab()?.path);
      const liveTreeW = $("tree-pane").getBoundingClientRect().width;
      if (liveTreeW > 0) state._treeWidth = liveTreeW;
      const livePreviewW = $("preview-pane").getBoundingClientRect().width;
      if (livePreviewW > 0) state._previewWidth = livePreviewW;
      const payload = {
        activePane: state.activePane,
        splitView: state.splitView,
        showPreview: state.showPreview,
        showHidden: state.showHidden,
        foldersFirst: state.foldersFirst,
        viewMode: state.viewMode,
        detailsWithThumbs: state.detailsWithThumbs !== false,
        dateFormat: state.dateFormat,
        detailsGroupBy: state.detailsGroupBy,
        zoom: Number(elZoomSlider.value),
        treeWidth:
          $("tree-pane").getBoundingClientRect().width || state._treeWidth || 230,
        previewWidth:
          $("preview-pane").getBoundingClientRect().width || state._previewWidth || 310,
        paneSplit: state.paneSplit,
        treeExpanded: Array.from(state.treeExpanded),
        leftTabs: state.keepPaneDataPrivate ? [] : state.panes.left.tabs.map((t) => ({
          path: t.path,
          title: t.title,
          color: t.color || null,
          locked: !!t.locked,
          pinned: !!t.pinned,
          history: t.history,
          histIndex: t.histIndex,
          searchResults: !!t._searchResults,
          viewState:
            t.id === state.panes.left.activeTabId
              ? {
                  selection: Array.from(state.panes.left.selected),
                  focusIndex: state.panes.left.focusIndex,
                  anchorIndex: state.panes.left.anchorIndex,
                  scrollTop: $("view-left").scrollTop,
                }
              : t.viewState || null,
        })),
        leftActiveIdx: Math.max(
          0,
          state.panes.left.tabs.findIndex((t) => t.id === state.panes.left.activeTabId)
        ),
        rightTabs: state.keepPaneDataPrivate ? [] : state.panes.right.tabs.map((t) => ({
          path: t.path,
          title: t.title,
          color: t.color || null,
          locked: !!t.locked,
          pinned: !!t.pinned,
          history: t.history,
          histIndex: t.histIndex,
          searchResults: !!t._searchResults,
          viewState:
            t.id === state.panes.right.activeTabId
              ? {
                  selection: Array.from(state.panes.right.selected),
                  focusIndex: state.panes.right.focusIndex,
                  anchorIndex: state.panes.right.anchorIndex,
                  scrollTop: $("view-right").scrollTop,
                }
              : t.viewState || null,
        })),
        rightActiveIdx: Math.max(
          0,
          state.panes.right.tabs.findIndex((t) => t.id === state.panes.right.activeTabId)
        ),
        favorites: state.favorites,
        favoriteLabels: state.favoriteLabels,
        aliases: state.aliases,
        recent: state.keepPaneDataPrivate ? [] : state.recent,
        catalog: { categories: state.catalog },
        paperFolders: state.paperFolders,
        updateUrl: state.updateUrl,
        dropStack: state.dropStack,
        columnWidths: state.columnWidths,
        columns: state.columns,
        customColumns: state.customColumns,
        viewPresets: state.viewPresets,
        tabGroups: state.tabGroups,
        viewDefaults: state.viewDefaults,
        useViewDefaultsForNewTabs: state.useViewDefaultsForNewTabs,
        folderViews: state.folderViews,
        colorFilters: state.colorFilters,
        pfa: state.pfa,
        filterHistory: state.keepPaneDataPrivate ? [] : state.filterHistory,
        searchTemplates: state.searchTemplates,
        searchMatchCase: state.searchMatchCase,
        scripts: state.scripts,
        hotkeys: state.hotkeys,
        customToolbar: state.customToolbar,
        confirmDelete: state.confirmDelete,
        confirmBatch: state.confirmBatch,
        defaultConflictPolicy: state.defaultConflictPolicy,
        contentSearchExtensions: state.contentSearchExtensions,
        thumbCacheLimitMb: state.thumbCacheLimitMb,
        previewHoldMs: state.previewHoldMs,
        previewAutoplay: state.previewAutoplay,
        previewPlayMode: state.previewPlayMode,
        previewFirstSeconds: state.previewFirstSeconds,
        previewKeepPlayingHidden: state.previewKeepPlayingHidden,
        previewAudioWhenHidden: state.previewAudioWhenHidden,
        previewStaticSkipMs: state.previewStaticSkipMs,
        previewZoomFit: state.previewZoomFit,
        previewBorderStyle: state.previewBorderStyle,
        previewHighQuality: state.previewHighQuality,
        previewAutoRotate: state.previewAutoRotate,
        previewTransparency: state.previewTransparency,
        previewTransparencyColor1: state.previewTransparencyColor1,
        previewTransparencyColor2: state.previewTransparencyColor2,
        previewOverlayZoomFit: state.previewOverlayZoomFit,
        previewOverlayTopAlign: state.previewOverlayTopAlign,
        previewOverlayBg: state.previewOverlayBg,
        previewBlowUp: state.previewBlowUp,
        previewTabSpaces: state.previewTabSpaces,
        previewUtf8Detect: state.previewUtf8Detect,
        previewDelayMs: state.previewDelayMs,
        foldersAlwaysAsc: state.foldersAlwaysAsc,
        mixedSortDate: state.mixedSortDate,
        sortByBaseName: state.sortByBaseName,
        sortSizeDescDefault: state.sortSizeDescDefault,
        sortDateDescDefault: state.sortDateDescDefault,
        keepCurrentInView: state.keepCurrentInView,
        scrollTopAfterSort: state.scrollTopAfterSort,
        showSortHeaders: state.showSortHeaders,
        renameExcludeExt: state.renameExcludeExt,
        renameHideExtension: state.renameHideExtension,
        renameSerialUpDown: state.renameSerialUpDown,
        renameShowLength: state.renameShowLength,
        renameUseDialog: state.renameUseDialog,
        renameAutoReplaceInvalid: state.renameAutoReplaceInvalid,
        renameResortAfter: state.renameResortAfter,
        renameArchiveOnFolder: state.renameArchiveOnFolder,
        autoRefresh: state.autoRefresh,
        refreshIncludeNetwork: state.refreshIncludeNetwork,
        refreshDuringOps: state.refreshDuringOps,
        dimSelectedIcons: state.dimSelectedIcons,
        genericIconsFast: state.genericIconsFast,
        genericIconsOnlyNetwork: state.genericIconsOnlyNetwork,
        customIconsEnabled: state.customIconsEnabled,
        historyNoDuplicates: state.historyNoDuplicates,
        historyRetainsSelections: state.historyRetainsSelections,
        singleClickOpen: state.singleClickOpen,
        singleClickIconOnly: state.singleClickIconOnly,
        pointToSelect: state.pointToSelect,
        pointToSelectIconOnly: state.pointToSelectIconOnly,
        hoverHighlight: state.hoverHighlight,
        dragShowStatus: state.dragShowStatus,
        disallowDragFromList: state.disallowDragFromList,
        confirmDragDrop: state.confirmDragDrop,
        confirmCopyMove: state.confirmCopyMove,
        deleteOnKeyUp: state.deleteOnKeyUp,
        copyTrailingSlash: state.copyTrailingSlash,
        pasteToSelectedFolder: state.pasteToSelectedFolder,
        showEmptyListMessage: state.showEmptyListMessage,
        showVersionInStatus: state.showVersionInStatus,
        startupPath: state.startupPath,
        startupExpandTree: state.startupExpandTree,
        startupPane: state.startupPane,
        startupWindowState: state.startupWindowState,
        cliPathNewTab: state.cliPathNewTab,
        trayOnClose: state.trayOnClose,
        minimizeToTrayStart: state.minimizeToTrayStart,
        checkUpdatesOnStartup: state.checkUpdatesOnStartup,
        backupSessionOnSave: state.backupSessionOnSave,
        keepPaneDataPrivate: state.keepPaneDataPrivate,
        accentColor: state.accentColor,
        listStylesGlobal: state.listStylesGlobal,
        semiGrid: state.semiGrid,
        underlineSelected: state.underlineSelected,
        stickyCheckbox: state.stickyCheckbox,
        lineSpacing: state.lineSpacing,
        showAgeMaxHours: state.showAgeMaxHours,
        clipDimmedIcons: state.clipDimmedIcons,
        clipColoredLines: state.clipColoredLines,
        verticalGridLines: state.verticalGridLines,
        nameColMinWidth: state.nameColMinWidth,
        autosizeMaxWidth: state.autosizeMaxWidth,
        fontMain: state.fontMain,
        fontButtons: state.fontButtons,
        fontToolbar: state.fontToolbar,
        fontCode: state.fontCode,
        fontEdit: state.fontEdit,
        zoomByWheel: state.zoomByWheel,
        deleteToRecycleBin: state.deleteToRecycleBin !== false,
        textPreviewDisabled: state.textPreviewDisabled || [],
        textPreviewCustom: state.textPreviewCustom || [],
        textPreviewRemoved: state.textPreviewRemoved || [],
        clipHistory: state.keepPaneDataPrivate
          ? []
          : (state.clipHistory || []).slice(0, 20),
        foBackground: state.foBackground,
        foQueue: state.foQueue,
        foSuppressDeleteConfirm: state.foSuppressDeleteConfirm,
        foPreservePerms: state.foPreservePerms,
        foProgressModeless: state.foProgressModeless,
        undoLogEnabled: state.undoLogEnabled,
        undoRemember: state.undoRemember,
        undoEvenWithoutSaving: state.undoEvenWithoutSaving,
        undoMaxEntries: state.undoMaxEntries,
        undoLabelFormat: state.undoLabelFormat,
        undoPromptMode: state.undoPromptMode,
        undoShowLastActions: state.undoShowLastActions,
        undoSingleStepMode: state.undoSingleStepMode,
        undoShowOptions: state.undoShowOptions,
        clipLogEnabled: state.clipLogEnabled,
        findShowRelativePath: state.findShowRelativePath,
        findSyncTree: state.findSyncTree,
        findCacheResults: state.findCacheResults,
        findCacheMax: state.findCacheMax,
        findFollowJunctions: state.findFollowJunctions,
        findShowResultsIn: state.findShowResultsIn,
        findShowQuickInCurrent: state.findShowQuickInCurrent,
        findShowInfoInList: state.findShowInfoInList,
        findInheritColumns: state.findInheritColumns,
        findExtendedPattern: state.findExtendedPattern,
        findSmartBoolean: state.findSmartBoolean,
        branchPersistAcross: state.branchPersistAcross,
        branchToggleSameQuery: state.branchToggleSameQuery,
        branchAutoRefresh: state.branchAutoRefresh,
        branchLevelIndentPx: state.branchLevelIndentPx,
        branchTreeSortDefault: state.branchTreeSortDefault,
        branchFoldersPassFilters: state.branchFoldersPassFilters,
        branchMultiTop: state.branchMultiTop,
        branchDefaultType: state.branchDefaultType,
        vfFilesOnly: state.vfFilesOnly,
        vfPersistAcross: state.vfPersistAcross,
        vfToggleSameFilter: state.vfToggleSameFilter,
        vfIgnoreDiacritics: state.vfIgnoreDiacritics,
        vfExtendedPattern: state.vfExtendedPattern,
        vfShowInfoInList: state.vfShowInfoInList,
        vfShowInfoInTab: state.vfShowInfoInTab,
        lfHighlight: state.lfHighlight,
        lfAutoSelectFirst: state.lfAutoSelectFirst,
        lfPersistent: state.lfPersistent,
        lfNavKeys: state.lfNavKeys,
        lfDelayMs: state.lfDelayMs,
        taEnabled: state.taEnabled,
        taMatchMode: state.taMatchMode,
        taHighlight: state.taHighlight,
        taIgnoreDiacritics: state.taIgnoreDiacritics,
        taPasteAndFind: state.taPasteAndFind,
        taRedirectToFilter: state.taRedirectToFilter,
        thSize1W: state.thSize1W,
        thSize1H: state.thSize1H,
        thSize2W: state.thSize2W,
        thSize2H: state.thSize2H,
        thSize3W: state.thSize3W,
        thSize3H: state.thSize3H,
        thCacheOnDisk: state.thCacheOnDisk,
        thIncludeLocal: state.thIncludeLocal,
        thIncludeRemovable: state.thIncludeRemovable,
        thIncludeSearchResults: state.thIncludeSearchResults,
        thCachedOnly: state.thCachedOnly,
        thCreateAll: state.thCreateAll,
        thShowRaw: state.thShowRaw,
        thShowNonImages: state.thShowNonImages,
        thShowFolder: state.thShowFolder,
        thShowInTiles: state.thShowInTiles,
        thSmallSize: state.thSmallSize,
        thLargeSize: state.thLargeSize,
        thShowFileIcon: state.thShowFileIcon,
        thShowCaption: state.thShowCaption,
        thFilmStrip: state.thFilmStrip,
        thShowDimensions: state.thShowDimensions,
        thAlignBottom: state.thAlignBottom,
        thZoomFill: state.thZoomFill,
        thQuality: state.thQuality,
        thTransparency: state.thTransparency,
        thStyle: state.thStyle,
        thPadding: state.thPadding,
        thCaptionLines: state.thCaptionLines,
        thUseBg: state.thUseBg,
        thBgColor: state.thBgColor,
        buWholeScreen: state.buWholeScreen,
        buCentered: state.buCentered,
        buBorder: state.buBorder,
        buShrinkToFit: state.buShrinkToFit,
        buFitWidthOnly: state.buFitWidthOnly,
        buAllowPanning: state.buAllowPanning,
        buMovement: state.buMovement,
        buOnLeft: state.buOnLeft,
        buOnMiddle: state.buOnMiddle,
        buOnRight: state.buOnRight,
        buStayUp: state.buStayUp,
        buFitToScreen: state.buFitToScreen,
        buFitWidthPopup: state.buFitWidthPopup,
        buByThumb: state.buByThumb,
        buIconsToo: state.buIconsToo,
        buAudioPreview: state.buAudioPreview,
        buAudioLoop: state.buAudioLoop,
        buFolderPreview: state.buFolderPreview,
        buFolderInTree: state.buFolderInTree,
        buFolderInList: state.buFolderInList,
        buFolderLeftUp: state.buFolderLeftUp,
        buFolderRightUp: state.buFolderRightUp,
        buFolderSort: state.buFolderSort,
        previewOverlayStatusBar: state.previewOverlayStatusBar,
        tabNewPath: state.tabNewPath,
        tabOpenNext: state.tabOpenNext,
        tabCloseActivate: state.tabCloseActivate,
        tabCycleMRU: state.tabCycleMRU,
        tabReuseExisting: state.tabReuseExisting,
        tabMaxCount: state.tabMaxCount,
        tabMaxWidth: state.tabMaxWidth,
        tabShowIcons: state.tabShowIcons,
        tabSelectedBold: state.tabSelectedBold,
        tabFlexibleWidth: state.tabFlexibleWidth,
        tabShowNewBtn: state.tabShowNewBtn,
        tabShowListBtn: state.tabShowListBtn,
        tabPromptLocked: state.tabPromptLocked,
        tabDragAutoSelect: state.tabDragAutoSelect,
        tabDragDelayMs: state.tabDragDelayMs,
        tabDragInactivePane: state.tabDragInactivePane,
        tabCaptions: state.tabCaptions,
        tabCloseMode: state.tabCloseMode,
        tabVisualStyle: state.tabVisualStyle,
        tabYellowHighlight: state.tabYellowHighlight,
        tabAutosaveTabsets: state.tabAutosaveTabsets,
        tabHomeRestoresLayout: state.tabHomeRestoresLayout,
        dpTabKey: state.dpTabKey,
        dpResizeMode: state.dpResizeMode,
        dpKeepFirst: state.dpKeepFirst,
        dpSyncRelative: state.dpSyncRelative,
        shellScope: state.shellScope,
        shellAsDefault: state.shellAsDefault,
        dndUseStandard: state.dndUseStandard,
        dndSameDrive: state.dndSameDrive,
        dndDiffDrive: state.dndDiffDrive,
        featTagging: state.featTagging,
        featUserCommands: state.featUserCommands,
        featScripting: state.featScripting,
        featDualPane: state.featDualPane,
        featTabsets: state.featTabsets,
        featCatalog: state.featCatalog,
        featShortcuts: state.featShortcuts,
        foBackgroundScope: state.foBackgroundScope,
        foCustomCopyUse: state.foCustomCopyUse,
        foCustomCopyAllCopy: state.foCustomCopyAllCopy,
        foCustomCopyNoProgressDup: state.foCustomCopyNoProgressDup,
        foCustomCopyAllMove: state.foCustomCopyAllMove,
        foCustomCopyCrossOnly: state.foCustomCopyCrossOnly,
        foCustomCopyNoProgressIntra: state.foCustomCopyNoProgressIntra,
        foDefaultRepeat: state.foDefaultRepeat,
        foExternalHandler: state.foExternalHandler,
        foBackupReplace: state.foBackupReplace,
        foBackupReplacePath: state.foBackupReplacePath,
        checkboxSelection: state.checkboxSelection,
        treePathTracing: state.treePathTracing,
        showFolderSizes: state.showFolderSizes,
        findPanelOpen: state.findPanelOpen,
        findAutoSync: state.findAutoSync,
        aiProvider: $("ai-provider").value,
        aiModel: $("ai-model").value,
        aiEndpoint: state.aiEndpoint,
        wineHotkey: state.wineHotkey,
        smartRules: state.smartRules,
        theme: state.theme,
        uiLanguage: state.uiLanguage || "",
        syncPanes: state.syncPanes,
        miniTree: state.miniTree,
        branchView: state.branchView,
        treeSections: state.treeSections,
        treeOrder: state.treeOrder,
        treeCollapsed: state.treeCollapsed,
      };
      invoke("save_session", payload).catch(() => {});
  }

  function syncUiState() {
    invoke("sync_ui_state", {
      activePane: state.activePane,
      leftPath: activeTab("left")?.path || "",
      rightPath: activeTab("right")?.path || "",
      leftTabs: state.panes.left.tabs.map((t) => t.path),
      rightTabs: state.panes.right.tabs.map((t) => t.path),
      selectedPaths: Array.from(activePaneState().selected),
      filterQuery: state.filterQuery,
    }).catch(() => {});
  }

  // ---------------------------------------------------------------- AI bar
  function runAiAction(act) {
    if (act.op === "move" && act.sources?.length && act.destDir) {
      return invoke("move_items", { sources: act.sources, destDir: act.destDir });
    }
    if (act.op === "copy" && act.sources?.length && act.destDir) {
      return invoke("copy_items", { sources: act.sources, destDir: act.destDir });
    }
    if (act.op === "mkdir" && act.parent && act.name) {
      return invoke("create_dir", { parent: act.parent, name: act.name });
    }
    if (act.op === "rename" && act.path && act.newName) {
      return invoke("rename_item", { path: act.path, newName: act.newName });
    }
    if (act.op === "trash" && act.paths?.length) {
      return invoke("delete_to_trash", { paths: act.paths });
    }
    return Promise.reject(new Error("Неподдерживаемая операция: " + (act.op || "?")));
  }

  function describeAction(act) {
    switch (act.op) {
      case "move":
        return `Переместить ${act.sources?.length || 0} → ${act.destDir}`;
      case "copy":
        return `Скопировать ${act.sources?.length || 0} → ${act.destDir}`;
      case "mkdir":
        return `Создать папку ${act.parent}\\${act.name}`;
      case "rename":
        return `Переименовать ${act.path} → ${act.newName}`;
      case "trash":
        return `В корзину: ${act.paths?.length || 0} элемент(ов)`;
      default:
        return `Неизвестная операция: ${JSON.stringify(act)}`;
    }
  }

  function confirmAiPlan(summary, actions) {
    return new Promise((resolve) => {
      const out = $("ai-output");
      out.innerHTML = "";
      const card = document.createElement("div");
      card.className = "ai-plan";
      const title = document.createElement("div");
      title.className = "ai-plan-title";
      title.textContent = summary || "План действий";
      card.appendChild(title);
      actions.forEach((a, i) => {
        const row = document.createElement("div");
        row.className = "ai-plan-op";
        row.textContent = `${i + 1}. ${describeAction(a)}`;
        card.appendChild(row);
      });
      const btns = document.createElement("div");
      btns.className = "ai-plan-actions";
      const ok = document.createElement("button");
      ok.className = "primary";
      ok.textContent = "Выполнить";
      const cancel = document.createElement("button");
      cancel.textContent = "Отмена";
      const finish = (v) => {
        ok.onclick = cancel.onclick = null;
        resolve(v);
      };
      ok.onclick = () => finish(true);
      cancel.onclick = () => finish(false);
      btns.append(cancel, ok);
      card.appendChild(btns);
      out.appendChild(card);
    });
  }

  async function runAiCommand() {
    const input = $("ai-input");
    const output = $("ai-output");
    const provider = $("ai-provider").value;
    const model = $("ai-model").value.trim() || "qwen2.5:7b";
    const prompt = input.value.trim();
    if (!prompt) return;

    const leftPath = activeTab("left")?.path || "";
    const rightPath = activeTab("right")?.path || "";
    const activeEntries = (state.panes[state.activePane].vc?.items || []).slice(0, 120);
    const files = activeEntries.map((e) => ({
      name: e.name,
      path: e.path,
      isDir: e.isDir,
      ext: e.extension,
    }));

    output.textContent = "Думаю...";
    const sysPrompt = `You are the XRplorer file assistant. Return ONLY valid JSON with an "actions" array and a short "summary" in Russian.
Supported actions:
- {"op":"move","sources":["..."],"destDir":"..."}
- {"op":"copy","sources":["..."],"destDir":"..."}
- {"op":"mkdir","parent":"...","name":"..."}
- {"op":"rename","path":"...","newName":"..."}
- {"op":"trash","paths":["..."]}
Context:
activePane=${state.activePane}
leftPath=${leftPath}
rightPath=${rightPath}
visibleFiles=${JSON.stringify(files)}`;

    try {
      const messages = [
        { role: "system", content: sysPrompt },
        { role: "user", content: prompt },
      ];
      const ai = await invoke("ai_chat", {
        provider,
        model,
        messages,
        endpoint: state.aiEndpoint,
        apiKey: state.aiApiKey,
      });
      const text = ai.text || "";

      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      const jsonText = start >= 0 && end > start ? text.slice(start, end + 1) : text;
      const parsed = JSON.parse(jsonText);
      const actions = Array.isArray(parsed.actions) ? parsed.actions : [];
      if (!actions.length) {
        output.textContent = parsed.summary || "Модель не предложила действий.";
        return;
      }

      const approved = await confirmAiPlan(parsed.summary, actions);
      if (!approved) {
        output.textContent = "Отменено.";
        return;
      }

      const errors = [];
      for (const act of actions) {
        try {
          await runAiAction(act);
        } catch (err) {
          errors.push(err.message);
        }
      }
      refreshBothPanes(true);
      output.textContent = errors.length
        ? `Готово с ошибками: ${errors.join("; ")}`
        : "Готово: " + (parsed.summary || "выполнено.");
      input.value = "";
    } catch (err) {
      output.textContent =
        "Ошибка AI (проверьте Ollama/LM Studio и формат ответа): " + err.message;
    }
  }

  // ---------------------------------------------------------------- Splitters
  function applyPaneSplit(ratio) {
    if (!state.splitView) {
      // Single-pane mode: the left pane must stretch over the whole
      // workspace instead of keeping its fixed split width.
      $("pane-left").style.flex = "";
      $("pane-right").style.flex = "";
      return;
    }
    const center = $("center-panes").getBoundingClientRect().width;
    if (!center) return;
    let leftWidth = Math.round(center * clamp(ratio, 0.15, 0.85));
    if (state.dpResizeMode === "left" && state._dpLeftPx > 0)
      leftWidth = Math.min(state._dpLeftPx, Math.max(160, center - 160));
    else if (state.dpResizeMode === "right" && state._dpRightPx > 0)
      leftWidth = Math.max(160, center - state._dpRightPx);
    $("pane-left").style.flex = `0 0 ${leftWidth}px`;
    $("pane-right").style.flex = "1 1 auto";
  }

  function setupPaneSplitter() {
    const splitter = $("splitter-panes");
    const left = $("pane-left");
    const right = $("pane-right");
    splitter.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const startX = e.clientX;
      const startLeft = left.getBoundingClientRect().width;
      const total = startLeft + right.getBoundingClientRect().width;
      if (total <= 0) return;
      const onMove = (ev) => {
        const nextLeft = clamp(startLeft + ev.clientX - startX, 160, total - 160);
        left.style.flex = `0 0 ${nextLeft}px`;
        right.style.flex = "1 1 auto";
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        const lw = left.getBoundingClientRect().width;
        const rw = right.getBoundingClientRect().width;
        if (lw + rw > 0) state.paneSplit = lw / (lw + rw);
        state._dpLeftPx = lw;
        state._dpRightPx = rw;
        scheduleSaveSession();
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
    splitter.addEventListener("dblclick", () => {
      applyPaneSplit(0.5);
      state.paneSplit = 0.5;
      scheduleSaveSession();
    });
  }

  function makeSplitter(splitterId, targetId, isLeft, defaultWidth) {
    const splitter = $(splitterId);
    const target = $(targetId);
    splitter.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = target.getBoundingClientRect().width;
      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        const nextW = clamp(isLeft ? startW + dx : startW - dx, 140, 650);
        target.style.width = nextW + "px";
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        scheduleSaveSession();
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
    splitter.addEventListener("dblclick", () => {
      target.style.width = defaultWidth + "px";
      scheduleSaveSession();
    });
  }

  // ---------------------------------------------------------------- Controls
  function setupControls() {
    setupViewEvents("left");
    setupViewEvents("right");
    setupTabBarDrop("left");
    setupTabBarDrop("right");
    for (const paneName of ["left", "right"]) {
      $(`tabs-${paneName}`).addEventListener("dblclick", (e) => {
        if (e.target.closest(".tab") || e.target.closest("button")) return;
        newTab(paneName);
      });
    }

    $("btn-back").onclick = goBack;
    $("btn-forward").onclick = goForward;
    for (const id of ["btn-back", "btn-forward"]) {
      $(id).addEventListener("contextmenu", (e) => {
        e.preventDefault();
        showTabHistoryMenu(state.activePane, $(id));
      });
    }
    $("btn-up").onclick = goUp;
    window.addEventListener("mouseup", (e) => {
      // Side mouse buttons (back/forward), like XYplorer.
      if (e.button === 3) {
        e.preventDefault();
        goBack();
      } else if (e.button === 4) {
        e.preventDefault();
        goForward();
      }
    });
    $("btn-refresh").onclick = () => refreshBothPanes(false);
    $("btn-new-folder").onclick = newFolder;
    $("btn-copy").onclick = () => copyToOtherPane(true);
    $("btn-move").onclick = () => copyToOtherPane(false);
    $("btn-rename").onclick = renameSelected;
    $("btn-delete").onclick = deleteSelected;
    $("btn-undo").onclick = (e) => openUndoMenu(e.currentTarget);
    $("btn-redo").onclick = () => undoAction(true);
    $("btn-view-thumbs").onclick = () => setViewMode("thumbs");
    $("btn-view-details").onclick = () => setViewMode("details");
    $("btn-split").onclick = () => setSplitView(!state.splitView);
    $("btn-sync-panes").onclick = () => setSyncPanes(!state.syncPanes);
    $("btn-sync-panes").addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const rect = $("btn-sync-panes").getBoundingClientRect();
      renderContextMenu(
        [
          {
            label: state.syncPanes ? "Выключить подсветку различий" : "Показать различия",
            action: () => setSyncPanes(!state.syncPanes),
          },
          { label: "Сравнить по содержимому (SHA-256)", action: comparePanesByContent },
          { sep: true },
          { label: "Копировать различия: левая → правая", action: () => reconcilePanes("left-to-right") },
          { label: "Копировать различия: правая → левая", action: () => reconcilePanes("right-to-left") },
        ],
        rect.left,
        rect.bottom
      );
    });
    $("btn-preview-toggle").onclick = () => setPreviewVisible(!state.showPreview);
    $("preview-tab-preview").onclick = () => setInfoTab("preview");
    $("preview-tab-props").onclick = () => setInfoTab("properties");
    $("btn-hidden").onclick = () => setShowHidden(!state.showHidden);
    $("btn-drop-stack").onclick = openDropStackMenu;
    $("btn-drop-stack").addEventListener("dragover", (e) => {
      e.preventDefault();
      $("btn-drop-stack").classList.add("drag-over");
    });
    $("btn-drop-stack").addEventListener("dragleave", () => {
      $("btn-drop-stack").classList.remove("drag-over");
    });
    $("btn-drop-stack").addEventListener("drop", (e) => {
      e.preventDefault();
      e.stopPropagation();
      $("btn-drop-stack").classList.remove("drag-over");
      const paths = extractDropPaths(e);
      if (paths.length) addToDropStack(paths);
    });
    $("btn-settings").onclick = openSettings;
    $("set-text-format-add").onclick = async () => {
      const v = await modalPrompt("Расширение текстового формата (без точки)", "");
      if (!v) return;
      const ext = v.trim().toLowerCase().replace(/^\./, "");
      if (!ext) return;
      state.textPreviewCustom = [...new Set([...(state.textPreviewCustom || []), ext])];
      state.textPreviewRemoved = (state.textPreviewRemoved || []).filter((x) => x !== ext);
      renderTextFormatsList();
    };
    $("set-text-format-remove").onclick = () => {
      if (!selectedTextFormat) {
        toast("Сначала выберите строку в списке форматов", "error", 1800);
        return;
      }
      const ext = selectedTextFormat;
      if ((state.textPreviewCustom || []).includes(ext))
        state.textPreviewCustom = state.textPreviewCustom.filter((x) => x !== ext);
      else
        state.textPreviewRemoved = [
          ...new Set([...(state.textPreviewRemoved || []), ext]),
        ];
      state.textPreviewDisabled = (state.textPreviewDisabled || []).filter(
        (x) => x !== ext
      );
      selectedTextFormat = null;
      renderTextFormatsList();
    };
    $("btn-copy-clip").onclick = () => copySelection(false);
    $("btn-cut-clip").onclick = () => copySelection(true);
    $("btn-paste-clip").onclick = () => pasteClipboard();
    $("btn-open-with").onclick = (e) => openOpenWithMenu(e.currentTarget);
    $("btn-recent-locations").onclick = (e) => openRecentLocationsMenu(e.currentTarget);
    // Per-pane go-dropdown buttons are wired with the address inputs below.
    $("btn-tree-tracing").onclick = () => {
      state.treePathTracing = state.treePathTracing === false;
      $("btn-tree-tracing").classList.toggle("active", state.treePathTracing);
      if (state.treePathTracing) ensureTreeBranch(activeTab()?.path || "");
      scheduleSaveSession();
    };
    $("btn-checkbox-selection").onclick = () => {
      state.checkboxSelection = !state.checkboxSelection;
      $("btn-checkbox-selection").classList.toggle("active", state.checkboxSelection);
      renderPane("left");
      if (state.splitView) renderPane("right");
      scheduleSaveSession();
    };
    $("btn-folder-sizes").onclick = () => {
      state.showFolderSizes = state.showFolderSizes === false;
      $("btn-folder-sizes").classList.toggle("active", state.showFolderSizes);
      renderPane("left");
      if (state.splitView) renderPane("right");
      scheduleSaveSession();
    };
    $("btn-find-panel").onclick = () => toggleFindPanel();
    $("btn-views").onclick = (e) => openViewsMenu(e.currentTarget);
    document.querySelectorAll(".find-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        document
          .querySelectorAll(".find-tab")
          .forEach((b) => b.classList.toggle("active", b === btn));
        document
          .querySelectorAll(".find-section")
          .forEach((s) => s.classList.toggle("active", s.dataset.tab === btn.dataset.findtab));
      });
    });
    $("find-close").onclick = () => toggleFindPanel(false);
    $("find-run").onclick = () => runFindFiles();
    $("find-reset").onclick = resetFindFilters;
    $("find-name").addEventListener("keydown", (e) => {
      if (e.key === "Enter") runFindFiles();
    });
    $("find-autosync").addEventListener("change", (e) => {
      state.findAutoSync = e.target.checked;
      scheduleSaveSession();
    });
    $("attrs-cancel").onclick = closeAttrsDialog;
    $("attrs-apply").onclick = applyAttrsDialog;
    $("attrs-backdrop").addEventListener("mousedown", (e) => {
      if (e.target === $("attrs-backdrop")) closeAttrsDialog();
    });
    $("btn-tree-refresh").onclick = refreshTree;    $("btn-mini-tree").onclick = () => setMiniTree(!state.miniTree);
    $("tree-root")?.addEventListener("mouseup", (e) => {
      if (state.buFolderPreview !== true || state.buFolderInTree === false) return;
      const row = e.target.closest("[data-path]");
      if (!row || !e.target.closest(".entry-icon, .tree-icon, .tree-row-icon")) return;
      const leftOk = e.button === 0 && state.buFolderLeftUp !== false;
      const rightOk = e.button === 2 && state.buFolderRightUp === true;
      if (!leftOk && !rightOk) return;
      showFolderContentsMenu(row.dataset.path, e.clientX, e.clientY);
    });
    $("tree-filter").addEventListener("input", () => {
      state.treeFilter = $("tree-filter").value;
      applyTreeFilter();
    });
    $("btn-branch-view").onclick = () => setBranchView(!state.branchView);
    for (const paneName of ["left", "right"]) {
      $(`tabs-${paneName}`).addEventListener(
        "wheel",
        (e) => {
          if (!e.deltaY) return;
          e.preventDefault();
          cycleTabInPane(paneName, e.deltaY > 0 ? 1 : -1);
        },
        { passive: false }
      );

      const view = $(`view-${paneName}`);
      view.addEventListener("mouseover", (e) => {
        const el = e.target.closest("[data-index]");
        if (!el) {
          hideHoverBox();
          return;
        }
        const vc = state.panes[paneName].vc;
        const entry = vc?.items[Number(el.dataset.index)];
        if (entry) scheduleHoverBox(entry, e.clientX, e.clientY);
      });
      view.addEventListener("mouseout", (e) => {
        const to = e.relatedTarget;
        if (!to || !(to.closest && to.closest("[data-index]"))) hideHoverBox();
      });
      view.addEventListener("mousedown", hideHoverBox);
      view.addEventListener("scroll", hideHoverBox);
    }
    $("btn-cancel-transfer").onclick = () => {
      $("btn-cancel-transfer").disabled = true;
      $("status-transfer").textContent += " • отмена...";
      invoke("cancel_transfer").catch(() => {});
    };
    $("btn-pause-transfer").onclick = () => {
      const paused = !state.queuePaused;
      invoke("set_queue_paused", { paused })
        .then(() => {
          state.queuePaused = paused;
          $("btn-pause-transfer").textContent = paused ? "▶" : "⏸";
          $("btn-pause-transfer").classList.toggle("active", paused);
        })
        .catch(() => {});
    };
    $("queue-close").onclick = () => $("queue-backdrop").classList.add("hidden");
    $("recycle-close").onclick = () => $("recycle-backdrop").classList.add("hidden");
    $("smart-close").onclick = closeSmartSort;
    $("smart-refresh").onclick = refreshSmartPreview;
    $("smart-run").onclick = runSmartSort;
    $("smart-add-rule").onclick = () => {
      smartRules().push({
        id: "rule" + Date.now(),
        name: "",
        target: "Новая папка",
        extensions: [],
        enabled: true,
      });
      renderSmartRules();
      scheduleSmartPreview();
      scheduleSaveSession();
    };
    $("smart-reset-rules").onclick = () => {
      state.smartRules = DEFAULT_SMART_RULES();
      renderSmartRules();
      scheduleSmartPreview();
      scheduleSaveSession();
    };
    $("smart-backdrop").addEventListener("mousedown", (e) => {
      if (e.target === $("smart-backdrop")) closeSmartSort();
    });
    $("recycle-all").onchange = () => {
      const checked = $("recycle-all").checked;
      document
        .querySelectorAll("#recycle-list input[type=checkbox]")
        .forEach((c) => (c.checked = checked));
    };
    $("recycle-restore").onclick = restoreRecycleSelection;
    $("recycle-purge").onclick = purgeRecycleSelection;
    $("recycle-backdrop").addEventListener("mousedown", (e) => {
      if (e.target === $("recycle-backdrop")) $("recycle-backdrop").classList.add("hidden");
    });
    $("queue-pause").onclick = () => {
      const paused = !state.queuePaused;
      invoke("set_queue_paused", { paused })
        .then(() => {
          state.queuePaused = paused;
          refreshQueueDialog();
        })
        .catch((err) => toast(err.message, "error"));
    };
    $("queue-cancel-current").onclick = () => {
      invoke("cancel_transfer")
        .then(() => refreshQueueDialog())
        .catch((err) => toast(err.message, "error"));
    };
    $("queue-backdrop").addEventListener("mousedown", (e) => {
      if (e.target === $("queue-backdrop") && !e.currentTarget.classList.contains("modal"))
        $("queue-backdrop").classList.add("hidden");
    });

    elAddress.addEventListener("focus", () => {
      addressEditorPane = state.activePane;
    });
    elAddress.addEventListener("input", () => {
      if (addressSuggestTimer) clearTimeout(addressSuggestTimer);
      addressSuggestTimer = setTimeout(updateAddressSuggestions, 80);
    });
    elAddress.addEventListener("blur", () => {
      setTimeout(hideAddressSuggestions, 150);
    });
    elAddress.addEventListener("keydown", (e) => {
      const suggestionsOpen = !suggEl().classList.contains("hidden");
      if (e.key === "ArrowDown") {
        e.preventDefault();
        highlightAddressSuggestion(addressSuggestIndex + 1);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        highlightAddressSuggestion(addressSuggestIndex - 1);
        return;
      }
      if (e.key === "Tab" && suggestionsOpen && addressSuggestIndex >= 0) {
        e.preventDefault();
        elAddress.value = addressSuggestions[addressSuggestIndex].path;
        hideAddressSuggestions();
        return;
      }
      if (e.key === "Enter") {
        const raw = elAddress.value.trim();
        const openTab = e.ctrlKey;
        showAddressEditor(false, addressEditorPane);
        if (!raw) return;
        let target = expandAlias(raw);
        if (target === "~") target = state.homeDir;
        else if (target.startsWith("~/") || target.startsWith("~\\")) {
          target = joinPath(state.homeDir, target.slice(2));
        }
        invoke("expand_path", { path: target })
          .then((res) => {
            if (openTab) openInNewTab(addressEditorPane, res.path);
            else navigatePane(addressEditorPane, res.path, true);
          })
          .catch(() => {
            if (openTab) openInNewTab(addressEditorPane, target);
            else navigatePane(addressEditorPane, target, true);
          });
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (suggestionsOpen) hideAddressSuggestions();
        else showAddressEditor(false, addressEditorPane);
      }
    });
    $("btn-go-dropdown")?.addEventListener("click", (e) => {
      e.stopPropagation();
      openGoMenu(e.currentTarget, addressEditorPane);
    });
    for (const paneName of ["left", "right"]) {
      const bar = $(`pathbar-${paneName}`);
      bar?.addEventListener("click", (e) => {
        if (e.target.closest(".crumb, button, input")) return;
        setActivePane(paneName);
        showAddressEditor(true, paneName);
      });
    }

    elFilter.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        rememberFilterQuery(elFilter.value);
      } else if (e.altKey && e.key === "ArrowDown") {
        e.preventDefault();
        showFilterHistory(elFilter);
      } else if (
        state.lfNavKeys &&
        (e.key === "ArrowDown" || e.key === "ArrowUp")
      ) {
        e.preventDefault();
        handleViewKey(state.activePane, e);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        elFilter.value = "";
        clearTimeout(elFilter._xy4timer);
        elFilter._xy4timer = null;
        elFilter._xy4applied = true;
        elFilter.dispatchEvent(new Event("input"));
        elFilter._xy4applied = false;
        exitDuplicatesMode();
      }
    });
    $("btn-filter-history").onclick = () => showFilterHistory($("btn-filter-history"));
    $("btn-search-case").onclick = () => {
      state.searchMatchCase = !state.searchMatchCase;
      $("btn-search-case").classList.toggle("active", state.searchMatchCase);
      elFilter.dispatchEvent(new Event("input"));
      scheduleSaveSession();
    };
    elFilter.addEventListener("input", () => {
      if (state.lfDelayMs > 0 && !elFilter._xy4applied) {
        clearTimeout(elFilter._xy4timer);
        elFilter._xy4timer = setTimeout(() => {
          elFilter._xy4timer = null;
          elFilter._xy4applied = true;
          elFilter.dispatchEvent(new Event("input"));
          elFilter._xy4applied = false;
        }, state.lfDelayMs);
        return;
      }
      state.filterQuery = elFilter.value;
      for (const p of ["left", "right"]) {
        const pane = state.panes[p];
        pane.focusIndex = -1;
        pane.anchorIndex = -1;
        if (!pane.duplicatesMode) {
          pane.searchEntries = null;
          pane.searchToken++;
        }
        pane.contentEntries = null;
        pane.contentToken++;
        $(`view-${p}`).scrollTop = 0;
        renderPane(p);
      }
      if (state.lfAutoSelectFirst && state.filterQuery.trim()) {
        const items = getFilteredEntries(state.activePane);
        const ap = state.panes[state.activePane];
        if (items.length && !ap.selected.size) {
          ap.selected.add(items[0].path);
          ap.focusIndex = 0;
          ap.anchorIndex = 0;
          renderPane(state.activePane);
        }
      }
      updateStatusBar();
      syncUiState();
      if (state.contentSearch && state.filterQuery.trim()) scheduleContentSearch();
      else if (state.searchMode && state.filterQuery.trim()) scheduleSearch();
    });
    $("btn-filter-clear").onclick = () => {
      elFilter.value = "";
      clearTimeout(elFilter._xy4timer);
      elFilter._xy4timer = null;
      elFilter._xy4applied = true;
      elFilter.dispatchEvent(new Event("input"));
      elFilter._xy4applied = false;
      exitDuplicatesMode();
      updateStatusBar();
    };
    $("btn-search-subfolders").onclick = () => {
      exitDuplicatesMode();
      state.searchMode = !state.searchMode;
      $("btn-search-subfolders").classList.toggle("active", state.searchMode);
      for (const p of ["left", "right"]) {
        state.panes[p].searchEntries = null;
        state.panes[p].searchToken++;
        $(`view-${p}`).scrollTop = 0;
        renderPane(p);
      }
      updateStatusBar();
      if (state.searchMode && state.filterQuery.trim()) scheduleSearch();
    };
    $("btn-search-content").onclick = () => {      exitDuplicatesMode();
      state.contentSearch = !state.contentSearch;
      $("btn-search-content").classList.toggle("active", state.contentSearch);
      for (const p of ["left", "right"]) {
        state.panes[p].contentEntries = null;
        state.panes[p].contentToken++;
        $(`view-${p}`).scrollTop = 0;
        renderPane(p);
      }
      updateStatusBar();
      if (state.contentSearch && state.filterQuery.trim()) scheduleContentSearch();
    };

    // Label / tag dialog
    $("tag-add").onclick = () => {
      const value = $("tag-input").value;
      $("tag-input").value = "";
      applyTag(tagDialogEntries(), value);
    };
    $("tag-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        $("tag-add").click();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeTagDialog();
      }
    });
    $("tag-close").onclick = closeTagDialog;
    $("tag-clear").onclick = async () => {
      const entries = tagDialogEntries();
      await applyColor(entries, null);
      const tags = new Set(entries.flatMap((e) => e.tags || []));
      for (const tag of tags) await unapplyTag(entries, tag);
    };
    $("tag-backdrop").addEventListener("mousedown", (e) => {
      if (e.target === $("tag-backdrop")) closeTagDialog();
    });

    // Menus
    document.querySelectorAll(".menu-item").forEach((item) => {
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        if (menuOpen && elMenuLayer.firstChild) {
          closeMenus();
        } else {
          showMenu(item.dataset.menu, item);
        }
      });
      item.addEventListener("mouseenter", () => {
        if (menuOpen) showMenu(item.dataset.menu, item);
      });
      item.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          showMenu(item.dataset.menu, item);
        }
      });
    });
    document.addEventListener("click", (e) => {
      if (menuOpen && !e.target.closest(".menu-popup")) closeMenus();
      if (
        !elCtxMenu.contains(e.target) &&
        Date.now() - ctxMenuOpenedAt > 100
      )
        elCtxMenu.classList.add("hidden");
    });

    // Global hotkeys
    window.addEventListener("keydown", (e) => {
      const tag = document.activeElement?.tagName;
      const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
      const key = e.key;
      const lower = key.toLowerCase();

      if (hotkeyCapture) {
        if (key === "Escape") {
          hotkeyCapture = null;
          return;
        }
        const combo = comboFromEvent(e);
        if (combo) {
          e.preventDefault();
          const capture = hotkeyCapture;
          hotkeyCapture = null;
          capture(combo);
        }
        return;
      }

      // While the prompt/confirm (or conflict) dialog is open, global
      // shortcuts behind it must not fire (they would overwrite the open
      // dialog's handlers or act on the window underneath). Esc cancels.
      if (anyModalOpen()) {
        if (key === "Escape") {
          if (!$("conflict-backdrop").classList.contains("hidden")) $("conflict-cancel").click();
          else if (!$("modal-backdrop").classList.contains("hidden")) $("modal-cancel").click();
        }
        return;
      }

      // Typed shortcuts (Ctrl+L/P/J, F3, Ctrl+Shift+...) must not yank
      // focus out of whatever input the user is editing.
      if (inInput) return;

      if (e.ctrlKey && e.altKey && key === "Enter") {
        e.preventDefault();
        openOpenWithMenu($("btn-open-with"));
        return;
      }
      if (
        key === "Tab" &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey &&
        state.dpTabKey === "panes" &&
        state.splitView
      ) {
        e.preventDefault();
        setActivePane(state.activePane === "left" ? "right" : "left");
        return;
      }
      if (e.ctrlKey && !e.altKey && !e.metaKey && lower === "n") {
        e.preventDefault();
        newFolder();
        return;
      }

      if (!inInput && !e.repeat) {
        const combo = comboFromEvent(e);
        if (combo && state.featShortcuts !== false) {
          const actionId = Object.keys(state.hotkeys).find(
            (id) => state.hotkeys[id] === combo
          );
          if (actionId) {
            e.preventDefault();
            runHotkeyAction(actionId);
            return;
          }
        }
      }

      if (e.ctrlKey && lower === "l") {
        e.preventDefault();
        showAddressEditor(true);
        return;
      }
      if (e.ctrlKey && lower === "p") {
        e.preventDefault();
        openCommandPalette();
        return;
      }
      if (e.ctrlKey && lower === "j") {
        e.preventDefault();
        openHotlist();
        return;
      }
      if (e.key === "F3") {
        e.preventDefault();
        elFilter.focus();
        elFilter.select();
        return;
      }
      if (e.ctrlKey && e.shiftKey && lower === "n") {
        e.preventDefault();
        newFile();
        return;
      }
      if (e.ctrlKey && e.shiftKey && lower === "x") {
        e.preventDefault();
        swapPanes();
        return;
      }
      if (e.ctrlKey && e.shiftKey && lower === "t") {
        e.preventDefault();
        openTagDialog();
        return;
      }
      if (key === "Escape") {
        if (!$("modal-backdrop").classList.contains("hidden")) {
          $("modal-cancel").click();
          return;
        }
        closeMenus();
        elCtxMenu.classList.add("hidden");
        if (holdActive) closeFullscreen();
        if (!inInput) clearSelection();
        return;
      }

      if (e.altKey && key === "ArrowLeft") {
        e.preventDefault();
        goBack();
      } else if (e.altKey && key === "ArrowRight") {
        e.preventDefault();
        goForward();
      } else if (key === "Delete") {
        e.preventDefault();
        deleteSelected();
      } else if (key === "F2") {
        e.preventDefault();
        renameSelected();
      } else if (key === "F5" && e.ctrlKey) {
        e.preventDefault();
        copyToOtherPane(true);
      } else if (key === "F5") {
        e.preventDefault();
        refreshBothPanes(false);
      } else if (key === "F6") {
        e.preventDefault();
        copyToOtherPane(false);
      } else if (key === "F7") {
        e.preventDefault();
        newFolder();
      } else if (key === "F10") {
        e.preventDefault();
        setSplitView(!state.splitView);
      } else if (key === "F11") {
        e.preventDefault();
        setPreviewVisible(!state.showPreview);
      } else if (key === "Backspace") {
        e.preventDefault();
        goUp();
      } else if (e.ctrlKey && (lower === "z" || e.code === "KeyZ")) {
        e.preventDefault();
        undoAction(false);
      } else if (e.ctrlKey && (lower === "y" || e.code === "KeyY")) {
        e.preventDefault();
        undoAction(true);
      } else if (e.ctrlKey && (lower === "h" || e.code === "KeyH")) {
        e.preventDefault();
        setShowHidden(!state.showHidden);
      } else if (e.ctrlKey && (lower === "f" || e.code === "KeyF")) {
        e.preventDefault();
        elFilter.focus();
      } else if (e.ctrlKey && (lower === "a" || e.code === "KeyA")) {
        e.preventDefault();
        selectAll();
      } else if (e.ctrlKey && !e.shiftKey && !e.altKey && /^[0-7]$/.test(key)) {
        e.preventDefault();
        if (key === "0") setColorForSelection(null);
        else setColorForSelection(LABEL_COLORS[Number(key) - 1][0]);
      } else if (e.ctrlKey && key === "Tab") {
        e.preventDefault();
        cycleTab(e.shiftKey ? -1 : 1);
      } else if (e.ctrlKey && e.altKey && lower === "t") {
        e.preventDefault();
        reopenClosedTab();
      } else if (e.ctrlKey && e.shiftKey && lower === "i") {
        e.preventDefault();
        invertSelection();
      } else if (e.ctrlKey && lower === "t") {
        e.preventDefault();
        newTab(state.activePane);
      } else if (e.ctrlKey && lower === "d") {
        e.preventDefault();
        const tab = activeTab(state.activePane);
        if (tab) duplicateTab(state.activePane, tab.id);
      } else if (e.ctrlKey && lower === "w") {
        e.preventDefault();
        closeActiveTab(state.activePane);
      } else if (e.ctrlKey && e.shiftKey && lower === "c") {
        e.preventDefault();
        const paths = Array.from(activePaneState().selected);
        if (paths.length) copyTextToClipboard(paths.join("\n"));
      } else if (e.ctrlKey && lower === "c") {
        e.preventDefault();
        copySelection(false);
      } else if (e.ctrlKey && lower === "x") {
        e.preventDefault();
        copySelection(true);
      } else if (e.ctrlKey && lower === "v") {
        e.preventDefault();
        pasteClipboard();
      } else if (e.ctrlKey && key === " ") {
        e.preventDefault();
        $("btn-ai-toggle").click();
      }
    });

    window.addEventListener("keyup", (e) => {
      if (e.key !== "Delete" || !state.deleteOnKeyUp) return;
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      deleteSelected();
    });

    // Zoom
    elZoomSlider.addEventListener("input", () => applyZoom(elZoomSlider.value));
    $("center-panes").addEventListener(
      "wheel",
      (e) => {
        if (!e.ctrlKey || state.zoomByWheel === false) return;
        e.preventDefault();
        applyZoom(Number(elZoomSlider.value) + (e.deltaY < 0 ? 15 : -15));
      },
      { passive: false }
    );

    // AI bar
    const elAiBar = $("ai-bar");
    $("ai-provider").addEventListener("change", () => {
      state.aiProvider = $("ai-provider").value;
      scheduleSaveSession();
    });
    $("ai-model").addEventListener("change", () => {
      state.aiModel = $("ai-model").value;
      scheduleSaveSession();
    });
    $("btn-ai-toggle").onclick = () => {
      const show = elAiBar.classList.toggle("hidden");
      $("btn-ai-toggle").classList.toggle("active", !show);
      if (!show) $("ai-input").focus();
    };
    $("ai-send").onclick = runAiCommand;
    $("ai-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") runAiCommand();
    });

    // Splitters
    makeSplitter("splitter-tree", "tree-pane", true, 230);
    makeSplitter("splitter-preview", "preview-pane", false, 310);
    setupPaneSplitter();

    // Re-render on resize so the virtual grid column count stays correct.
    if (window.ResizeObserver) {
      let rafId = null;
      const ro = new ResizeObserver(() => {
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
          rafId = null;
          renderPane("left");
          if (state.splitView) renderPane("right");
        });
      });
      ro.observe($("view-left"));
      ro.observe($("view-right"));
      // Keep the pane split ratio when the window (or tree/preview
      // splitters) resize the center area, and settle it once the
      // initially-hidden window becomes visible at startup.
      const centerRo = new ResizeObserver(() => {
        if (!state.splitView) return;
        requestAnimationFrame(() => applyPaneSplit(state.paneSplit));
      });
      centerRo.observe($("center-panes"));
    }

    // Disable native context menu outside our custom one.
    window.addEventListener("contextmenu", (e) => {
      if (!e.target.closest("#context-menu")) e.preventDefault();
    });
    window.addEventListener("mousedown", (e) => {
      if (!elCtxMenu.contains(e.target)) elCtxMenu.classList.add("hidden");
    });
  }

  // ---------------------------------------------------------------- Boot
  function restoreSession(saved) {
    if (saved.zoom) {
      const cardMin = clamp(Number(saved.zoom) || 185, 105, 280);
      const thumbH = Math.round(cardMin * 0.72);
      elZoomSlider.value = String(cardMin);
      document.documentElement.style.setProperty("--card-min", cardMin + "px");
      document.documentElement.style.setProperty("--thumb-h", thumbH + "px");
      document.documentElement.style.setProperty("--card-h", thumbH + 60 + "px");
    }
    if (saved.treeWidth) $("tree-pane").style.width = saved.treeWidth + "px";
    if (Number(saved.paneSplit) > 0) state.paneSplit = Number(saved.paneSplit);
    if (saved.previewWidth) $("preview-pane").style.width = saved.previewWidth + "px";
    if (["details", "list", "thumbs"].includes(saved.viewMode))
      state.viewMode = saved.viewMode;
    if (typeof saved.detailsWithThumbs === "boolean")
      state.detailsWithThumbs = saved.detailsWithThumbs;
    if (typeof saved.dateFormat === "string") state.dateFormat = saved.dateFormat;
    if (typeof saved.detailsGroupBy === "string") state.detailsGroupBy = saved.detailsGroupBy;
    if (saved.splitView === false) state.splitView = false;
    if (saved.showPreview === false) state.showPreview = false;
    if (saved.showHidden === true) state.showHidden = true;
    if (saved.foldersFirst === false) state.foldersFirst = false;
    if (Array.isArray(saved.treeExpanded)) {
      saved.treeExpanded.forEach((p) => state.treeExpanded.add(p));
    }
    if (Array.isArray(saved.favorites)) {
      state.favorites = saved.favorites.filter((p) => typeof p === "string");
    }
    if (saved.favoriteLabels && typeof saved.favoriteLabels === "object") {
      state.favoriteLabels = Object.fromEntries(
        Object.entries(saved.favoriteLabels).filter(([, v]) => typeof v === "string" && v)
      );
    }
    if (saved.aliases && typeof saved.aliases === "object") {
      state.aliases = Object.fromEntries(
        Object.entries(saved.aliases).filter(
          ([k, v]) => typeof k === "string" && typeof v === "string" && v
        )
      );
    }
    if (Array.isArray(saved.recent)) {
      state.recent = saved.recent.filter((p) => typeof p === "string");
    }
    if (Array.isArray(saved.dropStack)) {
      state.dropStack = saved.dropStack.filter((p) => typeof p === "string");
    }
    if (Array.isArray(saved.paperFolders)) {
      state.paperFolders = saved.paperFolders
        .filter((f) => f && typeof f.name === "string" && Array.isArray(f.paths))
        .map((f) => ({
          id: f.id || newPaperId(),
          name: f.name,
          paths: f.paths.filter((p) => typeof p === "string"),
        }));
    }
    if (typeof saved.updateUrl === "string") state.updateUrl = saved.updateUrl;
    if (Array.isArray(saved.catalog)) {
      // Legacy flat catalog: migrate into a single category.
      const items = saved.catalog
        .filter((item) => item && typeof item.path === "string")
        .map((item) => ({
          path: item.path,
          name: item.name || baseName(item.path),
          isDir: item.isDir !== false,
        }));
      state.catalog = items.length
        ? [{ id: newCatalogId(), name: "Общее", items }]
        : [];
    } else if (saved.catalog && Array.isArray(saved.catalog.categories)) {
      state.catalog = saved.catalog.categories
        .filter((category) => category && Array.isArray(category.items))
        .map((category) => ({
          id: category.id || newCatalogId(),
          name: category.name || "Категория",
          items: category.items
            .filter((item) => item && typeof item.path === "string")
            .map((item) => ({
              path: item.path,
              name: item.name || baseName(item.path),
              isDir: item.isDir !== false,
            })),
        }));
    }
    if (saved.columnWidths && typeof saved.columnWidths === "object") {
      state.columnWidths = { ...state.columnWidths, ...saved.columnWidths };
    }
    if (saved.columns && Array.isArray(saved.columns.order)) {      const order = saved.columns.order.filter((field) => COLUMN_DEFS[field]);
      for (const field of Object.keys(COLUMN_DEFS)) {
        if (!order.includes(field)) order.push(field);
      }
      state.columns.order = order;
      if (saved.columns.visible && typeof saved.columns.visible === "object") {
        state.columns.visible = { ...state.columns.visible, ...saved.columns.visible };
        state.columns.visible.name = true;
      }
    }
    if (Array.isArray(saved.viewPresets)) {
      state.viewPresets = saved.viewPresets.filter((p) => p && p.name && p.config);
    }
    if (Array.isArray(saved.customColumns)) {
      state.customColumns = saved.customColumns
        .filter(
          (c) =>
            c &&
            typeof c.id === "string" &&
            typeof c.name === "string" &&
            typeof c.template === "string"
        )
        .slice(0, 50);
      for (const custom of state.customColumns) {
        const field = "custom:" + custom.id;
        if (!state.columns.order.includes(field)) state.columns.order.push(field);
        if (!(field in state.columns.visible)) state.columns.visible[field] = false;
      }
    }
    if (saved.tabGroups && typeof saved.tabGroups === "object") {
      for (const paneName of ["left", "right"]) {
        const list = Array.isArray(saved.tabGroups[paneName]) ? saved.tabGroups[paneName] : [];
        state.tabGroups[paneName] = list
          .filter((g) => g && g.name && Array.isArray(g.tabs) && g.tabs.length)
          .map((g) => ({
            id: g.id || "tg_" + Math.random().toString(36).slice(2, 8),
            name: g.name,
            tabs: g.tabs,
            activeIndex: Number(g.activeIndex) || 0,
          }));
      }
    }
    if (saved.viewDefaults && typeof saved.viewDefaults === "object") {
      state.viewDefaults = { ...state.viewDefaults, ...saved.viewDefaults };
    }
    if (typeof saved.useViewDefaultsForNewTabs === "boolean") {
      state.useViewDefaultsForNewTabs = saved.useViewDefaultsForNewTabs;
    }
    if (saved.folderViews && typeof saved.folderViews === "object") {
      const entries = Object.entries(saved.folderViews)
        .filter(([, value]) => value && typeof value === "object")
        .slice(0, 2000);
      state.folderViews = Object.fromEntries(entries);
    }
    if (Array.isArray(saved.colorFilters)) {
      state.colorFilters = saved.colorFilters
        .filter((r) => r && typeof r.pattern === "string" && typeof r.color === "string")
        .map((r) => ({
          id: r.id || "cf_" + r.pattern + r.color,
          pattern: r.pattern,
          color: r.color,
          enabled: r.enabled !== false,
        }));
    }
    if (Array.isArray(saved.pfa)) {
      state.pfa = saved.pfa
        .filter((r) => r && typeof r.pattern === "string" && typeof r.command === "string")
        .map((r) => ({
          pattern: r.pattern,
          command: r.command,
          enabled: r.enabled !== false,
        }));
    }
    if (Array.isArray(saved.filterHistory)) {
      state.filterHistory = saved.filterHistory
        .filter((q) => typeof q === "string" && q.trim())
        .slice(0, 20);
    }
    if (saved.searchMatchCase === true) state.searchMatchCase = true;
    if (Array.isArray(saved.searchTemplates)) {
      state.searchTemplates = saved.searchTemplates
        .filter((t) => t && typeof t.name === "string" && typeof t.query === "string")
        .map((t) => ({
          id: t.id || "st_" + Math.random().toString(36).slice(2),
          name: t.name,
          query: t.query,
        }))
        .slice(0, 50);
    }
    if (Array.isArray(saved.scripts)) {
      state.scripts = saved.scripts
        .filter((s) => s && typeof s.name === "string" && typeof s.body === "string")
        .map((s) => ({
          id: s.id || "script_" + Math.random().toString(36).slice(2, 8),
          name: s.name,
          body: s.body,
        }));
    } else if (typeof saved.userScript === "string" && saved.userScript.trim()) {
      // Legacy single-script session.
      state.scripts = [{ id: "script_legacy", name: "Скрипт 1", body: saved.userScript }];
    }
    if (saved.hotkeys && typeof saved.hotkeys === "object") {
      state.hotkeys = Object.fromEntries(
        Object.entries(saved.hotkeys).filter(([, value]) => typeof value === "string")
      );
    }
    if (Array.isArray(saved.customToolbar)) {
      state.customToolbar = saved.customToolbar
        .filter((item) => item && typeof item.actionId === "string")
        .map((item) => ({
          id: item.id || "tb_" + Math.random().toString(36).slice(2, 7),
          actionId: item.actionId,
        }));
    }
    if (typeof saved.confirmDelete === "boolean") state.confirmDelete = saved.confirmDelete;
    if (typeof saved.confirmBatch === "boolean") state.confirmBatch = saved.confirmBatch;
    if (typeof saved.defaultConflictPolicy === "string") {
      state.defaultConflictPolicy = saved.defaultConflictPolicy;
    }
    if (typeof saved.contentSearchExtensions === "string") {
      state.contentSearchExtensions = saved.contentSearchExtensions;
    }
    if (Number(saved.thumbCacheLimitMb) > 0) state.thumbCacheLimitMb = Number(saved.thumbCacheLimitMb);
    if (Number(saved.previewHoldMs) > 0) state.previewHoldMs = Number(saved.previewHoldMs);
    if (typeof saved.previewAutoplay === "boolean") state.previewAutoplay = saved.previewAutoplay;
    if (saved.previewPlayMode === "once" || saved.previewPlayMode === "loop")
      state.previewPlayMode = saved.previewPlayMode;
    if (Number(saved.previewFirstSeconds) >= 0) state.previewFirstSeconds = Number(saved.previewFirstSeconds) || 0;
    if (typeof saved.previewKeepPlayingHidden === "boolean") state.previewKeepPlayingHidden = saved.previewKeepPlayingHidden;
    if (typeof saved.previewAudioWhenHidden === "boolean") state.previewAudioWhenHidden = saved.previewAudioWhenHidden;
    if (Number(saved.previewStaticSkipMs) >= 0) state.previewStaticSkipMs = Number(saved.previewStaticSkipMs) || 0;
    if (typeof saved.previewZoomFit === "boolean") state.previewZoomFit = saved.previewZoomFit;
    if (typeof saved.previewBorderStyle === "string") state.previewBorderStyle = saved.previewBorderStyle;
    if (typeof saved.previewHighQuality === "boolean") state.previewHighQuality = saved.previewHighQuality;
    if (typeof saved.previewAutoRotate === "boolean") state.previewAutoRotate = saved.previewAutoRotate;
    if (typeof saved.previewTransparency === "string") state.previewTransparency = saved.previewTransparency;
    if (typeof saved.previewTransparencyColor1 === "string") state.previewTransparencyColor1 = saved.previewTransparencyColor1;
    if (typeof saved.previewTransparencyColor2 === "string") state.previewTransparencyColor2 = saved.previewTransparencyColor2;
    if (typeof saved.previewOverlayZoomFit === "boolean") state.previewOverlayZoomFit = saved.previewOverlayZoomFit;
    if (typeof saved.previewOverlayTopAlign === "boolean") state.previewOverlayTopAlign = saved.previewOverlayTopAlign;
    if (typeof saved.previewOverlayBg === "string") state.previewOverlayBg = saved.previewOverlayBg;
    if (typeof saved.previewBlowUp === "boolean") state.previewBlowUp = saved.previewBlowUp;
    if (Number(saved.previewTabSpaces) >= 0) state.previewTabSpaces = clamp(Number(saved.previewTabSpaces) || 0, 0, 8);
    if (typeof saved.previewUtf8Detect === "boolean") state.previewUtf8Detect = saved.previewUtf8Detect;
    if (Number(saved.previewDelayMs) >= 0) state.previewDelayMs = Number(saved.previewDelayMs) || 0;
    if (typeof saved.foldersAlwaysAsc === "boolean") state.foldersAlwaysAsc = saved.foldersAlwaysAsc;
    if (typeof saved.mixedSortDate === "boolean") state.mixedSortDate = saved.mixedSortDate;
    if (typeof saved.sortByBaseName === "boolean") state.sortByBaseName = saved.sortByBaseName;
    if (typeof saved.sortSizeDescDefault === "boolean") state.sortSizeDescDefault = saved.sortSizeDescDefault;
    if (typeof saved.sortDateDescDefault === "boolean") state.sortDateDescDefault = saved.sortDateDescDefault;
    if (typeof saved.keepCurrentInView === "boolean") state.keepCurrentInView = saved.keepCurrentInView;
    if (typeof saved.scrollTopAfterSort === "boolean") state.scrollTopAfterSort = saved.scrollTopAfterSort;
    if (typeof saved.showSortHeaders === "boolean") state.showSortHeaders = saved.showSortHeaders;
    if (typeof saved.renameExcludeExt === "boolean") state.renameExcludeExt = saved.renameExcludeExt;
    if (typeof saved.renameHideExtension === "boolean") state.renameHideExtension = saved.renameHideExtension;
    if (typeof saved.renameSerialUpDown === "boolean") state.renameSerialUpDown = saved.renameSerialUpDown;
    if (typeof saved.renameShowLength === "boolean") state.renameShowLength = saved.renameShowLength;
    if (typeof saved.renameUseDialog === "boolean") state.renameUseDialog = saved.renameUseDialog;
    if (typeof saved.renameAutoReplaceInvalid === "boolean") state.renameAutoReplaceInvalid = saved.renameAutoReplaceInvalid;
    if (typeof saved.renameResortAfter === "boolean") state.renameResortAfter = saved.renameResortAfter;
    if (typeof saved.renameArchiveOnFolder === "boolean") state.renameArchiveOnFolder = saved.renameArchiveOnFolder;
    if (typeof saved.autoRefresh === "boolean") state.autoRefresh = saved.autoRefresh;
    if (typeof saved.refreshIncludeNetwork === "boolean") state.refreshIncludeNetwork = saved.refreshIncludeNetwork;
    if (typeof saved.refreshDuringOps === "boolean") state.refreshDuringOps = saved.refreshDuringOps;
    if (typeof saved.dimSelectedIcons === "boolean") state.dimSelectedIcons = saved.dimSelectedIcons;
    if (typeof saved.genericIconsFast === "boolean") state.genericIconsFast = saved.genericIconsFast;
    if (typeof saved.genericIconsOnlyNetwork === "boolean") state.genericIconsOnlyNetwork = saved.genericIconsOnlyNetwork;
    if (typeof saved.customIconsEnabled === "boolean") state.customIconsEnabled = saved.customIconsEnabled;
    if (typeof saved.historyNoDuplicates === "boolean") state.historyNoDuplicates = saved.historyNoDuplicates;
    if (typeof saved.historyRetainsSelections === "boolean") state.historyRetainsSelections = saved.historyRetainsSelections;
    if (typeof saved.singleClickOpen === "boolean") state.singleClickOpen = saved.singleClickOpen;
    if (typeof saved.singleClickIconOnly === "boolean") state.singleClickIconOnly = saved.singleClickIconOnly;
    if (typeof saved.pointToSelect === "boolean") state.pointToSelect = saved.pointToSelect;
    if (typeof saved.pointToSelectIconOnly === "boolean") state.pointToSelectIconOnly = saved.pointToSelectIconOnly;
    if (typeof saved.hoverHighlight === "boolean") state.hoverHighlight = saved.hoverHighlight;
    if (typeof saved.dragShowStatus === "boolean") state.dragShowStatus = saved.dragShowStatus;
    if (typeof saved.disallowDragFromList === "boolean") state.disallowDragFromList = saved.disallowDragFromList;
    if (typeof saved.confirmDragDrop === "boolean") state.confirmDragDrop = saved.confirmDragDrop;
    if (typeof saved.confirmCopyMove === "boolean") state.confirmCopyMove = saved.confirmCopyMove;
    if (typeof saved.deleteOnKeyUp === "boolean") state.deleteOnKeyUp = saved.deleteOnKeyUp;
    if (typeof saved.copyTrailingSlash === "boolean") state.copyTrailingSlash = saved.copyTrailingSlash;
    if (typeof saved.pasteToSelectedFolder === "boolean") state.pasteToSelectedFolder = saved.pasteToSelectedFolder;
    if (typeof saved.showEmptyListMessage === "boolean") state.showEmptyListMessage = saved.showEmptyListMessage;
    if (typeof saved.showVersionInStatus === "boolean") state.showVersionInStatus = saved.showVersionInStatus;
    if (typeof saved.startupPath === "string") state.startupPath = saved.startupPath;
    if (typeof saved.startupExpandTree === "boolean") state.startupExpandTree = saved.startupExpandTree;
    if (typeof saved.startupPane === "string") state.startupPane = saved.startupPane;
    if (typeof saved.startupWindowState === "string") state.startupWindowState = saved.startupWindowState;
    if (typeof saved.cliPathNewTab === "boolean") state.cliPathNewTab = saved.cliPathNewTab;
    if (typeof saved.trayOnClose === "boolean") state.trayOnClose = saved.trayOnClose;
    if (typeof saved.minimizeToTrayStart === "boolean") state.minimizeToTrayStart = saved.minimizeToTrayStart;
    if (typeof saved.checkUpdatesOnStartup === "boolean") state.checkUpdatesOnStartup = saved.checkUpdatesOnStartup;
    if (typeof saved.backupSessionOnSave === "boolean") state.backupSessionOnSave = saved.backupSessionOnSave;
    if (typeof saved.keepPaneDataPrivate === "boolean") state.keepPaneDataPrivate = saved.keepPaneDataPrivate;
    if (typeof saved.accentColor === "string") state.accentColor = saved.accentColor;
    if (typeof saved.listStylesGlobal === "boolean") state.listStylesGlobal = saved.listStylesGlobal;
    if (typeof saved.semiGrid === "boolean") state.semiGrid = saved.semiGrid;
    if (typeof saved.underlineSelected === "boolean") state.underlineSelected = saved.underlineSelected;
    if (typeof saved.stickyCheckbox === "boolean") state.stickyCheckbox = saved.stickyCheckbox;
    if (Number(saved.lineSpacing) > 0) state.lineSpacing = Number(saved.lineSpacing);
    if (Number(saved.showAgeMaxHours) >= 0) state.showAgeMaxHours = Number(saved.showAgeMaxHours) || 0;
    if (typeof saved.clipDimmedIcons === "boolean") state.clipDimmedIcons = saved.clipDimmedIcons;
    if (typeof saved.clipColoredLines === "boolean") state.clipColoredLines = saved.clipColoredLines;
    if (typeof saved.verticalGridLines === "boolean") state.verticalGridLines = saved.verticalGridLines;
    if (Number(saved.nameColMinWidth) >= 0) state.nameColMinWidth = Number(saved.nameColMinWidth) || 0;
    if (Number(saved.autosizeMaxWidth) >= 0) state.autosizeMaxWidth = Number(saved.autosizeMaxWidth) || 0;
    if (typeof saved.fontMain === "string") state.fontMain = saved.fontMain;
    if (typeof saved.fontButtons === "string") state.fontButtons = saved.fontButtons;
    if (typeof saved.fontToolbar === "string") state.fontToolbar = saved.fontToolbar;
    if (typeof saved.fontCode === "string") state.fontCode = saved.fontCode;
    if (typeof saved.fontEdit === "string") state.fontEdit = saved.fontEdit;
    if (typeof saved.zoomByWheel === "boolean") state.zoomByWheel = saved.zoomByWheel;
    if (typeof saved.deleteToRecycleBin === "boolean") state.deleteToRecycleBin = saved.deleteToRecycleBin;
    if (Array.isArray(saved.textPreviewDisabled))
      state.textPreviewDisabled = saved.textPreviewDisabled.filter((x) => typeof x === "string");
    if (Array.isArray(saved.textPreviewCustom))
      state.textPreviewCustom = saved.textPreviewCustom.filter((x) => typeof x === "string");
    if (Array.isArray(saved.textPreviewRemoved))
      state.textPreviewRemoved = saved.textPreviewRemoved.filter((x) => typeof x === "string");
    if (Array.isArray(saved.clipHistory)) state.clipHistory = saved.clipHistory.slice(0, 20);
    if (typeof saved.foBackground === "boolean") state.foBackground = saved.foBackground;
    if (typeof saved.foQueue === "boolean") state.foQueue = saved.foQueue;
    if (typeof saved.foSuppressDeleteConfirm === "boolean") state.foSuppressDeleteConfirm = saved.foSuppressDeleteConfirm;
    if (typeof saved.foPreservePerms === "boolean") state.foPreservePerms = saved.foPreservePerms;
    if (typeof saved.foProgressModeless === "boolean") state.foProgressModeless = saved.foProgressModeless;
    if (typeof saved.undoLogEnabled === "boolean") state.undoLogEnabled = saved.undoLogEnabled;
    if (typeof saved.undoRemember === "boolean") state.undoRemember = saved.undoRemember;
    if (typeof saved.undoEvenWithoutSaving === "boolean") state.undoEvenWithoutSaving = saved.undoEvenWithoutSaving;
    if (Number(saved.undoMaxEntries) >= 0) state.undoMaxEntries = Number(saved.undoMaxEntries) || 0;
    if (typeof saved.undoLabelFormat === "string") state.undoLabelFormat = saved.undoLabelFormat;
    if (typeof saved.undoPromptMode === "string") state.undoPromptMode = saved.undoPromptMode;
    if (typeof saved.undoShowLastActions === "boolean") state.undoShowLastActions = saved.undoShowLastActions;
    if (typeof saved.undoSingleStepMode === "string") state.undoSingleStepMode = saved.undoSingleStepMode;
    if (typeof saved.undoShowOptions === "boolean") state.undoShowOptions = saved.undoShowOptions;
    if (typeof saved.clipLogEnabled === "boolean") state.clipLogEnabled = saved.clipLogEnabled;
    if (typeof saved.findShowRelativePath === "boolean") state.findShowRelativePath = saved.findShowRelativePath;
    if (typeof saved.findSyncTree === "boolean") state.findSyncTree = saved.findSyncTree;
    if (typeof saved.findCacheResults === "boolean") state.findCacheResults = saved.findCacheResults;
    if (Number(saved.findCacheMax) >= 0) state.findCacheMax = Number(saved.findCacheMax) || 0;
    if (typeof saved.findFollowJunctions === "boolean") state.findFollowJunctions = saved.findFollowJunctions;
    if (typeof saved.findShowResultsIn === "string") state.findShowResultsIn = saved.findShowResultsIn;
    if (typeof saved.findShowQuickInCurrent === "boolean") state.findShowQuickInCurrent = saved.findShowQuickInCurrent;
    if (typeof saved.findShowInfoInList === "boolean") state.findShowInfoInList = saved.findShowInfoInList;
    if (typeof saved.findInheritColumns === "boolean") state.findInheritColumns = saved.findInheritColumns;
    if (typeof saved.findExtendedPattern === "boolean") state.findExtendedPattern = saved.findExtendedPattern;
    if (typeof saved.findSmartBoolean === "boolean") state.findSmartBoolean = saved.findSmartBoolean;
    if (typeof saved.branchPersistAcross === "boolean") state.branchPersistAcross = saved.branchPersistAcross;
    if (typeof saved.branchToggleSameQuery === "boolean") state.branchToggleSameQuery = saved.branchToggleSameQuery;
    if (typeof saved.branchAutoRefresh === "boolean") state.branchAutoRefresh = saved.branchAutoRefresh;
    if (Number(saved.branchLevelIndentPx) >= 0) state.branchLevelIndentPx = Number(saved.branchLevelIndentPx) || 0;
    if (typeof saved.branchTreeSortDefault === "boolean") state.branchTreeSortDefault = saved.branchTreeSortDefault;
    if (typeof saved.branchFoldersPassFilters === "boolean") state.branchFoldersPassFilters = saved.branchFoldersPassFilters;
    if (typeof saved.branchMultiTop === "boolean") state.branchMultiTop = saved.branchMultiTop;
    if (typeof saved.branchDefaultType === "string") state.branchDefaultType = saved.branchDefaultType;
    if (typeof saved.vfFilesOnly === "boolean") state.vfFilesOnly = saved.vfFilesOnly;
    if (typeof saved.vfPersistAcross === "boolean") state.vfPersistAcross = saved.vfPersistAcross;
    if (typeof saved.vfToggleSameFilter === "boolean") state.vfToggleSameFilter = saved.vfToggleSameFilter;
    if (typeof saved.vfIgnoreDiacritics === "boolean") state.vfIgnoreDiacritics = saved.vfIgnoreDiacritics;
    if (typeof saved.vfExtendedPattern === "boolean") state.vfExtendedPattern = saved.vfExtendedPattern;
    if (typeof saved.vfShowInfoInList === "boolean") state.vfShowInfoInList = saved.vfShowInfoInList;
    if (typeof saved.vfShowInfoInTab === "boolean") state.vfShowInfoInTab = saved.vfShowInfoInTab;
    if (typeof saved.lfHighlight === "boolean") state.lfHighlight = saved.lfHighlight;
    if (typeof saved.lfAutoSelectFirst === "boolean") state.lfAutoSelectFirst = saved.lfAutoSelectFirst;
    if (typeof saved.lfPersistent === "boolean") state.lfPersistent = saved.lfPersistent;
    if (typeof saved.lfNavKeys === "boolean") state.lfNavKeys = saved.lfNavKeys;
    if (Number(saved.lfDelayMs) >= 0) state.lfDelayMs = Number(saved.lfDelayMs) || 0;
    if (typeof saved.taEnabled === "boolean") state.taEnabled = saved.taEnabled;
    if (typeof saved.taMatchMode === "string") state.taMatchMode = saved.taMatchMode;
    if (typeof saved.taHighlight === "boolean") state.taHighlight = saved.taHighlight;
    if (typeof saved.taIgnoreDiacritics === "boolean") state.taIgnoreDiacritics = saved.taIgnoreDiacritics;
    if (typeof saved.taPasteAndFind === "boolean") state.taPasteAndFind = saved.taPasteAndFind;
    if (typeof saved.taRedirectToFilter === "boolean") state.taRedirectToFilter = saved.taRedirectToFilter;
    if (Number(saved.thSize1W) >= 0) state.thSize1W = Number(saved.thSize1W) || 0;
    if (Number(saved.thSize1H) >= 0) state.thSize1H = Number(saved.thSize1H) || 0;
    if (Number(saved.thSize2W) >= 0) state.thSize2W = Number(saved.thSize2W) || 0;
    if (Number(saved.thSize2H) >= 0) state.thSize2H = Number(saved.thSize2H) || 0;
    if (Number(saved.thSize3W) >= 0) state.thSize3W = Number(saved.thSize3W) || 0;
    if (Number(saved.thSize3H) >= 0) state.thSize3H = Number(saved.thSize3H) || 0;
    if (typeof saved.thCacheOnDisk === "boolean") state.thCacheOnDisk = saved.thCacheOnDisk;
    if (typeof saved.thIncludeLocal === "boolean") state.thIncludeLocal = saved.thIncludeLocal;
    if (typeof saved.thIncludeRemovable === "boolean") state.thIncludeRemovable = saved.thIncludeRemovable;
    if (typeof saved.thIncludeSearchResults === "boolean") state.thIncludeSearchResults = saved.thIncludeSearchResults;
    if (typeof saved.thCachedOnly === "boolean") state.thCachedOnly = saved.thCachedOnly;
    if (typeof saved.thCreateAll === "boolean") state.thCreateAll = saved.thCreateAll;
    if (typeof saved.thShowRaw === "boolean") state.thShowRaw = saved.thShowRaw;
    if (typeof saved.thShowNonImages === "boolean") state.thShowNonImages = saved.thShowNonImages;
    if (typeof saved.thShowFolder === "boolean") state.thShowFolder = saved.thShowFolder;
    if (typeof saved.thShowInTiles === "boolean") state.thShowInTiles = saved.thShowInTiles;
    if (Number(saved.thSmallSize) >= 0) state.thSmallSize = Number(saved.thSmallSize) || 0;
    if (Number(saved.thLargeSize) >= 0) state.thLargeSize = Number(saved.thLargeSize) || 0;
    if (typeof saved.thShowFileIcon === "boolean") state.thShowFileIcon = saved.thShowFileIcon;
    if (typeof saved.thShowCaption === "boolean") state.thShowCaption = saved.thShowCaption;
    if (typeof saved.thFilmStrip === "boolean") state.thFilmStrip = saved.thFilmStrip;
    if (typeof saved.thShowDimensions === "boolean") state.thShowDimensions = saved.thShowDimensions;
    if (typeof saved.thAlignBottom === "boolean") state.thAlignBottom = saved.thAlignBottom;
    if (typeof saved.thZoomFill === "boolean") state.thZoomFill = saved.thZoomFill;
    if (typeof saved.thQuality === "string") state.thQuality = saved.thQuality;
    if (typeof saved.thTransparency === "string") state.thTransparency = saved.thTransparency;
    if (typeof saved.thStyle === "string") state.thStyle = saved.thStyle;
    if (Number(saved.thPadding) >= 0) state.thPadding = Number(saved.thPadding) || 0;
    if (Number(saved.thCaptionLines) >= 0) state.thCaptionLines = Number(saved.thCaptionLines) || 0;
    if (typeof saved.thUseBg === "boolean") state.thUseBg = saved.thUseBg;
    if (typeof saved.thBgColor === "string") state.thBgColor = saved.thBgColor;
    if (typeof saved.buWholeScreen === "boolean") state.buWholeScreen = saved.buWholeScreen;
    if (typeof saved.buCentered === "boolean") state.buCentered = saved.buCentered;
    if (typeof saved.buBorder === "boolean") state.buBorder = saved.buBorder;
    if (typeof saved.buShrinkToFit === "boolean") state.buShrinkToFit = saved.buShrinkToFit;
    if (typeof saved.buFitWidthOnly === "boolean") state.buFitWidthOnly = saved.buFitWidthOnly;
    if (typeof saved.buAllowPanning === "boolean") state.buAllowPanning = saved.buAllowPanning;
    if (typeof saved.buMovement === "string") state.buMovement = saved.buMovement;
    if (typeof saved.buOnLeft === "boolean") state.buOnLeft = saved.buOnLeft;
    if (typeof saved.buOnMiddle === "boolean") state.buOnMiddle = saved.buOnMiddle;
    if (typeof saved.buOnRight === "boolean") state.buOnRight = saved.buOnRight;
    if (typeof saved.buStayUp === "boolean") state.buStayUp = saved.buStayUp;
    if (typeof saved.buFitToScreen === "boolean") state.buFitToScreen = saved.buFitToScreen;
    if (typeof saved.buFitWidthPopup === "boolean") state.buFitWidthPopup = saved.buFitWidthPopup;
    if (typeof saved.buByThumb === "boolean") state.buByThumb = saved.buByThumb;
    if (typeof saved.buIconsToo === "boolean") state.buIconsToo = saved.buIconsToo;
    if (typeof saved.buAudioPreview === "boolean") state.buAudioPreview = saved.buAudioPreview;
    if (typeof saved.buAudioLoop === "boolean") state.buAudioLoop = saved.buAudioLoop;
    if (typeof saved.buFolderPreview === "boolean") state.buFolderPreview = saved.buFolderPreview;
    if (typeof saved.buFolderInTree === "boolean") state.buFolderInTree = saved.buFolderInTree;
    if (typeof saved.buFolderInList === "boolean") state.buFolderInList = saved.buFolderInList;
    if (typeof saved.buFolderLeftUp === "boolean") state.buFolderLeftUp = saved.buFolderLeftUp;
    if (typeof saved.buFolderRightUp === "boolean") state.buFolderRightUp = saved.buFolderRightUp;
    if (typeof saved.buFolderSort === "string") state.buFolderSort = saved.buFolderSort;
    if (typeof saved.previewOverlayStatusBar === "boolean") state.previewOverlayStatusBar = saved.previewOverlayStatusBar;
    if (typeof saved.tabNewPath === "string") state.tabNewPath = saved.tabNewPath;
    if (typeof saved.tabOpenNext === "string") state.tabOpenNext = saved.tabOpenNext;
    if (typeof saved.tabCloseActivate === "string") state.tabCloseActivate = saved.tabCloseActivate;
    if (typeof saved.tabCycleMRU === "boolean") state.tabCycleMRU = saved.tabCycleMRU;
    if (typeof saved.tabReuseExisting === "boolean") state.tabReuseExisting = saved.tabReuseExisting;
    if (Number(saved.tabMaxCount) >= 0) state.tabMaxCount = Number(saved.tabMaxCount) || 0;
    if (Number(saved.tabMaxWidth) >= 0) state.tabMaxWidth = Number(saved.tabMaxWidth) || 0;
    if (typeof saved.tabShowIcons === "boolean") state.tabShowIcons = saved.tabShowIcons;
    if (typeof saved.tabSelectedBold === "boolean") state.tabSelectedBold = saved.tabSelectedBold;
    if (typeof saved.tabFlexibleWidth === "boolean") state.tabFlexibleWidth = saved.tabFlexibleWidth;
    if (typeof saved.tabShowNewBtn === "boolean") state.tabShowNewBtn = saved.tabShowNewBtn;
    if (typeof saved.tabShowListBtn === "boolean") state.tabShowListBtn = saved.tabShowListBtn;
    if (typeof saved.tabPromptLocked === "boolean") state.tabPromptLocked = saved.tabPromptLocked;
    if (typeof saved.tabDragAutoSelect === "boolean") state.tabDragAutoSelect = saved.tabDragAutoSelect;
    if (Number(saved.tabDragDelayMs) >= 0) state.tabDragDelayMs = Number(saved.tabDragDelayMs) || 0;
    if (typeof saved.tabDragInactivePane === "boolean") state.tabDragInactivePane = saved.tabDragInactivePane;
    if (typeof saved.tabCaptions === "string") state.tabCaptions = saved.tabCaptions;
    if (typeof saved.tabCloseMode === "string") state.tabCloseMode = saved.tabCloseMode;
    if (typeof saved.tabVisualStyle === "string") state.tabVisualStyle = saved.tabVisualStyle;
    if (typeof saved.tabYellowHighlight === "boolean") state.tabYellowHighlight = saved.tabYellowHighlight;
    if (typeof saved.tabAutosaveTabsets === "boolean") state.tabAutosaveTabsets = saved.tabAutosaveTabsets;
    if (typeof saved.tabHomeRestoresLayout === "boolean") state.tabHomeRestoresLayout = saved.tabHomeRestoresLayout;
    if (typeof saved.dpTabKey === "string") state.dpTabKey = saved.dpTabKey;
    if (typeof saved.dpResizeMode === "string") state.dpResizeMode = saved.dpResizeMode;
    if (typeof saved.dpKeepFirst === "boolean") state.dpKeepFirst = saved.dpKeepFirst;
    if (typeof saved.dpSyncRelative === "boolean") state.dpSyncRelative = saved.dpSyncRelative;
    if (typeof saved.shellScope === "string") state.shellScope = saved.shellScope;
    if (typeof saved.shellAsDefault === "boolean") state.shellAsDefault = saved.shellAsDefault;
    if (typeof saved.dndUseStandard === "boolean") state.dndUseStandard = saved.dndUseStandard;
    if (typeof saved.dndSameDrive === "string") state.dndSameDrive = saved.dndSameDrive;
    if (typeof saved.dndDiffDrive === "string") state.dndDiffDrive = saved.dndDiffDrive;
    if (typeof saved.featTagging === "boolean") state.featTagging = saved.featTagging;
    if (typeof saved.featUserCommands === "boolean") state.featUserCommands = saved.featUserCommands;
    if (typeof saved.featScripting === "boolean") state.featScripting = saved.featScripting;
    if (typeof saved.featDualPane === "boolean") state.featDualPane = saved.featDualPane;
    if (typeof saved.featTabsets === "boolean") state.featTabsets = saved.featTabsets;
    if (typeof saved.featCatalog === "boolean") state.featCatalog = saved.featCatalog;
    if (typeof saved.featShortcuts === "boolean") state.featShortcuts = saved.featShortcuts;
    if (typeof saved.foBackgroundScope === "string") state.foBackgroundScope = saved.foBackgroundScope;
    if (typeof saved.foCustomCopyUse === "boolean") state.foCustomCopyUse = saved.foCustomCopyUse;
    if (typeof saved.foCustomCopyAllCopy === "boolean") state.foCustomCopyAllCopy = saved.foCustomCopyAllCopy;
    if (typeof saved.foCustomCopyNoProgressDup === "boolean") state.foCustomCopyNoProgressDup = saved.foCustomCopyNoProgressDup;
    if (typeof saved.foCustomCopyAllMove === "boolean") state.foCustomCopyAllMove = saved.foCustomCopyAllMove;
    if (typeof saved.foCustomCopyCrossOnly === "boolean") state.foCustomCopyCrossOnly = saved.foCustomCopyCrossOnly;
    if (typeof saved.foCustomCopyNoProgressIntra === "boolean") state.foCustomCopyNoProgressIntra = saved.foCustomCopyNoProgressIntra;
    if (typeof saved.foDefaultRepeat === "boolean") state.foDefaultRepeat = saved.foDefaultRepeat;
    if (typeof saved.foExternalHandler === "string") state.foExternalHandler = saved.foExternalHandler;
    if (typeof saved.foBackupReplace === "boolean") state.foBackupReplace = saved.foBackupReplace;
    if (typeof saved.foBackupReplacePath === "string") state.foBackupReplacePath = saved.foBackupReplacePath;
    if (typeof saved.checkboxSelection === "boolean") state.checkboxSelection = saved.checkboxSelection;
    if (typeof saved.treePathTracing === "boolean") state.treePathTracing = saved.treePathTracing;
    if (typeof saved.showFolderSizes === "boolean") state.showFolderSizes = saved.showFolderSizes;
    if (typeof saved.findPanelOpen === "boolean") state.findPanelOpen = saved.findPanelOpen;
    if (typeof saved.findAutoSync === "boolean") state.findAutoSync = saved.findAutoSync;
    if (saved.theme === "light" || saved.theme === "dark") state.theme = saved.theme;
    if (typeof saved.uiLanguage === "string") state.uiLanguage = saved.uiLanguage;
    if (typeof saved.syncPanes === "boolean") state.syncPanes = saved.syncPanes;
    if (typeof saved.miniTree === "boolean") state.miniTree = saved.miniTree;
    if (typeof saved.branchView === "boolean") state.branchView = saved.branchView;
    if (typeof saved.aiProvider === "string") {
      state.aiProvider = saved.aiProvider;
      $("ai-provider").value = saved.aiProvider;
    }
    if (typeof saved.aiModel === "string" && saved.aiModel) {
      state.aiModel = saved.aiModel;
      $("ai-model").value = saved.aiModel;
    }
    if (typeof saved.aiEndpoint === "string") state.aiEndpoint = saved.aiEndpoint;
    if (saved.wineHotkey === true) state.wineHotkey = true;
    if (Array.isArray(saved.smartRules)) {
      state.smartRules = saved.smartRules.filter(
        (r) => r && typeof r.target === "string" && Array.isArray(r.extensions)
      );
    }
    if (saved.treeSections && typeof saved.treeSections === "object") {
      state.treeSections = { ...state.treeSections, ...saved.treeSections };
    }
    if (saved.treeCollapsed && typeof saved.treeCollapsed === "object") {
      state.treeCollapsed = { ...state.treeCollapsed, ...saved.treeCollapsed };
    }
    if (Array.isArray(saved.treeOrder)) {
      const known = ["catalog", "paper", "favorites", "quick", "recent", "drives"];
      const order = saved.treeOrder.filter((key) => known.includes(key));
      for (const key of known) {
        if (!order.includes(key)) order.push(key);
      }
      state.treeOrder = order;
    }
  }

  async function hydrateSavedTree(saved) {
    if (!saved || !Array.isArray(saved.treeExpanded)) return;
    for (const p of saved.treeExpanded) {
      try {
        const res = await invoke("list_dir", {
          path: p,
          showHidden: state.showHidden,
          sortField: "name",
          sortOrder: "asc",
        });
        state.treeChildren.set(p, res.entries.filter((x) => x.isDir));
      } catch (_) {
        // leave uncached: a later expand retries the load
      }
    }
    renderTree();
  }

  function applyAccentColor() {
    const val = (state.accentColor || "").trim();
    const style = document.documentElement.style;
    if (!val) {
      style.removeProperty("--accent");
      style.removeProperty("--accent-sel");
    } else {
      style.setProperty("--accent", val);
      style.setProperty("--accent-sel", `color-mix(in srgb, ${val} 65%, black)`);
    }
    applyStyles();
    applyFonts();
  }

  const DEFAULT_TEXT_EXTS = [
    "asc", "asm", "bat", "c", "h", "cpp", "hpp", "cs", "css", "csv", "glsl", "go", "htm", "html",
    "ini", "java", "js", "json", "jsx", "log", "lua", "md", "pas", "pl", "properties", "ps1", "py",
    "rb", "rs", "sh", "sql", "swift", "tex", "toml", "ts", "tsx", "txt", "vb", "vbp", "vbs", "vbw",
    "vcf", "website", "wer", "wpl", "ws", "xml", "xsd", "xsl", "xslt", "xxe", "xyi", "xys", "yaml",
    "yml",
  ];

  function knownTextFormats() {
    const removed = new Set(state.textPreviewRemoved || []);
    const list = DEFAULT_TEXT_EXTS.filter((e) => !removed.has(e));
    for (const e of state.textPreviewCustom || []) {
      if (!list.includes(e)) list.push(e);
    }
    return list.sort();
  }

  function renderTextFormatsList() {
    const host = $("set-text-formats-list");
    if (!host) return;
    host.innerHTML = "";
    const disabled = new Set(state.textPreviewDisabled || []);
    for (const ext of knownTextFormats()) {
      const row = document.createElement("label");
      row.className = "settings-row text-format-row";
      row.dataset.ext = ext;
      row.addEventListener("click", () => {
        selectedTextFormat = ext;
        document
          .querySelectorAll(".text-format-row.selected-row")
          .forEach((r) => r.classList.toggle("selected-row", r === row));
      });
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = !disabled.has(ext);
      cb.addEventListener("change", () => {
        const set = new Set(state.textPreviewDisabled || []);
        if (cb.checked) set.delete(ext);
        else set.add(ext);
        state.textPreviewDisabled = [...set];
      });
      const name = document.createElement("span");
      name.textContent = `*.${ext}`;
      row.append(cb, name);
      host.appendChild(row);
    }
  }

  let selectedTextFormat = null;

  function applyFeatures() {
    const body = document.body;
    body.classList.toggle("feat-no-tagging", state.featTagging === false);
    $("btn-split")?.classList.toggle("hidden", state.featDualPane === false);
    $("custom-toolbar")?.style.setProperty(
      "display",
      state.featUserCommands === false ? "none" : ""
    );
    if (state.featDualPane === false && state.splitView) setSplitView(false);
  }

  function refreshAllViewsFromSettings() {
    renderTabs("left");
    if (state.splitView) renderTabs("right");
    renderPane("left");
    if (state.splitView) renderPane("right");
    applyPaneSplit(state.paneSplit);
  }

  async function refreshCopyHandlersList() {
    const sel = $("set-fo-external-handler");
    if (!sel) return;
    const token = (state._copyHandlersToken =
      (state._copyHandlersToken || 0) + 1);
    let handlers = [];
    try {
      handlers = (await invoke("copy_handlers_list")).handlers || [];
    } catch (_) {}
    if (token !== state._copyHandlersToken) return;
    const wanted = state.foExternalHandler || "none";
    sel.innerHTML = "";
    const add = (v, label) => {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = label;
      sel.appendChild(o);
    };
    add("none", "Не использовать (встроенный движок)");
    for (const h of handlers) add(h.id, h.label);
    state._copyHandlersLoaded = true;
    sel.value = [...sel.options].some((o) => o.value === wanted) ? wanted : "none";
  }

  function applyXy4Settings(fromOk) {
    if (!fromOk)
      state._shellSig = `${state.shellAsDefault === true}|${state.shellScope || "user"}`;
    applyStyles();
    applyFeatures();
    invoke("set_undo_options", {
      enabled: state.undoLogEnabled !== false,
      limit: Math.max(1, Math.min(256, Number(state.undoMaxEntries) || 100)),
      remember: state.undoRemember !== false,
      evenWithoutSaving: state.undoEvenWithoutSaving !== false,
    }).catch(() => {});
    if (
      fromOk &&
      state.undoRemember !== false &&
      state.undoEvenWithoutSaving === false
    )
      invoke("undo_persist_now").catch(() => {});
    invoke("set_copy_options", {
      preservePerms: state.foPreservePerms !== false,
      backupReplaceDir:
        state.foBackupReplace && (state.foBackupReplacePath || "").trim()
          ? state.foBackupReplacePath.trim()
          : null,
    }).catch(() => {});
    if (fromOk) {
      const shellSig = `${state.shellAsDefault === true}|${state.shellScope || "user"}`;
      const shellChanged = state._shellSig !== shellSig;
      state._shellSig = shellSig;
      if (shellChanged)
      invoke("set_default_file_manager", {
        enabled: state.shellAsDefault === true,
        scope: state.shellScope || "user",
      }).catch(
        (e) => toast("Файловый менеджер по умолчанию: " + e.message, "error", 2600)
      );
      refreshAllViewsFromSettings();
    }
  }

  function applyStyles() {
    const root = document.documentElement.style;
    if (state.semiGrid)
      root.setProperty("--grid-line", "color-mix(in srgb, var(--text) 22%, transparent)");
    else root.removeProperty("--grid-line");
    document.body.classList.toggle("underline-selected", !!state.underlineSelected);
    document.body.classList.toggle("vertical-grid", state.verticalGridLines !== false);
    if (state.nameColMinWidth > 0)
      root.setProperty("--name-col-min", state.nameColMinWidth + "px");
    else root.removeProperty("--name-col-min");
    document.body.classList.toggle("tab-selected-bold", state.tabSelectedBold === true);
    document.body.classList.toggle("tab-yellow", !!state.tabYellowHighlight);
    document.body.classList.toggle("tab-classic", state.tabVisualStyle === "classic");
    document.body.classList.toggle("tab-no-flex", state.tabFlexibleWidth === false);
    if (state.tabMaxWidth > 0) root.setProperty("--tab-max-w", state.tabMaxWidth + "px");
    else root.removeProperty("--tab-max-w");
    root.setProperty("--branch-indent", `${Math.max(1, Math.min(64, Number(state.branchLevelIndentPx) || 12))}px`);
    root.setProperty("--thumb-pad", `${Math.max(0, Number(state.thPadding) || 0)}px`);
    root.setProperty("--thumb-caption-lines", `${Math.max(1, Number(state.thCaptionLines) || 4)}`);
    if (state.thUseBg) root.setProperty("--thumb-view-bg", state.thBgColor || "#f9f9f9");
    else root.removeProperty("--thumb-view-bg");
    document.body.classList.toggle("th-hide-caption", state.thShowCaption === false);
    document.body.classList.toggle("th-align-bottom", !!state.thAlignBottom);
    document.body.classList.toggle("th-zoom-fill", !!state.thZoomFill);
    document.body.classList.toggle("th-filmstrip", state.thFilmStrip === false ? false : true);
    document.body.classList.toggle("th-transp-transparent", state.thTransparency === "transparent");
    document.body.classList.toggle("th-transp-black", state.thTransparency === "black");
    document.body.classList.toggle("th-style-simple", state.thStyle === "simple");
    document.body.classList.toggle("th-style-none", state.thStyle === "none");
  }

  function applyFonts() {
    const parse = (v) => {
      const parts = String(v || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (!parts.length) return null;
      const last = parts[parts.length - 1];
      const size = parseFloat(last);
      const hasSize = parts.length > 1 && Number.isFinite(size) && /^[0-9.]+$/.test(last);
      return {
        family: hasSize ? parts.slice(0, -1).join(", ") : parts.join(", "),
        size: hasSize ? size : null,
      };
    };
    const applyTo = (els, spec) => {
      for (const el of els) {
        if (spec) {
          el.style.fontFamily = spec.family;
          if (spec.size) el.style.fontSize = spec.size + "pt";
        } else {
          el.style.fontFamily = "";
          el.style.fontSize = "";
        }
      }
    };
    applyTo([$("app")], parse(state.fontMain));
    applyTo(
      document.querySelectorAll("button, select, .pane-caption, .tab-bar, #menubar"),
      parse(state.fontButtons)
    );
    applyTo([$("toolbar")], parse(state.fontToolbar));
    const mono = parse(state.fontCode);
    const rootStyle = document.documentElement.style;
    if (mono) {
      rootStyle.setProperty("--font-mono", mono.family);
      if (mono.size) rootStyle.setProperty("--font-mono-size", mono.size + "pt");
    } else {
      rootStyle.removeProperty("--font-mono");
      rootStyle.removeProperty("--font-mono-size");
    }
    applyTo(document.querySelectorAll("input, textarea"), parse(state.fontEdit));
  }

  function applyTogglesToDom() {
    $("btn-split").classList.toggle("active", state.splitView);
    $("pane-right").classList.toggle("hidden", !state.splitView);
    $("splitter-panes").classList.toggle("hidden", !state.splitView);
    $("btn-preview-toggle").classList.toggle("active", state.showPreview);
    $("preview-pane").classList.toggle("hidden", !state.showPreview);
    $("splitter-preview").classList.toggle("hidden", !state.showPreview);
    $("btn-hidden").classList.toggle("active", state.showHidden);
    $("btn-search-case").classList.toggle("active", !!state.searchMatchCase);
    document.body.classList.toggle("dim-selected-icons", state.dimSelectedIcons === true);
    document.body.classList.toggle("no-hover-highlight", state.hoverHighlight === false);
    const versionEl = $("status-version");
    if (versionEl) versionEl.classList.toggle("hidden", state.showVersionInStatus !== true);
    $("btn-tree-tracing")?.classList.toggle("active", state.treePathTracing !== false);
    $("btn-checkbox-selection")?.classList.toggle("active", !!state.checkboxSelection);
    $("btn-folder-sizes")?.classList.toggle("active", state.showFolderSizes !== false);
    $("btn-find-panel")?.classList.toggle("active", !!state.findPanelOpen);
    $("btn-view-thumbs").classList.toggle("active", state.viewMode === "thumbs");
    $("btn-view-details").classList.toggle("active", state.viewMode === "details");
  }

  async function boot() {
    setupControls();
    const init = await invoke("init", {}, 20000);
    state.drives = init.drives || [];
    state.homeDir = init.homeDir || "";
    state.quickAccess = init.quickAccess || [];
    state.backupPath = init.backupPath || "";
    state.sevenZip = !!init.sevenZip;
    state.agentPort = init.agentPort || null;
    elStatusAgent.textContent = state.agentPort ? `Agent: ${state.agentPort}` : "Agent: off";
    const statusVersionEl = $("status-version");
    if (statusVersionEl && init.version) statusVersionEl.textContent = "v" + init.version;

    const saved = await invoke("load_session").catch(() => null);
    if (saved) restoreSession(saved);
    if (state.wineHotkey) invoke("set_wine_hotkey", { enabled: true }).catch(() => {});
    applyTogglesToDom();
    renderDropStack();
    applyColumnWidths();
    applyTheme();
    if (!saved || !Array.isArray(saved.leftTabs) || saved.leftTabs.length === 0) {
      applyViewConfigState(state.viewDefaults);
    }
    // Fields added in later versions must exist even after a view config was
    // applied (the saved/default config may predate them).
    for (const field of Object.keys(COLUMN_DEFS)) {
      if (!state.columns.order.includes(field)) state.columns.order.push(field);
      if (!(field in state.columns.visible)) state.columns.visible[field] = false;
    }
    applyColumnWidths();
    if (saved?.thumbCacheLimitMb) {
      invoke("thumbs_cache_set_limit", {
        limitBytes: saved.thumbCacheLimitMb * 1024 * 1024,
      }).catch(() => {});
    }
    renderTree();
    if (saved) hydrateSavedTree(saved);

    const startPath = state.homeDir || state.drives[0]?.path || "C:\\";
    if (saved?.leftTabs?.length) {
      state.panes.left.tabs = tabsFromSession(saved.leftTabs);
      if (!state.panes.left.tabs.length) state.panes.left.tabs = [makeTab(startPath)];
      const idx = clamp(saved.leftActiveIdx || 0, 0, state.panes.left.tabs.length - 1);
      state.panes.left.activeTabId = state.panes.left.tabs[idx].id;
      applyFolderView(state.panes.left.tabs[idx].path);
      const ok = await navigatePane("left", state.panes.left.tabs[idx].path, false, { silent: true });
      if (ok) applyTabViewState("left");
      if (!ok) await navigatePane("left", startPath, true);
    } else {
      await navigatePane("left", startPath, true);
    }

    if (saved?.rightTabs?.length) {
      state.panes.right.tabs = tabsFromSession(saved.rightTabs);
      if (!state.panes.right.tabs.length)
        state.panes.right.tabs = [makeTab(state.drives[0]?.path || startPath)];
      const idx = clamp(saved.rightActiveIdx || 0, 0, state.panes.right.tabs.length - 1);
      state.panes.right.activeTabId = state.panes.right.tabs[idx].id;
      applyFolderView(state.panes.right.tabs[idx].path);
      const ok = await navigatePane("right", state.panes.right.tabs[idx].path, false, { silent: true });
      if (ok) applyTabViewState("right");
      if (!ok) await navigatePane("right", state.drives[0]?.path || startPath, true);
    } else {
      await navigatePane("right", state.drives[0]?.path || startPath, true);
    }

    setActivePane(
      state.startupPane === "right" && state.splitView
        ? "right"
        : state.startupPane === "left"
          ? "left"
          : saved?.activePane === "right" && state.splitView
            ? "right"
            : "left"
    );
    if (state.findPanelOpen) toggleFindPanel(true);
    if (state.startupPath) await navigatePane("left", state.startupPath, true);
    if (init.cliPath) {
      // A path passed on the command line wins over the restored session.
      if (state.cliPathNewTab) openInNewTab("left", init.cliPath);
      else await navigatePane("left", init.cliPath, true);
      setActivePane("left");
    }
    if (state.startupWindowState === "maximized")
      invoke("window_state", { mode: "maximized" }).catch(() => {});
    else if (state.startupWindowState === "normal")
      invoke("window_state", { mode: "normal" }).catch(() => {});
    if (state.minimizeToTrayStart)
      invoke("window_state", { mode: "minimized" }).catch(() => {});
    invoke("set_tray_on_close", { on: state.trayOnClose !== false }).catch(() => {});
    applyAccentColor();
    applyLanguage();
    applyXy4Settings(false);
    if (state.checkUpdatesOnStartup && state.updateUrl) {
      invoke("check_update", { source: state.updateUrl })
        .then((info) => {
          if (info?.updateAvailable)
            toast(`Доступно обновление ${info.latest} (текущая ${info.current})`, "ok", 4000);
        })
        .catch(() => {});
    }
    watchDirs();
    if (state.syncPanes) setSyncPanes(true);
    else updateSyncStatus();
    if (state.miniTree) setMiniTree(true);
    if (state.branchView) setBranchView(true);
    renderCustomToolbar();
    requestAnimationFrame(() => applyPaneSplit(state.paneSplit));
  }

  boot().catch((err) => {
    console.error("boot failed", err);
    toast(
      `Не удалось восстановить сессию: ${err.message}. Открываю домашний каталог.`,
      "error"
    );
    navigatePane("left", state.homeDir || "C:\\", true).catch(() => {});
  });
})();
