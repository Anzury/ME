// Le site se lit sans JavaScript. Ce script ajoute trois conforts : le bouton de thème,
// le dépliage des résumés et des entrées BibTeX, et la copie du BibTeX.
(() => {
  const root = document.documentElement;

  document.querySelector(".theme-toggle")?.addEventListener("click", () => {
    const dark = root.dataset.theme
      ? root.dataset.theme === "dark"
      : matchMedia("(prefers-color-scheme: dark)").matches;
    root.dataset.theme = dark ? "light" : "dark";
    try { localStorage.setItem("theme", root.dataset.theme); } catch {}
  });

  document.addEventListener("click", (event) => {
    const toggle = event.target.closest(".toggle");
    if (toggle) {
      const open = document.getElementById(toggle.getAttribute("aria-controls")).classList.toggle("open");
      toggle.setAttribute("aria-expanded", open);
      return;
    }

    const copy = event.target.closest(".copy");
    if (copy) {
      const label = copy.textContent;
      navigator.clipboard.writeText(copy.parentElement.querySelector("pre").textContent).then(() => {
        copy.textContent = copy.dataset.done;
        setTimeout(() => { copy.textContent = label; }, 1500);
      });
    }
  });
})();
