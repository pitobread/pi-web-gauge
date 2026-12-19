/**
 * gauge-status — pi-web browser plugin.
 *
 * Renders the pi-gauge pill (⚡ t/s, ⏱ TTFT) for the selected session.
 *
 * Data flow:
 *   Pi extension (per-session bus, channel "gauge-status/pill")
 *     -> server plugin (pi-session-events host capability)
 *     -> paired channel op "gauge-status.subscribe"
 *     -> this plugin (peer.openChannel in the sessionLabels context)
 *
 * Rendering:
 *   1. Status bar: the app's `status-bar` element (Lit, open shadow root)
 *      gets a plain <span> appended to its `.bar` row; it inherits the bar
 *      styles. A MutationObserver re-attaches the span if the app removes
 *      it. Updated in place — no app re-render needed per frame.
 *   2. Sidebar: a text session-label on the selected session's row (only
 *      refreshes when the app re-renders, which happens during streaming
 *      anyway).
 *
 * The pill auto-hides after HIDE_AFTER_MS of frame silence (backstop);
 * the extension also emits an explicit clear frame on agent_end.
 */

const OP_SUBSCRIBE = "gauge-status.subscribe";
const HIDE_AFTER_MS = 5000;
const MAX_TEXT_LENGTH = 500;

export default {
    apiVersion: 5,
    name: "Gauge Status",
    activate(context) {
        const state = {
            disposed: false,
            channel: null,
            channelSessionId: null,
            opening: false,
            openController: null,
            latest: null, // {text, final, ts}
            pillEl: null,
            pillBar: null,
            observer: null,
            hideTimer: 0,
        };

        function pillText() {
            const frame = state.latest;
            if (frame === null || frame.text === "")
                return "";
            return frame.text;
        }

        function updatePill() {
            const text = pillText();
            const el = ensurePillElement();
            if (el === null)
                return;
            if (el.textContent !== text)
                el.textContent = text;
            const display = text === "" ? "none" : "";
            if (el.style.display !== display)
                el.style.display = display;
        }

        // The app mounts as a <pi-web-app> custom element; the status bar
        // lives inside its shadow tree, so a plain document.querySelector
        // never sees it. Search shadow roots recursively (cached).
        let statusBarCache = null;
        function deepFind(root, selector) {
            const direct = root.querySelector?.(selector);
            if (direct !== null) {
                return direct;
            }
            const elements = root.querySelectorAll?.("*");
            if (elements !== undefined) {
                for (const el of elements) {
                    const shadow = el.shadowRoot;
                    if (shadow === null) {
                        continue;
                    }
                    const found = deepFind(shadow, selector);
                    if (found !== null) {
                        return found;
                    }
                }
            }
            return null;
        }
        function findStatusBar() {
            if (statusBarCache !== null && statusBarCache.isConnected) {
                return statusBarCache;
            }
            const app = document.querySelector("pi-web-app");
            const root = app !== null && app.shadowRoot !== null ? app.shadowRoot : document;
            statusBarCache = deepFind(root, "status-bar");
            return statusBarCache;
        }
        function ensurePillElement() {
            if (state.pillEl !== null && state.pillBar !== null && state.pillEl.parentNode === state.pillBar) {
                return state.pillEl;
            }
            const host = findStatusBar();
            const root = host === null ? null : host.shadowRoot;
            const bar = root === null ? null : root.querySelector(".bar");
            if (bar === null) {
                state.pillEl = null;
                state.pillBar = null;
                return null;
            }
            let el = state.pillEl;
            if (el === null) {
                el = document.createElement("span");
                el.className = "gauge-status-pill";
                el.style.display = "none";
                state.pillEl = el;
            }
            state.pillBar = bar;
            if (el.parentNode !== bar)
                bar.appendChild(el);
            if (state.observer === null) {
                state.observer = new MutationObserver(() => {
                    if (state.disposed || state.pillEl === null || state.pillBar === null)
                        return;
                    if (state.pillEl.parentNode !== state.pillBar)
                        state.pillBar.appendChild(state.pillEl);
                });
            }
            state.observer.disconnect();
            state.observer.observe(bar, { childList: true });
            return el;
        }

        function closeChannel() {
            if (state.openController !== null) {
                try {
                    state.openController.abort();
                }
                catch {
                    // already aborted
                }
                state.openController = null;
            }
            if (state.channel !== null) {
                try {
                    state.channel.close();
                }
                catch {
                    // already closed
                }
            }
            state.channel = null;
            state.channelSessionId = null;
            state.opening = false;
        }

        function onFrame(frame) {
            if (state.disposed)
                return;
            if (frame === null || typeof frame !== "object")
                return;
            if (typeof frame.text !== "string" || frame.text.length > MAX_TEXT_LENGTH)
                return;
            state.latest = {
                text: frame.text,
                final: frame.final === true,
                ts: Date.now(),
            };
            clearTimeout(state.hideTimer);
            state.hideTimer = setTimeout(() => {
                state.latest = null;
                updatePill();
            }, HIDE_AFTER_MS);
            updatePill();
        }

        function ensureChannel(ctx, sessionId) {
            if (state.channelSessionId === sessionId && (state.channel !== null || state.opening))
                return;
            if (state.channelSessionId !== sessionId) {
                closeChannel();
                state.channelSessionId = sessionId;
            }
            const openChannel = ctx?.peer?.openChannel;
            if (typeof openChannel !== "function")
                return; // no paired backend available
            state.opening = true;
            const controller = new AbortController();
            state.openController = controller;
            Promise.resolve()
                .then(() => openChannel.call(ctx.peer, OP_SUBSCRIBE, { sessionId }, {
                    signal: controller.signal,
                    onData: onFrame,
                }))
                .then((channel) => {
                    if (state.disposed || state.channelSessionId !== sessionId) {
                        try {
                            channel.close();
                        }
                        catch {
                            // already closed
                        }
                        return;
                    }
                    state.channel = channel;
                    state.opening = false;
                })
                .catch(() => {
                    if (state.channelSessionId === sessionId)
                        state.opening = false;
                });
        }

        function items(ctx) {
            if (state.disposed)
                return [];
            const selectedId = ctx?.state?.selectedSession?.id;
            const sessionId = ctx?.session?.id;
            if (typeof selectedId !== "string" || sessionId !== selectedId) {
                // Not the selected session's row. If the selection moved
                // away from our subscription, release it and clear the pill.
                if (state.channelSessionId !== null && state.channelSessionId !== selectedId) {
                    closeChannel();
                    state.latest = null;
                    updatePill();
                }
                return [];
            }
            // Only subscribe when the selected session is hosted in the
            // workspace the peer is scoped to (the channel backend rejects
            // cross-workspace sessions).
            const cwd = ctx?.session?.cwd;
            const path = ctx?.workspace?.path;
            if (typeof cwd === "string" && typeof path === "string" && cwd !== path)
                return [];
            ensureChannel(ctx, sessionId);
            const text = pillText();
            if (text === "")
                return [];
            return [
                {
                    type: "text",
                    text,
                    title: "Live gauge: output tokens/s and time to first token",
                },
            ];
        }

        function dispose() {
            if (state.disposed)
                return;
            state.disposed = true;
            clearTimeout(state.hideTimer);
            closeChannel();
            if (state.observer !== null) {
                state.observer.disconnect();
                state.observer = null;
            }
            if (state.pillEl !== null) {
                try {
                    state.pillEl.remove();
                }
                catch {
                    // already detached
                }
                state.pillEl = null;
            }
            state.pillBar = null;
        }

        context.lifetimeSignal.addEventListener("abort", dispose, { once: true });

        return {
            dispose,
            contributions: {
                sessionLabels: [
                    {
                        id: "gauge-status",
                        order: 100,
                        items,
                    },
                ],
            },
        };
    },
};
