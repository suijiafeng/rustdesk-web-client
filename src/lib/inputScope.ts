export type InputScope = 'local' | 'remote';

export const INPUT_SCOPE_ATTR = 'data-input-scope';
export const REMOTE_CAPTURE_ATTR = 'data-remote-capture';
export const INPUT_DIALOG_ATTR = 'data-input-dialog';

const SESSION_CONFIRM_ATTR = 'data-session-confirm';
const SESSION_NOTICE_ATTR = 'data-session-notice';
const ADAPTIVE_SELECT_ATTR = 'data-adaptive-select';
const SESSION_TOOLBAR_ATTR = 'data-session-toolbar';

const OPEN_LOCAL_DIALOG_SELECTOR = [
  `dialog[open]:not([${INPUT_SCOPE_ATTR}="remote"])`,
  `[aria-modal="true"]:not([${INPUT_SCOPE_ATTR}="remote"])`,
  `[${INPUT_SCOPE_ATTR}="local"][${INPUT_DIALOG_ATTR}]`,
].join(', ');

const OPEN_MODAL_DIALOG_SELECTOR = 'dialog[open], [aria-modal="true"]';
const OPEN_MODAL_OR_LISTBOX_SELECTOR = 'dialog[open], [aria-modal="true"], [role="listbox"]';

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const NON_TEXT_INPUT_TYPES = new Set(['checkbox', 'radio', 'range']);
const TEXT_NODE_TYPE = 3;
const ELEMENT_NODE_TYPE = 1;

export interface InputScopeElement {
  tagName?: string;
  nodeType?: number;
  type?: string;
  parentElement?: InputScopeElement | null;
  parentNode?: InputScopeElement | null;
  isContentEditable?: boolean;
  getAttribute(name: string): string | null;
  hasAttribute?(name: string): boolean;
}

export interface InputScopeDocument {
  querySelector(selector: string): unknown;
}

export interface InputScopeOptions {
  captureElement?: EventTarget | null;
  fallback?: InputScope | null;
}

export interface EditableTargetOptions {
  captureElement?: EventTarget | null;
  textOnly?: boolean;
}

function hasAttr(el: InputScopeElement, name: string): boolean {
  if (typeof el.hasAttribute === 'function') return el.hasAttribute(name);
  return el.getAttribute(name) !== null;
}

function isElementLike(value: unknown): value is InputScopeElement {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<InputScopeElement>;
  if (typeof candidate.getAttribute !== 'function') return false;
  return candidate.nodeType === undefined || candidate.nodeType === ELEMENT_NODE_TYPE;
}

/** Normalizes EventTarget values (including Text and SVG nodes) to the nearest Element-like node. */
export function toScopeElement(target: EventTarget | InputScopeElement | null | undefined): InputScopeElement | null {
  if (!target || typeof target !== 'object') return null;
  if (isElementLike(target)) return target;
  const node = target as { nodeType?: number; parentElement?: unknown; parentNode?: unknown };
  if (isElementLike(node.parentElement)) return node.parentElement;
  if (node.nodeType === TEXT_NODE_TYPE && isElementLike(node.parentNode)) return node.parentNode;
  return null;
}

function parentScopeElement(el: InputScopeElement): InputScopeElement | null {
  if (isElementLike(el.parentElement)) return el.parentElement;
  if (el.parentNode && el.parentNode !== el && isElementLike(el.parentNode)) return el.parentNode;
  return null;
}

function readExplicitScope(el: InputScopeElement): InputScope | null {
  const value = el.getAttribute(INPUT_SCOPE_ATTR);
  return value === 'local' || value === 'remote' ? value : null;
}

function isLocalOverlayElement(el: InputScopeElement): boolean {
  const tag = el.tagName?.toUpperCase();
  if (tag === 'DIALOG' && hasAttr(el, 'open')) return true;
  if (el.getAttribute('aria-modal') === 'true') return true;
  const role = el.getAttribute('role');
  return role === 'dialog' || role === 'listbox';
}

function isContentEditableElement(el: InputScopeElement): boolean {
  if (typeof el.isContentEditable === 'boolean') return el.isContentEditable;
  let current: InputScopeElement | null = el;
  while (current) {
    const attr = current.getAttribute('contenteditable');
    if (attr !== null) {
      const normalized = attr.toLowerCase();
      if (normalized === 'inherit') {
        current = parentScopeElement(current);
        continue;
      }
      return normalized === '' || normalized === 'true' || normalized === 'plaintext-only';
    }
    current = parentScopeElement(current);
  }
  return false;
}

function hasAncestorMatching(
  target: EventTarget | InputScopeElement | null | undefined,
  predicate: (el: InputScopeElement) => boolean,
): boolean {
  let current = toScopeElement(target);
  while (current) {
    if (predicate(current)) return true;
    current = parentScopeElement(current);
  }
  return false;
}

/** True only for the hidden remote keyboard/IME capture input inside the stage. */
export function isRemoteCaptureElement(
  target: EventTarget | InputScopeElement | null | undefined,
  captureElement?: EventTarget | null,
): boolean {
  if (!target) return false;
  if (captureElement && target === captureElement) return true;
  const el = toScopeElement(target);
  if (!el) return false;
  const value = el.getAttribute(REMOTE_CAPTURE_ATTR);
  return value === '' || value === 'true';
}

/**
 * True for local editable form controls and contenteditable regions.
 * Always returns false for the hidden remote keyboard/IME capture input.
 */
export function isLocalEditableTarget(
  target: EventTarget | InputScopeElement | null | undefined,
  options?: EditableTargetOptions,
): boolean {
  const el = toScopeElement(target);
  if (!el || isRemoteCaptureElement(el, options?.captureElement)) return false;

  const tag = el.tagName?.toUpperCase();
  if (tag && EDITABLE_TAGS.has(tag)) {
    if (tag === 'INPUT' && options?.textOnly) {
      const type = (el.type ?? el.getAttribute('type') ?? 'text').toLowerCase();
      return !NON_TEXT_INPUT_TYPES.has(type);
    }
    return true;
  }
  return isContentEditableElement(el);
}

/**
 * Resolves whether an event target belongs to local client UI or the remote desktop surface.
 * Precedence:
 * 1. The hidden remote capture input is always `'remote'`.
 * 2. Non-capture editable controls are always `'local'` (fail-safe against leaking local input).
 * 3. Walking upward, the nearest explicit `data-input-scope="local" | "remote"` or semantic
 *    local overlay (`dialog[open]`, `[role="dialog"]`, `[aria-modal="true"]`, `[role="listbox"]`) wins.
 * 4. Otherwise returns `options.fallback ?? null`.
 */
export function resolveInputScope(
  target: EventTarget | InputScopeElement | null | undefined,
  options?: InputScopeOptions,
): InputScope | null {
  const el = toScopeElement(target);
  if (!el) return options?.fallback ?? null;

  if (isRemoteCaptureElement(el, options?.captureElement)) return 'remote';
  if (isLocalEditableTarget(el, { captureElement: options?.captureElement })) return 'local';

  let current: InputScopeElement | null = el;
  while (current) {
    const scope = readExplicitScope(current);
    if (scope === 'local') return 'local';
    if (isLocalOverlayElement(current)) return 'local';
    if (scope === 'remote') return 'remote';
    current = parentScopeElement(current);
  }

  return options?.fallback ?? null;
}

export function isLocalInputTarget(
  target: EventTarget | InputScopeElement | null | undefined,
  options?: Omit<InputScopeOptions, 'fallback'>,
): boolean {
  return resolveInputScope(target, { ...options, fallback: null }) === 'local';
}

export function isRemoteInputTarget(
  target: EventTarget | InputScopeElement | null | undefined,
  options?: Omit<InputScopeOptions, 'fallback'>,
): boolean {
  return resolveInputScope(target, { ...options, fallback: null }) === 'remote';
}

/** True when the event targets the stage background or video canvas directly and is not scoped local. */
export function isStageSurfaceTarget(
  target: EventTarget | InputScopeElement | null | undefined,
  stage: EventTarget | null | undefined,
  canvas: EventTarget | null | undefined,
  options?: Omit<InputScopeOptions, 'fallback'>,
): boolean {
  if (!target) return false;
  if ((stage && target === stage) || (canvas && target === canvas)) {
    return resolveInputScope(target, { ...options, fallback: null }) !== 'local';
  }
  return false;
}

/** True for local popovers, confirm dialogs, and notices that handle Escape before session chrome. */
export function shouldDeferEscapeToLocal(
  target: EventTarget | InputScopeElement | null | undefined,
): boolean {
  return hasAncestorMatching(
    target,
    el =>
      hasAttr(el, ADAPTIVE_SELECT_ATTR) ||
      hasAttr(el, SESSION_CONFIRM_ATTR) ||
      hasAttr(el, SESSION_NOTICE_ATTR),
  );
}

/** True when the target sits inside a session toolbar that supports Escape-to-canvas focus return. */
export function isSessionToolbarTarget(
  target: EventTarget | InputScopeElement | null | undefined,
): boolean {
  return hasAncestorMatching(target, el => hasAttr(el, SESSION_TOOLBAR_ATTR));
}

export function hasOpenLocalDialog(doc: InputScopeDocument | null | undefined): boolean {
  return Boolean(doc?.querySelector(OPEN_LOCAL_DIALOG_SELECTOR));
}

export function hasOpenModalDialog(doc: InputScopeDocument | null | undefined): boolean {
  return Boolean(doc?.querySelector(OPEN_MODAL_DIALOG_SELECTOR));
}

export function hasOpenModalOrListbox(doc: InputScopeDocument | null | undefined): boolean {
  return Boolean(doc?.querySelector(OPEN_MODAL_OR_LISTBOX_SELECTOR));
}
