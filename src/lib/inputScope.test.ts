import assert from 'node:assert/strict';
import test from 'node:test';
import {
  shouldIsolateKeyboardEvent,
  shouldPreventStageTouch,
  shouldPreventWindowWheel,
} from './inputIsolation';
import {
  hasOpenLocalDialog,
  hasOpenModalDialog,
  hasOpenModalOrListbox,
  INPUT_DIALOG_ATTR,
  INPUT_SCOPE_ATTR,
  isLocalEditableTarget,
  isLocalInputTarget,
  isRemoteCaptureElement,
  isRemoteInputTarget,
  isSessionToolbarTarget,
  isStageSurfaceTarget,
  REMOTE_CAPTURE_ATTR,
  resolveInputScope,
  shouldDeferEscapeToLocal,
  toScopeElement,
  type InputScopeElement,
} from './inputScope';

interface FakeNode extends InputScopeElement {
  attrs: Record<string, string>;
  append<T extends FakeNode>(child: T): T;
}

function el(
  tagName: string,
  attrs: Record<string, string> = {},
  extras: { type?: string; isContentEditable?: boolean; nodeType?: number } = {},
): FakeNode {
  const node: FakeNode = {
    tagName,
    nodeType: extras.nodeType ?? 1,
    type: extras.type,
    isContentEditable: extras.isContentEditable,
    parentElement: null,
    parentNode: null,
    attrs,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(node.attrs, name) ? node.attrs[name] : null;
    },
    hasAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(node.attrs, name);
    },
    append<T extends FakeNode>(child: T): T {
      child.parentElement = node;
      child.parentNode = node;
      return child;
    },
  };
  return node;
}

function textNode(parent: FakeNode, useParentNodeOnly = false): EventTarget {
  return {
    nodeType: 3,
    parentElement: useParentNodeOnly ? null : parent,
    parentNode: parent,
  } as unknown as EventTarget;
}

test('resolves nested local-inside-remote and remote-inside-local scopes to nearest ancestor', () => {
  const stage = el('SECTION', { [INPUT_SCOPE_ATTR]: 'remote' });
  const canvas = stage.append(el('CANVAS', { [INPUT_SCOPE_ATTR]: 'remote' }));
  const menu = stage.append(el('DIV', { [INPUT_SCOPE_ATTR]: 'local' }));
  const menuButton = menu.append(el('BUTTON'));
  const menuIcon = menuButton.append(el('svg'));
  const menuPath = menuIcon.append(el('path'));
  const invalidNested = menu.append(el('DIV', { [INPUT_SCOPE_ATTR]: 'unknown' }));
  const invalidChild = invalidNested.append(el('SPAN'));
  const embeddedRemote = menu.append(el('DIV', { [INPUT_SCOPE_ATTR]: 'remote' }));
  const embeddedCanvas = embeddedRemote.append(el('CANVAS'));

  assert.equal(resolveInputScope(stage), 'remote');
  assert.equal(resolveInputScope(canvas), 'remote');
  assert.equal(resolveInputScope(menu), 'local');
  assert.equal(resolveInputScope(menuButton), 'local');
  assert.equal(resolveInputScope(menuIcon), 'local');
  assert.equal(resolveInputScope(menuPath), 'local');
  assert.equal(resolveInputScope(invalidChild), 'local');
  assert.equal(resolveInputScope(embeddedCanvas), 'remote');

  assert.equal(isLocalInputTarget(menuPath), true);
  assert.equal(isRemoteInputTarget(menuPath), false);
  assert.equal(isRemoteInputTarget(canvas), true);
  assert.equal(isLocalInputTarget(canvas), false);
});

test('treats hidden remote capture input as remote and non-editable in all contexts', () => {
  const stage = el('SECTION', { [INPUT_SCOPE_ATTR]: 'remote' });
  const captureByAttr = stage.append(el('INPUT', {
    type: 'text',
    [INPUT_SCOPE_ATTR]: 'remote',
    [REMOTE_CAPTURE_ATTR]: 'true',
  }));
  const bareMain = el('MAIN');
  const captureByRef = bareMain.append(el('INPUT', { type: 'text' }));
  const localWrapper = el('DIV', { [INPUT_SCOPE_ATTR]: 'local' });
  const contradictoryCapture = localWrapper.append(el('INPUT', {
    type: 'text',
    [REMOTE_CAPTURE_ATTR]: 'true',
  }));
  const captureEmptyAttr = stage.append(el('INPUT', {
    type: 'text',
    [REMOTE_CAPTURE_ATTR]: '',
  }));
  const captureDisabledAttr = localWrapper.append(el('INPUT', {
    type: 'text',
    [REMOTE_CAPTURE_ATTR]: 'false',
  }));
  const captureInvalidAttr = localWrapper.append(el('INPUT', {
    type: 'text',
    [REMOTE_CAPTURE_ATTR]: '1',
  }));

  assert.equal(isRemoteCaptureElement(captureByAttr), true);
  assert.equal(resolveInputScope(captureByAttr), 'remote');
  assert.equal(isLocalInputTarget(captureByAttr), false);
  assert.equal(isRemoteInputTarget(captureByAttr), true);
  assert.equal(isLocalEditableTarget(captureByAttr), false);
  assert.equal(isLocalEditableTarget(captureByAttr, { textOnly: true }), false);

  assert.equal(isRemoteCaptureElement(captureByRef, captureByRef as unknown as EventTarget), true);
  assert.equal(resolveInputScope(captureByRef, { captureElement: captureByRef as unknown as EventTarget }), 'remote');
  assert.equal(isLocalEditableTarget(captureByRef, { captureElement: captureByRef as unknown as EventTarget }), false);
  // Without either the attribute or captureElement ref, a bare <input> stays safely local.
  assert.equal(resolveInputScope(captureByRef), 'local');
  assert.equal(isLocalEditableTarget(captureByRef), true);

  assert.equal(resolveInputScope(contradictoryCapture), 'remote');
  assert.equal(isLocalEditableTarget(contradictoryCapture), false);
  assert.equal(isRemoteCaptureElement(captureEmptyAttr), true);
  assert.equal(resolveInputScope(captureEmptyAttr), 'remote');
  assert.equal(isRemoteCaptureElement(captureDisabledAttr), false);
  assert.equal(resolveInputScope(captureDisabledAttr), 'local');
  assert.equal(isLocalEditableTarget(captureDisabledAttr), true);
  assert.equal(isRemoteCaptureElement(captureInvalidAttr), false);
  assert.equal(resolveInputScope(captureInvalidAttr), 'local');
  assert.equal(isLocalEditableTarget(captureInvalidAttr), true);

  // Soft keyboard input inside softbar is NOT remote capture and stays local.
  const softbar = stage.append(el('DIV', { [INPUT_SCOPE_ATTR]: 'local' }));
  const softInput = softbar.append(el('INPUT', { type: 'text' }));
  assert.equal(isRemoteCaptureElement(softInput, captureByAttr as unknown as EventTarget), false);
  assert.equal(resolveInputScope(softInput, { captureElement: captureByAttr as unknown as EventTarget }), 'local');
  assert.equal(isLocalEditableTarget(softInput, { captureElement: captureByAttr as unknown as EventTarget }), true);
});

test('recognizes local editable controls including password, textarea, select, and contenteditable', () => {
  const password = el('INPUT', { type: 'PASSWORD' });
  const defaultInput = el('INPUT');
  const checkbox = el('INPUT', { type: 'checkbox' }, { type: 'checkbox' });
  const radio = el('INPUT', { type: 'radio' }, { type: 'radio' });
  const range = el('INPUT', { type: 'range' }, { type: 'range' });
  const textarea = el('textarea');
  const select = el('SELECT');
  const button = el('BUTTON');

  assert.equal(isLocalEditableTarget(password), true);
  assert.equal(isLocalEditableTarget(password, { textOnly: true }), true);
  assert.equal(isLocalEditableTarget(defaultInput), true);
  assert.equal(isLocalEditableTarget(defaultInput, { textOnly: true }), true);
  assert.equal(isLocalEditableTarget(textarea), true);
  assert.equal(isLocalEditableTarget(textarea, { textOnly: true }), true);
  assert.equal(isLocalEditableTarget(select), true);
  assert.equal(isLocalEditableTarget(select, { textOnly: true }), true);
  assert.equal(isLocalEditableTarget(button), false);

  assert.equal(isLocalEditableTarget(checkbox), true);
  assert.equal(isLocalEditableTarget(checkbox, { textOnly: true }), false);
  assert.equal(isLocalEditableTarget(radio), true);
  assert.equal(isLocalEditableTarget(radio, { textOnly: true }), false);
  assert.equal(isLocalEditableTarget(range), true);
  assert.equal(isLocalEditableTarget(range, { textOnly: true }), false);

  // Unmarked password input inside a remote stage fails safe as local.
  const stage = el('SECTION', { [INPUT_SCOPE_ATTR]: 'remote' });
  const leakedPassword = stage.append(el('INPUT', { type: 'password' }));
  assert.equal(resolveInputScope(leakedPassword), 'local');
  assert.equal(isLocalInputTarget(leakedPassword), true);

  // contenteditable via attribute fallback (mocks without isContentEditable)
  for (const attr of ['', 'true', 'plaintext-only']) {
    const editable = stage.append(el('DIV', { contenteditable: attr }));
    const child = editable.append(el('SPAN'));
    assert.equal(isLocalEditableTarget(editable), true);
    assert.equal(isLocalEditableTarget(child), true);
    assert.equal(resolveInputScope(child), 'local');
  }

  // contenteditable="false" stops inheritance; contenteditable="inherit" continues walking upward.
  const editableRoot = stage.append(el('DIV', { contenteditable: 'true' }));
  const inheritedEditable = editableRoot.append(el('SPAN', { contenteditable: 'inherit' }));
  const inheritedChild = inheritedEditable.append(el('SPAN'));
  const nonEditable = editableRoot.append(el('DIV', { contenteditable: 'false' }));
  const inheritedNonEditable = nonEditable.append(el('SPAN', { contenteditable: 'inherit' }));
  const innerButton = nonEditable.append(el('BUTTON'));
  assert.equal(isLocalEditableTarget(inheritedEditable), true);
  assert.equal(isLocalEditableTarget(inheritedChild), true);
  assert.equal(resolveInputScope(inheritedChild), 'local');
  assert.equal(isLocalEditableTarget(inheritedNonEditable), false);
  assert.equal(resolveInputScope(inheritedNonEditable), 'remote');
  assert.equal(isLocalEditableTarget(innerButton), false);
  assert.equal(resolveInputScope(innerButton), 'remote');

  // Browser boolean isContentEditable is trusted when present
  const browserEditable = stage.append(el('DIV', {}, { isContentEditable: true }));
  const browserNonEditable = editableRoot.append(el('BUTTON', {}, { isContentEditable: false }));
  assert.equal(isLocalEditableTarget(browserEditable), true);
  assert.equal(isLocalEditableTarget(browserNonEditable), false);
});

test('handles semantic local overlays and closed dialog boundaries', () => {
  const stage = el('SECTION', { [INPUT_SCOPE_ATTR]: 'remote' });
  const openDialog = stage.append(el('DIALOG', { open: '' }));
  const dialogBtn = openDialog.append(el('BUTTON'));
  const closedDialog = stage.append(el('DIALOG'));
  const closedChild = closedDialog.append(el('DIV'));
  const roleDialog = stage.append(el('DIV', { role: 'dialog' }));
  const modalDiv = stage.append(el('DIV', { 'aria-modal': 'true' }));
  const listbox = stage.append(el('DIV', { role: 'listbox' }));
  const option = listbox.append(el('DIV', { role: 'option' }));

  assert.equal(resolveInputScope(dialogBtn), 'local');
  assert.equal(resolveInputScope(closedChild), 'remote');
  assert.equal(resolveInputScope(roleDialog), 'local');
  assert.equal(resolveInputScope(modalDiv), 'local');
  assert.equal(resolveInputScope(option), 'local');

  // Explicit remote child inside a dialog still resolves to remote.
  const nestedRemote = roleDialog.append(el('DIV', { [INPUT_SCOPE_ATTR]: 'remote' }));
  const nestedCanvas = nestedRemote.append(el('CANVAS'));
  assert.equal(resolveInputScope(nestedCanvas), 'remote');
});

test('handles null, undefined, non-DOM objects, Text nodes, Document nodes, and fallback semantics', () => {
  const menu = el('DIV', { [INPUT_SCOPE_ATTR]: 'local' });
  const stage = el('SECTION', { [INPUT_SCOPE_ATTR]: 'remote' });
  const doc = { nodeType: 9, getAttribute: () => null } as unknown as EventTarget;
  const bare = el('DIV');

  assert.equal(toScopeElement(null), null);
  assert.equal(toScopeElement(undefined), null);
  assert.equal(toScopeElement({} as EventTarget), null);
  assert.equal(toScopeElement(doc), null);

  assert.equal(resolveInputScope(null), null);
  assert.equal(resolveInputScope(undefined, { fallback: 'remote' }), 'remote');
  assert.equal(resolveInputScope(doc, { fallback: 'local' }), 'local');
  assert.equal(resolveInputScope(bare), null);
  assert.equal(resolveInputScope(bare, { fallback: 'remote' }), 'remote');
  assert.equal(resolveInputScope(bare, { fallback: 'local' }), 'local');
  assert.equal(isLocalInputTarget(bare), false);
  assert.equal(isRemoteInputTarget(bare), false);

  assert.equal(resolveInputScope(textNode(menu)), 'local');
  assert.equal(resolveInputScope(textNode(menu, true)), 'local');
  assert.equal(resolveInputScope(textNode(stage)), 'remote');

  // SVG element whose parentElement is absent falls back to element parentNode.
  const svg = el('svg');
  svg.parentNode = menu;
  assert.equal(resolveInputScope(svg), 'local');
  // Element whose parentNode is Document stops cleanly without treating Document as an element.
  bare.parentNode = doc as unknown as InputScopeElement;
  assert.equal(resolveInputScope(bare), null);
});

test('provides accurate event-specific helpers for stage surface, escape deferral, toolbar, and dialogs', () => {
  const stage = el('SECTION', { [INPUT_SCOPE_ATTR]: 'remote' });
  const canvas = stage.append(el('CANVAS', { [INPUT_SCOPE_ATTR]: 'remote' }));
  const capture = stage.append(el('INPUT', {
    [INPUT_SCOPE_ATTR]: 'remote',
    [REMOTE_CAPTURE_ATTR]: 'true',
  }));
  const toolbar = stage.append(el('DIV', {
    [INPUT_SCOPE_ATTR]: 'local',
    'data-session-toolbar': '',
  }));
  const toolbarBtn = toolbar.append(el('BUTTON'));
  const selectMenu = el('DIV', {
    [INPUT_SCOPE_ATTR]: 'local',
    'data-adaptive-select': '',
  });
  const selectOption = selectMenu.append(el('DIV'));
  const confirmDialog = el('DIALOG', {
    open: '',
    [INPUT_SCOPE_ATTR]: 'local',
    'data-session-confirm': '',
  });
  const notice = stage.append(el('DIV', {
    [INPUT_SCOPE_ATTR]: 'local',
    'data-session-notice': '',
  }));
  const localStage = el('SECTION', { [INPUT_SCOPE_ATTR]: 'local' });

  assert.equal(isStageSurfaceTarget(stage, stage as unknown as EventTarget, canvas as unknown as EventTarget), true);
  assert.equal(isStageSurfaceTarget(canvas, stage as unknown as EventTarget, canvas as unknown as EventTarget), true);
  assert.equal(isStageSurfaceTarget(capture, stage as unknown as EventTarget, canvas as unknown as EventTarget), false);
  assert.equal(isStageSurfaceTarget(toolbarBtn, stage as unknown as EventTarget, canvas as unknown as EventTarget), false);
  assert.equal(isStageSurfaceTarget(localStage, localStage as unknown as EventTarget, canvas as unknown as EventTarget), false);
  assert.equal(isStageSurfaceTarget(null, stage as unknown as EventTarget, canvas as unknown as EventTarget), false);

  assert.equal(shouldDeferEscapeToLocal(selectOption), true);
  assert.equal(shouldDeferEscapeToLocal(textNode(selectOption)), true);
  assert.equal(shouldDeferEscapeToLocal(confirmDialog), true);
  assert.equal(shouldDeferEscapeToLocal(notice), true);
  assert.equal(shouldDeferEscapeToLocal(toolbarBtn), false);
  assert.equal(shouldDeferEscapeToLocal(canvas), false);

  assert.equal(isSessionToolbarTarget(toolbarBtn), true);
  assert.equal(isSessionToolbarTarget(textNode(toolbarBtn)), true);
  assert.equal(isSessionToolbarTarget(notice), false);
  assert.equal(isSessionToolbarTarget(canvas), false);

  const queries: string[] = [];
  const doc = {
    querySelector(selector: string) {
      queries.push(selector);
      return selector.includes(INPUT_DIALOG_ATTR) ? {} : null;
    },
  };
  assert.equal(hasOpenLocalDialog(doc), true);
  assert.equal(hasOpenModalDialog(doc), false);
  assert.equal(hasOpenModalOrListbox(doc), false);
  assert.equal(hasOpenLocalDialog(null), false);
  assert.equal(queries[0], 'dialog[open]:not([data-input-scope="remote"]), [aria-modal="true"]:not([data-input-scope="remote"]), [data-input-scope="local"][data-input-dialog]');
  assert.equal(queries[1], 'dialog[open], [aria-modal="true"]');
  assert.equal(queries[2], 'dialog[open], [aria-modal="true"], [role="listbox"]');

  // Integrates cleanly with inputIsolation helpers.
  assert.equal(shouldIsolateKeyboardEvent({
    phase: 'live',
    chromeOpen: false,
    insideChromeInput: isLocalInputTarget(capture),
  }), true);
  assert.equal(shouldIsolateKeyboardEvent({
    phase: 'live',
    chromeOpen: false,
    insideChromeInput: isLocalInputTarget(toolbarBtn),
  }), false);
  assert.equal(shouldPreventWindowWheel(true, isLocalInputTarget(selectOption)), false);
  assert.equal(shouldPreventWindowWheel(true, isLocalInputTarget(canvas)), true);
  assert.equal(shouldPreventStageTouch(true, isStageSurfaceTarget(canvas, stage as unknown as EventTarget, canvas as unknown as EventTarget)), true);
  assert.equal(shouldPreventStageTouch(true, isStageSurfaceTarget(toolbarBtn, stage as unknown as EventTarget, canvas as unknown as EventTarget)), false);
});
