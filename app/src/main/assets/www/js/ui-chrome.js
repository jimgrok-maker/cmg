(function () {
  document.addEventListener("DOMContentLoaded", function () {
    const sheet = document.getElementById("plannerSheet");
    const btn = document.getElementById("sheetToggle");
    const handle = sheet ? sheet.querySelector(".sheet-handle-row") : null;
    if (!sheet || !btn) return;
    let mode = "normal"; // "normal" | "expanded" | "collapsed"
    function sync() {
      sheet.classList.toggle("sheet-collapsed", mode === "collapsed");
      sheet.classList.toggle("sheet-expanded", mode === "expanded");
      if (mode === "collapsed") sheet.scrollTop = 0;
      btn.textContent = mode === "collapsed" ? "Show panel" : (mode === "expanded" ? "Hide panel" : "Expand");
      btn.setAttribute("aria-expanded", mode === "collapsed" ? "false" : "true");
      if (window.CMGMap && typeof window.CMGMap.invalidateSize === "function") {
        setTimeout(function () {
          try { window.CMGMap.invalidateSize({ animate: false }); } catch (e) {}
        }, 220);
      }
    }
    function cycle() {
      mode = mode === "normal" ? "expanded" : (mode === "expanded" ? "collapsed" : "normal");
      sync();
    }
    btn.onclick = function (e) {
      e.stopPropagation();
      cycle();
    };
    if (handle) handle.onclick = cycle;
    sync();
  });
})();
