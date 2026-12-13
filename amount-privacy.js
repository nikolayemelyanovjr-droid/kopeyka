import { icon } from './icons.js?v=1.14.3';

// This preference belongs to the screen, independent of wallet and family sync.
const storageKey = 'kopeyka.hide-amounts.v1';
const mask = '••••\u00a0₽';
const originals = new WeakMap();
let hidden = false;

export function amountsHidden() { return hidden; }

// Mask actual text, including SVG and accessible labels. Never put the original
// in a data attribute or a title. Detached previews can be garbage collected.
function updateNode(node) {
  const label = node.hasAttribute('data-amount-label');
  if (hidden) {
    if (originals.has(node)) return;
    originals.set(node, label ? node.getAttribute('aria-label') : node.textContent);
    if (label) node.setAttribute('aria-label', node.dataset.amountLabel);
    else node.textContent = node.dataset.amount === 'digits' ? '••••' : mask;
  } else if (originals.has(node)) {
    if (label) node.setAttribute('aria-label', originals.get(node));
    else node.textContent = originals.get(node);
    originals.delete(node);
  }
}

// Called synchronously by each template renderer, before the next paint.
export function applyAmountPrivacy(root) {
  root.querySelectorAll('[data-amount], [data-amount-label]').forEach(updateNode);
}

export function setAmount(node, value) {
  if (!node.hasAttribute('data-amount')) node.setAttribute('data-amount', '');
  if (hidden) originals.set(node, value);
  else originals.delete(node);
  const text = hidden ? mask : value;
  if (node.textContent !== text) node.textContent = text;
  return node;
}

export function createEyeButton() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'amount-eye';
  button.showState = (masked, label = 'суммы') => {
    button.title = (masked ? 'Показать ' : 'Скрыть ') + label;
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', String(masked));
    button.innerHTML = icon(masked ? 'eye-off' : 'eye', 21);
  };
  return button;
}

export function mountAmountVisibility() {
  const button = createEyeButton();
  button.id = 'amount-visibility';
  function display(next) {
    hidden = next;
    document.documentElement.classList.toggle('amounts-hidden', hidden);
    button.showState(hidden);
    applyAmountPrivacy(document);
    window.dispatchEvent(new Event('kopeyka:amount-visibility'));
  }
  function restore() {
    let saved;
    try { saved = localStorage.getItem(storageKey) === '1'; }
    catch { return; }
    if (saved !== hidden) display(saved);
  }
  button.showState(hidden);
  restore();
  button.onclick = () => {
    display(!hidden);
    try { localStorage.setItem(storageKey, hidden ? '1' : '0'); }
    catch { /* The switch still works for this session. */ }
  };
  window.addEventListener('storage', event => {
    if (event.key === storageKey || event.key === null) restore();
  });
  window.addEventListener('pageshow', event => { if (event.persisted) restore(); });
  return button;
}
