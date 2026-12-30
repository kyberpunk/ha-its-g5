export type Child = HTMLElement | Text | string | number | null | undefined;

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, options: { className?: string; text?: string; title?: string } = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.className) node.className = options.className;
  if (options.text) node.textContent = options.text;
  if (options.title) node.title = options.title;
  for (const child of children) {
    if (child != null) node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

export function button(text: string, action: () => void, className = ''): HTMLButtonElement {
  const node = element('button', { text, className });
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

export function labeled(label: string, control: HTMLElement): HTMLLabelElement {
  return element('label', {}, element('span', { text: label }), control);
}

export function input(type: string, value = '', attributes: Record<string, string> = {}): HTMLInputElement {
  const node = element('input');
  node.type = type;
  node.value = value;
  for (const [key, val] of Object.entries(attributes)) node.setAttribute(key, val);
  return node;
}

export function select(items: [string, string][], value = ''): HTMLSelectElement {
  const node = element('select');
  for (const [id, label] of items) {
    const option = element('option', { text: label });
    option.value = id;
    node.append(option);
  }
  node.value = value;
  return node;
}

export function details(label: string, ...children: Child[]): HTMLDetailsElement {
  return element('details', {}, element('summary', { text: label }), ...children);
}

export function checkbox(label: string, checked: boolean): [HTMLLabelElement, HTMLInputElement] {
  const control = input('checkbox');
  control.checked = checked;
  return [labeled(label, control), control];
}
