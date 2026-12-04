// Le site se lit sans JavaScript. Ce script ajoute quatre conforts : le bouton de thème, l'en-tête
// dont la présentation s'efface devant la carte, le dépliage des résumés et des entrées BibTeX,
// et la copie du BibTeX.
(() => {
  const root = document.documentElement;

  document.querySelector(".theme-toggle")?.addEventListener("click", () => {
    const dark = root.dataset.theme
      ? root.dataset.theme === "dark"
      : matchMedia("(prefers-color-scheme: dark)").matches;
    root.dataset.theme = dark ? "light" : "dark";
    try { localStorage.setItem("theme", root.dataset.theme); } catch {}
  });

  /* En-tête : la carte reste en place pendant que la page défile (voir .hero-stage dans style.css).
     La présentation monte avec la page et s'efface ; quand elle a presque disparu, la classe
     .is-focus rend la carte manipulable et affiche ses commandes. static/map.js lit --fade et
     cette classe pour régler sa caméra. */
  const hero = document.querySelector(".hero.has-scene");
  if (hero) {
    const stage = hero.querySelector(".hero-stage");
    const text = hero.querySelector(".hero-text");
    const cue = hero.querySelector(".scroll-cue");
    const FOCUS = 0.8; // part du fondu à partir de laquelle la carte prend la main
    let range = { start: 0, end: 1 }; // défilement, en pixels, entre lequel le texte s'efface
    let fade = 0;
    let pending = false;

    // Défilement dans la section : nul en haut de page, il croît tant que la carte reste en place.
    const scrolled = () => stage.getBoundingClientRect().top - hero.getBoundingClientRect().top;

    const update = () => {
      pending = false;
      fade = Math.min(1, Math.max(0, (scrolled() - range.start) / (range.end - range.start)));
      hero.style.setProperty("--fade", fade.toFixed(3));
      hero.classList.toggle("is-focus", fade >= FOCUS);
    };
    const measure = () => {
      const height = stage.offsetHeight;
      // Le bas du texte, compté depuis le haut de la section : il ne dépend pas du défilement.
      const bottom = text.getBoundingClientRect().bottom - hero.getBoundingClientRect().top;
      // Le texte commence à s'effacer quand son bas entre à l'écran (tout de suite s'il y tient en
      // entier) et a disparu quand ce bas atteint le tiers supérieur de la carte.
      const start = Math.max(0, bottom - 0.95 * height);
      range = { start, end: Math.max(start + 0.25 * height, bottom - 0.3 * height) };
      // Présentation trop haute pour l'écran : elle recouvrirait l'invitation à faire défiler.
      hero.classList.toggle("is-tall", cue !== null && bottom > cue.offsetTop + cue.offsetParent.offsetTop);
      update();
    };
    const toFocus = () => window.scrollBy({ top: range.end - scrolled() + 1 });

    window.addEventListener("scroll", () => {
      if (!pending) {
        pending = true;
        requestAnimationFrame(update);
      }
    }, { passive: true });
    const sizes = new ResizeObserver(measure);
    sizes.observe(stage);
    sizes.observe(text);

    // L'invitation mène d'abord à la carte ; une fois celle-ci au premier plan, le lien reprend
    // son rôle et mène à la rubrique suivante.
    cue?.addEventListener("click", (event) => {
      if (hero.classList.contains("is-focus")) return;
      event.preventDefault();
      toFocus();
    });
    // Au clavier : atteindre la carte l'amène au premier plan, revenir dans le texte le ramène.
    stage.addEventListener("focusin", (event) => {
      const target = event.target;
      if (fade < FOCUS && !cue?.contains(target) && target.matches(":focus-visible")) toFocus();
    });
    text.addEventListener("focusin", (event) => {
      if (fade > 0 && event.target.matches(":focus-visible")) window.scrollBy({ top: -scrolled() });
    });
  }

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
