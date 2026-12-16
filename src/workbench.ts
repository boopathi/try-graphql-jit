import type Codemirror from "codemirror";
import {
  defaultDocument,
  defaultResolvers,
  defaultSchema,
  defaultVariables,
  makeEditor,
} from "./editor";
import { renderIr, type IrContent } from "./ir-view";

export type FileName =
  | "document.gql"
  | "schema.gql"
  | "resolvers.js"
  | "variables.json"
  | "document-compiled.ir"
  | "document-compiled.js"
  | "coercer-compiled.ir"
  | "coercer-compiled.js";

export type GeneratedContent = Partial<Record<FileName, string | IrContent>>;

interface FileSpec {
  name: FileName;
  generated: boolean;
  badge: string;
  mode: string;
  value?: string;
}

// The order is the order of the file list.
const SPECS: FileSpec[] = [
  {
    name: "document.gql",
    generated: false,
    badge: "gql",
    mode: "graphql",
    value: defaultDocument,
  },
  {
    name: "schema.gql",
    generated: false,
    badge: "gql",
    mode: "graphql",
    value: defaultSchema,
  },
  {
    name: "resolvers.js",
    generated: false,
    badge: "js",
    mode: "javascript",
    value: defaultResolvers,
  },
  {
    name: "variables.json",
    generated: false,
    badge: "json",
    mode: "application/json",
    value: defaultVariables,
  },
  { name: "document-compiled.ir", generated: true, badge: "ir", mode: "" },
  {
    name: "document-compiled.js",
    generated: true,
    badge: "js",
    mode: "javascript",
  },
  { name: "coercer-compiled.ir", generated: true, badge: "ir", mode: "" },
  {
    name: "coercer-compiled.js",
    generated: true,
    badge: "js",
    mode: "javascript",
  },
];

const OPEN_BY_DEFAULT: FileName[] = [
  "document.gql",
  "schema.gql",
  "resolvers.js",
];

interface FileState {
  spec: FileSpec;
  surface: HTMLElement;
  editor?: Codemirror.Editor;
  available: boolean;
}

export interface WorkbenchOptions {
  fileList: HTMLElement;
  tabBar: HTMLElement;
  surfaces: HTMLElement;
  /** Adds the breakpoint gutter to the compiled query. */
  showDebuggingTools: boolean;
  /** Called when a different kind of file becomes the active tab. */
  onKindChange?: (kind: "ir" | "other") => void;
}

/** The file list, the open tabs and the surface that each file draws on. */
export class Workbench {
  private readonly files = new Map<FileName, FileState>();
  private readonly options: WorkbenchOptions;
  private readonly empty: HTMLElement;
  private tabs: FileName[] = [...OPEN_BY_DEFAULT];
  private active: FileName | undefined = "document.gql";
  private stale = false;

  constructor(options: WorkbenchOptions) {
    this.options = options;
    this.empty = document.createElement("div");
    this.empty.className = "tab-empty";
    this.empty.textContent = "Open a file from the list.";
    options.surfaces.append(this.empty);

    for (const spec of SPECS) {
      const isBinary = spec.badge === "ir";
      const surface = document.createElement("div");
      surface.className = isBinary
        ? "wire-viewer"
        : "editor-surface tab-surface";
      surface.hidden = true;
      options.surfaces.append(surface);
      const state: FileState = { spec, surface, available: !spec.generated };
      if (!isBinary) {
        state.editor = makeEditor(surface, {
          value: spec.value ?? "",
          mode: spec.mode,
          readOnly: spec.generated,
          lineNumbers: spec.generated,
          autoCloseBrackets: "",
          gutters:
            spec.name === "document-compiled.js" && options.showDebuggingTools
              ? ["breakpoints", "CodeMirror-linenumbers"]
              : spec.generated
                ? ["CodeMirror-linenumbers"]
                : [],
        }).editor;
        state.editor.setSize(null, "100%");
      }
      this.files.set(spec.name, state);
    }

    options.fileList.addEventListener("click", (event) => {
      const name = this.fileOf(event.target);
      if (name) this.open(name);
    });
    options.tabBar.addEventListener("click", (event) => {
      const target = event.target as Element;
      const name = this.fileOf(target);
      if (!name) return;
      if (target.closest("[data-close]")) this.close(name);
      else this.activate(name);
    });
    options.tabBar.addEventListener("auxclick", (event) => {
      const name = this.fileOf(event.target);
      if (name && event.button === 1) this.close(name);
    });

    this.render();
    this.show();
  }

  /** The CodeMirror editor and element of a file that is drawn as text. */
  editor(name: FileName) {
    const state = this.files.get(name)!;
    if (!state.editor) throw new Error(`${name} has no text editor`);
    return { el: state.surface, editor: state.editor };
  }

  /** Opens a file in a tab, or shows its tab if it is open. */
  open(name: FileName) {
    const state = this.files.get(name);
    if (!state?.available) return;
    if (!this.tabs.includes(name)) this.tabs.push(name);
    this.activate(name);
    if (!state.spec.generated) state.editor?.focus();
  }

  activate(name: FileName) {
    this.active = name;
    this.render();
    this.show();
  }

  close(name: FileName) {
    const at = this.tabs.indexOf(name);
    if (at < 0) return;
    this.tabs.splice(at, 1);
    if (this.active === name) {
      this.active = this.tabs[Math.min(at, this.tabs.length - 1)];
    }
    this.render();
    this.show();
  }

  /** Adds the generated files, or removes them all when there is no content. */
  setGenerated(content: GeneratedContent | undefined) {
    for (const state of this.files.values()) {
      if (!state.spec.generated) continue;
      const value = content?.[state.spec.name];
      state.available = value !== undefined;
      if (value === undefined) continue;
      if (typeof value === "string") state.editor?.getDoc().setValue(value);
      else renderIr(state.surface, value);
    }
    this.tabs = this.tabs.filter((name) => this.files.get(name)!.available);
    if (this.active && !this.files.get(this.active)!.available) {
      this.active = this.tabs[this.tabs.length - 1];
    }
    this.stale = false;
    this.render();
    this.show();
  }

  /** The generated files no longer match the sources. */
  setStale(stale: boolean) {
    if (this.stale === stale) return;
    this.stale = stale;
    this.render();
  }

  refreshActive() {
    if (this.active) this.files.get(this.active)?.editor?.refresh();
  }

  // Moves only the tab bar, so the page itself never scrolls.
  private revealActiveTab() {
    const bar = this.options.tabBar;
    const tab = Array.from(bar.children).find(
      (child) => (child as HTMLElement).dataset.file === this.active,
    ) as HTMLElement | undefined;
    if (!tab) return;
    const left = tab.offsetLeft - bar.offsetLeft;
    if (left < bar.scrollLeft) bar.scrollLeft = left;
    else if (left + tab.offsetWidth > bar.scrollLeft + bar.clientWidth) {
      bar.scrollLeft = left + tab.offsetWidth - bar.clientWidth;
    }
  }

  private fileOf(target: EventTarget | null) {
    const node = (target as Element | null)?.closest<HTMLElement>(
      "[data-file]",
    );
    return node?.dataset.file as FileName | undefined;
  }

  private shownKind: "ir" | "other" | undefined;

  private show() {
    for (const [name, state] of this.files) {
      state.surface.hidden = name !== this.active;
    }
    // Report a change between plan files and the rest, not every tab switch.
    const kind =
      this.active && this.files.get(this.active)!.spec.badge === "ir"
        ? "ir"
        : "other";
    if (kind !== this.shownKind) {
      this.shownKind = kind;
      this.options.onKindChange?.(kind);
    }
    this.empty.hidden = this.active !== undefined;
    this.revealActiveTab();
    this.refreshActive();
    requestAnimationFrame(() => this.refreshActive());
  }

  private render() {
    this.renderList();
    this.renderTabs();
  }

  private renderList() {
    const list = this.options.fileList;
    list.replaceChildren();
    const add = (spec: FileSpec) => {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "file";
      button.dataset.file = spec.name;
      button.classList.toggle("is-active", spec.name === this.active);
      button.classList.toggle("is-stale", spec.generated && this.stale);
      if (spec.generated && this.stale) {
        button.title = "Out of date. Compile again to refresh it.";
      }
      const badge = document.createElement("span");
      badge.className = `file-badge file-badge-${spec.badge}`;
      badge.textContent = spec.badge;
      button.append(badge, spec.name);
      item.append(button);
      list.append(item);
    };
    const note = (text: string, className: string) => {
      const item = document.createElement("li");
      item.className = className;
      item.textContent = text;
      list.append(item);
    };
    SPECS.filter((spec) => !spec.generated).forEach(add);
    const generated = SPECS.filter(
      (spec) => spec.generated && this.files.get(spec.name)!.available,
    );
    if (generated.length) {
      note("Generated", "file-group");
      generated.forEach(add);
    } else {
      note("Compile to create the IR, wire and JS files.", "file-hint");
    }
  }

  private renderTabs() {
    const bar = this.options.tabBar;
    bar.replaceChildren();
    for (const name of this.tabs) {
      const spec = this.files.get(name)!.spec;
      const tab = document.createElement("div");
      tab.className = "file-tab";
      tab.dataset.file = name;
      tab.classList.toggle("is-stale", spec.generated && this.stale);

      const label = document.createElement("button");
      label.type = "button";
      label.className = "file-tab-label";
      label.setAttribute("role", "tab");
      label.setAttribute("aria-selected", String(name === this.active));
      label.textContent = name;
      const close = document.createElement("button");
      close.type = "button";
      close.className = "file-tab-close";
      close.dataset.close = "";
      close.setAttribute("aria-label", `Close ${name}`);
      close.textContent = "×";
      tab.append(label, close);
      bar.append(tab);
    }
  }
}
