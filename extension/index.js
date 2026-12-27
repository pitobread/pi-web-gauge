/**
 * gauge-status — Pi extension (bridge to pi-web).
 *
 * pi-gauge renders its status pill to the TUI only. This extension mirrors
 * pi-gauge's measurement and rendering (same ~/.pi/agent/pi-gauge.json
 * settings, same algorithms) and publishes the pill text over the
 * per-session event bus on channel "gauge-status/pill". The paired pi-web
 * plugin (~/.pi-web/plugins/gauge-status) forwards that channel to the
 * browser status bar.
 *
 * Pure observer: no tools, no persistence, no TUI writes. In the TUI the
 * bus emit is a harmless no-op (no listeners). Loaded automatically from
 * ~/.pi/agent/extensions/ in every session (TUI and pi-web).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CHANNEL = "gauge-status/pill";
const SETTINGS_PATH = join(homedir(), ".pi", "agent", "pi-gauge.json");
const DEFAULTS = {
    showThroughput: true,
    showLatency: true,
    measurementMode: "e2e",
    displayMode: "pill",
    iconSet: "emoji",
};
// pi-gauge constants (kept in sync with pi-gauge/dist/index.js)
const MIN_TPS_WINDOW_MS = 500;
const THROTTLE_MS = 250;

function coerceMeasurementMode(raw) {
    return raw === "e2e" || raw === "stream" ? raw : DEFAULTS.measurementMode;
}
function coerceDisplayMode(raw) {
    return raw === "pill" || raw === "icon" ? raw : DEFAULTS.displayMode;
}
function coerceIconSet(raw) {
    return raw === "emoji" || raw === "nerd" ? raw : DEFAULTS.iconSet;
}
function loadSettings() {
    try {
        const raw = JSON.parse(readFileSync(SETTINGS_PATH, "utf8"));
        return {
            showThroughput: typeof raw.showThroughput === "boolean" ? raw.showThroughput : DEFAULTS.showThroughput,
            showLatency: typeof raw.showLatency === "boolean" ? raw.showLatency : DEFAULTS.showLatency,
            measurementMode: coerceMeasurementMode(raw.measurementMode),
            displayMode: coerceDisplayMode(raw.displayMode),
            iconSet: coerceIconSet(raw.iconSet),
        };
    }
    catch {
        return { ...DEFAULTS };
    }
}
function contentChars(message) {
    let chars = 0;
    for (const block of message.content) {
        if (block.type === "text")
            chars += block.text.length;
        else if (block.type === "thinking")
            chars += block.thinking.length;
        else if (block.type === "toolCall")
            chars += JSON.stringify(block.arguments).length;
    }
    return chars;
}
function tokenCount(message) {
    return Math.ceil(contentChars(message) / 4);
}
function formatTps(tps) {
    return tps >= 100 ? String(Math.round(tps)) : tps.toFixed(1);
}
function formatDuration(ms) {
    return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;
}
function glyphFor(kind, iconSet) {
    if (iconSet === "nerd")
        return kind === "tps" ? "\uF0E4" : "\uF017";
    return kind === "tps" ? "⚡" : "⏱";
}
// Same algorithm as pi-gauge renderText.
function renderText(settings, tokens, ttftMs, endTime, anchorStart, firstDeltaTime, final = false) {
    const parts = [];
    if (settings.showThroughput && ttftMs !== null) {
        const start = settings.measurementMode === "stream" && firstDeltaTime != null
            ? firstDeltaTime
            : anchorStart;
        const durationMs = endTime - start;
        const windowOk = final ? durationMs > 0 : durationMs >= MIN_TPS_WINDOW_MS;
        if (windowOk && tokens > 0) {
            const suffix = settings.displayMode === "pill" ? " t/s" : "";
            parts.push(`${glyphFor("tps", settings.iconSet)} ${formatTps(tokens / (durationMs / 1000))}${suffix}`);
        }
    }
    if (settings.showLatency) {
        parts.push(ttftMs !== null
            ? `${glyphFor("ttft", settings.iconSet)} ${formatDuration(ttftMs)}`
            : `${glyphFor("ttft", settings.iconSet)} —`);
    }
    if (parts.length === 0)
        return undefined;
    const body = parts.join(" ");
    return settings.displayMode === "pill" ? `[${body}]` : body;
}

export default function gaugeStatusFactory(pi) {
    const settings = loadSettings();
    let requestStart = 0;
    let firstDeltaTime = null;
    let lastStatusUpdate = 0;
    let streaming = false;
    let lastTokens = 0;
    let lastTtftMs = null;
    // Tool-phase tracking: while tools run (between LLM calls) nothing is
    // streaming, so we publish a "working" frame instead of going dark.
    const activeTools = new Map(); // toolCallId -> { name, startTs }
    let toolKeepalive = 0;

    function publish(endTime, final) {
        const text = renderText(settings, lastTokens, lastTtftMs, endTime, requestStart, firstDeltaTime, final);
        const emit = pi.events?.emit;
        if (typeof emit !== "function")
            return;
        try {
            emit(CHANNEL, { text: text ?? "", final, ts: Date.now() });
        }
        catch {
            // Bus is best-effort; never break the session over a dropped frame.
        }
    }

    pi.on("before_provider_request", () => {
        requestStart = performance.now();
        firstDeltaTime = null;
        lastStatusUpdate = 0;
        streaming = true;
        lastTokens = 0;
        lastTtftMs = null;
    });

    pi.on("message_update", (event) => {
        if (!streaming)
            return;
        const streamEvent = event.assistantMessageEvent;
        if (!streamEvent ||
            (streamEvent.type !== "text_delta" &&
                streamEvent.type !== "thinking_delta" &&
                streamEvent.type !== "toolcall_delta")) {
            return;
        }
        const now = performance.now();
        if (firstDeltaTime === null) {
            firstDeltaTime = now;
            lastTtftMs = requestStart > 0 ? now - requestStart : null;
        }
        lastTokens = tokenCount(streamEvent.partial);
        if (now - lastStatusUpdate >= THROTTLE_MS) {
            lastStatusUpdate = now;
            publish(now, false);
        }
    });

    pi.on("message_end", (event) => {
        if (!streaming)
            return;
        const message = event.message;
        if (!message || message.role !== "assistant")
            return;
        streaming = false;
        const now = performance.now();
        if (message.usage && message.usage.output > 0)
            lastTokens = message.usage.output;
        publish(now, true);
    });

    // --- Tool-phase frames -------------------------------------------------
    function toolFrameText() {
        let best = null;
        for (const tool of activeTools.values()) {
            if (best === null || tool.startTs > best.startTs)
                best = tool;
        }
        if (best === null)
            return "";
        const elapsed = (Date.now() - best.startTs) / 1000;
        const glyph = settings.iconSet === "nerd" ? "\uF013" : "⚙";
        return `[${glyph} ${best.name} ${elapsed.toFixed(1)}s]`;
    }
    function emitToolFrame() {
        const emit = pi.events?.emit;
        if (typeof emit !== "function")
            return;
        try {
            emit(CHANNEL, { text: toolFrameText(), final: activeTools.size === 0, ts: Date.now() });
        }
        catch {
            // Bus is best-effort.
        }
    }
    function stopToolKeepalive() {
        if (toolKeepalive !== 0) {
            clearInterval(toolKeepalive);
            toolKeepalive = 0;
        }
    }
    pi.on("tool_execution_start", (event) => {
        if (typeof event.toolCallId !== "string" || typeof event.toolName !== "string")
            return;
        activeTools.set(event.toolCallId, { name: event.toolName, startTs: Date.now() });
        emitToolFrame();
        if (toolKeepalive === 0)
            toolKeepalive = setInterval(emitToolFrame, 2000);
    });
    pi.on("tool_execution_end", (event) => {
        if (typeof event.toolCallId !== "string")
            return;
        activeTools.delete(event.toolCallId);
        if (activeTools.size === 0) {
            stopToolKeepalive();
            emitToolFrame(); // empty text -> pill hides until the next LLM call
        }
        else {
            emitToolFrame();
        }
    });

    function settle() {
        streaming = false;
        lastStatusUpdate = 0;
        activeTools.clear();
        stopToolKeepalive();
        // Explicit clear frame so the web pill hides as soon as the agent's
        // work ends (the browser also auto-hides after frame silence).
        const emit = pi.events?.emit;
        if (typeof emit === "function") {
            try {
                emit(CHANNEL, { text: "", final: true, ts: Date.now() });
            }
            catch {
                // best-effort
            }
        }
    }
    pi.on("agent_end", settle);
    pi.on("session_shutdown", settle);
}
