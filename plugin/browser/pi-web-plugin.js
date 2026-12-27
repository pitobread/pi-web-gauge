/**
 * gauge-status — pi-web browser plugin.
 *
 * Renders the pi-gauge pill (⚡ t/s, ⏱ TTFT) in the status bar for whichever
 * session is actually streaming — not just the selected one. When a subsession
 * is active while the parent sits idle, the parent emits no frames, so the
 * plugin subscribes to every live session row and shows the most recent frame
 * across all of them.
 *
 * Data flow:
 *   Pi extension (per-session bus, channel "gauge-status/pill")
 *     -> server plugin (pi-session-events host capability)
 *     -> paired channel op "gauge-status.subscribe"
 *     -> this plugin (peer.openChannel per session-list row)
 *
 * Rendering:
 *   1. Status bar: the app's `status-bar` element (Lit, open shadow root)
 *      gets a plain <span> appended to its `.bar` row; it inherits the bar
 *      styles. A MutationObserver re-attaches the span if the app removes
 *      it. Updated in place — no app re-render needed per frame.
 *   2. Sidebar: each session row whose session has a fresh frame shows a
 *      text label with that session's own gauge (so you can see which
 *      subsession is working).
 *
 * The pill auto-hides after HIDE_AFTER_MS of frame silence across all
 * sessions (backstop); the extension also emits an explicit clear frame on
 * agent_end. Channels are pruned only once a session has been quiet (no
 * frames and no row render) for PRUNE_AFTER_MS, so a long-streaming session
 * keeps its channel even while the sidebar stops re-rendering. A periodic
 * retry timer re-opens channels whose connect hung or failed, without
 * waiting for the next render.
 */

const OP_SUBSCRIBE = "gauge-status.subscribe";
const HIDE_AFTER_MS = 5000;
const PRUNE_AFTER_MS = 60000;
const RETRY_INTERVAL_MS = 4000;
const OPEN_TIMEOUT_MS = 10000;
const MAX_TEXT_LENGTH = 500;

export default {
    apiVersion: 5,
    name: "Gauge Status",
    activate(context) {
        const state = {
            disposed: false,
            // sessionId -> { channel, opening, controller, lastSeen, ctx, openedAt }
            channels: new Map(),
            // sessionId -> { text, final, ts }
            frames: new Map(),
            hideTimer: 0,
            retryTimer: 0,
            pillEl: null,
            pillBar: null,
            observer: null,
        };

        function freshFrame(sessionId, now) {
            const frame = state.frames.get(sessionId);
            if (frame === undefined)
                return null;
            if (frame.text === "" || now - frame.ts > HIDE_AFTER_MS)
                return null;
            return frame;
        }

        // Most recent fresh frame across all subscribed sessions.
        function activeFrame(now) {
            let best = null;
            for (const sessionId of state.frames.keys()) {
                const frame = freshFrame(sessionId, now);
                if (frame !== null && (best === null || frame.ts > best.ts))
                    best = frame;
            }
            return best;
        }

        function updatePill() {
            const frame = activeFrame(Date.now());
            const text = frame === null ? "" : frame.text;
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

        function closeChannel(sessionId) {
            const entry = state.channels.get(sessionId);
            if (entry === undefined)
                return;
            state.channels.delete(sessionId);
            if (entry.controller !== null) {
                try {
                    entry.controller.abort();
                }
                catch {
                    // already aborted
                }
            }
            if (entry.channel !== null) {
                try {
                    entry.channel.close();
                }
                catch {
                    // already closed
                }
            }
        }

        function onFrame(sessionId, frame) {
            if (state.disposed)
                return;
            if (frame === null || typeof frame !== "object")
                return;
            if (typeof frame.text !== "string" || frame.text.length > MAX_TEXT_LENGTH)
                return;
            state.frames.set(sessionId, {
                text: frame.text,
                final: frame.final === true,
                ts: Date.now(),
            });
            clearTimeout(state.hideTimer);
            state.hideTimer = setTimeout(() => {
                updatePill();
            }, HIDE_AFTER_MS);
            updatePill();
        }

        function ensureChannel(ctx, sessionId, touch = true) {
            let entry = state.channels.get(sessionId);
            if (entry !== undefined) {
                if (touch)
                    entry.lastSeen = Date.now();
                entry.ctx = ctx;
                if (entry.channel !== null || entry.opening)
                    return;
            }
            else {
                entry = { channel: null, opening: false, controller: null, lastSeen: Date.now(), ctx, openedAt: 0 };
                state.channels.set(sessionId, entry);
            }
            const openChannel = ctx?.peer?.openChannel;
            if (typeof openChannel !== "function")
                return; // no paired backend available
            entry.opening = true;
            entry.openedAt = Date.now();
            const controller = new AbortController();
            entry.controller = controller;
            Promise.resolve()
                .then(() => openChannel.call(ctx.peer, OP_SUBSCRIBE, { sessionId }, {
                signal: controller.signal,
                onData: (frame) => onFrame(sessionId, frame),
            }))
                .then((channel) => {
                if (state.disposed || state.channels.get(sessionId) !== entry) {
                    try {
                        channel.close();
                    }
                    catch {
                        // already closed
                    }
                    return;
                }
                entry.channel = channel;
                entry.opening = false;
            })
                .catch(() => {
                if (state.channels.get(sessionId) === entry)
                    entry.opening = false;
            });
        }

        // Close channels for sessions that have been quiet for a while: no
        // frame and no row render for PRUNE_AFTER_MS (deleted/archived
        // sessions, scrolled-out virtualized rows). A session that is still
        // streaming keeps producing frames, which refreshes lastActivity, so
        // its channel survives even when the sidebar stops re-rendering.
        function prune(now) {
            for (const [sessionId, entry] of state.channels) {
                const frame = state.frames.get(sessionId);
                const lastActivity = Math.max(entry.lastSeen, frame === undefined ? 0 : frame.ts);
                if (now - lastActivity > PRUNE_AFTER_MS) {
                    closeChannel(sessionId);
                    state.frames.delete(sessionId);
                }
            }
        }

        // Re-open channels whose connect hung or failed. Runs on a timer so
        // recovery does not depend on the app re-rendering the row. Does not
        // refresh lastSeen, so genuinely gone sessions still get pruned.
        function retryChannels() {
            if (state.disposed)
                return;
            const now = Date.now();
            for (const [sessionId, entry] of state.channels) {
                if (entry.channel !== null)
                    continue;
                if (entry.opening) {
                    if (now - entry.openedAt > OPEN_TIMEOUT_MS) {
                        entry.opening = false;
                        if (entry.controller !== null) {
                            try {
                                entry.controller.abort();
                            }
                            catch {
                                // already aborted
                            }
                        }
                    }
                    continue;
                }
                if (entry.ctx !== null && entry.ctx !== undefined)
                    ensureChannel(entry.ctx, sessionId, false);
            }
        }

        function items(ctx) {
            if (state.disposed)
                return [];
            const now = Date.now();
            prune(now);
            const session = ctx?.session;
            if (session === undefined || typeof session.id !== "string")
                return [];
            if (session.archived === true || session.pending === true)
                return [];
            // Only subscribe when the row's session is hosted in the
            // workspace the peer is scoped to (the channel backend rejects
            // cross-workspace sessions).
            const cwd = session.cwd;
            const path = ctx?.workspace?.path;
            if (typeof cwd !== "string" || typeof path !== "string" || cwd !== path)
                return [];
            ensureChannel(ctx, session.id);
            const frame = freshFrame(session.id, now);
            if (frame === null)
                return [];
            return [
                {
                    type: "text",
                    text: frame.text,
                    title: "Live gauge: output tokens/s and time to first token",
                },
            ];
        }

        function dispose() {
            if (state.disposed)
                return;
            state.disposed = true;
            clearTimeout(state.hideTimer);
            clearInterval(state.retryTimer);
            for (const sessionId of [...state.channels.keys()])
                closeChannel(sessionId);
            state.frames.clear();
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

        state.retryTimer = setInterval(retryChannels, RETRY_INTERVAL_MS);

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
