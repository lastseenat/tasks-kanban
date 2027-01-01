const {
  ItemView,
  Menu,
  Modal,
  Notice,
  Platform,
  Plugin,
  TFile,
  WorkspaceLeaf,
  normalizePath,
  setIcon,
} = require("obsidian");

const VIEW_TYPE = "tasks-kanban";
const BOARD_SELECTOR = ".tasks-kanban-board";
const LANE_SELECTOR = ".tasks-kanban-lane";
const CARD_SELECTOR = ".tasks-kanban-card";
const CARDS_SELECTOR = ".tasks-kanban-lane-cards";
const DEFAULT_LANE = "À faire";
const SUBLIST_FOLDER = "Sous-listes";
const BOARD_MARKER = /^kanban-plugin:\s*(?:board|basic)\s*$/im;
const STANDALONE_MARKER = /^tasks-kanban:\s*board\s*$/im;
const SETTINGS_MARKER = /^%%\s*kanban:settings\s*$/m;
const HEADING_PATTERN = /^##\s+(.+?)\s*$/;
const CARD_PATTERN = /^(\s*)-\s+\[([^\]])\]\s+(.*)$/;
const DURATION_PATTERN = /\s*(?:—|–|-)\s*(\d{1,3}):([0-5]\d)(?::([0-5]\d))?\s*$/;
const DUE_DATE_PATTERN = /\s*📅\s*(\d{2})-(\d{2})(?=\s|$)/;
const DUE_DELAY_PATTERN = /\s*⏳\s*\+(\d{1,3})(?=\s|$)/;
// Report : heure de retour dans « À faire », écrite dans la ligne pour suivre la synchro.
const SNOOZE_PATTERN = /\s*⏰\s*(\d{4})-(\d{2})-(\d{2})\s+([01]\d|2[0-3]):([0-5]\d)(?=\s|$)/;
const SNOOZE_LANE = "plus tard";
const SNOOZE_RETURN_LANE = "a faire";
const WIKI_LINK_PATTERN = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const BEDTIME_STEP_MINUTES = 15;
const DONE_LANES = new Set(["terminé", "terminées", "fait", "faits", "done", "archive"]);

function canonical(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase();
}

function timerStableText(value) {
  return String(value || "")
    .replace(WIKI_LINK_PATTERN, (_link, target, alias) => {
      const label = String(alias || "").trim();
      if (label) return label;
      return String(target || "").replace(/\\/g, "/").split("/").pop();
    })
    .replace(/^(?:\p{Extended_Pictographic}|\p{Emoji_Presentation}|\uFE0F|\u200D)+\s*/u, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase();
}

function durationFromBody(body) {
  const match = String(body || "").match(DURATION_PATTERN);
  if (!match) return null;

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] === undefined ? 0 : Number(match[3]);
  const milliseconds = ((hours * 60 + minutes) * 60 + seconds) * 1000;
  if (!Number.isFinite(milliseconds)) return null;

  return { milliseconds, match };
}

function parseDueDate(token) {
  const match = String(token || "").match(/^(\d{2})-(\d{2})$/);
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = new Date().getFullYear();
  const date = new Date(year, month - 1, day);
  if (date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diffDays = Math.round((date - today) / (24 * 60 * 60 * 1000));
  const state = diffDays < 0 ? "overdue" : diffDays === 0 ? "today" : "upcoming";
  return { token: `${match[1]}-${match[2]}`, date, state };
}

function buildCardLine(parsed, dueToken, delayToken) {
  const parts = [parsed.title];
  if (dueToken) parts.push(dueToken);
  if (delayToken) parts.push(delayToken);
  if (parsed.snoozeToken) parts.push(parsed.snoozeToken);
  if (parsed.durationToken) parts.push(parsed.durationToken);
  return `${parsed.prefix}${parts.join(" ")}`;
}

function formatSnoozeToken(timestamp) {
  const date = new Date(timestamp);
  const pad = (value) => String(value).padStart(2, "0");
  return `⏰ ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatSnoozeTime(timestamp) {
  const date = new Date(timestamp);
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const tomorrow = new Date();
  if (date.toDateString() === tomorrow.toDateString()) return clock;
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (date.toDateString() === tomorrow.toDateString()) return `demain ${clock}`;
  return `${formatDueDayMonth(date)} ${clock}`;
}

// Un report n'a de sens que dans « Plus tard » : ailleurs, la carte a été reprise à la main.
function dropSnoozeOutsideLater(line, laneTitle) {
  const parsed = parseCardLine(line);
  if (!parsed?.snoozeToken || canonical(laneTitle) === SNOOZE_LANE) return line;
  return buildCardLine({ ...parsed, snoozeToken: "" }, parsed.dueToken, parsed.delayToken);
}

function formatDueDayMonthInput(value) {
  const digits = String(value || "").replace(/\D/g, "").slice(0, 4);
  return digits.length > 2 ? `${digits.slice(0, 2)}-${digits.slice(2)}` : digits;
}

function formatDueDayMonth(date) {
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${day}-${month}`;
}

function parseCardLine(line, lineIndex = -1) {
  const match = String(line || "").match(CARD_PATTERN);
  if (!match) return null;

  const duration = durationFromBody(match[3]);
  const body = match[3];
  const rawTitle = duration ? body.slice(0, duration.match.index).trim() : body.trim();
  const dueMatch = rawTitle.match(DUE_DATE_PATTERN);
  const delayMatch = rawTitle.match(DUE_DELAY_PATTERN);
  const snoozeMatch = rawTitle.match(SNOOZE_PATTERN);
  const snoozeUntil = snoozeMatch
    ? new Date(+snoozeMatch[1], snoozeMatch[2] - 1, +snoozeMatch[3], +snoozeMatch[4], +snoozeMatch[5]).getTime()
    : null;
  const title = rawTitle
    .replace(DUE_DATE_PATTERN, "")
    .replace(DUE_DELAY_PATTERN, "")
    .replace(SNOOZE_PATTERN, "")
    .trim();
  const dueDate = dueMatch ? parseDueDate(`${dueMatch[1]}-${dueMatch[2]}`) : null;
  return {
    lineIndex,
    rawLine: line,
    prefix: `${match[1]}- [${match[2]}] `,
    marker: match[2],
    checked: /x/i.test(match[2]),
    rawBody: body,
    title,
    dueDate,
    dueToken: dueMatch ? `📅 ${dueMatch[1]}-${dueMatch[2]}` : "",
    delayDays: delayMatch ? Number(delayMatch[1]) : null,
    delayToken: delayMatch ? `⏳ +${Number(delayMatch[1])}` : "",
    snoozeUntil,
    snoozeToken: snoozeUntil === null ? "" : formatSnoozeToken(snoozeUntil),
    durationMs: duration?.milliseconds ?? null,
    durationToken: duration?.match[0]?.trim() || "",
    stableTitle: canonical(title.replace(WIKI_LINK_PATTERN, "$2")),
    stableText: timerStableText(title),
  };
}

// Colonnes côte à côte : moitié gauche = avant. Empilées par l'hôte : moitié haute = avant.
function isBeforeLane(event, bounds, board) {
  return board.dataset.stacked
    ? event.clientY < bounds.top + bounds.height / 2
    : event.clientX < bounds.left + bounds.width / 2;
}

class TaskKanbanView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    // Sans ceci, ItemView vaut navigation = false : Obsidian considere l'onglet
    // comme un panneau statique (type explorateur de fichiers) et ouvre tout
    // fichier clique dans un NOUVEL onglet plutot que de reutiliser celui-ci.
    this.navigation = true;
    this.filePath = "";
    this.file = null;
    this.rendering = false;
    this.renderQueued = false;
    this.renderTarget = null;
    this.sortAction = null;
    this.visibilityAction = null;
    this.timerControls = new Map();
    this.laneTotals = new Map();
    this.summaryValues = new Map();
    this.remainingTimes = { todoMs: 0, laterMs: 0, totalMs: 0 };
    this.sleepControls = null;
    this.sections = [];
    this.identities = new Map();
    this.dropTarget = null;
    this.laneDrag = null;
    this.scrollState = null;
  }

  getViewType() {
    return VIEW_TYPE;
  }

  getDisplayText() {
    if (!this.filePath) return "Tâches Kanban";
    return this.filePath.split("/").pop().replace(/\.md$/i, "");
  }

  getIcon() {
    return "layout-dashboard";
  }

  getState() {
    return { file: this.filePath, filePath: this.filePath };
  }

  async setState(state, _result) {
    this.filePath = normalizePath(state?.filePath || state?.path || state?.file || "");
    this.file = this.plugin.getMarkdownFile(this.filePath);
    await this.render();
  }

  async onOpen() {
    this.contentEl.addClass("tasks-kanban-view");
    this.visibilityAction = this.addAction(
      "eye-off",
      "Afficher les colonnes secondaires",
      () => void this.toggleSecondaryLanes()
    );
    this.addAction("plus", "Ajouter une carte", () => void this.openAddCard());
    this.addAction("refresh-cw", "Actualiser le tableau", () => void this.render());
    await this.render();
  }

  async onClose() {
    if (this.plugin.dragState?.sourceView === this) this.plugin.clearCardDrag();
    this.clearDropIndicator();
    this.plugin.views.delete(this);
    this.renderQueued = false;
    this.renderTarget = null;
    this.timerControls.clear();
    this.laneTotals.clear();
    this.summaryValues.clear();
    this.remainingTimes = { todoMs: 0, laterMs: 0, totalMs: 0 };
    this.sleepControls = null;
    this.contentEl.empty();
  }

  async render() {
    if (this.rendering) {
      this.renderQueued = true;
      return;
    }
    this.rendering = true;
    this.scrollState = this.captureScrollState();
    const renderPath = this.filePath;
    const renderTarget = this.contentEl.createDiv({ cls: "tasks-kanban-render-target" });
    renderTarget.style.display = "none";
    this.renderTarget = renderTarget;
    this.contentEl.addClass("is-rendering");

    try {
      const file = this.plugin.getMarkdownFile(renderPath);
      if (!file) {
        renderTarget.createEl("p", {
          text: "La note Kanban n’est plus disponible.",
          cls: "tasks-kanban-message is-error",
        });
        this.updateActions([]);
        this.commitRender(renderTarget);
        return;
      }

      const content = await this.plugin.readFile(file);
      if (renderPath !== this.filePath) return;

      this.timerControls.clear();
      this.laneTotals.clear();
      this.summaryValues.clear();
      this.remainingTimes = { todoMs: 0, laterMs: 0, totalMs: 0 };
      this.sleepControls = null;
      this.identities.clear();
      const sections = this.plugin.parseBoard(content);
      this.sections = sections;
      this.plugin.boardTasks.set(renderPath, this.plugin.parseBoardTasks(content, renderPath));
      const occurrences = new Map();
      for (const section of sections) {
        for (const card of section.cards) {
          this.identities.set(
            card.lineIndex,
            this.plugin.getCardIdentity(renderPath, card, occurrences)
          );
        }
      }
      this.updateActions(sections);

      const boardHeader = renderTarget.createDiv({ cls: "tasks-kanban-board-header" });
      const heading = boardHeader.createDiv({ cls: "tasks-kanban-board-heading" });
      heading.createEl("h2", { text: this.getDisplayText() });
      heading.createEl("span", {
        text: renderPath,
        cls: "tasks-kanban-board-path",
      });
      const stats = boardHeader.createDiv({ cls: "tasks-kanban-board-stats" });
      const cardCount = sections.reduce((sum, section) => sum + section.cards.length, 0);
      stats.setText(`${sections.length} colonne${sections.length > 1 ? "s" : ""} · ${cardCount} carte${cardCount > 1 ? "s" : ""}`);
      const boardActions = boardHeader.createDiv({ cls: "tasks-kanban-board-actions" });
      const addLane = boardActions.createEl("button", {
        cls: "tasks-kanban-icon-button clickable-icon",
        attr: {
          type: "button",
          "aria-label": "Ajouter une colonne à ce tableau",
          title: "Ajouter une colonne à ce tableau",
        },
      });
      setIcon(addLane, "plus");
      addLane.addEventListener("click", (event) => {
        event.stopPropagation();
        new AddLaneModal(this.app, this.plugin, { sourceView: this }).open();
      });
      const sortOrder = this.plugin.data.sortOrders[renderPath] || "none";
      const sortBoard = boardActions.createEl("button", {
        cls: "tasks-kanban-board-sort clickable-icon",
        attr: {
          type: "button",
          "aria-label": "Choisir le tri de ce tableau",
          title: sortOrder === "asc"
            ? "Ce tableau est trié par durée croissante"
            : sortOrder === "desc"
              ? "Ce tableau est trié par durée décroissante"
              : "Choisir le tri de ce tableau",
        },
      });
      setIcon(sortBoard, sortOrder === "asc" ? "sort-asc" : sortOrder === "desc" ? "sort-desc" : "arrow-down-up");
      sortBoard.appendText(
        sortOrder === "asc" ? "Trier : durée ↑" : sortOrder === "desc" ? "Trier : durée ↓" : "Trier ce tableau"
      );
      sortBoard.addEventListener("click", (event) => {
        event.stopPropagation();
        const menu = new Menu();
        menu.addItem((item) =>
          item
            .setTitle("Durée croissante")
            .setIcon("sort-asc")
            .setChecked(sortOrder === "asc")
            .onClick(() => void this.setSortOrder("asc"))
        );
        menu.addItem((item) =>
          item
            .setTitle("Durée décroissante")
            .setIcon("sort-desc")
            .setChecked(sortOrder === "desc")
            .onClick(() => void this.setSortOrder("desc"))
        );
        menu.showAtMouseEvent(event);
      });
      if (this.plugin.isNoDurationBoard(renderPath)) {
        const checkedKeys = this.getCurrentCheckedKeys();
        const profiles = this.plugin.getCheckProfiles(renderPath);
        const activeProfile = profiles.find((profile) =>
          this.plugin.isCheckProfileActive(profile, checkedKeys)
        );
        const profilesButton = boardActions.createEl("button", {
          cls: `tasks-kanban-board-profiles clickable-icon${activeProfile ? " has-active-profile" : ""}`,
          attr: {
            type: "button",
            "aria-label": activeProfile
              ? `Profil actif : ${activeProfile.name}`
              : "Gérer et appliquer les profils de cases",
            title: activeProfile
              ? `Profil actif : ${activeProfile.name}`
              : "Appliquer ou enregistrer un profil de cases",
          },
        });
        setIcon(profilesButton, "list-checks");
        profilesButton.appendText(activeProfile ? `Profil : ${activeProfile.name}` : "Profils");
        profilesButton.addEventListener("click", (event) => {
          event.stopPropagation();
          this.openProfilesMenu(event, renderPath, checkedKeys);
        });

        const uncheckAll = boardActions.createEl("button", {
          cls: "tasks-kanban-board-uncheck clickable-icon",
          attr: {
            type: "button",
            "aria-label": "Décocher toutes les cases",
            title: "Décocher toutes les cases",
          },
        });
        setIcon(uncheckAll, "list-restart");
        uncheckAll.appendText("Tout décocher");
        uncheckAll.addEventListener("click", (event) => {
          event.stopPropagation();
          void this.plugin.uncheckAllCards(renderPath);
        });
      }
      this.renderSleepControls(renderTarget);

      if (sections.length === 0) {
        renderTarget.createEl("p", {
          text: "Aucune colonne trouvée. Ajoutez un titre de niveau 2 (## À faire) à cette note.",
          cls: "tasks-kanban-message",
        });
        this.commitRender(renderTarget);
        return;
      }

      const board = renderTarget.createDiv({ cls: "tasks-kanban-board" });
      board.dataset.path = renderPath;

      sections.forEach((section, sectionIndex) => {
        this.renderLane(board, section, sectionIndex, sections.length, this.identities);
      });
      this.updateTotals();
      this.commitRender(renderTarget);
    } catch (error) {
      console.error("Tâches Kanban: impossible d'afficher la note", error);
      if (renderPath !== this.filePath) return;
      renderTarget.empty();
      renderTarget.createEl("p", {
        text: `Impossible d’afficher cette note : ${error.message || error}`,
        cls: "tasks-kanban-message is-error",
      });
      this.commitRender(renderTarget);
    } finally {
      if (renderTarget.isConnected) renderTarget.remove();
      if (this.renderTarget === renderTarget) this.renderTarget = null;
      this.rendering = false;
      this.contentEl.removeClass("is-rendering");
      if (this.renderQueued) {
        this.renderQueued = false;
        void this.render();
      }
    }
  }

  // La vue possede trois zones de defilement independantes : la vue elle-meme,
  // le tableau (horizontal, entre colonnes) et le contenu de chaque colonne
  // (les colonnes sont plafonnees en hauteur et defilent separement). Un rendu
  // reconstruit tout le DOM, donc les trois doivent etre releves puis restaures,
  // sinon la vue saute a chaque suppression ou deplacement de carte.
  captureScrollState() {
    const lanes = new Map();
    for (const lane of this.contentEl.querySelectorAll(LANE_SELECTOR)) {
      const key = lane.dataset.laneKey;
      const cards = lane.querySelector(CARDS_SELECTOR);
      if (key && cards) lanes.set(key, cards.scrollTop || 0);
    }
    const board = this.contentEl.querySelector(BOARD_SELECTOR);
    return {
      view: this.contentEl.scrollTop || 0,
      boardLeft: board?.scrollLeft || 0,
      lanes,
    };
  }

  restoreScrollState(state) {
    if (!state) return;
    const setTop = (element, top) => {
      if (!element || !top) return;
      element.scrollTop = Math.min(top, Math.max(0, element.scrollHeight - element.clientHeight));
    };

    const board = this.contentEl.querySelector(BOARD_SELECTOR);
    if (board && state.boardLeft) {
      board.scrollLeft = Math.min(
        state.boardLeft,
        Math.max(0, board.scrollWidth - board.clientWidth)
      );
    }
    for (const lane of this.contentEl.querySelectorAll(LANE_SELECTOR)) {
      const key = lane.dataset.laneKey;
      if (!key || !state.lanes.has(key)) continue;
      setTop(lane.querySelector(CARDS_SELECTOR), state.lanes.get(key));
    }
    setTop(this.contentEl, state.view);
  }

  commitRender(renderTarget) {
    if (!renderTarget || renderTarget.parentElement !== this.contentEl) return;
    const children = Array.from(renderTarget.childNodes);
    const state = this.scrollState;
    this.contentEl.empty();
    this.contentEl.append(...children);
    this.restoreScrollState(state);
    // Deuxieme passe apres le calcul de mise en page : les hauteurs ne sont pas
    // toujours definitives au moment de l'insertion, ce qui plafonnerait la
    // restauration a une valeur trop basse.
    if (state) {
      window.requestAnimationFrame(() => {
        if (this.contentEl?.isConnected) this.restoreScrollState(state);
      });
    }
  }

  renderLane(board, section, sectionIndex, sectionCount, identities) {
    const hidden = this.plugin.isLaneHidden(this.filePath, section);
    const lane = board.createDiv({ cls: "tasks-kanban-lane" });
    lane.dataset.laneKey = section.key;
    lane.classList.toggle("is-hidden", hidden);
    lane.classList.toggle("is-empty", section.cards.length === 0);

    const header = lane.createDiv({ cls: "tasks-kanban-lane-header" });
    header.draggable = true;
    header.addEventListener("dragstart", (event) => {
      if (event.target?.closest?.("button, input")) {
        event.preventDefault();
        return;
      }
      this.laneDrag = { section, element: lane };
      lane.addClass("is-lane-dragging");
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        try {
          event.dataTransfer.setData("text/plain", section.title);
        } catch (_error) {
          // Chromium peut rejeter setData sur un drag synthétique ; le drag natif fonctionne.
        }
      }
    });
    header.addEventListener("dragend", () => {
      this.laneDrag = null;
      this.clearLaneDropIndicators();
    });
    const title = header.createDiv({ cls: "tasks-kanban-lane-title" });
    const headingEl = title.createEl("h3", { text: section.title, attr: { title: section.title } });
    headingEl.addClass("tasks-kanban-lane-heading");
    headingEl.addEventListener("click", (event) => {
      event.stopPropagation();
      this.startLaneTitleEdit(section, title);
    });
    const meta = title.createDiv({ cls: "tasks-kanban-lane-meta" });
    meta.createEl("span", {
      text: String(section.cards.length),
      cls: "tasks-kanban-lane-count",
    });
    const laneTotal = meta.createEl("span", {
      text: "",
      cls: "tasks-kanban-lane-total",
    });
    this.laneTotals.set(section.key, laneTotal);

    const actions = header.createDiv({ cls: "tasks-kanban-lane-actions" });
    const addCard = actions.createEl("button", {
      cls: "tasks-kanban-icon-button clickable-icon tasks-kanban-lane-add",
      attr: {
        type: "button",
        "aria-label": `Ajouter une carte dans « ${section.title} »`,
        title: `Ajouter une carte dans « ${section.title} »`,
      },
    });
    setIcon(addCard, "plus");
    addCard.addEventListener("click", (event) => {
      event.stopPropagation();
      new AddCardModal(this.app, this.plugin, {
        sourceView: this,
        sections: this.sections,
        defaultLane: section.title,
      }).open();
    });
    const eye = actions.createEl("button", {
      cls: "tasks-kanban-icon-button clickable-icon tasks-kanban-lane-toggle",
      attr: {
        type: "button",
        "aria-label": hidden ? "Afficher cette colonne" : "Masquer cette colonne",
        title: hidden ? "Afficher cette colonne" : "Masquer cette colonne",
      },
    });
    setIcon(eye, hidden ? "eye" : "eye-off");
    eye.addEventListener("click", (event) => {
      event.stopPropagation();
      void this.toggleLane(section);
    });

    const sortLane = actions.createEl("button", {
      cls: "tasks-kanban-icon-button clickable-icon tasks-kanban-lane-sort",
      attr: {
        type: "button",
        "aria-label": `Trier « ${section.title} » par durée`,
        title: `Trier « ${section.title} » par durée`,
      },
    });
    setIcon(sortLane, "arrow-down-up");
    sortLane.addEventListener("click", (event) => {
      event.stopPropagation();
      const menu = new Menu();
      menu.addItem((item) =>
        item
          .setTitle("Durée croissante")
          .setIcon("sort-asc")
          .onClick(() => void this.sortLane(section, "asc"))
      );
      menu.addItem((item) =>
        item
          .setTitle("Durée décroissante")
          .setIcon("sort-desc")
          .onClick(() => void this.sortLane(section, "desc"))
      );
      menu.showAtMouseEvent(event);
    });

    const moveLane = actions.createEl("button", {
      cls: "tasks-kanban-icon-button clickable-icon tasks-kanban-lane-move",
      attr: {
        type: "button",
        "aria-label": "Déplacer toutes les cartes de cette colonne",
        title: "Déplacer toutes les cartes de cette colonne",
      },
    });
    setIcon(moveLane, "arrow-right-left");
    moveLane.addEventListener("click", (event) => {
      event.stopPropagation();
      new MoveModal(this.app, this.plugin, {
        mode: "lane",
        sourceView: this,
        section,
      }).open();
    });

    const deleteLane = actions.createEl("button", {
      cls: "tasks-kanban-icon-button clickable-icon tasks-kanban-lane-delete",
      attr: {
        type: "button",
        "aria-label": `Supprimer la liste « ${section.title} »`,
        title: `Supprimer la liste « ${section.title} »`,
      },
    });
    setIcon(deleteLane, "trash-2");
    deleteLane.addEventListener("click", (event) => {
      event.stopPropagation();
      new DeleteLaneModal(this.app, this.plugin, {
        sourceView: this,
        section,
      }).open();
    });

    lane.addEventListener("dragover", (event) => {
      if (!this.laneDrag || this.laneDrag.element === lane) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      const bounds = lane.getBoundingClientRect();
      const before = isBeforeLane(event, bounds, board);
      lane.classList.toggle("is-lane-drop-before", before);
      lane.classList.toggle("is-lane-drop-after", !before);
    });
    lane.addEventListener("dragleave", (event) => {
      if (event.relatedTarget && lane.contains(event.relatedTarget)) return;
      lane.classList.remove("is-lane-drop-before", "is-lane-drop-after");
    });
    lane.addEventListener("drop", (event) => {
      event.preventDefault();
      const drag = this.laneDrag;
      this.laneDrag = null;
      this.clearLaneDropIndicators();
      if (!drag || drag.element === lane) return;
      const bounds = lane.getBoundingClientRect();
      const before = isBeforeLane(event, bounds, board);
      void this.plugin.moveLaneToPosition(this.filePath, drag.section, section, before);
    });

    const cards = lane.createDiv({ cls: "tasks-kanban-lane-cards" });
    this.setupDropZone(cards, section);
    if (section.cards.length === 0) {
      cards.createEl("div", {
        text: "Aucune carte",
        cls: "tasks-kanban-empty-lane",
      });
    } else {
      section.cards.forEach((card) =>
        this.renderCard(cards, card, section, identities.get(card.lineIndex))
      );
    }

    if (sectionIndex === sectionCount - 1) {
      lane.addClass("is-last-lane");
    }
  }

  renderCard(container, card, section, identity) {
    const cardElement = container.createDiv({ cls: "tasks-kanban-card" });
    cardElement.classList.toggle("is-complete", card.checked);
    cardElement.dataset.lineIndex = String(card.lineIndex);
    cardElement.draggable = true;
    cardElement.addEventListener("dragstart", (event) => {
      const editingLabel = cardElement.classList.contains("is-label-editing") ||
        event.composedPath().some((element) =>
          element?.classList?.contains?.("tasks-kanban-card-label-input")
        );
      if (editingLabel) {
        event.preventDefault();
        event.stopImmediatePropagation();
        this.plugin.clearCardDrag();
        cardElement.classList.remove("is-dragging");
        return;
      }
      this.plugin.beginCardDrag({
        sourceView: this,
        sourcePath: this.filePath,
        card,
        section,
        element: cardElement,
      });
      cardElement.classList.add("is-dragging");
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        try {
          event.dataTransfer.setData("text/plain", card.title);
        } catch (_error) {
          // Chromium can reject setData for synthetic drag events; native drag still works.
        }
      }
    });
    cardElement.addEventListener("dragend", () => {
      if (this.plugin.dragState?.element === cardElement) this.plugin.clearCardDrag();
    });

    const checkbox = cardElement.createEl("input", {
      cls: "tasks-kanban-card-checkbox",
      attr: { type: "checkbox", "aria-label": `Terminer ${card.title}` },
    });
    checkbox.checked = card.checked;
    checkbox.addEventListener("click", (event) => event.stopPropagation());
    checkbox.addEventListener("change", () => {
      void this.plugin.updateCardCheck(this.filePath, card, checkbox.checked);
    });

    const body = cardElement.createDiv({ cls: "tasks-kanban-card-body" });
    this.renderInlineText(body, card.title);
    if (card.dueDate) {
      cardElement.createDiv({
        cls: `tasks-kanban-card-due is-${card.dueDate.state}`,
        text: `📅 ${card.dueDate.token}`,
      });
    }
    if (card.snoozeUntil !== null) {
      cardElement.createDiv({
        cls: "tasks-kanban-card-snooze",
        text: `⏰ retour ${formatSnoozeTime(card.snoozeUntil)}`,
        attr: { title: "Reportée : reviendra d’elle-même dans « À faire »" },
      });
    }
    body.addEventListener("click", (event) => {
      if (event.defaultPrevented || event.target?.closest?.("a")) return;
      event.stopPropagation();
      this.startCardLabelEdit(card, body, identity);
    });

    this.plugin.renderTimerControls(cardElement, {
      view: this,
      boardPath: this.filePath,
      section,
      card,
      identity,
    });

    const actions = cardElement.createDiv({ cls: "tasks-kanban-card-actions" });

    const menuButton = actions.createEl("button", {
      cls: "tasks-kanban-icon-button clickable-icon",
      attr: {
        type: "button",
        "aria-label": "Actions de la carte",
        title: "Actions de la carte",
      },
    });
    setIcon(menuButton, "ellipsis");
    const snooze = (until) => void this.plugin.snoozeCard(this.filePath, card, identity, until);
    const showSnoozeMenu = (event) => {
      const menu = new Menu();
      for (const [title, minutes] of [["15 min", 15], ["30 min", 30], ["1 h", 60], ["2 h", 120], ["3 h", 180], ["4 h", 240]]) {
        menu.addItem((item) =>
          item.setTitle(title).setIcon("alarm-clock").onClick(() => snooze(Date.now() + minutes * MINUTE))
        );
      }
      menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle("Autre durée ou heure précise…")
          .setIcon("pencil")
          .onClick(() => new SnoozeModal(this.app, this.plugin, card, snooze).open())
      );
      menu.showAtMouseEvent(event);
    };
    const showCardMenu = (event) => {
      const menu = new Menu();
      if (!card.checked && this.plugin.canSnooze(this.sections)) {
        menu.addItem((item) =>
          item
            .setTitle("Reporter de 1 h")
            .setIcon("alarm-clock")
            .onClick(() => snooze(Date.now() + 60 * MINUTE))
        );
        menu.addItem((item) =>
          item
            .setTitle("Reporter…")
            .setIcon("alarm-clock")
            .onClick(() => window.setTimeout(() => showSnoozeMenu(event), 0))
        );
        if (card.snoozeUntil !== null) {
          menu.addItem((item) =>
            item
              .setTitle("Remettre dans « À faire » maintenant")
              .setIcon("rotate-ccw")
              .onClick(() => void this.plugin.returnSnoozedCards(this.filePath, card))
          );
        }
        menu.addSeparator();
      }
      menu.addItem((item) =>
        item
          .setTitle("Modifier le libellé")
          .setIcon("pencil")
          .onClick(() => this.startCardLabelEdit(card, body, identity))
      );
      menu.addItem((item) =>
        item
          .setTitle("Définir la date…")
          .setIcon("calendar")
          .onClick(() => {
            new DueDateModal(this.app, this.plugin, {
              path: this.filePath,
              card,
              identity,
            }).open();
          })
      );
      menu.addItem((item) =>
        item
          .setTitle("Délai avant « Terminé »…")
          .setIcon("timer")
          .onClick(() => {
            new DueDateModal(this.app, this.plugin, {
              path: this.filePath,
              card,
              identity,
              mode: "delay",
            }).open();
          })
      );
      menu.addItem((item) =>
        item
          .setTitle("Dupliquer la carte")
          .setIcon("copy")
          .onClick(() => void this.plugin.duplicateCard(this.filePath, card))
      );
      menu.addItem((item) =>
        item
          .setTitle("Déplacer…")
          .setIcon("move-right")
          .onClick(() => {
            new MoveModal(this.app, this.plugin, {
              mode: "card",
              sourceView: this,
              card,
              section,
            }).open();
          })
      );
      menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle("Supprimer la carte")
          .setIcon("trash-2")
          .onClick(() => void this.plugin.deleteCard(this.filePath, card, identity))
      );
      menu.showAtMouseEvent(event);
    };
    menuButton.addEventListener("click", (event) => {
      event.stopPropagation();
      showCardMenu(event);
    });
    cardElement.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      showCardMenu(event);
    });
  }

  startCardLabelEdit(card, body, identity) {
    if (!body?.isConnected || body.querySelector(".tasks-kanban-card-label-input")) return;
    const cardElement = body.closest(CARD_SELECTOR);
    const lockCardDrag = () => {
      if (!cardElement) return;
      cardElement.classList.add("is-label-editing");
      cardElement.draggable = false;
      cardElement.removeAttribute("draggable");
    };
    lockCardDrag();
    body.addClass("is-editing");
    body.empty();
    const input = body.createEl("input", {
      cls: "tasks-kanban-card-label-input",
      attr: {
        type: "text",
        "aria-label": "Modifier le libellé de la carte",
        autocomplete: "off",
      },
    });
    input.spellcheck = false;
    input.draggable = false;
    input.value = card.title;

    for (const eventName of ["click", "pointerdown", "mousedown", "touchstart"]) {
      input.addEventListener(eventName, (event) => {
        lockCardDrag();
        event.stopPropagation();
      });
    }
    input.addEventListener("selectstart", (event) => event.stopPropagation());
    input.addEventListener("dragstart", (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);

    let finished = false;
    const restore = () => {
      if (!body.isConnected) return;
      if (cardElement?.isConnected) {
        cardElement.classList.remove("is-label-editing");
        cardElement.draggable = true;
      }
      body.empty();
      body.removeClass("is-editing");
      this.renderInlineText(body, card.title);
    };
    const cancel = () => {
      if (finished) return;
      finished = true;
      restore();
    };
    const commit = async () => {
      if (finished) return;
      const title = input.value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
      if (!title) {
        new Notice("Le libellé ne peut pas être vide.");
        input.focus();
        return;
      }
      finished = true;
      input.disabled = true;
      const updated = await this.plugin.updateCardLabel(this.filePath, card, identity, title);
      if (updated) {
        restore();
        return;
      }
      if (!body.isConnected) return;
      finished = false;
      input.disabled = false;
      input.focus();
      input.select();
    };

    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void commit();
      } else if (event.key === "Escape") {
        event.preventDefault();
        cancel();
      }
    });
    input.addEventListener("blur", () => void commit());
    input.focus();
    input.select();
  }

  clearLaneDropIndicators() {
    const root = this.contentEl;
    if (!root?.querySelectorAll) return;
    root.querySelectorAll(".tasks-kanban-lane").forEach((element) => {
      element.classList.remove("is-lane-drop-before", "is-lane-drop-after", "is-lane-dragging");
    });
  }

  startLaneTitleEdit(section, titleEl) {
    if (!titleEl?.isConnected || titleEl.querySelector("input")) return;
    const header = titleEl.closest(".tasks-kanban-lane-header");
    if (header) header.draggable = false;
    const headingEl = titleEl.querySelector("h3");
    const original = section.title;
    const input = titleEl.createEl("input", {
      cls: "tasks-kanban-lane-title-input",
      attr: {
        type: "text",
        "aria-label": "Renommer la colonne",
        autocomplete: "off",
      },
    });
    input.spellcheck = false;
    input.value = original;
    if (headingEl) headingEl.style.display = "none";
    for (const eventName of ["click", "pointerdown", "mousedown", "touchstart"]) {
      input.addEventListener(eventName, (event) => event.stopPropagation());
    }
    input.addEventListener("selectstart", (event) => event.stopPropagation());

    let finished = false;
    const restore = () => {
      if (!titleEl.isConnected) return;
      input.remove();
      if (headingEl) headingEl.style.display = "";
      if (header?.isConnected) header.draggable = true;
    };
    const cancel = () => {
      if (finished) return;
      finished = true;
      restore();
    };
    const commit = async () => {
      if (finished) return;
      const title = input.value.replace(/[\r\n]+/g, " ").replace(/^#+\s*/, "").trim();
      if (!title || title === original) {
        finished = true;
        restore();
        return;
      }
      finished = true;
      input.disabled = true;
      const renamed = await this.plugin.renameLane(this.filePath, section, title);
      if (renamed) {
        restore();
        return;
      }
      if (!titleEl.isConnected) return;
      finished = false;
      input.disabled = false;
      input.focus();
      input.select();
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void commit();
      } else if (event.key === "Escape") {
        event.preventDefault();
        cancel();
      }
    });
    input.addEventListener("blur", () => void commit());
    input.focus();
    input.select();
  }

  setupDropZone(cards, section) {
    cards.addEventListener("dragover", (event) => {
      if (!this.plugin.dragState) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      this.updateDropIndicator(cards, this.getDropPlacement(event, cards));
    });
    cards.addEventListener("dragleave", (event) => {
      if (event.relatedTarget && cards.contains(event.relatedTarget)) return;
      if (this.dropTarget?.cards === cards) this.clearDropIndicator();
    });
    cards.addEventListener("drop", (event) => {
      event.preventDefault();
      if (!this.plugin.dragState) {
        this.clearDropIndicator();
        return;
      }

      const drag = this.plugin.dragState;
      const placement = this.getDropPlacement(event, cards);
      const targetCard = placement.element
        ? this.findCardByLineIndex(placement.element.dataset.lineIndex)
        : null;
      this.plugin.clearCardDrag();
      if (placement.isSelf) return;
      if (drag.sourcePath === this.filePath && targetCard?.lineIndex === drag.card.lineIndex) return;

      if (drag.sourcePath === this.filePath) {
        void this.plugin.moveCardWithinBoard(
          this.filePath,
          drag.card,
          section.key,
          targetCard,
          placement.before,
          section.title
        );
      } else {
        void this.plugin.moveCardToBoard(
          drag.sourcePath,
          drag.card,
          this.filePath,
          section.title,
          targetCard,
          placement.before
        );
      }
    });
  }

  getDropPlacement(event, cards) {
    const draggedElement = this.plugin.dragState?.element;
    const cardElements = Array.from(cards.querySelectorAll(CARD_SELECTOR))
      .filter((element) => element !== draggedElement);
    if (cardElements.length === 0) return { element: null, before: false, isSelf: false };

    for (const element of cardElements) {
      const bounds = element.getBoundingClientRect();
      if (event.clientY < bounds.top + bounds.height / 2) {
        return { element, before: true, isSelf: false };
      }
    }

    return {
      element: cardElements[cardElements.length - 1],
      before: false,
      isSelf: false,
    };
  }

  updateDropIndicator(cards, placement) {
    this.clearDropIndicator();
    cards.classList.add("is-drag-over");
    if (placement.element) {
      placement.element.classList.add(placement.before ? "is-drop-before" : "is-drop-after");
    }
    this.dropTarget = {
      cards,
      element: placement.element,
    };
  }

  clearDropIndicator() {
    if (!this.dropTarget) return;
    this.dropTarget.cards?.classList.remove("is-drag-over");
    this.dropTarget.element?.classList.remove("is-drop-before", "is-drop-after");
    this.dropTarget = null;
  }

  findCardByLineIndex(lineIndex) {
    const numericLineIndex = Number(lineIndex);
    if (!Number.isInteger(numericLineIndex)) return null;
    for (const section of this.sections) {
      const card = section.cards.find((candidate) => candidate.lineIndex === numericLineIndex);
      if (card) return card;
    }
    return null;
  }

  renderSummary(sections) {
    const root = this.renderTarget || this.contentEl;
    const summary = root.createDiv({ cls: "tasks-kanban-summary" });
    summary.createEl("span", { text: "Restant", cls: "tasks-kanban-summary-label" });
    for (const [key, label] of [
      ["todo", "À faire"],
      ["later", "Plus tard"],
      ["total", "Total"],
    ]) {
      const item = summary.createDiv({ cls: "tasks-kanban-summary-item" });
      item.createEl("span", { text: label });
      const value = item.createEl("strong", { text: "—" });
      this.summaryValues.set(key, value);
    }
  }

  renderSleepControls(root) {
    const settings = this.plugin.getSleepSettings();
    const bar = root.createDiv({ cls: "tasks-kanban-sleep-bar" });

    const currentItem = bar.createDiv({ cls: "tasks-kanban-sleep-item" });
    currentItem.createEl("span", { text: "Heure actuelle" });
    const currentValue = currentItem.createEl("strong", { cls: "tasks-kanban-sleep-current" });
    const forcedWarning = currentItem.createEl("span", {
      cls: "tasks-kanban-forced-warning",
      attr: { role: "status" },
    });

    const remainingItem = bar.createDiv({ cls: "tasks-kanban-sleep-item" });
    remainingItem.createEl("span", { text: "Temps restant" });
    const remainingValue = remainingItem.createEl("strong", {
      cls: "tasks-kanban-sleep-time tasks-kanban-sleep-remaining",
    });

    const durationItem = bar.createDiv({ cls: "tasks-kanban-sleep-item" });
    durationItem.createEl("span", { text: "Sommeil prévu" });
    const durationInput = durationItem.createEl("input", {
      cls: "tasks-kanban-sleep-input",
      attr: {
        type: "text",
        inputmode: "numeric",
        autocomplete: "off",
        "aria-label": "Durée de sommeil prévue",
        title: "Format H:MM, par exemple 8:00",
      },
    });
    durationInput.value = this.plugin.formatSleepDuration(settings.durationMinutes);

    const wakeItem = bar.createDiv({ cls: "tasks-kanban-sleep-item" });
    wakeItem.createEl("span", { text: "Lever" });
    const wakeInput = wakeItem.createEl("input", {
      cls: "tasks-kanban-sleep-input",
      attr: {
        type: "text",
        inputmode: "numeric",
        autocomplete: "off",
        "aria-label": "Heure de lever",
        title: "Format HH:MM, par exemple 07:00",
      },
    });
    wakeInput.value = settings.wakeTime;

    const bedtimeItem = bar.createDiv({ cls: "tasks-kanban-sleep-item" });
    bedtimeItem.createEl("span", { text: "Coucher" });
    const bedtimeStepper = bedtimeItem.createDiv({ cls: "tasks-kanban-sleep-stepper" });
    const bedtimeValue = bedtimeStepper.createEl("strong", {
      cls: "tasks-kanban-sleep-time tasks-kanban-sleep-bedtime",
    });
    const bedtimeArrows = bedtimeStepper.createDiv({ cls: "tasks-kanban-sleep-arrows" });
    for (const [text, minutes, label] of [
      ["▲", BEDTIME_STEP_MINUTES, "Se coucher 15 minutes plus tard"],
      ["▼", -BEDTIME_STEP_MINUTES, "Se coucher 15 minutes plus tôt"],
    ]) {
      const arrow = bedtimeArrows.createEl("button", {
        cls: "tasks-kanban-sleep-arrow",
        text,
        attr: { type: "button", "aria-label": label, title: label },
      });
      arrow.addEventListener("click", () => this.shiftBedtime(minutes));
    }

    const todoFinishItem = bar.createDiv({ cls: "tasks-kanban-sleep-item" });
    todoFinishItem.createEl("span", { text: "À faire" });
    const todoFinishValue = todoFinishItem.createEl("strong", {
      cls: "tasks-kanban-sleep-time tasks-kanban-sleep-todo-finish",
    });

    const allFinishItem = bar.createDiv({ cls: "tasks-kanban-sleep-item" });
    allFinishItem.createEl("span", { text: "Avec plus tard" });
    const allFinishValue = allFinishItem.createEl("strong", {
      cls: "tasks-kanban-sleep-time tasks-kanban-sleep-all-finish",
    });

    this.sleepControls = {
      bar,
      currentValue,
      remainingValue,
      durationInput,
      wakeInput,
      bedtimeValue,
      todoFinishValue,
      allFinishValue,
      forcedWarning,
      editingDuration: false,
      editingWake: false,
    };
    this.bindSleepInput(durationInput, "duration");
    this.bindSleepInput(wakeInput, "wake");
    this.updateSleepDisplay();
  }

  bindSleepInput(input, type) {
    const editingKey = type === "duration" ? "editingDuration" : "editingWake";
    input.addEventListener("focus", () => {
      if (!this.sleepControls) return;
      this.sleepControls[editingKey] = true;
      input.select();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        input.blur();
      } else if (event.key === "Escape") {
        event.preventDefault();
        if (this.sleepControls) this.sleepControls[editingKey] = false;
        this.updateSleepDisplay();
        input.blur();
      }
    });
    input.addEventListener("blur", () => {
      if (!this.sleepControls || !this.sleepControls[editingKey]) return;
      this.sleepControls[editingKey] = false;
      if (type === "duration") this.commitSleepDuration(input);
      else this.commitSleepWake(input);
    });
  }

  commitSleepDuration(input) {
    const durationMinutes = this.plugin.parseSleepDuration(input.value);
    if (durationMinutes === null) {
      new Notice("Utilisez le format H:MM, par exemple 8:00.");
      this.updateSleepDisplay();
      return;
    }
    this.plugin.updateSleepSettings({ durationMinutes });
    this.updateSleepDisplay();
  }

  // Le coucher se déduit du lever : le décaler change la durée de sommeil prévue.
  shiftBedtime(minutes) {
    const durationMinutes = this.plugin.getSleepSettings().durationMinutes - minutes;
    if (durationMinutes < 0 || durationMinutes > 24 * 60) return;
    this.plugin.updateSleepSettings({ durationMinutes });
    this.updateSleepDisplay();
  }

  commitSleepWake(input) {
    const wakeTime = this.plugin.parseWakeTime(input.value);
    if (!wakeTime) {
      new Notice("Utilisez le format HH:MM, par exemple 07:00.");
      this.updateSleepDisplay();
      return;
    }
    this.plugin.updateSleepSettings({ wakeTime });
    this.updateSleepDisplay();
  }

  updateSleepDisplay() {
    const controls = this.sleepControls;
    if (!controls?.bar?.isConnected) return;
    const settings = this.plugin.getSleepSettings();
    const now = new Date();
    const bedtime = this.plugin.getSleepBedtimeDate(settings.durationMinutes, settings.wakeTime, now);
    const todoFinish = new Date(now.getTime() + Math.max(0, this.remainingTimes.todoMs || 0));
    const allFinish = new Date(now.getTime() + Math.max(0, this.remainingTimes.totalMs || 0));
    const status = allFinish <= bedtime
      ? "safe"
      : todoFinish <= bedtime
        ? "warning"
        : "danger";
    controls.currentValue.setText(this.plugin.formatClock(now));
    const forcedWarnings = this.plugin.getForcedStartWarnings(this, now);
    const hasForcedWarnings = forcedWarnings.length > 0;
    controls.forcedWarning.setText(
      hasForcedWarnings ? "⚠" : ""
    );
    controls.forcedWarning.setAttribute(
      "aria-label",
      hasForcedWarnings
        ? `${forcedWarnings.length} tâche${forcedWarnings.length > 1 ? "s" : ""} en retard`
        : ""
    );
    controls.forcedWarning.classList.toggle("is-visible", hasForcedWarnings);
    if (!controls.editingDuration) {
      controls.durationInput.value = this.plugin.formatSleepDuration(settings.durationMinutes);
    }
    if (!controls.editingWake) controls.wakeInput.value = settings.wakeTime;
    controls.bedtimeValue.setText(this.plugin.formatClock(bedtime));
    const remainingBeforeBedMs = bedtime.getTime() - now.getTime();
    const remainingSign = remainingBeforeBedMs < 0 ? "-" : "";
    const remainingMinutes = Math.ceil(Math.abs(remainingBeforeBedMs) / MINUTE);
    controls.remainingValue.setText(`${remainingSign}${this.plugin.formatSleepDuration(remainingMinutes)}`);
    controls.todoFinishValue.setText(this.plugin.formatClock(todoFinish));
    controls.allFinishValue.setText(this.plugin.formatClock(allFinish));
    this.setSleepStatus(controls.remainingValue, "neutral");
    this.setSleepStatus(controls.bedtimeValue, status);
    this.setSleepStatus(controls.todoFinishValue, todoFinish <= bedtime ? "safe" : "danger");
    this.setSleepStatus(controls.allFinishValue, status);
  }

  setSleepStatus(element, status) {
    if (!element) return;
    element.classList.remove("is-safe", "is-warning", "is-danger");
    element.classList.add(`is-${status}`);
  }

  updateTotals() {
    let todoMs = 0;
    let laterMs = 0;
    for (const section of this.sections) {
      const totalMs = this.plugin.calculateSectionRemaining(
        this.filePath,
        section,
        this.identities,
        Date.now()
      );
      const laneTotal = this.laneTotals.get(section.key);
      if (laneTotal) laneTotal.setText(this.plugin.formatCompactDuration(totalMs));
      const laneKey = canonical(section.title);
      if (laneKey === canonical("à faire")) todoMs += totalMs;
      if (laneKey === canonical("plus tard")) laterMs += totalMs;
    }
    const totalMs = todoMs + laterMs;
    this.remainingTimes = { todoMs, laterMs, totalMs };
    const values = { todo: todoMs, later: laterMs, total: totalMs };
    for (const [key, value] of Object.entries(values)) {
      const element = this.summaryValues.get(key);
      if (element) element.setText(this.plugin.formatCompactDuration(value));
    }
    this.updateSleepDisplay();
  }

  updateTimerControls() {
    for (const control of this.timerControls.values()) {
      this.plugin.updateTimerControl(control);
    }
    this.updateTotals();
  }

  renderInlineText(container, text) {
    const value = String(text || "");
    WIKI_LINK_PATTERN.lastIndex = 0;
    let cursor = 0;
    let match;
    while ((match = WIKI_LINK_PATTERN.exec(value))) {
      if (match.index > cursor) {
        container.appendText(value.slice(cursor, match.index));
      }
      const target = match[1].trim();
      const label = (match[2] || target).trim();
      const link = container.createEl("a", {
        text: label,
        cls: "internal-link",
        attr: { href: target },
      });
      link.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        void this.app.workspace.openLinkText(
          target,
          this.filePath,
          Boolean(event.ctrlKey || event.metaKey)
        );
      });
      cursor = match.index + match[0].length;
    }
    if (cursor < value.length) container.appendText(value.slice(cursor));
  }

  updateActions(sections) {
    if (this.visibilityAction) {
      const secondary = sections.length > 1 ? sections.slice(1) : sections;
      const allHidden = secondary.length > 0 && secondary.every((section) =>
        this.plugin.isLaneHidden(this.filePath, section)
      );
      const icon = allHidden ? "eye" : "eye-off";
      const label = allHidden
        ? "Afficher les colonnes secondaires"
        : "Masquer les colonnes secondaires";
      if (this.visibilityAction.dataset.iconName !== icon) {
        this.visibilityAction.replaceChildren();
        setIcon(this.visibilityAction, icon);
        this.visibilityAction.dataset.iconName = icon;
      }
      this.visibilityAction.setAttribute("aria-label", label);
      this.visibilityAction.setAttribute("title", label);
    }
  }

  async cycleSort() {
    const current = this.plugin.data.sortOrders[this.filePath] || "none";
    const next = current === "asc" ? "desc" : "asc";
    await this.setSortOrder(next);
  }

  async setSortOrder(order) {
    if (!this.filePath || !["asc", "desc"].includes(order)) return;
    if (this.plugin.data.sortOrders[this.filePath] === order) return;
    this.plugin.data.sortOrders[this.filePath] = order;
    await this.plugin.saveStore();
    await this.plugin.sortBoard(this.filePath, order);
  }

  async sortLane(section, order) {
    if (!this.filePath || !["asc", "desc"].includes(order)) return;
    // Le tableau n'est plus trié d'un bloc : son bouton ne doit plus l'affirmer.
    if (this.plugin.data.sortOrders[this.filePath]) {
      delete this.plugin.data.sortOrders[this.filePath];
      await this.plugin.saveStore();
      void this.render();
    }
    await this.plugin.sortBoard(this.filePath, order, section.key);
  }

  async toggleLane(section) {
    this.plugin.setLaneHidden(
      this.filePath,
      section,
      !this.plugin.isLaneHidden(this.filePath, section)
    );
    await this.plugin.saveStore();
    await this.render();
  }

  async toggleSecondaryLanes() {
    const file = this.plugin.getMarkdownFile(this.filePath);
    if (!file) return;
    const sections = this.plugin.parseBoard(await this.plugin.readFile(file));
    const secondary = sections.length > 1 ? sections.slice(1) : sections;
    if (secondary.length === 0) return;
    const allHidden = secondary.every((section) =>
      this.plugin.isLaneHidden(this.filePath, section)
    );
    for (const section of secondary) {
      this.plugin.setLaneHidden(this.filePath, section, !allHidden);
    }
    await this.plugin.saveStore();
    await this.render();
  }

  getCurrentCheckedKeys() {
    const keys = new Set();
    for (const section of this.sections) {
      for (const card of section.cards) {
        if (!card.checked) continue;
        const identity = this.identities.get(card.lineIndex);
        if (identity) keys.add(this.plugin.getCheckProfileCardKey(identity));
      }
    }
    return keys;
  }

  openProfilesMenu(event, renderPath, checkedKeys) {
    const profiles = [...this.plugin.getCheckProfiles(renderPath)]
      .sort((a, b) => a.name.localeCompare(b.name, "fr"));
    const menu = new Menu();
    const menuAnchor = (event?.clientX || event?.clientY)
      ? event
      : (() => {
          const r = event?.currentTarget?.getBoundingClientRect?.();
          return r ? { clientX: r.left, clientY: r.bottom + 4 } : event;
        })();

    if (profiles.length > 0) {
      for (const profile of profiles) {
        menu.addItem((item) =>
          item
            .setTitle(`${profile.name} (${profile.items.length})`)
            .setIcon("bookmark")
            .setChecked(this.plugin.isCheckProfileActive(profile, checkedKeys))
            .onClick(() => void this.plugin.applyCheckProfile(renderPath, profile))
        );
      }
      menu.addSeparator();
    }

    menu.addItem((item) =>
      item
        .setTitle("Enregistrer les cases cochées…")
        .setIcon("plus")
        .onClick(() => {
          new SaveProfileModal(this.app, this.plugin, {
            path: renderPath,
            checkedCount: checkedKeys.size,
          }).open();
        })
    );

    if (profiles.length > 0) {
      const openSubmenu = (clickEvent, buildItem) => {
        const sub = new Menu();
        for (const profile of profiles) sub.addItem((subItem) => buildItem(subItem, profile));
        const anchor = (clickEvent?.clientX || clickEvent?.clientY) ? clickEvent : menuAnchor;
        window.setTimeout(() => sub.showAtMouseEvent(anchor), 0);
      };
      menu.addItem((item) =>
        item
          .setTitle("Mettre à jour un profil…")
          .setIcon("refresh-cw")
          .onClick((clickEvent) => {
            openSubmenu(clickEvent, (subItem, profile) =>
              subItem
                .setTitle(profile.name)
                .setIcon("bookmark")
                .onClick(() => void this.plugin.saveCheckProfile(renderPath, profile.name))
            );
          })
      );
      menu.addItem((item) =>
        item
          .setTitle("Supprimer un profil…")
          .setIcon("trash-2")
          .setWarning(true)
          .onClick((clickEvent) => {
            openSubmenu(clickEvent, (subItem, profile) =>
              subItem
                .setTitle(profile.name)
                .setIcon("trash-2")
                .setWarning(true)
                .onClick(() => void this.plugin.deleteCheckProfile(renderPath, profile.name))
            );
          })
      );
    }

    menu.showAtMouseEvent(menuAnchor);
  }

  async openAddCard() {
    const file = this.plugin.getMarkdownFile(this.filePath);
    if (!file) return;
    const sections = this.plugin.parseBoard(await this.plugin.readFile(file));
    if (sections.length === 0) {
      new Notice("Ajoutez d’abord une colonne à cette note.");
      return;
    }
    new AddCardModal(this.app, this.plugin, {
      sourceView: this,
      sections,
      defaultLane: sections[0].title,
    }).open();
  }
}

class DueDateModal extends Modal {
  constructor(app, plugin, { path, card, identity, mode = "date" }) {
    super(app);
    this.plugin = plugin;
    this.path = path;
    this.card = card;
    this.identity = identity;
    this.mode = mode;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    const isDelay = this.mode === "delay";
    contentEl.createEl("h3", {
      text: isDelay ? "Délai avant « Terminé »" : "Date de la carte",
    });
    const input = contentEl.createEl("input", {
      cls: "tasks-kanban-due-input",
      attr: isDelay
        ? { type: "text", placeholder: "Jours, ex. 1", "aria-label": "Délai en jours" }
        : { type: "text", placeholder: "JJ-MM", "aria-label": "Date JJ-MM" },
    });
    input.value = isDelay
      ? (this.card.delayDays !== null ? String(this.card.delayDays) : "")
      : (this.card.dueDate?.token || "");
    if (!isDelay) {
      input.addEventListener("input", () => {
        input.value = formatDueDayMonthInput(input.value);
      });
    }
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") void this.submit(input.value);
    });
    const actions = contentEl.createDiv({ cls: "tasks-kanban-due-actions" });
    actions.createEl("button", { text: "Retirer" }).addEventListener("click", () => void this.submit(""));
    const save = actions.createEl("button", { text: "Enregistrer", cls: "mod-cta" });
    save.addEventListener("click", () => void this.submit(input.value));
    input.focus();
  }

  async submit(value) {
    const save = this.mode === "delay" ? "updateCardDelay" : "updateCardDate";
    const updated = await this.plugin[save](this.path, this.card, this.identity, value);
    if (updated) this.close();
  }

  onClose() {
    this.contentEl.empty();
  }
}

class MoveModal extends Modal {
  constructor(app, plugin, details) {
    super(app);
    this.plugin = plugin;
    this.details = details;
    this.boards = [];
    this.boardSelect = null;
    this.laneSelect = null;
    this.confirmButton = null;
  }

  onOpen() {
    const movingLane = this.details.mode === "lane";
    this.titleEl.setText(movingLane ? "Déplacer une colonne" : "Déplacer une carte");
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("p", {
      text: movingLane
        ? `Déplacer toutes les cartes de « ${this.details.section.title} ».`
        : `Déplacer « ${this.details.card.title} ».`,
    });

    const boardLabel = contentEl.createEl("label", { text: "Note de destination" });
    this.boardSelect = contentEl.createEl("select");
    boardLabel.setAttribute("for", "tasks-kanban-target-board");
    this.boardSelect.id = "tasks-kanban-target-board";
    this.boardSelect.createEl("option", { text: "Chargement…", value: "" });

    const laneLabel = contentEl.createEl("label", { text: "Colonne de destination" });
    this.laneSelect = contentEl.createEl("select");
    laneLabel.setAttribute("for", "tasks-kanban-target-lane");
    this.laneSelect.id = "tasks-kanban-target-lane";
    this.laneSelect.createEl("option", { text: "Choisir d’abord une note…", value: "" });

    this.confirmButton = contentEl.createEl("button", {
      text: "Déplacer",
      cls: "mod-cta",
      attr: { disabled: "true" },
    });
    this.boardSelect.addEventListener("change", () => void this.updateLanes());
    this.laneSelect.addEventListener("change", () => this.updateButton());
    this.confirmButton.addEventListener("click", () => void this.confirm());
    void this.loadBoards();
  }

  // Nom court de la note ; le dossier n'est ajouté que si deux notes portent le même nom.
  boardLabel(board, sourcePath) {
    const sameName = this.boards.filter((candidate) => candidate.basename === board.basename).length > 1;
    const folder = board.parent && board.parent.path !== "/" ? board.parent.path : "";
    const name = sameName && folder ? `${board.basename} (${folder})` : board.basename;
    return board.path === sourcePath ? `${name} — note actuelle` : name;
  }

  async loadBoards() {
    const sourcePath = this.details.sourceView.filePath;
    const others = await this.plugin.getDestinationBoards(sourcePath);
    const sourceFile = this.plugin.getMarkdownFile(sourcePath);
    this.boards = sourceFile ? [sourceFile, ...others] : others;
    this.boardSelect.replaceChildren();
    if (this.boards.length === 0) {
      this.boardSelect.createEl("option", { text: "Aucune note disponible", value: "" });
    }
    for (const board of this.boards) {
      this.boardSelect.createEl("option", { text: this.boardLabel(board, sourcePath), value: board.path });
    }
    if (this.boards[0]) {
      this.boardSelect.value = this.boards[0].path;
      await this.updateLanes();
      return;
    }
    this.updateButton();
  }

  async updateLanes() {
    this.laneSelect.replaceChildren();
    this.laneSelect.createEl("option", { text: "Chargement…", value: "" });
    this.laneSelect.disabled = true;
    this.updateButton();

    const board = this.boards.find((candidate) => candidate.path === this.boardSelect.value);
    if (!board) return;
    const content = await this.plugin.readFile(board);
    const sameBoard = board.path === this.details.sourceView.filePath;
    // Dans la même note, la colonne d'origine n'est pas une destination.
    const sections = this.plugin
      .parseBoard(content)
      .filter((section) => !sameBoard || section.key !== this.details.section?.key);
    const defaultLane = this.details.mode === "lane"
      ? this.details.section.title
      : DEFAULT_LANE;
    this.laneSelect.replaceChildren();
    if (sections.length === 0 && content.trim() === "") {
      this.laneSelect.createEl("option", { text: `Créer « ${defaultLane} »`, value: defaultLane });
    } else if (sections.length === 0) {
      this.laneSelect.createEl("option", { text: "Aucune autre colonne", value: "" });
    } else {
      if (sections.length > 1) {
        this.laneSelect.createEl("option", { text: "Choisir une colonne…", value: "" });
      }
      for (const section of sections) {
        this.laneSelect.createEl("option", { text: section.title, value: section.title });
      }
    }
    this.laneSelect.disabled = false;
    this.updateButton();
  }

  updateButton() {
    if (!this.confirmButton) return;
    this.confirmButton.disabled = !this.boardSelect?.value || !this.laneSelect?.value;
  }

  async confirm() {
    const targetPath = this.boardSelect.value;
    const targetLane = this.laneSelect.value;
    if (!targetPath || !targetLane) return;
    this.close();

    if (this.details.mode === "lane") {
      await this.plugin.moveLaneToBoard(
        this.details.sourceView.filePath,
        this.details.section,
        targetPath,
        targetLane
      );
    } else {
      await this.plugin.moveCardToBoard(
        this.details.sourceView.filePath,
        this.details.card,
        targetPath,
        targetLane
      );
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

class DeleteLaneModal extends Modal {
  constructor(app, plugin, details) {
    super(app);
    this.plugin = plugin;
    this.details = details;
  }

  onOpen() {
    const { contentEl } = this;
    const section = this.details.section;
    const cardCount = section.cards.length;
    this.titleEl.setText("Supprimer la liste");
    contentEl.empty();
    contentEl.createEl("p", {
      text: `Supprimer « ${section.title} » et ses ${cardCount} carte${cardCount > 1 ? "s" : ""} ?`,
    });
    contentEl.createEl("p", {
      text: "Cette action retirera toute la liste de la note Markdown.",
      cls: "tasks-kanban-modal-help",
    });
    const actions = contentEl.createDiv({ cls: "tasks-kanban-confirm-actions" });
    const cancel = actions.createEl("button", { text: "Annuler" });
    const confirm = actions.createEl("button", {
      text: "Supprimer",
      cls: "mod-warning tasks-kanban-confirm-delete",
    });
    cancel.addEventListener("click", () => this.close());
    confirm.addEventListener("click", () => void this.confirm());
  }

  async confirm() {
    const { sourceView, section } = this.details;
    this.close();
    await this.plugin.deleteLane(sourceView.filePath, section);
  }

  onClose() {
    this.contentEl.empty();
  }
}

class AddLaneModal extends Modal {
  constructor(app, plugin, details) {
    super(app);
    this.plugin = plugin;
    this.details = details;
    this.titleInput = null;
  }

  onOpen() {
    const { contentEl } = this;
    this.titleEl.setText("Nouvelle colonne");
    contentEl.empty();
    const titleLabel = contentEl.createEl("label", { text: "Nom de la colonne" });
    this.titleInput = contentEl.createEl("input", {
      attr: {
        type: "text",
        placeholder: "Ex. Plus tard",
        autocomplete: "off",
      },
    });
    this.titleInput.id = "tasks-kanban-new-lane-title";
    titleLabel.setAttribute("for", this.titleInput.id);
    contentEl.createEl("p", {
      text: "La colonne sera ajoutée à la note Kanban actuellement ouverte.",
      cls: "tasks-kanban-modal-help",
    });
    const buttons = contentEl.createDiv({ cls: "modal-button-container" });
    const cancel = buttons.createEl("button", { text: "Annuler" });
    const create = buttons.createEl("button", { text: "Ajouter", cls: "mod-cta" });
    cancel.addEventListener("click", () => this.close());
    create.addEventListener("click", () => void this.confirm());
    this.titleInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      void this.confirm();
    });
    this.titleInput.focus();
  }

  async confirm() {
    const created = await this.plugin.addLaneToBoard(
      this.details.sourceView.filePath,
      this.titleInput?.value || ""
    );
    if (created) this.close();
  }

  onClose() {
    this.contentEl.empty();
  }
}

class SaveProfileModal extends Modal {
  constructor(app, plugin, details) {
    super(app);
    this.plugin = plugin;
    this.details = details;
    this.nameInput = null;
  }

  onOpen() {
    const { contentEl } = this;
    const { path, checkedCount } = this.details;
    const existing = this.plugin.getCheckProfiles(path);
    this.titleEl.setText("Enregistrer un profil");
    contentEl.empty();
    contentEl.createEl("p", {
      text: checkedCount > 0
        ? `${checkedCount} case${checkedCount > 1 ? "s" : ""} actuellement cochée${checkedCount > 1 ? "s" : ""} dans cette liste.`
        : "Aucune case n’est cochée actuellement : ce profil décochera tout.",
    });
    const label = contentEl.createEl("label", { text: "Nom du profil" });
    this.nameInput = contentEl.createEl("input", {
      attr: {
        type: "text",
        list: "tasks-kanban-profile-names",
        placeholder: "Ex. Week-end, Camping, Soirée…",
        autocomplete: "off",
      },
    });
    this.nameInput.id = "tasks-kanban-profile-name";
    label.setAttribute("for", this.nameInput.id);
    const datalist = contentEl.createEl("datalist", {
      attr: { id: "tasks-kanban-profile-names" },
    });
    for (const profile of existing) {
      datalist.createEl("option", { value: profile.name });
    }
    contentEl.createEl("p", {
      text: "Si un profil porte déjà ce nom, il sera mis à jour avec les cases cochées actuelles.",
      cls: "tasks-kanban-modal-help",
    });
    const actions = contentEl.createDiv({ cls: "tasks-kanban-confirm-actions" });
    const cancel = actions.createEl("button", { text: "Annuler" });
    const save = actions.createEl("button", { text: "Enregistrer", cls: "mod-cta" });
    cancel.addEventListener("click", () => this.close());
    save.addEventListener("click", () => void this.confirm());
    this.nameInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      void this.confirm();
    });
    this.nameInput.focus();
  }

  async confirm() {
    const saved = await this.plugin.saveCheckProfile(
      this.details.path,
      this.nameInput?.value || ""
    );
    if (saved) this.close();
  }

  onClose() {
    this.contentEl.empty();
  }
}

class MoveBoardModal extends Modal {
  constructor(app, plugin, details) {
    super(app);
    this.plugin = plugin;
    this.details = details;
    this.folderInput = null;
  }

  onOpen() {
    const { contentEl } = this;
    const file = this.plugin.getMarkdownFile(this.details.sourceView.filePath);
    this.titleEl.setText("Déplacer le tableau");
    contentEl.empty();
    const label = contentEl.createEl("label", { text: "Dossier de destination" });
    this.folderInput = contentEl.createEl("input", {
      attr: {
        type: "text",
        list: "tasks-kanban-board-folders",
        placeholder: "Dossier ou laisser vide pour la racine",
        autocomplete: "off",
      },
    });
    this.folderInput.id = "tasks-kanban-board-folder";
    label.setAttribute("for", this.folderInput.id);
    this.folderInput.value = file?.parent?.path || "";
    const folders = contentEl.createEl("datalist", { attr: { id: "tasks-kanban-board-folders" } });
    folders.createEl("option", { value: "", text: "Racine du coffre" });
    for (const folder of this.app.vault.getAllFolders().sort((a, b) => a.path.localeCompare(b.path, "fr"))) {
      folders.createEl("option", { value: folder.path });
    }
    contentEl.createEl("p", {
      text: "Les liens Obsidian vers ce tableau sont conservés et les minuteurs de ses cartes suivent le déplacement.",
      cls: "tasks-kanban-modal-help",
    });
    const buttons = contentEl.createDiv({ cls: "modal-button-container" });
    const cancel = buttons.createEl("button", { text: "Annuler" });
    const move = buttons.createEl("button", { text: "Déplacer", cls: "mod-cta" });
    cancel.addEventListener("click", () => this.close());
    move.addEventListener("click", () => void this.confirm());
    this.folderInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      void this.confirm();
    });
    this.folderInput.focus();
    this.folderInput.select();
  }

  async confirm() {
    const moved = await this.plugin.moveBoard(this.details.sourceView.filePath, this.folderInput?.value || "");
    if (moved) this.close();
  }

  onClose() {
    this.contentEl.empty();
  }
}

class AddCardModal extends Modal {
  constructor(app, plugin, details) {
    super(app);
    this.plugin = plugin;
    this.details = details;
    this.titleInput = null;
    this.durationInput = null;
    this.laneSelect = null;
  }

  onOpen() {
    this.titleEl.setText("Ajouter une carte");
    const { contentEl } = this;
    contentEl.empty();

    const titleLabel = contentEl.createEl("label", { text: "Carte" });
    this.titleInput = contentEl.createEl("input", {
      attr: {
        type: "text",
        placeholder: "Ex. Appeler le médecin ou [[Note liée]]",
        autocomplete: "off",
      },
    });
    this.titleInput.id = "tasks-kanban-new-card-title";
    titleLabel.setAttribute("for", this.titleInput.id);

    const laneLabel = contentEl.createEl("label", { text: "Colonne" });
    this.laneSelect = contentEl.createEl("select");
    this.laneSelect.id = "tasks-kanban-new-card-lane";
    laneLabel.setAttribute("for", this.laneSelect.id);
    for (const section of this.details.sections || []) {
      this.laneSelect.createEl("option", {
        text: section.title,
        value: section.title,
      });
    }
    this.laneSelect.value = this.details.defaultLane || this.details.sections?.[0]?.title || "";

    const durationLabel = contentEl.createEl("label", { text: "Durée estimée" });
    this.durationInput = contentEl.createEl("input", {
      attr: {
        type: "text",
        value: "1:00",
        placeholder: "H:MM ou H:MM:SS",
        inputmode: "numeric",
      },
    });
    this.durationInput.id = "tasks-kanban-new-card-duration";
    durationLabel.setAttribute("for", this.durationInput.id);
    contentEl.createEl("p", {
      text: "Les liens [[…]] saisis ici resteront directement cliquables dans la carte.",
      cls: "tasks-kanban-modal-help",
    });

    const buttons = contentEl.createDiv({ cls: "modal-button-container" });
    const cancel = buttons.createEl("button", { text: "Annuler" });
    const add = buttons.createEl("button", { text: "Ajouter", cls: "mod-cta" });
    cancel.addEventListener("click", () => this.close());
    add.addEventListener("click", () => void this.confirm());
    this.titleInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void this.confirm();
      }
    });
    this.titleInput.focus();
  }

  async confirm() {
    const title = this.titleInput?.value || "";
    const lane = this.laneSelect?.value || "";
    const duration = this.durationInput?.value || "";
    if (!title.trim() || !lane) {
      new Notice("Indiquez un titre et une colonne.");
      return;
    }
    const added = await this.plugin.addCardToBoard(
      this.details.sourceView.filePath,
      lane,
      title,
      duration
    );
    if (added) this.close();
  }

  onClose() {
    this.contentEl.empty();
  }
}

class SnoozeModal extends Modal {
  constructor(app, plugin, card, onChoose) {
    super(app);
    this.plugin = plugin;
    this.card = card;
    this.onChoose = onChoose;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: `Reporter « ${this.card.title.replace(WIKI_LINK_PATTERN, "$2")} »` });
    contentEl.createEl("label", { text: "Pendant (H:MM)" });
    const duration = contentEl.createEl("input", {
      attr: { type: "text", inputmode: "numeric", placeholder: "1:30", "aria-label": "Durée du report" },
    });
    contentEl.createEl("label", { text: "ou jusqu’à" });
    const clock = contentEl.createEl("input", { attr: { type: "time", "aria-label": "Heure de retour" } });
    const submit = () => {
      let until = null;
      if (clock.value) {
        const [hours, minutes] = clock.value.split(":").map(Number);
        const date = new Date();
        date.setHours(hours, minutes, 0, 0);
        if (date.getTime() <= Date.now()) date.setDate(date.getDate() + 1);
        until = date.getTime();
      } else {
        const milliseconds = this.plugin.parseDurationInput(duration.value);
        if (milliseconds > 0) until = Date.now() + milliseconds;
      }
      if (until === null) {
        new Notice("Indiquez une durée (par exemple 1:30) ou une heure de retour.");
        return;
      }
      this.close();
      this.onChoose(until);
    };
    for (const input of [duration, clock]) {
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") submit();
      });
    }
    const actions = contentEl.createDiv({ cls: "tasks-kanban-due-actions" });
    actions.createEl("button", { text: "Reporter", cls: "mod-cta" }).addEventListener("click", submit);
    duration.focus();
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = class TasksKanbanPlugin extends Plugin {
  async onload() {
    const saved = (await this.loadData()) || {};
    const legacyStore = this.app.plugins?.getPlugin?.("kanban-task-timer")?.store || {};
    const savedSleep = saved.sleepSettings && typeof saved.sleepSettings === "object"
      ? saved.sleepSettings
      : {};
    const savedSleepDuration = Number(savedSleep.durationMinutes);
    const savedWakeTime = String(savedSleep.wakeTime || "");
    this.data = {
      version: 2,
      hiddenLanes: saved.hiddenLanes && typeof saved.hiddenLanes === "object" ? saved.hiddenLanes : {},
      sortOrders: saved.sortOrders && typeof saved.sortOrders === "object" ? saved.sortOrders : {},
      checkProfiles: this.normalizeCheckProfiles(saved.checkProfiles),
      sleepSettings: {
        durationMinutes: Number.isFinite(savedSleepDuration)
          ? Math.min(24 * 60, Math.max(0, Math.round(savedSleepDuration)))
          : 8 * 60,
        wakeTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(savedWakeTime) ? savedWakeTime : "07:00",
      },
      timers: {
        ...(legacyStore.timers && typeof legacyStore.timers === "object" ? legacyStore.timers : {}),
        ...(saved.timers && typeof saved.timers === "object" ? saved.timers : {}),
      },
      forcedStarts: {
        ...(legacyStore.forcedStarts && typeof legacyStore.forcedStarts === "object" ? legacyStore.forcedStarts : {}),
        ...(saved.forcedStarts && typeof saved.forcedStarts === "object" ? saved.forcedStarts : {}),
      },
    };
    this.views = new Set();
    this.boardTasks = new Map();
    this.boardTaskLoads = new Map();
    this.sublistMarkers = new Map();
    this.fileProcessQueues = new Map();
    this.saveQueued = null;
    this.autoOpenToken = 0;
    this.dragState = null;

    this.registerView(VIEW_TYPE, (leaf) => {
      const view = new TaskKanbanView(leaf, this);
      this.views.add(view);
      return view;
    });
    this.registerLeafViewInterceptor();

    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        void this.autoOpenBoardFile(file, this.app.workspace.activeLeaf);
      })
    );
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        void this.autoOpenBoardFile(leaf?.view?.file, leaf);
      })
    );
    this.registerEvent(
      this.app.workspace.on("layout-ready", () => {
        void this.autoOpenActiveBoard();
      })
    );

    this.addCommand({
      id: "close-duplicate-boards",
      name: "Fermer les onglets Kanban en double",
      callback: () => {
        const closed = this.closeDuplicateBoardLeaves();
        new Notice(closed > 0
          ? `${closed} onglet(s) en double ferme(s).`
          : "Aucun onglet en double.");
      },
    });

    this.addCommand({
      id: "open-active-file",
      name: "Ouvrir la note active dans Tâches Kanban",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        const available = file instanceof TFile && file.extension === "md";
        if (!checking && available) void this.openBoard(file.path);
        return available;
      },
    });

    this.addCommand({
      id: "uncheck-all-cards",
      name: "Tout décocher (décocher toutes les cases)",
      checkCallback: (checking) => {
        const path = this.getActiveNoDurationBoardPath();
        if (!path) return false;
        if (!checking) void this.uncheckAllCards(path);
        return true;
      },
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFile) || file.extension !== "md") return;
        menu.addItem((item) =>
          item
            .setTitle("Ouvrir dans Tâches Kanban")
            .setIcon("layout-dashboard")
            .onClick(() => void this.openBoard(file.path))
        );
      })
    );

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (!(file instanceof TFile) || file.extension !== "md") return;
        this.boardTasks.delete(file.path);
        this.sublistMarkers.delete(file.path);
        for (const view of this.views) {
          if (view.filePath === file.path) void view.render();
          else view.updateTimerControls();
        }
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (this.migrateCheckProfilesPath(oldPath, file.path)) {
          this.queueSave(true);
        }
        for (const view of this.views) {
          if (view.filePath === oldPath) {
            view.filePath = file.path;
            void view.render();
          }
        }
      })
    );

    this.addRibbonIcon("layout-dashboard", "Ouvrir la note active dans Tâches Kanban", () => {
      const file = this.app.workspace.getActiveFile();
      if (file?.extension === "md") void this.openBoard(file.path);
      else new Notice("Sélectionnez une note Markdown.");
    });

    this.registerInterval(
      window.setInterval(() => {
        for (const view of this.views) view.updateTimerControls();
      }, 1000)
    );

    this.startSnoozeWatch();

    void this.autoOpenActiveBoard();
  }

  onunload() {
    this.clearCardDrag();
    if (this.saveQueued) window.clearTimeout(this.saveQueued);
    this.views.clear();
    void this.saveData(this.data);
  }

  // --- cartes reportées -------------------------------------------------------
  // L'heure de retour est dans la note. Plusieurs appareils peuvent la voir : le
  // PC agit d'abord, l'onglet de lastseen.tools puis le téléphone ensuite, pour
  // ne pas déplacer deux fois la même carte avant que la synchro soit passée.
  startSnoozeWatch() {
    this.snoozeIndex = new Map();
    this.snoozeBusy = false;
    const mobile = Boolean(Platform?.isMobile);
    this.snoozeDelayMs = mobile ? 90 * SECOND : this.app.isLastseenTools ? 8 * SECOND : 0;
    const settleMs = mobile ? 45 * SECOND : 20 * SECOND;
    this.snoozeReadyAt = Date.now() + settleMs;
    this.snoozeLastTick = Date.now();
    const index = async (file) => {
      if (!(file instanceof TFile) || file.extension !== "md") return;
      try {
        this.indexSnoozes(file.path, await this.readFile(file));
      } catch (_error) {
        this.snoozeIndex.delete(file.path);
      }
    };
    this.app.workspace.onLayoutReady(() => {
      for (const file of this.app.vault.getMarkdownFiles()) void index(file);
      this.registerEvent(this.app.vault.on("create", (file) => void index(file)));
    });
    this.registerEvent(this.app.vault.on("modify", (file) => void index(file)));
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        this.snoozeIndex.delete(oldPath);
        void index(file);
      })
    );
    this.registerInterval(
      window.setInterval(() => {
        const now = Date.now();
        // Réveil après une veille : laisser d'abord la synchro rapporter les changements.
        if (now - this.snoozeLastTick > 3 * MINUTE) this.snoozeReadyAt = now + settleMs;
        this.snoozeLastTick = now;
        if (now >= this.snoozeReadyAt) void this.checkSnoozes(now);
      }, 5 * SECOND)
    );
  }

  indexSnoozes(path, content) {
    let earliest = Infinity;
    if (SNOOZE_PATTERN.test(content)) {
      for (const section of this.parseBoard(content)) {
        for (const card of section.cards) {
          if (card.snoozeUntil !== null) earliest = Math.min(earliest, card.snoozeUntil);
        }
      }
    }
    if (Number.isFinite(earliest)) this.snoozeIndex.set(path, earliest);
    else this.snoozeIndex.delete(path);
  }

  async checkSnoozes(now = Date.now()) {
    if (this.snoozeBusy) return;
    this.snoozeBusy = true;
    try {
      for (const [path, until] of [...this.snoozeIndex]) {
        if (until + this.snoozeDelayMs <= now) await this.returnSnoozedCards(path);
      }
    } catch (error) {
      console.error("Tâches Kanban: retour d'une carte reportée impossible", error);
    } finally {
      this.snoozeBusy = false;
    }
  }

  findLane(sections, name) {
    return sections.find((section) => canonical(section.title) === name) || null;
  }

  canSnooze(sections) {
    return Boolean(this.findLane(sections, SNOOZE_LANE) && this.findLane(sections, SNOOZE_RETURN_LANE));
  }

  // Place une ligne dans une colonne en respectant son tri : celui du tableau,
  // sinon celui que la colonne montre déjà ; sans tri, en fin de colonne.
  insertLineInLane(lines, path, laneName, line) {
    const section = this.findLane(this.parseBoard(lines.join("\n")), laneName);
    if (!section) return false;
    const now = Date.now();
    const values = section.cards.map((card) => this.cardSortValue(path, card, now));
    let order = this.data.sortOrders[path];
    if (!order && values.some((value) => value !== values[0])) {
      if (values.every((value, index) => index === 0 || value >= values[index - 1])) order = "asc";
      else if (values.every((value, index) => index === 0 || value <= values[index - 1])) order = "desc";
    }
    let insertAt = section.end;
    while (insertAt > section.start + 1 && lines[insertAt - 1].trim() === "") insertAt -= 1;
    if (order) {
      const value = this.cardSortValue(path, parseCardLine(line), now);
      const next = values.findIndex((other) => (order === "desc" ? other < value : other > value));
      if (next >= 0) insertAt = section.cards[next].lineIndex;
    }
    lines.splice(insertAt, 0, line);
    return true;
  }

  async snoozeCard(path, card, identity, until) {
    const file = this.getMarkdownFile(path);
    if (!file || !card || !Number.isFinite(until)) return;
    // Une tâche reportée ne doit pas continuer à décompter.
    const timer = this.data.timers[identity?.key];
    if (timer?.running && !identity.sublistPath) {
      await this.pauseTimerRef({ ...identity, boardPath: path, timer });
    }
    const token = formatSnoozeToken(Math.ceil(until / MINUTE) * MINUTE);
    let changed = false;
    const result = await this.processFile(file, (content) => {
      changed = false;
      const lines = content.split(/\r?\n/);
      const sections = this.parseBoard(content);
      if (!this.canSnooze(sections)) return content;
      const index = lines[card.lineIndex] === card.rawLine
        ? card.lineIndex
        : this.parseBoardTasks(content, path).find((task) => task.key === identity?.key)?.lineIndex ?? -1;
      const parsed = parseCardLine(lines[index], index);
      if (!parsed) return content;
      const line = buildCardLine({ ...parsed, snoozeToken: token }, parsed.dueToken, parsed.delayToken);
      const later = this.findLane(sections, SNOOZE_LANE);
      if (index > later.start && index < later.end) {
        lines[index] = line;
      } else {
        lines.splice(index, 1);
        if (!this.insertLineInLane(lines, path, SNOOZE_LANE, line)) return content;
      }
      changed = true;
      return lines.join(content.includes("\r\n") ? "\r\n" : "\n");
    });
    if (!changed) {
      new Notice("La carte n’est plus disponible.");
      return;
    }
    this.indexSnoozes(path, result);
    this.boardTasks.delete(path);
    this.refreshViews(path);
    new Notice(`Reportée : retour dans « À faire » ${formatSnoozeTime(Math.ceil(until / MINUTE) * MINUTE)}.`);
  }

  // Sans onlyCard : toutes les cartes dont l'heure est passée. Avec : celle-là, tout de suite.
  async returnSnoozedCards(path, onlyCard = null) {
    const file = this.getMarkdownFile(path);
    if (!file) {
      this.snoozeIndex.delete(path);
      return;
    }
    const now = Date.now();
    let returned = [];
    const result = await this.processFile(file, (content) => {
      returned = [];
      const lines = content.split(/\r?\n/);
      const only = onlyCard ? this.locateCardLine(content, onlyCard) : -1;
      if (onlyCard && only < 0) return content;
      let touched = false;
      for (;;) {
        const sections = this.parseBoard(lines.join("\n"));
        let due = null;
        let lane = null;
        for (const section of sections) {
          due = section.cards.find((card) =>
            card.snoozeUntil !== null && (onlyCard ? card.lineIndex === only : card.snoozeUntil <= now)
          );
          if (due) {
            lane = section;
            break;
          }
        }
        if (!due) break;
        touched = true;
        const line = buildCardLine({ ...due, snoozeToken: "" }, due.dueToken, due.delayToken);
        // Cochée ou déjà sortie de « Plus tard » entre-temps : elle reste où elle est.
        if (due.checked || canonical(lane.title) !== SNOOZE_LANE || !this.canSnooze(sections)) {
          lines[due.lineIndex] = line;
        } else {
          lines.splice(due.lineIndex, 1);
          this.insertLineInLane(lines, path, SNOOZE_RETURN_LANE, line);
          returned.push(due.title.replace(WIKI_LINK_PATTERN, "$2"));
        }
        if (onlyCard) break;
      }
      return touched ? lines.join(content.includes("\r\n") ? "\r\n" : "\n") : content;
    });
    this.indexSnoozes(path, result);
    this.boardTasks.delete(path);
    this.refreshViews(path);
    for (const title of returned) new Notice(`⏰ « ${title} » est de retour dans « À faire ».`, 10000);
  }

  beginCardDrag(details) {
    this.clearCardDrag();
    this.dragState = details;
  }

  clearCardDrag() {
    const drag = this.dragState;
    if (drag?.element?.isConnected) drag.element.classList.remove("is-dragging");
    this.dragState = null;
    for (const view of this.views || []) view.clearDropIndicator();
  }

  async autoOpenActiveBoard() {
    await this.autoOpenBoardFile(this.app.workspace.getActiveFile());
  }

  registerLeafViewInterceptor() {
    const prototype = WorkspaceLeaf?.prototype;
    const original = prototype?.setViewState;
    if (typeof original !== "function") return;

    const plugin = this;
    const patched = function (viewState, ...args) {
      let nextState = viewState;
      const sourcePath = viewState?.state?.file;
      const sourceType = viewState?.type;
      if ((sourceType === "markdown" || sourceType === "kanban") && sourcePath) {
        const path = normalizePath(sourcePath);
        const frontmatter = plugin.app.metadataCache.getCache(path)?.frontmatter;
        const kanbanMarker = String(frontmatter?.["kanban-plugin"] || "").toLowerCase();
        const tasksMarker = String(frontmatter?.["tasks-kanban"] || "").toLowerCase();
        if (kanbanMarker === "board" || kanbanMarker === "basic" || tasksMarker === "board") {
          nextState = {
            ...viewState,
            type: VIEW_TYPE,
            state: {
              ...viewState.state,
              filePath: path,
            },
          };
        }
      }
      return original.call(this, nextState, ...args);
    };

    prototype.setViewState = patched;
    this.register(() => {
      if (prototype.setViewState === patched) prototype.setViewState = original;
    });
  }

  // Chemin affiche par une feuille, lisible meme quand la vue est differee
  // (Obsidian 1.7+ ne construit pas la vue des onglets en arriere-plan).
  leafFilePath(leaf) {
    const state = leaf?.getViewState?.()?.state || {};
    return normalizePath(state.filePath || state.file || leaf?.view?.filePath || "");
  }

  findBoardLeaf(path) {
    const target = normalizePath(path || "");
    if (!target) return null;
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (this.leafFilePath(leaf) === target) return leaf;
    }
    return null;
  }

  // Declenche par file-open et active-leaf-change, soit deux fois par clic.
  // Ne cree jamais de feuille : l'intercepteur setViewState a normalement deja
  // converti la feuille sur place, et on se contente de rattraper les cas ou il
  // n'a pas pu (note ouverte avant le chargement du plugin, par exemple).
  async autoOpenBoardFile(file, leaf = null) {
    if (!(file instanceof TFile) || file.extension !== "md") return;
    const target = leaf || this.app.workspace.activeLeaf;
    if (!target) return;

    const state = target.getViewState?.();
    if (!state || state.type === VIEW_TYPE) return;
    if (state.type !== "markdown" && state.type !== "kanban") return;

    const token = ++this.autoOpenToken;
    const content = await this.readFile(file);
    if (token !== this.autoOpenToken || !this.isBoardContent(content)) return;

    // La feuille a pu changer pendant la lecture : on revalide avant d'ecrire.
    const currentState = target.getViewState?.();
    if (currentState?.type === VIEW_TYPE) return;
    if (this.leafFilePath(target) !== file.path) return;

    await target.setViewState({
      type: VIEW_TYPE,
      state: { file: file.path, filePath: file.path },
      active: true,
    });
  }

  // Utilise uniquement par les actions explicites (ruban, palette, menu
  // contextuel, ouverture d'une sous-liste).
  async openBoard(path) {
    const file = this.getMarkdownFile(path);
    if (!file) {
      new Notice("La note sélectionnée n’est pas disponible.");
      return;
    }

    const existing = this.findBoardLeaf(file.path);
    if (existing) {
      this.app.workspace.revealLeaf(existing);
      return;
    }

    // Si la feuille active affiche deja cette note (en Markdown), on la convertit
    // sur place ; sinon on prend la feuille active courante. Dans les deux cas,
    // aucun nouvel onglet n'est cree.
    const activeLeaf = this.app.workspace.activeLeaf;
    const reuseActive = activeLeaf
      && activeLeaf.getRoot?.() === this.app.workspace.rootSplit
      && this.leafFilePath(activeLeaf) === file.path;
    const leaf = reuseActive ? activeLeaf : this.app.workspace.getLeaf(false);
    await leaf.setViewState({
      type: VIEW_TYPE,
      state: { file: file.path, filePath: file.path },
      active: true,
    });
    this.app.workspace.revealLeaf(leaf);
  }

  // Ferme les onglets Kanban qui affichent une note deja ouverte ailleurs.
  closeDuplicateBoardLeaves() {
    const seen = new Set();
    const duplicates = [];
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const path = this.leafFilePath(leaf);
      if (!path) continue;
      if (seen.has(path)) duplicates.push(leaf);
      else seen.add(path);
    }
    for (const leaf of duplicates) leaf.detach();
    return duplicates.length;
  }

  getMarkdownFile(path) {
    const file = this.app.vault.getAbstractFileByPath(normalizePath(path || ""));
    return file instanceof TFile && file.extension === "md" ? file : null;
  }

  async readFile(file) {
    return this.app.vault.cachedRead(file);
  }

  async saveStore() {
    await this.saveData(this.data);
  }

  queueSave(immediate = false) {
    if (this.saveQueued) {
      window.clearTimeout(this.saveQueued);
      this.saveQueued = null;
    }
    if (immediate) {
      void this.saveStore();
      return;
    }
    this.saveQueued = window.setTimeout(() => {
      this.saveQueued = null;
      void this.saveStore();
    }, 300);
  }

  getSleepSettings() {
    if (!this.data.sleepSettings || typeof this.data.sleepSettings !== "object") {
      this.data.sleepSettings = { durationMinutes: 8 * 60, wakeTime: "07:00" };
    }
    const durationMinutes = Number(this.data.sleepSettings.durationMinutes);
    this.data.sleepSettings.durationMinutes = Number.isFinite(durationMinutes)
      ? Math.min(24 * 60, Math.max(0, Math.round(durationMinutes)))
      : 8 * 60;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(this.data.sleepSettings.wakeTime || ""))) {
      this.data.sleepSettings.wakeTime = "07:00";
    }
    return this.data.sleepSettings;
  }

  updateSleepSettings(values = {}) {
    const settings = this.getSleepSettings();
    if (Number.isFinite(Number(values.durationMinutes))) {
      settings.durationMinutes = Math.min(24 * 60, Math.max(0, Math.round(Number(values.durationMinutes))));
    }
    if (typeof values.wakeTime === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(values.wakeTime)) {
      settings.wakeTime = values.wakeTime;
    }
    this.queueSave(true);
  }

  formatClock(date = new Date()) {
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }

  formatSleepDuration(durationMinutes) {
    const totalMinutes = Math.max(0, Math.round(Number(durationMinutes) || 0));
    return `${Math.floor(totalMinutes / 60)}:${String(totalMinutes % 60).padStart(2, "0")}`;
  }

  parseSleepDuration(value) {
    const match = String(value || "").trim().match(/^(\d{1,2}):([0-5]\d)$/);
    if (!match) return null;
    const durationMinutes = Number(match[1]) * 60 + Number(match[2]);
    return durationMinutes <= 24 * 60 ? durationMinutes : null;
  }

  parseWakeTime(value) {
    const match = String(value || "").trim().match(/^(0\d|1\d|2[0-3]):([0-5]\d)$/);
    return match ? `${match[1]}:${match[2]}` : null;
  }

  calculateBedtime(durationMinutes, wakeTime) {
    const normalizedWake = this.parseWakeTime(wakeTime);
    if (!normalizedWake) return "—";
    const [hours, minutes] = normalizedWake.split(":").map(Number);
    const total = (hours * 60 + minutes - Math.max(0, Number(durationMinutes) || 0) + 24 * 60) % (24 * 60);
    return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
  }

  getSleepBedtimeDate(durationMinutes, wakeTime, now = new Date()) {
    const normalizedWake = this.parseWakeTime(wakeTime);
    if (!normalizedWake) return new Date(now.getTime());
    const [hours, minutes] = normalizedWake.split(":").map(Number);
    const bedtime = new Date(now.getTime());
    bedtime.setHours(hours, minutes, 0, 0);
    if (bedtime <= now) bedtime.setDate(bedtime.getDate() + 1);
    bedtime.setMinutes(bedtime.getMinutes() - Math.max(0, Number(durationMinutes) || 0));
    return bedtime;
  }

  getCardIdentity(boardPath, card, occurrences = new Map()) {
    const stableText = card?.stableText || timerStableText(card?.title);
    const baseKey = `${boardPath}::${stableText}`;
    const occurrence = (occurrences.get(baseKey) || 0) + 1;
    occurrences.set(baseKey, occurrence);
    const linkedPath = this.getLinkedBoardPath(card?.rawBody || card?.title || "", boardPath);
    return {
      key: `${baseKey}::${occurrence}`,
      stableText,
      occurrence,
      durationMs: Number.isFinite(Number(card?.durationMs)) ? Number(card.durationMs) : 0,
      // Une liste sans durée ne pilote pas la carte parente, qui garde sa propre durée.
      sublistPath: this.isNoDurationBoard(linkedPath) ? "" : linkedPath,
    };
  }

  getTimerKey(boardPath, card, occurrence = 1) {
    const stableText = card?.stableText || timerStableText(card?.title);
    return `${boardPath}::${stableText}::${Number(occurrence) || 1}`;
  }

  getTimer(key, durationMs) {
    const normalizedDuration = Math.max(0, Number(durationMs) || 0);
    let timer = this.data.timers[key];
    if (!timer || typeof timer !== "object") {
      timer = {
        durationMs: normalizedDuration,
        elapsedMs: 0,
        startedAt: null,
        running: false,
        resetDurationMs: normalizedDuration,
      };
      this.data.timers[key] = timer;
      this.queueSave();
      return timer;
    }

    timer.durationMs = Math.max(0, Number(timer.durationMs) || normalizedDuration);
    timer.elapsedMs = Math.max(0, Number(timer.elapsedMs) || 0);
    timer.running = Boolean(timer.running);
    timer.startedAt = Number.isFinite(Number(timer.startedAt)) ? Number(timer.startedAt) : null;
    if (!Number.isFinite(Number(timer.resetDurationMs)) || Number(timer.resetDurationMs) <= 0) {
      timer.resetDurationMs = normalizedDuration || timer.durationMs;
    }
    if (!timer.running && timer.elapsedMs === 0 && timer.durationMs !== normalizedDuration) {
      timer.durationMs = normalizedDuration;
      this.queueSave();
    }
    return timer;
  }

  currentElapsed(timer, now = Date.now()) {
    if (!timer) return 0;
    const active = timer.running && Number.isFinite(Number(timer.startedAt))
      ? Math.max(0, now - Number(timer.startedAt))
      : 0;
    return Math.max(0, Number(timer.elapsedMs) || 0) + active;
  }

  formatTimerDuration(milliseconds) {
    const totalSeconds = Math.max(0, Math.ceil((Number(milliseconds) || 0) / SECOND));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }

  formatCardDuration(milliseconds) {
    const value = Number(milliseconds) || 0;
    const overtime = value < 0;
    const totalSeconds = Math.max(0, Math.ceil(Math.abs(value) / SECOND));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const prefix = overtime ? "+" : "";
    if (seconds === 0) return `${prefix}${hours}:${String(minutes).padStart(2, "0")}`;
    return `${prefix}${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }

  formatCompactDuration(milliseconds) {
    const totalMinutes = Math.max(0, Math.ceil((Number(milliseconds) || 0) / MINUTE));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours === 0) return `${minutes} min`;
    if (minutes === 0) return `${hours} h`;
    return `${hours} h ${minutes} min`;
  }

  isDoneLane(title) {
    const value = canonical(title);
    return value === "termine" || value === "terminees" || value === "fait" ||
      value === "faits" || value === "done" || value === "archive";
  }

  parseBoardTasks(content, boardPath = "") {
    const tasks = [];
    const occurrences = new Map();
    for (const section of this.parseBoard(content)) {
      for (const card of section.cards) {
        const identity = this.getCardIdentity(boardPath, card, occurrences);
        tasks.push({
          ...card,
          key: identity.key,
          stableText: identity.stableText,
          occurrence: identity.occurrence,
          completed: card.checked,
          laneTitle: canonical(section.title),
          sublistPath: identity.sublistPath,
        });
      }
    }
    return tasks;
  }

  async ensureBoardTasks(boardPath, content) {
    if (!boardPath) return;
    if (typeof content === "string") {
      this.boardTasks.set(boardPath, this.parseBoardTasks(content, boardPath));
      this.sublistMarkers.set(boardPath, /^kanban-task-timer-sublist:\s*true\s*$/im.test(content));
      return;
    }
    if (this.boardTasks.has(boardPath)) return;
    if (this.boardTaskLoads.has(boardPath)) {
      await this.boardTaskLoads.get(boardPath);
      return;
    }
    const file = this.getMarkdownFile(boardPath);
    if (!file) return;
    const load = this.readFile(file)
      .then((value) => this.ensureBoardTasks(boardPath, value))
      .catch((error) => {
        console.error("Tâches Kanban: impossible de lire la note liée", error);
      })
      .finally(() => this.boardTaskLoads.delete(boardPath));
    this.boardTaskLoads.set(boardPath, load);
    await load;
  }

  isSublistBoard(path) {
    if (!path) return false;
    if (this.sublistMarkers.has(path)) return this.sublistMarkers.get(path);
    const file = this.getMarkdownFile(path);
    const frontmatter = file && this.app.metadataCache?.getFileCache?.(file)?.frontmatter;
    const marker = frontmatter?.["kanban-task-timer-sublist"];
    const result = marker === true || String(marker || "").toLowerCase() === "true";
    this.sublistMarkers.set(path, result);
    return result;
  }

  getActiveNoDurationBoardPath() {
    const activeView = this.app.workspace.getActiveViewOfType?.(TaskKanbanView) ||
      (this.app.workspace.activeLeaf?.view instanceof TaskKanbanView
        ? this.app.workspace.activeLeaf.view
        : null);
    const path = activeView?.filePath || this.app.workspace.getActiveFile()?.path || "";
    return this.isNoDurationBoard(path) ? path : "";
  }

  isNoDurationBoard(path) {
    if (!path) return false;
    const file = this.getMarkdownFile(path);
    const frontmatter = file && this.app.metadataCache?.getFileCache?.(file)?.frontmatter;
    const marker = frontmatter?.["tasks-kanban-sans-duree"];
    return marker === true || String(marker || "").toLowerCase() === "true";
  }

  hasNoDuration(boardPath, identity) {
    return this.isNoDurationBoard(boardPath);
  }

  calculateRemainingForCard(card, identity, now = Date.now()) {
    if (!card || card.checked || !identity || this.isDoneLane(identity.sectionTitle)) return 0;
    if (identity.sublistPath) {
      const aggregate = this.calculateBoardAggregate(identity.sublistPath, now);
      return aggregate === null
        ? Math.max(0, identity.durationMs)
        : Math.max(0, aggregate.differenceMs);
    }
    const timer = this.getTimer(identity.key, identity.durationMs);
    return Math.max(0, timer.durationMs - this.currentElapsed(timer, now));
  }

  calculateSectionRemaining(boardPath, section, identities, now = Date.now()) {
    if (this.isNoDurationBoard(boardPath)) return 0;
    let total = 0;
    for (const card of section.cards) {
      const identity = identities.get(card.lineIndex);
      if (!identity) continue;
      identity.sectionTitle = section.title;
      total += this.calculateRemainingForCard(card, identity, now);
    }
    return total;
  }

  calculateBoardAggregate(boardPath, now = Date.now(), visited = new Set(), includeCompleted = false) {
    if (!boardPath || visited.has(boardPath)) return null;
    if (this.isNoDurationBoard(boardPath)) {
      return { differenceMs: 0, signedDifferenceMs: 0, running: false, refs: [] };
    }
    const tasks = this.boardTasks.get(boardPath);
    if (!tasks) {
      void this.ensureBoardTasks(boardPath);
      return null;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(boardPath);
    let differenceMs = 0;
    let signedDifferenceMs = 0;
    let running = false;
    const refs = [];
    for (const task of tasks) {
      if (!includeCompleted && (task.completed || this.isDoneLane(task.laneTitle))) continue;
      if (task.sublistPath) {
        const nested = this.calculateBoardAggregate(task.sublistPath, now, nextVisited, includeCompleted);
        if (nested) {
          differenceMs += nested.differenceMs;
          signedDifferenceMs += nested.signedDifferenceMs;
          running ||= nested.running;
          refs.push(...nested.refs);
        } else {
          const durationMs = Math.max(0, Number(task.durationMs) || 0);
          differenceMs += durationMs;
          signedDifferenceMs += durationMs;
        }
        continue;
      }
      const timer = this.getTimer(task.key, task.durationMs);
      const timerDifferenceMs = timer.durationMs - this.currentElapsed(timer, now);
      differenceMs += Math.max(0, timerDifferenceMs);
      signedDifferenceMs += timerDifferenceMs;
      running ||= Boolean(timer.running);
      refs.push({
        key: task.key,
        boardPath,
        stableText: task.stableText,
        occurrence: task.occurrence,
        durationMs: task.durationMs,
        timer,
      });
    }
    return { differenceMs, signedDifferenceMs, running, refs };
  }

  renderTimerControls(cardElement, details) {
    const { view, boardPath, card, identity } = details;
    if (this.hasNoDuration(boardPath, identity)) return null;
    const row = cardElement.createDiv({ cls: "tasks-kanban-timer" });
    const toggle = row.createEl("button", {
      cls: "tasks-kanban-timer-toggle tasks-kanban-icon-button clickable-icon",
      attr: { type: "button", "aria-label": "Démarrer le minuteur" },
    });
    const reset = row.createEl("button", {
      cls: "tasks-kanban-timer-reset tasks-kanban-icon-button clickable-icon",
      attr: {
        type: "button",
        "aria-label": "Réinitialiser le minuteur",
        title: "Réinitialiser le minuteur",
      },
    });
    setIcon(reset, "rotate-ccw");
    const forced = row.createEl("button", {
      cls: "tasks-kanban-timer-forced tasks-kanban-icon-button clickable-icon",
      attr: {
        type: "button",
        "aria-label": "Fixer l’heure de début",
        title: "Fixer l’heure de début",
      },
    });
    setIcon(forced, "alarm-clock");
    const display = row.createEl("input", {
      cls: "tasks-kanban-timer-display",
      attr: {
        type: "text",
        "aria-label": "Durée restante, cliquer pour modifier",
        autocomplete: "off",
        inputmode: "numeric",
      },
    });
    display.spellcheck = false;
    const control = {
      row,
      toggle,
      reset,
      display,
      forced,
      forcedWarning: null,
      editing: false,
      view,
      details: {
        boardPath,
        card,
        section: details.section,
        identity,
        sectionTitle: details.section?.title || "",
      },
    };
    control.forcedWarning = cardElement.createDiv({ cls: "tasks-kanban-timer-warning" });
    view.timerControls.set(identity.key, control);
    for (const eventName of ["pointerdown", "mousedown", "touchstart", "click"]) {
      row.addEventListener(eventName, (event) => event.stopPropagation());
    }
    toggle.addEventListener("click", (event) => {
      event.preventDefault();
      void this.toggleTimer(control);
    });
    reset.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void this.resetTimer(control);
    });
    forced.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void this.toggleForcedStart(control);
    });
    display.addEventListener("focus", () => {
      if (display.readOnly) return;
      control.editing = true;
      display.classList.add("is-editing");
      display.select();
    });
    display.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        display.blur();
      } else if (event.key === "Escape") {
        event.preventDefault();
        control.editing = false;
        display.classList.remove("is-editing");
        this.updateTimerControl(control);
        display.blur();
      }
    });
    display.addEventListener("blur", () => {
      if (!control.editing) return;
      control.editing = false;
      display.classList.remove("is-editing");
      void this.editTimerDuration(control, display.value);
    });
    this.updateTimerControl(control);
    return control;
  }

  updateTimerControl(control) {
    if (!control?.row?.isConnected && !control?.row?.parentElement) return;
    const { boardPath, card, identity, sectionTitle } = control.details;
    identity.sectionTitle = sectionTitle;
    const sublistPath = identity.sublistPath;
    let remainingMs = identity.durationMs;
    let running = false;
    let loading = false;
    if (sublistPath) {
      const aggregate = this.calculateBoardAggregate(sublistPath, Date.now());
      if (aggregate) {
        remainingMs = aggregate.signedDifferenceMs;
        running = aggregate.running;
      } else {
        loading = true;
      }
    } else {
      const timer = this.getTimer(identity.key, identity.durationMs);
      remainingMs = timer.durationMs - this.currentElapsed(timer);
      running = timer.running;
    }

    const icon = running ? "pause" : "play";
    if (control.toggle.dataset.iconName !== icon) {
      control.toggle.replaceChildren();
      setIcon(control.toggle, icon);
      control.toggle.dataset.iconName = icon;
    }
    const label = loading
      ? "Chargement du temps lié"
      : running
        ? "Mettre le minuteur en pause"
        : sublistPath
          ? "Démarrer le minuteur de la liste liée"
          : "Démarrer le minuteur";
    control.toggle.disabled = loading;
    control.toggle.setAttribute("aria-label", label);
    control.toggle.setAttribute("title", label);
    control.toggle.setAttribute("aria-pressed", String(running));
    const resetLabel = sublistPath
      ? "Réinitialiser les minuteurs de la liste liée"
      : "Réinitialiser le minuteur";
    control.reset.disabled = loading;
    control.reset.setAttribute("aria-label", resetLabel);
    control.reset.setAttribute("title", resetLabel);
    control.display.readOnly = Boolean(sublistPath);
    control.display.setAttribute(
      "aria-label",
      sublistPath
        ? "Durée restante de la liste liée"
        : "Durée restante, cliquer pour modifier"
    );
    control.display.setAttribute(
      "title",
      sublistPath
        ? "Durée calculée à partir de la liste liée"
        : "Cliquer pour modifier la durée restante (H:MM ou H:MM:SS)"
    );
    if (!control.editing) {
      control.display.value = loading ? "…" : this.formatCardDuration(remainingMs);
    }
    control.display.classList.toggle("is-finished", !loading && remainingMs <= 0);
    control.display.disabled = loading;
    control.row.classList.toggle("is-running", running);
    control.row.classList.toggle("is-linked", Boolean(sublistPath));
    control.row.classList.toggle("is-finished", !loading && remainingMs <= 0);
    this.updateForcedStartControl(control);
  }

  async editTimerDuration(control, value) {
    const identity = control?.details?.identity;
    if (!identity || identity.sublistPath) return;
    const durationMs = this.parseDurationInput(value);
    if (!Number.isFinite(durationMs)) {
      new Notice("Utilisez le format H:MM ou H:MM:SS.");
      this.updateTimerControl(control);
      return;
    }

    const ref = this.makeTimerRef(control);
    const timer = ref.timer;
    const keepRunning = Boolean(timer.running) && durationMs > 0;
    timer.durationMs = durationMs;
    timer.elapsedMs = 0;
    timer.startedAt = keepRunning ? Date.now() : null;
    timer.running = keepRunning;
    timer.resetDurationMs = durationMs;
    await this.writeRemainingTimeToTask(ref, durationMs);
    this.queueSave(true);
    for (const view of this.views) view.updateTimerControls();
  }

  parseClockMinutes(value) {
    const match = String(value || "").trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
  }

  getForcedStartInfo(view, section, card, identity, now = new Date()) {
    const forcedMinutes = this.parseClockMinutes(this.data.forcedStarts[identity?.key]);
    if (forcedMinutes === null || !section || !card || !identity) return null;
    if (this.isDoneLane(section.title)) return null;

    let precedingMs = 0;
    for (const candidate of section.cards) {
      if (candidate.lineIndex === card.lineIndex) break;
      const candidateIdentity = view.identities.get(candidate.lineIndex);
      precedingMs += this.calculateRemainingForCard(candidate, candidateIdentity, now.getTime());
    }

    const estimated = new Date(now.getTime() + precedingMs);
    const scheduled = new Date(now);
    scheduled.setHours(Math.floor(forcedMinutes / 60), forcedMinutes % 60, 0, 0);
    return {
      forced: this.formatClock(scheduled),
      estimated: this.formatClock(estimated),
      late: estimated.getTime() > scheduled.getTime(),
    };
  }

  getForcedStartWarnings(view, now = new Date()) {
    const warnings = [];
    for (const section of view.sections || []) {
      for (const card of section.cards) {
        const identity = view.identities.get(card.lineIndex);
        const info = this.getForcedStartInfo(view, section, card, identity, now);
        if (info?.late) warnings.push({ card, section, identity, ...info });
      }
    }
    return warnings;
  }

  updateForcedStartControl(control) {
    const { card, identity, section } = control.details;
    const info = this.getForcedStartInfo(control.view, section, card, identity);
    const hasForcedStart = Boolean(info);
    control.forced.classList.toggle("has-forced-start", hasForcedStart);
    control.forced.setAttribute(
      "title",
      hasForcedStart ? `Début prévu à ${info.forced} — modifier` : "Fixer l’heure de début"
    );
    control.forced.setAttribute(
      "aria-label",
      hasForcedStart ? `Modifier l’heure de début prévue à ${info.forced}` : "Fixer l’heure de début"
    );
    if (!control.forcedWarning) return;
    control.forcedWarning.setText(
      hasForcedStart
        ? `${info.late ? "⚠ " : ""}${info.forced} · estimée ${info.estimated}`
        : ""
    );
    control.forcedWarning.classList.toggle("is-visible", hasForcedStart);
    control.forcedWarning.classList.toggle("is-late", Boolean(info?.late));
  }

  async toggleForcedStart(control) {
    const key = control?.details?.identity?.key;
    if (!key) return;
    const oldInput = control.row.querySelector(".tasks-kanban-timer-forced-input");
    if (oldInput) {
      oldInput.remove();
      return;
    }
    const input = control.row.createEl("input", {
      cls: "tasks-kanban-timer-forced-input",
      attr: {
        type: "text",
        placeholder: "HH:MM",
        "aria-label": "Heure de début imposée",
      },
    });
    input.inputMode = "numeric";
    input.value = this.data.forcedStarts[key] || "";
    const commit = () => {
      const value = input.value.trim();
      if (value && !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
        new Notice("Utilisez le format HH:MM.");
        input.focus();
        return;
      }
      if (value) this.data.forcedStarts[key] = value;
      else delete this.data.forcedStarts[key];
      input.remove();
      this.queueSave(true);
      for (const view of this.views) view.updateTimerControls();
    };
    input.addEventListener("change", commit);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commit();
      }
      if (event.key === "Escape") input.remove();
    });
    input.focus();
  }

  makeTimerRef(control) {
    const identity = control.details.identity;
    return {
      key: identity.key,
      boardPath: control.details.boardPath,
      stableText: identity.stableText,
      occurrence: identity.occurrence,
      durationMs: identity.durationMs,
      timer: this.getTimer(identity.key, identity.durationMs),
    };
  }

  async toggleTimer(control) {
    const identity = control?.details?.identity;
    if (!identity) return;
    if (identity.sublistPath) {
      await this.toggleSublistTimer(identity.sublistPath);
      return;
    }
    const ref = this.makeTimerRef(control);
    if (ref.timer.running) {
      await this.pauseTimerRef(ref);
    } else {
      await this.pauseOtherTimersInBoard(ref.boardPath, ref.key);
      ref.timer.elapsedMs = 0;
      ref.timer.startedAt = Date.now();
      ref.timer.running = true;
    }
    this.queueSave(true);
    for (const view of this.views) view.updateTimerControls();
  }

  async toggleSublistTimer(sublistPath) {
    await this.ensureBoardTasks(sublistPath);
    const aggregate = this.calculateBoardAggregate(sublistPath);
    if (!aggregate || aggregate.refs.length === 0) {
      new Notice("La liste liée ne contient aucune tâche minutée.");
      return;
    }
    if (aggregate.running) {
      for (const ref of aggregate.refs.filter((item) => item.timer.running)) {
        await this.pauseTimerRef(ref, { skipParentSync: true });
      }
      await this.syncParentCardDurations(sublistPath);
    } else {
      const next = aggregate.refs.find(
        (ref) => ref.timer.durationMs - this.currentElapsed(ref.timer) > 0
      ) || aggregate.refs[0];
      next.timer.elapsedMs = 0;
      next.timer.startedAt = Date.now();
      next.timer.running = true;
    }
    this.queueSave(true);
    for (const view of this.views) view.updateTimerControls();
  }

  async pauseOtherTimersInBoard(boardPath, exceptKey) {
    await this.ensureBoardTasks(boardPath);
    const aggregate = this.calculateBoardAggregate(boardPath);
    if (!aggregate) return;
    for (const ref of aggregate.refs) {
      if (ref.key !== exceptKey && ref.timer.running) {
        await this.pauseTimerRef(ref, { skipParentSync: true });
      }
    }
  }

  async pauseTimerRef(ref, options = {}) {
    const timer = ref?.timer || this.data.timers[ref?.key];
    if (!timer?.running) return;
    const elapsed = this.currentElapsed(timer);
    const originalDuration = Math.max(0, Number(timer.durationMs) || 0);
    const remainingMs = Math.max(0, originalDuration - elapsed);
    timer.startedAt = null;
    timer.running = false;
    if (remainingMs > 0) {
      const checkpointMs = Math.ceil(remainingMs / SECOND) * SECOND;
      timer.durationMs = checkpointMs;
      timer.elapsedMs = 0;
      await this.writeRemainingTimeToTask(ref, checkpointMs);
    } else {
      timer.elapsedMs = elapsed;
      // Après un dépassement, la réinitialisation vise le palier prévu
      // suivant : 10 min prévues et 15 min écoulées redonnent 20 min. Le
      // dépassement visible reste, lui, la valeur réellement ajoutée.
      const baseDurationMs = Math.max(SECOND, originalDuration);
      if (elapsed > originalDuration) {
        timer.resetDurationMs = Math.ceil(elapsed / baseDurationMs) * baseDurationMs;
      }
    }
    this.queueSave(true);
    if (!options.skipParentSync && this.isSublistBoard(ref.boardPath)) {
      await this.syncParentCardDurations(ref.boardPath);
    }
  }

  isTaskReadyForReset(task, now = Date.now()) {
    // Relire la date : le cache peut avoir été constitué la veille.
    const due = task.dueToken ? parseDueDate(task.dueToken.replace("📅", "").trim()) : null;
    return due?.state !== "upcoming" && !(task.snoozeUntil > now);
  }

  async reopenLinkedTasks(boardPath, visited = new Set()) {
    if (!boardPath || visited.has(boardPath) || this.isNoDurationBoard(boardPath)) return;
    visited.add(boardPath);
    const file = this.getMarkdownFile(boardPath);
    if (!file) return;
    let updated = "";
    await this.processFile(file, (content) => {
      const sections = this.parseBoard(content);
      const target = sections.find((section) => canonical(section.title) === canonical(DEFAULT_LANE));
      if (!target) throw new Error(`Colonne À faire absente : ${boardPath}`);
      const originalTasks = this.parseBoardTasks(content, boardPath);
      const lines = content.split(/\r?\n/);
      const moved = [];
      const movedIndices = [];
      const removed = new Set();
      const now = Date.now();
      for (const section of sections) {
        for (const card of section.cards) {
          if (!this.isTaskReadyForReset(card, now)) continue;
          const unchecked = card.rawLine.replace(/^(\s*-\s+\[)[^\]](\])/, "$1 $2");
          const line = this.applyDoneDateRule(unchecked, section.title, target.title);
          if (section.key === target.key) lines[card.lineIndex] = line;
          else {
            removed.add(card.lineIndex);
            moved.push(line.trimStart());
            movedIndices.push(card.lineIndex);
          }
        }
      }
      let insertAt = target.end;
      while (insertAt > target.start + 1 && !lines[insertAt - 1].trim()) insertAt -= 1;
      const result = [];
      const originalIndices = [];
      for (let index = 0; index <= lines.length; index += 1) {
        if (index === insertAt) {
          result.push(...moved);
          originalIndices.push(...movedIndices);
        }
        if (index < lines.length && !removed.has(index)) {
          result.push(lines[index]);
          originalIndices.push(index);
        }
      }
      updated = result.join(content.includes("\r\n") ? "\r\n" : "\n");
      // Les doublons sont identifiés par leur occurrence : déplacer une carte
      // peut changer cet ordre. Chaque minuteur doit suivre sa propre carte.
      const before = new Map(originalTasks.map((task) => [task.lineIndex, task]));
      const after = this.parseBoardTasks(updated, boardPath);
      for (const store of [this.data.timers, this.data.forcedStarts]) {
        if (!store) continue;
        const snapshot = { ...store };
        for (const task of after) {
          const previous = before.get(originalIndices[task.lineIndex]);
          if (!previous || previous.key === task.key) continue;
          if (Object.prototype.hasOwnProperty.call(snapshot, previous.key)) store[task.key] = snapshot[previous.key];
          else delete store[task.key];
        }
      }
      return updated;
    });
    await this.ensureBoardTasks(boardPath, updated);
    for (const task of this.boardTasks.get(boardPath) || []) {
      if (task.sublistPath && this.isTaskReadyForReset(task)) {
        await this.reopenLinkedTasks(task.sublistPath, visited);
      }
    }
  }

  async resetTimer(control) {
    const identity = control?.details?.identity;
    if (!identity) return;
    if (identity.sublistPath) {
      const reopenedBoards = new Set();
      await this.reopenLinkedTasks(identity.sublistPath, reopenedBoards);
      const aggregate = this.calculateBoardAggregate(identity.sublistPath, Date.now(), new Set(), true);
      if (!aggregate) return;
      for (const ref of aggregate.refs) {
        const task = (this.boardTasks.get(ref.boardPath) || []).find((item) => item.key === ref.key);
        if (!reopenedBoards.has(ref.boardPath) || !task || !this.isTaskReadyForReset(task) || task.completed || this.isDoneLane(task.laneTitle)) continue;
        const restored = Number(ref.timer.resetDurationMs) > 0
          ? Number(ref.timer.resetDurationMs)
          : Number(ref.durationMs) || 0;
        ref.timer.durationMs = restored;
        ref.timer.elapsedMs = 0;
        ref.timer.startedAt = null;
        ref.timer.running = false;
        ref.timer.resetDurationMs = restored;
        await this.writeRemainingTimeToTask(ref, restored);
      }
      for (const boardPath of [...reopenedBoards].reverse()) {
        await this.syncParentCardDurations(boardPath);
        this.refreshViews(boardPath);
      }
    } else {
      const ref = this.makeTimerRef(control);
      const restored = Number(ref.timer.resetDurationMs) > 0
        ? Number(ref.timer.resetDurationMs)
        : Number(ref.durationMs) || 0;
      ref.timer.durationMs = restored;
      ref.timer.elapsedMs = 0;
      ref.timer.startedAt = null;
      ref.timer.running = false;
      ref.timer.resetDurationMs = restored;
      await this.writeRemainingTimeToTask(ref, restored);
      // La vue conserve encore la carte lue avant sa mise à jour dans le
      // Markdown. On aligne cette valeur pour que getTimer ne la remplace pas
      // aussitôt par l’ancienne durée.
      identity.durationMs = restored;
      if (control.details.card) control.details.card.durationMs = restored;
      if (this.isSublistBoard(ref.boardPath)) await this.syncParentCardDurations(ref.boardPath);
    }
    this.queueSave(true);
    for (const view of this.views) view.updateTimerControls();
  }

  async writeRemainingTimeToTask(ref, remainingMs) {
    // Aligner toutes les vues avant l'écriture : leurs rafraîchissements peuvent
    // relire le minuteur pendant que la modification du fichier est en cours.
    for (const view of this.views) {
      for (const control of view.timerControls?.values() || []) {
        if (control.details.identity.key !== ref.key) continue;
        control.details.identity.durationMs = remainingMs;
        if (control.details.card) control.details.card.durationMs = remainingMs;
      }
    }
    for (const task of this.boardTasks.get(ref.boardPath) || []) {
      if (task.key === ref.key) task.durationMs = remainingMs;
    }
    const file = this.getMarkdownFile(ref?.boardPath);
    if (!file || !ref?.stableText) return false;
    const targetOccurrence = Number(ref.occurrence) || 1;
    const nextDuration = this.formatCardDuration(remainingMs);
    const occurrences = new Map();
    let changed = false;
    await this.processFile(file, (content) => {
      const lines = content.split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        const parsed = parseCardLine(lines[index], index);
        if (!parsed) continue;
        const occurrence = (occurrences.get(parsed.stableText) || 0) + 1;
        occurrences.set(parsed.stableText, occurrence);
        if (parsed.stableText !== ref.stableText || occurrence !== targetOccurrence) continue;
        const duration = durationFromBody(parsed.rawBody);
        let nextBody;
        if (duration) {
          const separator = duration.match[0].slice(0, duration.match[0].indexOf(duration.match[1]));
          nextBody = `${parsed.rawBody.slice(0, duration.match.index)}${separator}${nextDuration}${parsed.rawBody.slice(duration.match.index + duration.match[0].length)}`;
        } else {
          nextBody = `${parsed.rawBody.trimEnd()} — ${nextDuration}`;
        }
        const nextLine = `${parsed.prefix}${nextBody}`;
        if (nextLine !== lines[index]) {
          lines[index] = nextLine;
          changed = true;
        }
        break;
      }
      return lines.join(content.includes("\r\n") ? "\r\n" : "\n");
    });
    if (changed) {
      this.boardTasks.delete(ref.boardPath);
      for (const view of this.views) view.updateTimerControls();
    }
    return changed;
  }

  async syncParentCardDurations(sublistPath) {
    if (this.isNoDurationBoard(sublistPath)) return;
    await this.ensureBoardTasks(sublistPath);
    const aggregate = this.calculateBoardAggregate(sublistPath);
    if (!aggregate) return;
    const nextDuration = this.formatCardDuration(Math.max(0, aggregate.differenceMs));
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (file.path === sublistPath) continue;
      await this.processFile(file, (content) => {
        const lines = content.split(/\r?\n/);
        let changed = false;
        for (let index = 0; index < lines.length; index += 1) {
          const parsed = parseCardLine(lines[index], index);
          if (!parsed || this.getLinkedBoardPath(parsed.rawBody, file.path) !== sublistPath) continue;
          const duration = durationFromBody(parsed.rawBody);
          const nextBody = duration
            ? `${parsed.rawBody.slice(0, duration.match.index)}${duration.match[0].slice(0, duration.match[0].indexOf(duration.match[1]))}${nextDuration}${parsed.rawBody.slice(duration.match.index + duration.match[0].length)}`
            : `${parsed.rawBody.trimEnd()} — ${nextDuration}`;
          const nextLine = `${parsed.prefix}${nextBody}`;
          if (nextLine !== lines[index]) {
            lines[index] = nextLine;
            changed = true;
          }
        }
        return lines.join(content.includes("\r\n") ? "\r\n" : "\n");
      });
    }
  }

  parseDurationInput(value) {
    const match = String(value || "").trim().match(/^\+?(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/);
    if (!match) return null;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = Number(match[3] || 0);
    return ((hours * 60 + minutes) * 60 + seconds) * SECOND;
  }

  async addCardToBoard(path, laneTitle, title, durationInput) {
    const file = this.getMarkdownFile(path);
    const durationMs = this.parseDurationInput(durationInput);
    const cleanTitle = String(title || "")
      .replace(/[\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!file || !cleanTitle || !Number.isFinite(durationMs)) {
      new Notice("Indiquez un titre et une durée au format H:MM ou H:MM:SS.");
      return false;
    }

    let changed = false;
    await this.processFile(file, (content) => {
      const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
      const lines = content.split(/\r?\n/);
      const section = this.parseBoard(content).find(
        (candidate) => canonical(candidate.title) === canonical(laneTitle)
      );
      if (!section) return content;
      let insertAt = section.end;
      while (insertAt > section.start + 1 && lines[insertAt - 1].trim() === "") insertAt -= 1;
      lines.splice(insertAt, 0, `- [ ] ${cleanTitle} — ${this.formatCardDuration(durationMs)}`);
      changed = true;
      return lines.join(lineEnding);
    });
    if (!changed) {
      new Notice(`La colonne « ${laneTitle} » n’existe plus.`);
      return false;
    }
    this.boardTasks.delete(path);
    this.refreshViews(path);
    new Notice(`Carte ajoutée dans « ${laneTitle} ».`);
    return true;
  }

  async duplicateCard(path, card) {
    const file = this.getMarkdownFile(path);
    if (!file || !card) return false;

    let changed = false;
    let duplicatedIdentity = null;
    await this.processFile(file, (content) => {
      const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
      const lines = content.split(/\r?\n/);
      const sourceIndex = this.locateCardLine(content, card);
      if (sourceIndex < 0 || !parseCardLine(lines[sourceIndex], sourceIndex)) return content;
      duplicatedIdentity = this.parseBoardTasks(content, path)
        .find((task) => task.lineIndex === sourceIndex) || null;
      lines.splice(sourceIndex + 1, 0, lines[sourceIndex]);
      changed = true;
      return lines.join(lineEnding);
    });

    if (!changed) {
      new Notice("La carte n’est plus disponible.");
      return false;
    }
    this.migrateDuplicateCardState(path, duplicatedIdentity);
    this.boardTasks.delete(path);
    this.refreshViews(path);
    new Notice("Carte dupliquée.");
    return true;
  }

  migrateDuplicateCardState(path, identity) {
    const stableText = identity?.stableText;
    const occurrence = Number(identity?.occurrence);
    if (!path || !stableText || !Number.isInteger(occurrence) || occurrence < 1) return;

    const prefix = `${path}::${stableText}::`;
    let changed = false;
    for (const store of [this.data.timers, this.data.forcedStarts]) {
      if (!store || typeof store !== "object") continue;
      const keysToShift = Object.keys(store)
        .map((key) => ({ key, occurrence: Number(key.slice(prefix.length)) }))
        .filter((entry) => entry.key.startsWith(prefix) && Number.isInteger(entry.occurrence) && entry.occurrence > occurrence)
        .sort((left, right) => right.occurrence - left.occurrence);
      for (const entry of keysToShift) {
        const nextKey = `${prefix}${entry.occurrence + 1}`;
        store[nextKey] = store[entry.key];
        delete store[entry.key];
        changed = true;
      }
    }
    if (changed) this.queueSave();
  }

  isBoardContent(content) {
    return BOARD_MARKER.test(content) || STANDALONE_MARKER.test(content) || SETTINGS_MARKER.test(content);
  }

  parseBoard(content) {
    const lines = String(content || "").split(/\r?\n/);
    const settingsStart = lines.findIndex((line) => /^%%\s*kanban:settings\s*$/.test(line));
    const headings = [];
    lines.forEach((line, index) => {
      const match = line.match(HEADING_PATTERN);
      if (match) headings.push({ title: match[1].trim(), start: index });
    });

    return headings.map((heading, index) => {
      const nextHeading = headings[index + 1]?.start ?? lines.length;
      // Le bloc %% kanban:settings %% ne borne que la colonne qui le contient :
      // une colonne placée après ce bloc conserve sa propre étendue.
      const settingsInside = settingsStart > heading.start && settingsStart < nextHeading;
      const end = Math.max(heading.start + 1, settingsInside ? settingsStart : nextHeading);
      const occurrence = headings
        .slice(0, index + 1)
        .filter((candidate) => canonical(candidate.title) === canonical(heading.title)).length;
      const cards = [];
      for (let lineIndex = heading.start + 1; lineIndex < end; lineIndex += 1) {
        const card = parseCardLine(lines[lineIndex], lineIndex);
        if (card) cards.push(card);
      }
      return {
        title: heading.title,
        start: heading.start,
        end,
        key: `${canonical(heading.title)}::${occurrence}`,
        cards,
      };
    });
  }

  isLaneHidden(path, section) {
    const state = this.data.hiddenLanes[path] || {};
    if (typeof state[section.key] === "boolean") return state[section.key];
    return canonical(section.title) === canonical("autre jour");
  }

  setLaneHidden(path, section, hidden) {
    if (!this.data.hiddenLanes[path]) this.data.hiddenLanes[path] = {};
    this.data.hiddenLanes[path][section.key] = Boolean(hidden);
  }

  async processFile(file, processor) {
    if (typeof this.app.vault.process === "function") {
      return this.app.vault.process(file, processor);
    }
    const current = await this.app.vault.cachedRead(file);
    const next = processor(current);
    if (next !== current) await this.app.vault.modify(file, next);
    return next;
  }

  // Durée affichée par la carte : celle de sa liste si elle est liée ; sans durée, l'infini.
  cardSortValue(path, card, now = Date.now()) {
    let value = card?.durationMs;
    if (card) {
      const identity = this.getCardIdentity(path, card);
      if (identity.sublistPath) {
        const aggregate = this.calculateBoardAggregate(identity.sublistPath, now);
        if (aggregate) value = aggregate.signedDifferenceMs;
      }
    }
    return value === null || value === undefined ? Number.POSITIVE_INFINITY : value;
  }

  // Sans onlySectionKey : tout le tableau. Avec : cette colonne seulement.
  async sortBoard(path, order, onlySectionKey = null) {
    const file = this.getMarkdownFile(path);
    if (!file) return;
    let changed = false;
    await this.processFile(file, (content) => {
      const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
      const lines = content.split(/\r?\n/);
      const sections = this.parseBoard(content);
      for (const section of sections) {
        if (onlySectionKey && section.key !== onlySectionKey) continue;
        const indexes = [];
        const cardLines = [];
        for (let index = section.start + 1; index < section.end; index += 1) {
          const card = parseCardLine(lines[index], index);
          if (!card) continue;
          indexes.push(index);
          cardLines.push(lines[index]);
        }
        if (cardLines.length < 2) continue;
        // Une carte liée affiche la durée calculée de sa liste : trier sur cette valeur.
        const now = Date.now();
        const sortValues = new Map();
        for (const line of cardLines) {
          sortValues.set(line, this.cardSortValue(path, parseCardLine(line), now));
        }
        cardLines.sort((a, b) => {
          const leftValue = sortValues.get(a);
          const rightValue = sortValues.get(b);
          const comparison = leftValue === rightValue ? 0 : leftValue - rightValue;
          return order === "desc" ? -comparison : comparison;
        });
        indexes.forEach((lineIndex, cardIndex) => {
          if (lines[lineIndex] !== cardLines[cardIndex]) {
            lines[lineIndex] = cardLines[cardIndex];
            changed = true;
          }
        });
      }
      return lines.join(lineEnding);
    });
    if (changed) this.refreshViews(path);
  }

  refreshViews(path) {
    for (const view of this.views) {
      if (view.filePath === path) void view.render();
    }
  }

  locateCardLine(content, card) {
    const lines = String(content || "").split(/\r?\n/);
    if (Number.isInteger(card.lineIndex) && lines[card.lineIndex] === card.rawLine) return card.lineIndex;
    const exact = lines.findIndex((line) => line === card.rawLine);
    if (exact >= 0) return exact;
    const candidates = lines
      .map((line, index) => ({ parsed: parseCardLine(line, index), index }))
      .filter(({ parsed }) => parsed && parsed.stableTitle === card.stableTitle);
    return candidates[0]?.index ?? -1;
  }

  async updateCardLabel(path, card, identity, title) {
    const cleanTitle = String(title || "")
      .replace(/[\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleanTitle) {
      new Notice("Le libellé ne peut pas être vide.");
      return false;
    }
    const file = this.getMarkdownFile(path);
    if (!file || !card) {
      new Notice("La carte n’est plus disponible.");
      return false;
    }

    let changed = false;
    let lineIndex = -1;
    let updatedContent = "";
    await this.processFile(file, (content) => {
      const lines = content.split(/\r?\n/);
      const index = this.locateCardLine(content, card);
      if (index < 0) return content;
      const parsed = parseCardLine(lines[index], index);
      if (!parsed) return content;
      lineIndex = index;
      const labelOnly = cleanTitle
        .replace(DUE_DATE_PATTERN, "")
        .replace(DUE_DELAY_PATTERN, "")
        .replace(SNOOZE_PATTERN, "")
        .trim();
      const nextLine = buildCardLine(
        { ...parsed, title: labelOnly },
        parsed.dueToken,
        parsed.delayToken
      );
      if (nextLine === lines[index]) return content;
      lines[index] = nextLine;
      changed = true;
      updatedContent = lines.join(content.includes("\r\n") ? "\r\n" : "\n");
      return updatedContent;
    });

    if (!changed) return lineIndex >= 0;
    this.boardTasks.delete(path);
    this.migrateTimerStateAfterLabelEdit(path, lineIndex, identity?.key, updatedContent);
    this.refreshViews(path);
    new Notice("Libellé modifié.");
    return true;
  }

  applyDoneDateRule(originalLine, fromLane, toLane) {
    const rawLine = dropSnoozeOutsideLater(originalLine, toLane);
    const parsed = parseCardLine(rawLine);
    if (!parsed) return rawLine;
    const toDone = this.isDoneLane(toLane);
    const fromDone = this.isDoneLane(fromLane);
    if (toDone && parsed.delayDays !== null) {
      const due = new Date();
      due.setDate(due.getDate() + parsed.delayDays);
      return buildCardLine(parsed, `📅 ${formatDueDayMonth(due)}`, parsed.delayToken);
    }
    if (fromDone && !toDone && parsed.dueToken) {
      return buildCardLine(parsed, "", parsed.delayToken);
    }
    return rawLine;
  }

  async updateCardDelay(path, card, identity, value) {
    const raw = String(value || "").trim();
    let days = null;
    if (raw) {
      if (!/^\+?\d{1,3}$/.test(raw)) {
        new Notice("Délai attendu en jours, par exemple 1 ou 3. Vide pour retirer.");
        return false;
      }
      days = Number(raw.replace("+", ""));
    }
    const file = this.getMarkdownFile(path);
    if (!file || !card) {
      new Notice("La carte n’est plus disponible.");
      return false;
    }

    let changed = false;
    let lineIndex = -1;
    let updatedContent = "";
    await this.processFile(file, (content) => {
      const lines = content.split(/\r?\n/);
      const index = this.locateCardLine(content, card);
      if (index < 0) return content;
      const parsed = parseCardLine(lines[index], index);
      if (!parsed) return content;
      lineIndex = index;
      const delayToken = days === null ? "" : `⏳ +${days}`;
      const nextLine = buildCardLine(parsed, parsed.dueToken, delayToken);
      if (nextLine === lines[index]) return content;
      lines[index] = nextLine;
      changed = true;
      updatedContent = lines.join(content.includes("\r\n") ? "\r\n" : "\n");
      return updatedContent;
    });

    if (!changed) return lineIndex >= 0;
    this.boardTasks.delete(path);
    this.refreshViews(path);
    new Notice(days === null ? "Délai retiré." : `Délai fixé à +${days} jour(s).`);
    return true;
  }

  async updateCardDate(path, card, identity, value) {
    const raw = String(value || "").trim();
    let token = "";
    if (raw) {
      const match = raw.match(/^(\d{1,2})[-/](\d{1,2})$/);
      const parsedDate = match
        ? parseDueDate(`${match[1].padStart(2, "0")}-${match[2].padStart(2, "0")}`)
        : null;
      if (!parsedDate) {
        new Notice("Date attendue au format JJ-MM, par exemple 20-10.");
        return false;
      }
      token = parsedDate.token;
    }
    const file = this.getMarkdownFile(path);
    if (!file || !card) {
      new Notice("La carte n’est plus disponible.");
      return false;
    }

    let changed = false;
    let lineIndex = -1;
    let updatedContent = "";
    await this.processFile(file, (content) => {
      const lines = content.split(/\r?\n/);
      const index = this.locateCardLine(content, card);
      if (index < 0) return content;
      const parsed = parseCardLine(lines[index], index);
      if (!parsed) return content;
      lineIndex = index;
      const nextLine = buildCardLine(parsed, token ? `📅 ${token}` : "", parsed.delayToken);
      if (nextLine === lines[index]) return content;
      lines[index] = nextLine;
      changed = true;
      updatedContent = lines.join(content.includes("\r\n") ? "\r\n" : "\n");
      return updatedContent;
    });

    if (!changed) return lineIndex >= 0;
    this.boardTasks.delete(path);
    this.refreshViews(path);
    new Notice(token ? `Date fixée au ${token}.` : "Date retirée.");
    return true;
  }

  migrateTimerStateAfterLabelEdit(path, lineIndex, oldKey, updatedContent) {
    if (!oldKey || lineIndex < 0 || !updatedContent) return;
    const nextTask = this.parseBoardTasks(updatedContent, path)
      .find((task) => task.lineIndex === lineIndex);
    if (!nextTask || nextTask.key === oldKey) return;

    const hasTimer = Object.prototype.hasOwnProperty.call(this.data.timers, oldKey);
    const hasNextTimer = Object.prototype.hasOwnProperty.call(this.data.timers, nextTask.key);
    if (hasTimer && !hasNextTimer) {
      this.data.timers[nextTask.key] = this.data.timers[oldKey];
      delete this.data.timers[oldKey];
    }

    const hasForcedStart = Object.prototype.hasOwnProperty.call(this.data.forcedStarts, oldKey);
    const hasNextForcedStart = Object.prototype.hasOwnProperty.call(this.data.forcedStarts, nextTask.key);
    if (hasForcedStart && !hasNextForcedStart) {
      this.data.forcedStarts[nextTask.key] = this.data.forcedStarts[oldKey];
      delete this.data.forcedStarts[oldKey];
    }
    if (hasTimer || hasForcedStart) this.queueSave();
  }

  normalizeCheckProfiles(raw) {
    const out = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [boardPath, list] of Object.entries(raw)) {
      if (!boardPath || !Array.isArray(list)) continue;
      const entries = [];
      const seen = new Set();
      for (const entry of list) {
        const name = String(entry?.name || "").replace(/[\r\n]+/g, " ").trim();
        const key = canonical(name);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const items = Array.isArray(entry?.items)
          ? Array.from(new Set(entry.items.filter((item) => typeof item === "string" && item)))
          : [];
        entries.push({ name, items });
      }
      if (entries.length > 0) out[boardPath] = entries;
    }
    return out;
  }

  migrateCheckProfilesPath(oldPath, newPath) {
    if (!oldPath || !newPath || oldPath === newPath) return false;
    const existing = this.data.checkProfiles?.[oldPath];
    if (!Array.isArray(existing) || existing.length === 0) return false;
    if (!this.data.checkProfiles[newPath]) {
      this.data.checkProfiles[newPath] = existing;
    }
    delete this.data.checkProfiles[oldPath];
    return true;
  }

  getCheckProfileCardKey(task) {
    return `${task.stableText}::${Number(task.occurrence) || 1}`;
  }

  getCheckProfiles(path) {
    const list = this.data.checkProfiles?.[path];
    return Array.isArray(list) ? list : [];
  }

  isCheckProfileActive(profile, checkedKeys) {
    const items = Array.isArray(profile?.items) ? profile.items : [];
    if (items.length !== checkedKeys.size) return false;
    return items.every((item) => checkedKeys.has(item));
  }

  async getCheckedCardKeys(path) {
    const file = this.getMarkdownFile(path);
    if (!file) return [];
    const content = await this.readFile(file);
    return this.parseBoardTasks(content, path)
      .filter((task) => task.checked)
      .map((task) => this.getCheckProfileCardKey(task));
  }

  async saveCheckProfile(path, rawName) {
    const name = String(rawName || "").replace(/[\r\n]+/g, " ").trim();
    if (!name) {
      new Notice("Indiquez un nom de profil.");
      return false;
    }
    const items = Array.from(new Set(await this.getCheckedCardKeys(path)));
    if (!this.data.checkProfiles || typeof this.data.checkProfiles !== "object") {
      this.data.checkProfiles = {};
    }
    const list = Array.isArray(this.data.checkProfiles[path])
      ? [...this.data.checkProfiles[path]]
      : [];
    const index = list.findIndex((entry) => canonical(entry.name) === canonical(name));
    const updated = index >= 0;
    const record = { name, items };
    if (updated) list[index] = record;
    else list.push(record);
    this.data.checkProfiles[path] = list;
    await this.saveStore();
    this.refreshViews(path);
    new Notice(
      `Profil « ${name} » ${updated ? "mis à jour" : "enregistré"} (${items.length} case${items.length > 1 ? "s" : ""}).`
    );
    return true;
  }

  async deleteCheckProfile(path, profileName) {
    const list = this.data.checkProfiles?.[path];
    if (!Array.isArray(list)) return false;
    const next = list.filter((entry) => canonical(entry.name) !== canonical(profileName));
    if (next.length === list.length) return false;
    if (next.length > 0) this.data.checkProfiles[path] = next;
    else delete this.data.checkProfiles[path];
    await this.saveStore();
    this.refreshViews(path);
    new Notice(`Profil « ${profileName} » supprimé.`);
    return true;
  }

  async applyCheckProfile(path, profile) {
    const file = this.getMarkdownFile(path);
    if (!file || !profile) return;
    const wanted = new Set(Array.isArray(profile.items) ? profile.items : []);
    let changedCount = 0;
    let totalChecked = 0;
    await this.processFile(file, (content) => {
      changedCount = 0;
      totalChecked = 0;
      const lines = content.split(/\r?\n/);
      const tasks = this.parseBoardTasks(content, path);
      for (const task of tasks) {
        const shouldCheck = wanted.has(this.getCheckProfileCardKey(task));
        if (shouldCheck) totalChecked += 1;
        if (shouldCheck === task.checked) continue;
        const nextLine = lines[task.lineIndex].replace(
          /^(\s*-\s+\[)[^\]](\]\s+)/,
          `$1${shouldCheck ? "x" : " "}$2`
        );
        if (nextLine !== lines[task.lineIndex]) {
          lines[task.lineIndex] = nextLine;
          changedCount += 1;
        }
      }
      if (!changedCount) return content;
      return lines.join(content.includes("\r\n") ? "\r\n" : "\n");
    });
    if (changedCount) {
      this.boardTasks.delete(path);
      this.refreshViews(path);
    }
    const label = `${totalChecked} case${totalChecked > 1 ? "s" : ""} cochée${totalChecked > 1 ? "s" : ""}`;
    new Notice(
      changedCount
        ? `Profil « ${profile.name} » appliqué (${label}).`
        : `Profil « ${profile.name} » déjà actif (${label}).`
    );
  }

  async uncheckAllCards(path) {
    const file = this.getMarkdownFile(path);
    if (!file) return;
    let count = 0;
    await this.processFile(file, (content) => {
      count = 0;
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const next = lines[i].replace(/^(\s*-\s+\[)[^ \]](\]\s+)/, "$1 $2");
        if (next !== lines[i]) {
          lines[i] = next;
          count++;
        }
      }
      if (!count) return content;
      return lines.join(content.includes("\r\n") ? "\r\n" : "\n");
    });
    if (count) {
      this.boardTasks.delete(path);
      this.refreshViews(path);
    }
    new Notice(count ? `${count} case${count > 1 ? "s" : ""} décochée${count > 1 ? "s" : ""}` : "Aucune case à décocher");
  }

  async updateCardCheck(path, card, checked) {
    const file = this.getMarkdownFile(path);
    if (!file) return;
    let changed = false;
    await this.processFile(file, (content) => {
      const lines = content.split(/\r?\n/);
      const index = this.locateCardLine(content, card);
      if (index < 0) return content;
      const next = lines[index].replace(/^(\s*-\s+\[)[^\]](\]\s+)/, `$1${checked ? "x" : " "}$2`);
      if (next === lines[index]) return content;
      lines[index] = next;
      changed = true;
      return lines.join(content.includes("\r\n") ? "\r\n" : "\n");
    });
    if (changed) this.refreshViews(path);
  }

  migrateTimerStateAfterCardDeletion(path, tasks, removedTask, fallbackIdentity) {
    if (!removedTask && !fallbackIdentity) return;

    const stableText = removedTask?.stableText || fallbackIdentity?.stableText || "";
    const removedOccurrence = Number(
      removedTask?.occurrence || fallbackIdentity?.occurrence || 0
    );
    const removedKey = removedTask?.key || fallbackIdentity?.key || "";
    if (!stableText || !removedOccurrence) return;

    const moves = tasks
      .filter((task) => task.stableText === stableText && Number(task.occurrence) > removedOccurrence)
      .map((task) => ({
        oldKey: task.key,
        newKey: this.getTimerKey(path, task, Number(task.occurrence) - 1),
      }));
    const timerStates = new Map();
    const forcedStartStates = new Map();
    for (const move of moves) {
      if (Object.prototype.hasOwnProperty.call(this.data.timers, move.oldKey)) {
        timerStates.set(move.oldKey, this.data.timers[move.oldKey]);
      }
      if (Object.prototype.hasOwnProperty.call(this.data.forcedStarts, move.oldKey)) {
        forcedStartStates.set(move.oldKey, this.data.forcedStarts[move.oldKey]);
      }
    }

    let changed = false;
    const keysToRemove = new Set([
      removedKey,
      ...moves.map((move) => move.oldKey),
    ]);
    for (const key of keysToRemove) {
      if (!key) continue;
      if (Object.prototype.hasOwnProperty.call(this.data.timers, key)) {
        delete this.data.timers[key];
        changed = true;
      }
      if (Object.prototype.hasOwnProperty.call(this.data.forcedStarts, key)) {
        delete this.data.forcedStarts[key];
        changed = true;
      }
    }

    for (const move of moves) {
      if (timerStates.has(move.oldKey)) {
        this.data.timers[move.newKey] = timerStates.get(move.oldKey);
        changed = true;
      }
      if (forcedStartStates.has(move.oldKey)) {
        this.data.forcedStarts[move.newKey] = forcedStartStates.get(move.oldKey);
        changed = true;
      }
    }

    if (changed) this.queueSave(true);
  }

  async deleteCard(path, card, identity) {
    const file = this.getMarkdownFile(path);
    if (!file || !card) {
      new Notice("La carte n’est plus disponible.");
      return false;
    }

    let removedTitle = card.title;
    let removedTask = null;
    let tasksBeforeDeletion = [];
    let changed = false;
    await this.processFile(file, (content) => {
      const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
      const lines = content.split(/\r?\n/);
      const index = this.locateCardLine(content, card);
      if (index < 0) return content;
      const parsed = parseCardLine(lines[index], index);
      if (!parsed) return content;

      tasksBeforeDeletion = this.parseBoardTasks(content, path);
      removedTask = tasksBeforeDeletion.find((task) => task.lineIndex === index) || {
        ...parsed,
        key: identity?.key || "",
        stableText: identity?.stableText || parsed.stableText,
        occurrence: identity?.occurrence || 1,
      };
      removedTitle = parsed.title;
      lines.splice(index, 1);
      changed = true;
      return lines.join(lineEnding);
    });

    if (!changed) {
      new Notice("La carte n’existe plus dans la note.");
      return false;
    }

    this.migrateTimerStateAfterCardDeletion(
      path,
      tasksBeforeDeletion,
      removedTask,
      identity
    );
    this.boardTasks.delete(path);
    this.refreshViews(path);
    if (this.isSublistBoard(path)) await this.syncParentCardDurations(path);
    new Notice(`Carte « ${removedTitle} » supprimée.`);
    return true;
  }

  extractWikiLinks(text) {
    WIKI_LINK_PATTERN.lastIndex = 0;
    return Array.from(String(text || "").matchAll(WIKI_LINK_PATTERN)).map((match) => ({
      target: match[1].trim(),
      label: (match[2] || match[1]).trim(),
      raw: match[0],
    }));
  }

  resolveLink(target, sourcePath) {
    const normalizedTarget = String(target || "").replace(/\.md$/i, "");
    const linked = this.app.metadataCache?.getFirstLinkpathDest?.(normalizedTarget, sourcePath);
    if (linked instanceof TFile) return linked;
    const direct = this.getMarkdownFile(`${normalizedTarget}.md`);
    if (direct) return direct;
    return this.getMarkdownFile(normalizePath(`${sourcePath.split("/").slice(0, -1).join("/")}/${normalizedTarget}.md`));
  }

  getLinkedBoardPath(body, sourcePath) {
    for (const link of this.extractWikiLinks(body)) {
      const file = this.resolveLink(link.target, sourcePath);
      if (!file) continue;
      const frontmatter = this.app.metadataCache?.getFileCache?.(file)?.frontmatter;
      const isBoard = frontmatter?.["kanban-plugin"] === "board" ||
        frontmatter?.["tasks-kanban"] === "board";
      const isSublist = this.isSublistBoard(file.path) ||
        file.path.toLocaleLowerCase().startsWith(`${SUBLIST_FOLDER.toLocaleLowerCase()}/`);
      if (isBoard || isSublist) return file.path;
    }
    return "";
  }

  async createOrOpenSublist(sourcePath, card) {
    const existing = this.getLinkedBoardPath(card.rawBody, sourcePath);
    if (existing) {
      await this.openBoard(existing);
      return;
    }

    try {
      let folder = this.app.vault.getAbstractFileByPath(SUBLIST_FOLDER);
      if (!folder) folder = await this.app.vault.createFolder(SUBLIST_FOLDER);
      if (!folder) throw new Error("dossier indisponible");

      const baseName = this.slugify(card.title) || "Sous-tâches";
      let path = normalizePath(`${SUBLIST_FOLDER}/${baseName}.md`);
      let suffix = 2;
      while (this.app.vault.getAbstractFileByPath(path)) {
        path = normalizePath(`${SUBLIST_FOLDER}/${baseName} (${suffix}).md`);
        suffix += 1;
      }
      const content = [
        "---",
        "kanban-plugin: board",
        "tasks-kanban: board",
        "---",
        "",
        `## ${DEFAULT_LANE}`,
        "",
        "- [ ] À détailler — 1:00",
        "",
        "## Terminé",
        "",
        "",
      ].join("\n");
      await this.app.vault.create(path, content);

      const file = this.getMarkdownFile(sourcePath);
      if (!file) return;
      let changed = false;
      await this.processFile(file, (current) => {
        const lines = current.split(/\r?\n/);
        const index = this.locateCardLine(current, card);
        if (index < 0) return current;
        const line = lines[index];
        const parsed = parseCardLine(line, index);
        if (!parsed) return current;
        const link = `[[${path.replace(/\.md$/i, "")}]]`;
        const duration = parsed.durationToken ? ` ${parsed.durationToken}` : "";
        const nextBody = `${parsed.title} ${link}${duration}`.trim();
        lines[index] = `${parsed.prefix}${nextBody}`;
        changed = lines[index] !== line;
        return lines.join(current.includes("\r\n") ? "\r\n" : "\n");
      });
      if (changed) this.refreshViews(sourcePath);
      await this.openBoard(path);
      new Notice(`Liste liée créée : ${path}`);
    } catch (error) {
      console.error("Tâches Kanban: impossible de créer la sous-liste", error);
      new Notice("Impossible de créer la liste liée.");
    }
  }

  slugify(value) {
    const clean = String(value || "")
      .replace(WIKI_LINK_PATTERN, "$2")
      .replace(/[^\p{L}\p{N}\s-]/gu, " ")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .trim()
      .replace(/\s+/g, " ");
    return clean.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "") || "Sous-taches";
  }

  async getDestinationBoards(sourcePath, includeSource = false) {
    const boards = [];
    for (const file of this.app.vault.getMarkdownFiles()) {
      if ((!includeSource && file.path === sourcePath) || file.path.startsWith(".trash/")) continue;
      const content = await this.readFile(file);
      if (content.trim() === "" || this.isBoardContent(content)) boards.push(file);
    }
    return boards.sort((a, b) => a.path.localeCompare(b.path, "fr"));
  }

  settingsBlockStart(lines) {
    return lines.findIndex((line) => /^%%\s*kanban:settings\s*$/.test(line));
  }

  // Le plugin Kanban officiel garde le bloc %% kanban:settings %% en fin de note.
  // Une colonne ajoutee apres ce bloc est ignoree par les deux plugins, donc on
  // insere toujours les nouvelles colonnes juste avant lui.
  insertLaneBlock(content, block, lineEnding = "\n") {
    const raw = String(content || "");
    const lines = raw.split(/\r?\n/);
    const settingsStart = this.settingsBlockStart(lines);
    if (settingsStart < 0) {
      const body = raw.replace(/\s+$/, "");
      const prefix = body ? `${body}${lineEnding}${lineEnding}` : "";
      return `${prefix}${block.join(lineEnding).replace(/\s+$/, "")}${lineEnding}`;
    }
    let insertAt = settingsStart;
    while (insertAt > 0 && lines[insertAt - 1].trim() === "") insertAt -= 1;
    lines.splice(insertAt, 0, "", ...block);
    return lines.join(lineEnding);
  }

  getAvailableLaneTitle(content, preferred) {
    const titles = new Set(this.parseBoard(content).map((section) => canonical(section.title)));
    if (!titles.has(canonical(preferred))) return preferred;
    let suffix = 2;
    while (titles.has(canonical(`${preferred} (${suffix})`))) suffix += 1;
    return `${preferred} (${suffix})`;
  }

  appendCardToBoard(content, laneTitle, line, targetCard = null, insertBefore = false) {
    if (String(content || "").trim() === "") {
      return [
        "---",
        "kanban-plugin: board",
        "tasks-kanban: board",
        "---",
        "",
        `## ${laneTitle}`,
        "",
        line.trimStart(),
        "",
      ].join("\n");
    }

    const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
    const lines = content.split(/\r?\n/);
    const section = this.parseBoard(content).find(
      (candidate) => canonical(candidate.title) === canonical(laneTitle)
    );
    if (!section) return null;
    let insertAt = -1;
    if (targetCard) {
      let targetIndex = Number(targetCard.lineIndex);
      const isTargetInLane = (index) =>
        Number.isInteger(index) &&
        index > section.start &&
        index < section.end &&
        lines[index] === targetCard.rawLine;
      if (!isTargetInLane(targetIndex)) {
        targetIndex = lines.findIndex((candidate, index) =>
          index > section.start && index < section.end && candidate === targetCard.rawLine
        );
      }
      if (targetIndex >= 0) insertAt = targetIndex + (insertBefore ? 0 : 1);
    }
    if (insertAt < 0) {
      insertAt = section.end;
      while (insertAt > section.start + 1 && lines[insertAt - 1].trim() === "") insertAt -= 1;
    }
    lines.splice(insertAt, 0, line.trimStart());
    return lines.join(lineEnding);
  }

  async moveCardWithinBoard(sourcePath, card, targetSectionKey, targetCard, insertBefore, targetLaneTitle = "") {
    const file = this.getMarkdownFile(sourcePath);
    if (!file) return;

    let changed = false;
    await this.processFile(file, (content) => {
      const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
      const lines = content.split(/\r?\n/);
      const sourceIndex = this.locateCardLine(content, card);
      if (sourceIndex < 0) return content;

      const movedLine = lines[sourceIndex];
      if (targetCard && targetCard.lineIndex === card.lineIndex) return content;
      const fromSection = this.parseBoard(content).find(
        (section) => sourceIndex > section.start && sourceIndex < section.end
      );
      const fromLane = fromSection?.title || "";
      lines.splice(sourceIndex, 1);

      const intermediate = lines.join(lineEnding);
      const intermediateSections = this.parseBoard(intermediate);
      const destination = intermediateSections.find(
        (section) => section.key === targetSectionKey
      ) || intermediateSections.find(
        (section) => targetLaneTitle && canonical(section.title) === canonical(targetLaneTitle)
      );
      if (!destination) return content;

      let insertAt;
      if (targetCard) {
        const originalTargetIndex = Number(targetCard.lineIndex);
        const adjustedTargetIndex = sourceIndex < originalTargetIndex
          ? originalTargetIndex - 1
          : originalTargetIndex;
        let targetIndex = adjustedTargetIndex;
        if (lines[targetIndex] !== targetCard.rawLine) {
          targetIndex = lines.findIndex((line, index) =>
            index > destination.start && index < destination.end && line === targetCard.rawLine
          );
        }
        if (targetIndex < 0) return content;
        insertAt = targetIndex + (insertBefore ? 0 : 1);
      } else {
        insertAt = destination.end;
        while (insertAt > destination.start + 1 && lines[insertAt - 1].trim() === "") {
          insertAt -= 1;
        }
      }

      lines.splice(insertAt, 0, this.applyDoneDateRule(movedLine, fromLane, destination.title));
      changed = true;
      return lines.join(lineEnding);
    });

    if (!changed) return;
    this.boardTasks.delete(sourcePath);
    this.refreshViews(sourcePath);
    new Notice("Carte déplacée.");
  }

  async moveCardToBoard(sourcePath, card, targetPath, targetLane, targetCard = null, insertBefore = false) {
    const sourceFile = this.getMarkdownFile(sourcePath);
    const targetFile = this.getMarkdownFile(targetPath);
    if (!sourceFile || !targetFile) {
      new Notice("La note de destination est invalide.");
      return;
    }

    if (sourcePath === targetPath) {
      const sections = this.parseBoard(await this.readFile(sourceFile));
      const targetSection = sections.find(
        (section) => canonical(section.title) === canonical(targetLane)
      );
      if (!targetSection) {
        new Notice("La colonne de destination n’existe plus.");
        return;
      }
      await this.moveCardWithinBoard(
        sourcePath,
        card,
        targetSection.key,
        targetCard,
        insertBefore,
        targetLane
      );
      return;
    }

    const sourceContent = await this.readFile(sourceFile);
    const sourceLines = sourceContent.split(/\r?\n/);
    const sourceIndex = this.locateCardLine(sourceContent, card);
    if (sourceIndex < 0) {
      new Notice("La carte n’existe plus dans la note source.");
      return;
    }
    const sourceTasks = this.parseBoardTasks(sourceContent, sourcePath);
    const sourceTask = sourceTasks.find((task) => task.lineIndex === sourceIndex);
    const movedLine = this.applyDoneDateRule(
      sourceLines[sourceIndex].trimStart(),
      sourceTask?.laneTitle || "",
      targetLane
    );
    let inserted = false;
    await this.processFile(targetFile, (content) => {
      const next = this.appendCardToBoard(
        content,
        targetLane,
        movedLine,
        targetCard,
        insertBefore
      );
      if (next === null) return content;
      inserted = true;
      return next;
    });
    if (!inserted) {
      new Notice("La note cible doit être vide ou contenir un tableau Kanban.");
      return;
    }

    const targetContentAfter = await this.readFile(targetFile);
    const targetTasksAfter = this.parseBoardTasks(targetContentAfter, targetPath);
    const newTargetTask = [...targetTasksAfter]
      .reverse()
      .find((task) =>
        task.laneTitle === canonical(targetLane) && task.rawLine.trimStart() === movedLine
      );

    let removed = false;
    await this.processFile(sourceFile, (content) => {
      const lines = content.split(/\r?\n/);
      const index = this.locateCardLine(content, card);
      if (index < 0) return content;
      lines.splice(index, 1);
      removed = true;
      return lines.join(content.includes("\r\n") ? "\r\n" : "\n");
    });
    if (removed && sourceTask && newTargetTask) {
      this.moveTimerState(sourceTask.key, newTargetTask.key);
    }
    this.refreshViews(sourcePath);
    this.refreshViews(targetPath);
    if (removed) new Notice(`Carte déplacée vers « ${targetFile.basename} »`);
    else new Notice(`Carte copiée vers « ${targetFile.basename} » ; la source a changé entre-temps.`);
  }

  moveTimerState(oldKey, newKey) {
    if (!oldKey || !newKey || oldKey === newKey) return;
    let changed = false;
    if (Object.prototype.hasOwnProperty.call(this.data.timers, oldKey)) {
      this.data.timers[newKey] = this.data.timers[oldKey];
      delete this.data.timers[oldKey];
      changed = true;
    }
    if (Object.prototype.hasOwnProperty.call(this.data.forcedStarts, oldKey)) {
      this.data.forcedStarts[newKey] = this.data.forcedStarts[oldKey];
      delete this.data.forcedStarts[oldKey];
      changed = true;
    }
    if (changed) this.queueSave(true);
  }

  async moveLaneToBoard(sourcePath, section, targetPath, targetLane) {
    const sourceFile = this.getMarkdownFile(sourcePath);
    const targetFile = this.getMarkdownFile(targetPath);
    if (!sourceFile || !targetFile) {
      new Notice("La note de destination est invalide.");
      return;
    }
    if (sourcePath === targetPath) {
      await this.moveLaneCardsWithinBoard(sourcePath, section, targetLane);
      return;
    }
    const sourceContent = await this.readFile(sourceFile);
    const sourceLines = sourceContent.split(/\r?\n/);
    const currentSection = this.parseBoard(sourceContent).find((candidate) => candidate.key === section.key);
    if (!currentSection) {
      new Notice("La colonne n’existe plus dans la note source.");
      return;
    }
    const block = sourceLines.slice(currentSection.start, currentSection.end);
    if (block.length === 0) return;
    let inserted = false;
    await this.processFile(targetFile, (content) => {
      const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
      if (content.trim() === "") {
        inserted = true;
        return [
          "---",
          "kanban-plugin: board",
          "tasks-kanban: board",
          "---",
          "",
          `## ${targetLane}`,
          "",
          ...block.slice(1),
          "",
        ].join(lineEnding);
      }
      const lines = content.split(/\r?\n/);
      const destination = this.parseBoard(content).find(
        (candidate) => canonical(candidate.title) === canonical(targetLane)
      );
      if (!destination) {
        inserted = true;
        return this.insertLaneBlock(content, [`## ${targetLane}`, "", ...block.slice(1)], lineEnding);
      }
      let insertAt = destination.end;
      while (insertAt > destination.start + 1 && lines[insertAt - 1].trim() === "") insertAt -= 1;
      lines.splice(insertAt, 0, ...block.slice(1));
      inserted = true;
      return lines.join(lineEnding);
    });
    if (!inserted) {
      new Notice("La note cible doit être vide ou contenir la colonne choisie.");
      return;
    }

    let removed = false;
    await this.processFile(sourceFile, (content) => {
      const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
      const lines = content.split(/\r?\n/);
      const current = this.parseBoard(content).find((candidate) => candidate.key === section.key);
      if (!current) return content;
      lines.splice(current.start, current.end - current.start);
      removed = true;
      return lines.join(lineEnding);
    });
    this.refreshViews(sourcePath);
    this.refreshViews(targetPath);
    const targetName = targetFile.basename;
    if (removed) new Notice(`Colonne déplacée vers « ${targetName} »`);
    else new Notice(`Colonne copiée vers « ${targetName} » ; la source a changé entre-temps.`);
  }

  // Dans une même note, on vide la colonne source dans la colonne cible
  // (ajout en fin) ; la colonne source reste en place, vide.
  async moveLaneCardsWithinBoard(path, section, targetLane) {
    const file = this.getMarkdownFile(path);
    if (!file) return;
    const isBlank = (line) => line.trim() === "";
    let moved = -1;
    let targetTitle = targetLane;
    await this.processFile(file, (content) => {
      const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
      const lines = content.split(/\r?\n/);
      const sections = this.parseBoard(content);
      const source = sections.find((candidate) => candidate.key === section.key);
      const target = sections.find(
        (candidate) =>
          candidate.key !== section.key && canonical(candidate.title) === canonical(targetLane)
      );
      if (!source || !target) return content;
      targetTitle = target.title;
      let first = source.start + 1;
      let last = source.end;
      while (first < last && isBlank(lines[first])) first += 1;
      while (last > first && isBlank(lines[last - 1])) last -= 1;
      moved = source.cards.length;
      if (first >= last) return content;

      const block = lines.slice(first, last).map((line) => dropSnoozeOutsideLater(line, target.title));
      let insertAt = target.end;
      while (insertAt > target.start + 1 && isBlank(lines[insertAt - 1])) insertAt -= 1;
      const inserted = insertAt === target.start + 1 ? ["", ...block] : block;
      // On modifie d'abord la partie la plus basse pour garder les index valides.
      if (insertAt > first) {
        lines.splice(insertAt, 0, ...inserted);
        lines.splice(first, last - first);
      } else {
        lines.splice(first, last - first);
        lines.splice(insertAt, 0, ...inserted);
      }
      return lines.join(lineEnding);
    });
    this.refreshViews(path);
    if (moved < 0) new Notice("La colonne source ou cible n’existe plus.");
    else if (moved === 0) new Notice(`« ${section.title} » est déjà vide.`);
    else new Notice(`${moved} carte${moved > 1 ? "s" : ""} déplacée${moved > 1 ? "s" : ""} vers « ${targetTitle} »`);
  }

  async deleteLane(path, section) {
    const file = this.getMarkdownFile(path);
    if (!file) {
      new Notice("La note de cette liste n’est plus disponible.");
      return false;
    }

    let removedTitle = section.title;
    let removedKeys = [];
    let changed = false;
    await this.processFile(file, (content) => {
      const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
      const lines = content.split(/\r?\n/);
      const current = this.parseBoard(content).find((candidate) => candidate.key === section.key);
      if (!current) return content;
      removedTitle = current.title;
      const removedLineIndexes = new Set(current.cards.map((card) => card.lineIndex));
      removedKeys = this.parseBoardTasks(content, path)
        .filter((task) => removedLineIndexes.has(task.lineIndex))
        .map((task) => task.key);
      lines.splice(current.start, current.end - current.start);
      changed = true;
      return lines.join(lineEnding);
    });

    if (!changed) {
      new Notice("La liste n’existe plus dans la note.");
      return false;
    }

    let storeChanged = false;
    for (const key of removedKeys) {
      if (Object.prototype.hasOwnProperty.call(this.data.timers, key)) {
        delete this.data.timers[key];
        storeChanged = true;
      }
      if (Object.prototype.hasOwnProperty.call(this.data.forcedStarts, key)) {
        delete this.data.forcedStarts[key];
        storeChanged = true;
      }
    }
    if (storeChanged) this.queueSave(true);
    this.boardTasks.delete(path);
    this.refreshViews(path);
    new Notice(`Liste « ${removedTitle} » supprimée.`);
    return true;
  }

  async addLaneToBoard(path, title) {
    const file = this.getMarkdownFile(path);
    if (!file) {
      new Notice("Le tableau n’est plus disponible.");
      return false;
    }
    const laneTitle = String(title || "").replace(/[\r\n]+/g, " ").replace(/^#+\s*/, "").trim();
    if (!laneTitle) {
      new Notice("Indiquez un nom de colonne.");
      return false;
    }
    let added = false;
    await this.processFile(file, (content) => {
      const sections = this.parseBoard(content);
      if (sections.some((section) => canonical(section.title) === canonical(laneTitle))) return content;
      const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
      added = true;
      return this.insertLaneBlock(content, [`## ${laneTitle}`, ""], lineEnding);
    });
    if (!added) {
      new Notice("Une colonne porte déjà ce nom.");
      return false;
    }
    this.boardTasks.delete(path);
    this.refreshViews(path);
    new Notice(`Colonne « ${laneTitle} » ajoutée.`);
    return true;
  }

  async renameLane(path, section, newTitle) {
    const laneTitle = String(newTitle || "").replace(/[\r\n]+/g, " ").replace(/^#+\s*/, "").trim();
    if (!laneTitle) {
      new Notice("Indiquez un nom de colonne.");
      return false;
    }
    if (canonical(laneTitle) === canonical(section.title)) return true;
    const file = this.getMarkdownFile(path);
    if (!file) {
      new Notice("Le tableau n’est plus disponible.");
      return false;
    }
    let renamed = false;
    await this.processFile(file, (content) => {
      const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
      const sections = this.parseBoard(content);
      const current = sections.find((candidate) => candidate.key === section.key);
      if (!current) return content;
      if (sections.some((candidate) =>
        candidate.key !== section.key && canonical(candidate.title) === canonical(laneTitle)
      )) return content;
      const lines = content.split(/\r?\n/);
      lines[current.start] = `## ${laneTitle}`;
      renamed = true;
      return lines.join(lineEnding);
    });
    if (!renamed) {
      new Notice("Une colonne porte déjà ce nom, ou la colonne n’existe plus.");
      return false;
    }
    const hiddenState = this.data.hiddenLanes[path];
    if (hiddenState && Object.prototype.hasOwnProperty.call(hiddenState, section.key)) {
      const occurrence = section.key.split("::").pop();
      hiddenState[`${canonical(laneTitle)}::${occurrence}`] = hiddenState[section.key];
      delete hiddenState[section.key];
      this.queueSave(true);
    }
    this.boardTasks.delete(path);
    this.refreshViews(path);
    new Notice(`Colonne renommée en « ${laneTitle} ».`);
    return true;
  }

  async moveLaneToPosition(path, section, targetSection, before) {
    const file = this.getMarkdownFile(path);
    if (!file) {
      new Notice("Le tableau n’est plus disponible.");
      return false;
    }
    let moved = false;
    await this.processFile(file, (content) => {
      const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
      const sections = this.parseBoard(content);
      const sourceIndex = sections.findIndex((candidate) => candidate.key === section.key);
      const targetIndex = sections.findIndex((candidate) => candidate.key === targetSection.key);
      if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return content;
      const order = sections.map((_candidate, index) => index).filter((index) => index !== sourceIndex);
      let position = order.indexOf(targetIndex);
      if (!before) position += 1;
      order.splice(position, 0, sourceIndex);
      if (order.every((index, position_) => index === position_)) return content;
      const lines = content.split(/\r?\n/);
      const settingsStart = this.settingsBlockStart(lines);
      const clampEnd = (candidate) =>
        settingsStart > candidate.start && settingsStart < candidate.end
          ? settingsStart
          : candidate.end;
      const firstStart = sections[0].start;
      const lastEnd = clampEnd(sections[sections.length - 1]);
      const head = lines.slice(0, firstStart);
      const tail = lines.slice(lastEnd);
      const blocks = sections.map((candidate) => lines.slice(candidate.start, clampEnd(candidate)));
      const rebuilt = [...head];
      for (const index of order) rebuilt.push(...blocks[index]);
      rebuilt.push(...tail);
      moved = true;
      return rebuilt.join(lineEnding);
    });
    if (!moved) return false;
    this.boardTasks.delete(path);
    this.refreshViews(path);
    return true;
  }

  async moveBoard(path, destinationFolder) {
    const file = this.getMarkdownFile(path);
    if (!file) {
      new Notice("Le tableau n’est plus disponible.");
      return false;
    }
    const folderPath = String(destinationFolder || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (folderPath.includes("..")) {
      new Notice("Indiquez un dossier du coffre sans « .. ».");
      return false;
    }
    const destination = folderPath ? this.app.vault.getAbstractFileByPath(folderPath) : null;
    if (folderPath && (!destination || destination.children === undefined)) {
      new Notice("Le dossier de destination n’existe pas.");
      return false;
    }
    const targetPath = normalizePath(folderPath ? `${folderPath}/${file.name}` : file.name);
    if (targetPath === file.path) {
      new Notice("Le tableau est déjà dans ce dossier.");
      return false;
    }
    if (this.app.vault.getAbstractFileByPath(targetPath)) {
      new Notice("Un fichier porte déjà ce nom dans ce dossier.");
      return false;
    }

    const tasksBeforeMove = this.parseBoardTasks(await this.readFile(file), path);
    try {
      await this.app.fileManager.renameFile(file, targetPath);
    } catch (error) {
      console.error("Tâches Kanban: impossible de déplacer le tableau", error);
      new Notice("Impossible de déplacer le tableau.");
      return false;
    }

    const movedFile = this.getMarkdownFile(targetPath);
    const tasksAfterMove = movedFile ? this.parseBoardTasks(await this.readFile(movedFile), targetPath) : [];
    let storeChanged = false;
    for (let index = 0; index < Math.min(tasksBeforeMove.length, tasksAfterMove.length); index += 1) {
      const oldKey = tasksBeforeMove[index].key;
      const newKey = tasksAfterMove[index].key;
      if (oldKey === newKey) continue;
      if (Object.prototype.hasOwnProperty.call(this.data.timers, oldKey)) {
        this.data.timers[newKey] = this.data.timers[oldKey];
        delete this.data.timers[oldKey];
        storeChanged = true;
      }
      if (Object.prototype.hasOwnProperty.call(this.data.forcedStarts, oldKey)) {
        this.data.forcedStarts[newKey] = this.data.forcedStarts[oldKey];
        delete this.data.forcedStarts[oldKey];
        storeChanged = true;
      }
    }
    if (this.migrateCheckProfilesPath(path, targetPath)) {
      storeChanged = true;
    }
    if (storeChanged) this.queueSave(true);
    this.boardTasks.delete(path);
    this.boardTasks.delete(targetPath);
    this.refreshViews(path);
    this.refreshViews(targetPath);
    new Notice(`Tableau déplacé vers « ${folderPath || "la racine du coffre"} »`);
    return true;
  }
};
