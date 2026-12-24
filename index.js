/**
 * Additional Info Tooltips for SillyTavern.
 *
 * Shows the complete text of <small class="ch_additional_info"> elements on
 * mouse hover and after a long press on touch devices. Event delegation keeps
 * the behavior working when SillyTavern rebuilds its character/persona lists.
 */

const TARGET_SELECTOR = 'small.ch_additional_info';
const TOOLTIP_ID = 'ait-full-text-tooltip';
const INSTANCE_KEY = Symbol.for('sillytavern.additional-info-tooltip.instance');
/** @type {typeof globalThis & { [INSTANCE_KEY]?: { destroy(): void } }} */
const registry = globalThis;

const HOVER_DELAY_MS = 120;
const HOVER_EXIT_DELAY_MS = 180;
const LONG_PRESS_DELAY_MS = 550;
const LONG_PRESS_MOVE_TOLERANCE_PX = 12;
const CLICK_SUPPRESSION_MS = 1_000;
const VIEWPORT_MARGIN_PX = 8;
const TARGET_GAP_PX = 10;
const CLICK_SCOPE_SELECTOR = '.avatar-container, .character_select, .group_select, .bogus_folder_select';

const MODE = Object.freeze({
    HOVER: 'hover',
    FOCUS: 'focus',
    LONG_PRESS: 'long-press',
});

/**
 * @param {EventTarget | null} node
 * @returns {HTMLElement | null}
 */
function getTarget(node) {
    const element = node instanceof Element ? node : null;
    const target = element?.closest(TARGET_SELECTOR);
    return target instanceof HTMLElement ? target : null;
}

/**
 * @param {number} value
 * @param {number} minimum
 * @param {number} maximum
 * @returns {number}
 */
function clamp(value, minimum, maximum) {
    return Math.min(Math.max(value, minimum), Math.max(minimum, maximum));
}

/**
 * @param {HTMLElement} target
 * @returns {string}
 */
function getFullText(target) {
    return target.textContent?.trim() ?? '';
}

/** @param {HTMLElement} target */
function getTargetRect(target) {
    if (!target.isConnected || !target.matches(TARGET_SELECTOR) || target.closest('[hidden], dialog:not([open])')) {
        return null;
    }
    const rect = target.getBoundingClientRect();
    return rect.width && rect.height && getComputedStyle(target).visibility === 'visible' ? rect : null;
}

/**
 * Add the tooltip to the target's accessible description without replacing
 * descriptions supplied by SillyTavern or another extension.
 *
 * @param {HTMLElement} target
 */
function addAriaDescription(target) {
    const ids = (target.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
    if (ids.includes(TOOLTIP_ID)) {
        return false;
    }
    ids.push(TOOLTIP_ID);
    target.setAttribute('aria-describedby', ids.join(' '));
    return true;
}

/**
 * @param {HTMLElement} target
 */
function removeAriaDescription(target) {
    const ids = (target.getAttribute('aria-describedby') ?? '')
        .split(/\s+/)
        .filter(id => id && id !== TOOLTIP_ID);

    if (ids.length > 0) {
        target.setAttribute('aria-describedby', ids.join(' '));
    } else {
        target.removeAttribute('aria-describedby');
    }
}

function createController() {
    const abortController = new AbortController();
    const { signal } = abortController;

    const tooltip = document.createElement('div');
    tooltip.id = TOOLTIP_ID;
    tooltip.className = 'ait-tooltip';
    tooltip.setAttribute('role', 'tooltip');
    tooltip.hidden = true;
    document.body.append(tooltip);
    // Dialogs can replace their children, including the shared tooltip.
    // Keep the title styles active independently of where it is mounted.
    document.documentElement.setAttribute('data-ait-tooltips', '');

    /** @type {HTMLElement | null} */
    let activeTarget = null;
    let ownsDescription = false;
    /** @type {HTMLElement | null} */
    let focusedTarget = null;
    /** @type {string | null} */
    let activeMode = null;
    /** @type {HTMLElement | null} */
    let hoverCandidate = null;
    /** @type {number | null} */
    let hoverTimer = null;
    /** @type {number | null} */
    let hoverExitTimer = null;
    let tooltipHovered = false;
    /** @type {number | null} */
    let positionFrame = null;

    /**
     * @typedef {object} PressState
     * @property {number} pointerId
     * @property {HTMLElement} target
     * @property {Element} scope
     * @property {number} startX
     * @property {number} startY
     * @property {number | null} timer
     * @property {boolean} triggered
     * @property {boolean} dismissOnly
     */

    // Mouse, pen and touch can each have a primary pointer at the same time.
    /** @type {Map<string, PressState>} */
    const presses = new Map();
    /** @type {Map<string, { pointerId: number, scope: Element, until: number, timer: number }>} */
    const suppressedClicks = new Map();
    let lastReleaseType = '';

    function clearHoverTimer() {
        if (hoverTimer !== null) {
            window.clearTimeout(hoverTimer);
            hoverTimer = null;
        }
        hoverCandidate = null;
    }

    function clearHoverExitTimer() {
        if (hoverExitTimer !== null) {
            window.clearTimeout(hoverExitTimer);
            hoverExitTimer = null;
        }
    }

    /** @param {HTMLElement} target */
    function scheduleHoverExit(target) {
        clearHoverExitTimer();
        hoverExitTimer = window.setTimeout(() => {
            hoverExitTimer = null;
            if (!tooltipHovered && activeTarget === target && activeMode === MODE.HOVER) {
                hideOrRestoreFocus();
            }
        }, HOVER_EXIT_DELAY_MS);
    }

    function cancelPositionFrame() {
        if (positionFrame !== null) {
            window.cancelAnimationFrame(positionFrame);
            positionFrame = null;
        }
    }

    /** @param {string} type */
    function cancelPress(type) {
        const press = presses.get(type);
        if (press && press.timer !== null) {
            window.clearTimeout(press.timer);
        }
        presses.delete(type);
    }

    /** @param {Node} [scroller] */
    function cancelPendingPresses(scroller) {
        for (const [type, press] of presses) {
            if (press.timer !== null && (!scroller || scroller.contains(press.target))) {
                cancelPress(type);
            }
        }
    }

    /**
     * @param {PressState} press
     * @param {PointerEvent} event
     */
    function suppressNextClick(press, event) {
        const type = event.pointerType;
        clearClickSuppression(type);
        const releaseScope = event.target instanceof Element ? event.target.closest(CLICK_SCOPE_SELECTOR) : null;
        suppressedClicks.set(type, {
            pointerId: press.pointerId,
            scope: releaseScope ?? press.scope,
            until: performance.now() + CLICK_SUPPRESSION_MS,
            timer: window.setTimeout(() => clearClickSuppression(type), CLICK_SUPPRESSION_MS),
        });
    }

    /** @param {string} type */
    function clearClickSuppression(type) {
        const click = suppressedClicks.get(type);
        if (click) {
            window.clearTimeout(click.timer);
            suppressedClicks.delete(type);
        }
    }

    function hideTooltip() {
        // A different title may already be waiting to open as this one closes.
        clearHoverExitTimer();
        cancelPositionFrame();
        observer.disconnect();
        resizeObserver?.disconnect();

        if (activeTarget && ownsDescription) {
            removeAriaDescription(activeTarget);
        }

        ownsDescription = false;
        if (focusedTarget === activeTarget) {
            focusedTarget = null;
        }
        activeTarget = null;
        activeMode = null;
        tooltipHovered = false;
        tooltip.hidden = true;
        tooltip.removeAttribute('popover');
        tooltip.removeAttribute('data-placement');
        tooltip.removeAttribute('data-visible');
        tooltip.textContent = '';
        if (tooltip.parentElement && tooltip.parentElement !== document.body) {
            document.body.append(tooltip);
        }
    }

    function hideOrRestoreFocus() {
        // Removing a hovered card can end a hover without pointerout.
        // Keep any new hover delay running while restoring keyboard focus.
        if (activeMode === MODE.HOVER && focusedTarget !== activeTarget
            && focusedTarget?.contains(document.activeElement) && tooltip.isConnected) {
            showTooltip(focusedTarget, MODE.FOCUS);
        } else {
            hideTooltip();
        }
    }

    function dismissTooltip() {
        focusedTarget = null;
        clearHoverTimer();
        // Dismissing a tooltip while the finger is still down must not turn
        // the eventual release into a tap. Only cancel untriggered holds.
        cancelPendingPresses();
        if (activeTarget) {
            hideTooltip();
        }
    }

    function getPlacementArea() {
        const view = window.visualViewport;
        let viewportLeft = view?.offsetLeft ?? 0;
        let viewportTop = view?.offsetTop ?? 0;
        let viewportRight = viewportLeft + (view?.width ?? window.innerWidth);
        let viewportBottom = viewportTop + (view?.height ?? window.innerHeight);
        let originX = 0;
        let originY = 0;
        let scaleX = 1;
        let scaleY = 1;
        const dialog = tooltip.parentElement?.matches('dialog') ? tooltip.parentElement : null;
        if (dialog) {
            // Scripted animations don't dispatch CSS animationend events.
            if (dialog.getAnimations?.().some(a => a.playState === 'running' && a.playbackRate !== 0
                && a.effect?.getComputedTiming().endTime !== Infinity)) {
                queuePosition();
            }
            // Without native popovers a transformed dialog can be the fixed
            // containing block. Account for its origin, scale and clipping.
            if (!tooltip.hasAttribute('popover') && tooltip.offsetParent === dialog) {
                const box = dialog.getBoundingClientRect();
                scaleX = box.width / dialog.offsetWidth || 1;
                scaleY = box.height / dialog.offsetHeight || 1;
                const left = box.left + dialog.clientLeft * scaleX;
                const top = box.top + dialog.clientTop * scaleY;
                originX = left - dialog.scrollLeft * scaleX;
                originY = top - dialog.scrollTop * scaleY;
                if (getComputedStyle(dialog).overflow !== 'visible') {
                    viewportLeft = Math.max(viewportLeft, left);
                    viewportTop = Math.max(viewportTop, top);
                    viewportRight = Math.min(viewportRight, left + dialog.clientWidth * scaleX);
                    viewportBottom = Math.min(viewportBottom, top + dialog.clientHeight * scaleY);
                }
            }
        }
        return { viewportLeft, viewportTop, viewportRight, viewportBottom, originX, originY, scaleX, scaleY };
    }

    function positionTooltip() {
        positionFrame = null;

        const targetRect = activeTarget && getTargetRect(activeTarget);
        if (!targetRect || tooltip.hidden || !tooltip.isConnected) {
            hideOrRestoreFocus();
            return;
        }

        const { viewportLeft, viewportTop, viewportRight, viewportBottom, originX, originY, scaleX, scaleY } = getPlacementArea();
        const viewportWidth = viewportRight - viewportLeft;
        const viewportHeight = viewportBottom - viewportTop;
        if (targetRect.right <= viewportLeft || targetRect.left >= viewportRight
            || targetRect.bottom <= viewportTop || targetRect.top >= viewportBottom) {
            hideOrRestoreFocus();
            return;
        }
        const spaceAbove = targetRect.top - viewportTop;
        const spaceBelow = viewportBottom - targetRect.bottom;
        // Limit long titles to the roomier side so the trigger remains usable.
        // Keep one readable line when zoom leaves very little room on either side.
        const sideHeight = Math.max(spaceAbove, spaceBelow) - TARGET_GAP_PX - VIEWPORT_MARGIN_PX;
        const maxHeight = Math.max(1, viewportHeight - (VIEWPORT_MARGIN_PX * 2));
        const maxWidth = Math.max(1, viewportWidth - (VIEWPORT_MARGIN_PX * 2));
        tooltip.style.maxWidth = `min(32rem, ${maxWidth / scaleX}px)`;
        tooltip.style.maxHeight = `min(${maxHeight / scaleY}px, max(3em, ${sideHeight / scaleY}px))`;
        const tooltipRect = tooltip.getBoundingClientRect();

        const centeredLeft = targetRect.left + (targetRect.width / 2) - (tooltipRect.width / 2);
        const left = clamp(
            centeredLeft,
            viewportLeft + VIEWPORT_MARGIN_PX,
            viewportRight - tooltipRect.width - VIEWPORT_MARGIN_PX,
        );

        const aboveTop = targetRect.top - tooltipRect.height - TARGET_GAP_PX;
        const belowTop = targetRect.bottom + TARGET_GAP_PX;
        const fitsAbove = aboveTop >= viewportTop + VIEWPORT_MARGIN_PX;
        const fitsBelow = belowTop + tooltipRect.height <= viewportBottom - VIEWPORT_MARGIN_PX;
        const placeAbove = fitsAbove || (!fitsBelow && spaceAbove >= spaceBelow);
        const placement = placeAbove ? 'above' : 'below';
        const preferredTop = placeAbove ? aboveTop : belowTop;
        const top = clamp(
            preferredTop,
            viewportTop + VIEWPORT_MARGIN_PX,
            viewportBottom - tooltipRect.height - VIEWPORT_MARGIN_PX,
        );

        const targetCenter = targetRect.left + (targetRect.width / 2);
        const arrowX = clamp(targetCenter, left + 12, left + tooltipRect.width - 12);
        const arrowY = placeAbove ? top + tooltipRect.height : top;

        tooltip.style.left = `${Math.round((left - originX) / scaleX)}px`;
        tooltip.style.top = `${Math.round((top - originY) / scaleY)}px`;
        tooltip.style.setProperty('--ait-arrow-x', `${Math.round((arrowX - originX) / scaleX)}px`);
        tooltip.style.setProperty('--ait-arrow-y', `${Math.round((arrowY - originY) / scaleY)}px`);
        tooltip.dataset.placement = placement;
        tooltip.dataset.visible = 'true';
    }

    function queuePosition() {
        if (positionFrame === null) {
            positionFrame = window.requestAnimationFrame(positionTooltip);
        }
    }

    /** @param {string} text */
    function setTooltipText(text) {
        tooltip.textContent = text;
        tooltip.scrollTop = 0;
    }

    /** @param {HTMLElement} target */
    function observeTarget(target) {
        observer.disconnect();
        resizeObserver?.disconnect();

        // A modal dialog makes the rest of the document inert, regardless of z-index.
        const container = target.closest(CSS.supports('selector(:modal)') ? 'dialog:modal' : 'dialog[open]') ?? document.body;
        if (tooltip.parentElement !== container) {
            container.append(tooltip);
        }
        // Transforms and filters on a dialog change the origin of fixed
        // descendants. The browser's top layer keeps viewport coordinates
        // while the tooltip stays inside the dialog for input and focus.
        if (container !== document.body && typeof tooltip.showPopover === 'function') {
            tooltip.popover = 'manual';
            if (!tooltip.matches(':popover-open')) {
                tooltip.showPopover();
            }
        } else {
            tooltip.removeAttribute('popover');
        }

        // Watch the title and its path to the document, without observing
        // every text edit and style change in unrelated panels such as chat.
        const options = { childList: true, attributeFilter: ['class', 'style', 'hidden', 'open'] };
        observer.observe(target, { ...options, subtree: true, characterData: true });
        resizeObserver?.observe(target);
        resizeObserver?.observe(tooltip);
        for (let parent = target.parentElement; parent; parent = parent.parentElement) {
            observer.observe(parent, options);
            resizeObserver?.observe(parent);
        }
    }

    /**
     * @param {HTMLElement} target
     * @param {string} mode
     */
    function showTooltip(target, mode) {
        const fullText = getFullText(target);
        if (!fullText || !getTargetRect(target)) {
            if (mode !== MODE.HOVER) {
                hideTooltip();
            }
            return false;
        }

        clearHoverExitTimer();
        if (activeTarget !== target) {
            if (activeTarget && ownsDescription) {
                removeAriaDescription(activeTarget);
            }
            ownsDescription = addAriaDescription(target);
        }

        activeTarget = target;
        activeMode = mode;
        tooltip.hidden = false;
        setTooltipText(fullText);
        observeTarget(target);
        queuePosition();
        return true;
    }

    /** @param {PointerEvent} event */
    function onPointerOver(event) {
        if (event.pointerType === 'touch' || event.pointerType === 'pen') {
            return;
        }

        const target = getTarget(event.target);
        if (!target) {
            return;
        }

        const previous = event.relatedTarget;
        if (previous instanceof Node && target.contains(previous)) {
            return;
        }

        clearHoverTimer();
        if (activeTarget === target) {
            clearHoverExitTimer();
            if (activeMode === MODE.FOCUS) {
                activeMode = MODE.HOVER;
            }
            return;
        }

        hoverCandidate = target;
        hoverTimer = window.setTimeout(() => {
            hoverTimer = null;
            hoverCandidate = null;
            if (target.isConnected) {
                showTooltip(target, MODE.HOVER);
            }
        }, HOVER_DELAY_MS);
    }

    /** @param {PointerEvent} event */
    function onPointerOut(event) {
        if (event.pointerType === 'touch' || event.pointerType === 'pen') {
            return;
        }

        const target = getTarget(event.target);
        if (!target) {
            return;
        }

        const next = event.relatedTarget;
        if (next instanceof Node && target.contains(next)) {
            return;
        }

        if (hoverCandidate === target) {
            clearHoverTimer();
        }
        if (activeTarget === target && activeMode === MODE.HOVER) {
            if (focusedTarget === target) {
                activeMode = MODE.FOCUS;
                return;
            }
            const nextIsTooltip = next instanceof Node && tooltip.contains(next);
            if (!nextIsTooltip) {
                scheduleHoverExit(target);
            }
        }
    }

    /** @param {PointerEvent} event */
    function onTooltipPointerEnter(event) {
        if (event.pointerType === 'touch') {
            return;
        }
        tooltipHovered = true;
        clearHoverExitTimer();
    }

    /** @param {PointerEvent} event */
    function onTooltipPointerLeave(event) {
        if (event.pointerType === 'touch') {
            return;
        }
        tooltipHovered = false;

        const next = event.relatedTarget;
        if (activeTarget && next instanceof Node && activeTarget.contains(next)) {
            clearHoverExitTimer();
            return;
        }
        if (activeTarget && activeMode === MODE.HOVER) {
            scheduleHoverExit(activeTarget);
        }
    }

    /** @param {Event} event */
    function onTooltipPress(event) {
        // The tooltip lives outside the drawer. SillyTavern would otherwise treat
        // scrolling or selecting its text as a press outside the drawer.
        if (activeTarget?.closest('.openDrawer')) {
            event.stopPropagation();
        }
    }

    /** @param {FocusEvent} event */
    function onFocusIn(event) {
        const target = getTarget(event.target);
        // Clicks and taps can also focus a title. Let the pointer handlers
        // decide when to open and dismiss the tooltip in that case.
        if (target && event.target instanceof Element && event.target.matches(':focus-visible')) {
            clearHoverTimer();
            const alreadyHovered = activeTarget === target && activeMode === MODE.HOVER
                && hoverExitTimer === null && !tooltipHovered;
            if (alreadyHovered || showTooltip(target, MODE.FOCUS)) {
                focusedTarget = target;
            }
        }
    }

    /** @param {FocusEvent} event */
    function onFocusOut(event) {
        const target = focusedTarget;
        const next = event.relatedTarget;
        if (!target || (next instanceof Node && target.contains(next))) {
            return;
        }
        focusedTarget = null;
        if (activeTarget === target && activeMode === MODE.FOCUS) {
            if (tooltipHovered) {
                activeMode = MODE.HOVER;
            } else {
                hideTooltip();
            }
        }
    }

    /** @param {PointerEvent} event */
    function onPointerDown(event) {
        const target = getTarget(event.target);
        const isInsideTooltip = event.target instanceof Node && tooltip.contains(event.target);
        const type = event.pointerType;
        const isTouchLike = type === 'touch' || type === 'pen';
        const isPrimaryPress = event.isPrimary && event.button === 0;
        // A window switch can lose the release. Never reuse the old hold
        // when this pointer starts another gesture.
        if (event.isPrimary) {
            cancelPress(type);
            lastReleaseType = '';
        }
        // Some browsers omit the compatibility click after a hold. Never
        // apply its suppression to the user's next gesture on the same card.
        if (isPrimaryPress) {
            clearClickSuppression(type);
        }
        if (isTouchLike) {
            clearHoverTimer();
        }
        if (isInsideTooltip) {
            cancelPendingPresses();
            return;
        }

        const dismissOnly = activeMode === MODE.LONG_PRESS && target === activeTarget;
        if (activeTarget && (activeMode === MODE.LONG_PRESS || isTouchLike)) {
            hideTooltip();
        }

        if (!isTouchLike && !dismissOnly) {
            return;
        }
        cancelPendingPresses();
        if (!isPrimaryPress || !target || !getFullText(target)) {
            return;
        }

        /** @type {PressState} */
        const state = {
            pointerId: event.pointerId,
            target,
            scope: target.closest(CLICK_SCOPE_SELECTOR) ?? target,
            startX: event.clientX,
            startY: event.clientY,
            timer: null,
            triggered: false,
            dismissOnly,
        };
        presses.set(type, state);
        if (dismissOnly) {
            return;
        }

        state.timer = window.setTimeout(() => {
            if (presses.get(type) !== state) {
                return;
            }

            state.timer = null;
            clearHoverTimer();
            if (!showTooltip(target, MODE.LONG_PRESS)) {
                cancelPress(type);
                return;
            }
            state.triggered = true;
        }, LONG_PRESS_DELAY_MS);
    }

    /** @param {PointerEvent} event */
    function onPointerMove(event) {
        const press = presses.get(event.pointerType);
        if (!press || event.pointerId !== press.pointerId || press.triggered) {
            return;
        }

        const deltaX = event.clientX - press.startX;
        const deltaY = event.clientY - press.startY;
        if (Math.hypot(deltaX, deltaY) > LONG_PRESS_MOVE_TOLERANCE_PX) {
            cancelPress(event.pointerType);
        }
    }

    /** @param {PointerEvent} event */
    function onPointerUp(event) {
        if (event.isPrimary) {
            lastReleaseType = event.pointerType;
        }
        const press = presses.get(event.pointerType);
        if (!press || event.pointerId !== press.pointerId) {
            return;
        }

        cancelPress(event.pointerType);

        if (press.triggered || press.dismissOnly) {
            suppressNextClick(press, event);
            if (event.cancelable) {
                event.preventDefault();
            }
            event.stopPropagation();
        }
    }

    /** @param {PointerEvent} event */
    function onPointerCancel(event) {
        const press = presses.get(event.pointerType);
        if (!press || event.pointerId !== press.pointerId) {
            return;
        }

        cancelPress(event.pointerType);
        clearClickSuppression(event.pointerType);
        if (press.triggered && activeMode === MODE.LONG_PRESS && activeTarget === press.target) {
            hideTooltip();
        }
    }

    /** @param {MouseEvent} event */
    function onClick(event) {
        // A replacement card can receive the original pointer's click. Older
        // MouseEvents can only be matched to the most recent primary release.
        const pointer = event instanceof PointerEvent && event.pointerId > 0 && event.pointerType ? event : null;
        const type = pointer?.pointerType ?? lastReleaseType;
        const click = suppressedClicks.get(type);
        if (!click) {
            return;
        }
        if (performance.now() > click.until) {
            clearClickSuppression(type);
            return;
        }
        const fromPress = pointer
            ? pointer.pointerId === click.pointerId
            : event.detail > 0 && event.target instanceof Node && click.scope.contains(event.target);
        if (fromPress) {
            if (event.cancelable) {
                event.preventDefault();
            }
            event.stopImmediatePropagation();
            clearClickSuppression(type);
        }
    }

    /** @param {MouseEvent} event */
    function onContextMenu(event) {
        const target = getTarget(event.target);
        if (!target) {
            return;
        }
        const isCurrentPress = event instanceof PointerEvent && event.pointerType
            ? presses.get(event.pointerType)?.target === target
            : Array.from(presses.values()).some(press => press.target === target && press.timer !== null);
        const isOpenLongPress = activeMode === MODE.LONG_PRESS && activeTarget === target;

        if (isCurrentPress || isOpenLongPress) {
            event.preventDefault();
            event.stopPropagation();
        }
    }

    /** @param {KeyboardEvent} event */
    function onKeyDown(event) {
        if (event.key === 'Escape') {
            dismissTooltip();
        }
    }

    /** @param {Event} event */
    function onScroll(event) {
        const scroller = event.target;
        if (!(scroller instanceof Node)) {
            return;
        }
        if (hoverCandidate && scroller.contains(hoverCandidate)) {
            clearHoverTimer();
        }
        cancelPendingPresses(scroller);
        if (focusedTarget && scroller.contains(focusedTarget)) {
            focusedTarget = null;
        }
        if (activeTarget && scroller.contains(activeTarget)) {
            hideOrRestoreFocus();
        }
    }

    /** @param {Event} event */
    function onLayoutChange(event) {
        if (activeTarget && (!(event.target instanceof Element) || event.target.contains(activeTarget))) {
            queuePosition();
        }
    }

    const observer = new MutationObserver((mutations) => {
        if (!activeTarget) {
            return;
        }
        const currentText = getFullText(activeTarget);
        if (!currentText || !activeTarget.isConnected || !activeTarget.matches(TARGET_SELECTOR) || !tooltip.isConnected) {
            hideOrRestoreFocus();
            return;
        }
        if (tooltip.textContent !== currentText) {
            setTooltipText(currentText);
        }

        // Rebind after a move or a dialog reopen. A reopened modal puts
        // its backdrop above any existing popovers.
        const reopened = mutations.some(m => m.attributeName === 'open'
            && m.target instanceof Element && m.target.matches('dialog[open]'));
        if (reopened || mutations.some(m => Array.from(m.removedNodes).some(node => node.contains(activeTarget)))) {
            tooltip.removeAttribute('popover');
            observeTarget(activeTarget);
        }
        queuePosition();
    });

    const resizeObserver = typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (activeTarget) {
                queuePosition();
            }
        })
        : null;

    document.addEventListener('pointerover', onPointerOver, { signal });
    document.addEventListener('pointerout', onPointerOut, { signal });
    document.addEventListener('focusin', onFocusIn, { signal });
    document.addEventListener('focusout', onFocusOut, { signal });
    document.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true, signal });
    document.addEventListener('pointermove', onPointerMove, { capture: true, passive: true, signal });
    document.addEventListener('pointerup', onPointerUp, { capture: true, signal });
    document.addEventListener('pointercancel', onPointerCancel, { capture: true, signal });
    document.addEventListener('click', onClick, { capture: true, signal });
    document.addEventListener('contextmenu', onContextMenu, { capture: true, signal });
    document.addEventListener('keydown', onKeyDown, { signal });
    document.addEventListener('scroll', onScroll, { capture: true, passive: true, signal });
    tooltip.addEventListener('pointerenter', onTooltipPointerEnter, { signal });
    tooltip.addEventListener('pointerleave', onTooltipPointerLeave, { signal });
    tooltip.addEventListener('touchstart', onTooltipPress, { passive: true, signal });
    tooltip.addEventListener('mousedown', onTooltipPress, { signal });
    // Transforms can move a card without changing its observed size.
    for (const type of ['transitionend', 'transitioncancel', 'animationend', 'animationcancel']) {
        document.addEventListener(type, onLayoutChange, { capture: true, signal });
    }
    window.addEventListener('resize', onLayoutChange, { passive: true, signal });
    window.addEventListener('blur', dismissTooltip, { signal });
    window.addEventListener('pagehide', dismissTooltip, { signal });
    window.visualViewport?.addEventListener('resize', onLayoutChange, { passive: true, signal });
    window.visualViewport?.addEventListener('scroll', onLayoutChange, { passive: true, signal });

    const api = {
        destroy() {
            abortController.abort();
            presses.forEach((_, type) => cancelPress(type));
            suppressedClicks.forEach((_, type) => clearClickSuppression(type));
            dismissTooltip();
            tooltip.remove();

            if (registry[INSTANCE_KEY] === api) {
                document.documentElement.removeAttribute('data-ait-tooltips');
                delete registry[INSTANCE_KEY];
            }
        },
    };

    return api;
}

/**
 * SillyTavern extension activation hook.
 */
export function onActivate() {
    registry[INSTANCE_KEY]?.destroy?.();
    registry[INSTANCE_KEY] = createController();
    console.info('[Additional Info Tooltips] Ready.');
}

/**
 * SillyTavern extension disable hook.
 */
export function onDisable() {
    registry[INSTANCE_KEY]?.destroy?.();
}
