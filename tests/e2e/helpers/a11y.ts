import type { Locator, Page } from "@playwright/test";

const NAMED_ROLES = new Set([
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "spinbutton",
  "slider",
  "switch",
  "button",
  "link",
  "menuitem",
  "tab",
]);

interface AxNode {
  role: string;
  name?: string;
  children?: AxNode[];
}

/**
 * Interactive elements without an accessible name, taken from Chromium's accessibility tree
 * (what a screen reader announces). Returns "role (path)" strings.
 */
export async function namelessControls(page: Page, root?: Locator): Promise<string[]> {
  const handle = root ? await root.elementHandle() : null;
  const snapshot = (await page.accessibility.snapshot({ interestingOnly: false, root: handle ?? undefined })) as AxNode | null;
  const out: string[] = [];
  const walk = (node: AxNode, path: string[]) => {
    if (NAMED_ROLES.has(node.role) && !(node.name ?? "").trim()) out.push(`${node.role} (in ${path.slice(-3).join(" > ") || "root"})`);
    for (const child of node.children ?? []) walk(child, [...path, node.name ? `${node.role} "${node.name.slice(0, 30)}"` : node.role]);
  };
  if (snapshot) walk(snapshot, []);
  return out;
}

/** Form controls (input/select/textarea) whose DOM has neither a label nor aria-label(ledby). */
export async function unlabeledFormControls(page: Page, scope = "body"): Promise<string[]> {
  return page.evaluate((selector) => {
    const root = document.querySelector(selector) ?? document.body;
    const out: string[] = [];
    root.querySelectorAll("input, select, textarea").forEach((element) => {
      const control = element as HTMLInputElement;
      if (control.type === "hidden") return;
      const labelled =
        (control.labels && control.labels.length > 0 && Array.from(control.labels).some((label) => label.textContent?.trim())) ||
        control.getAttribute("aria-label")?.trim() ||
        (control.getAttribute("aria-labelledby") ?? "")
          .split(/\s+/)
          .some((id) => id && document.getElementById(id)?.textContent?.trim());
      if (!labelled) out.push(`${control.tagName.toLowerCase()}[type=${control.type}][name=${control.name}]#${control.id}`);
    });
    return out;
  }, scope);
}
