/**
 * gauge-status — pi-web server plugin.
 *
 * Bridges the per-Pi-session event bus channel "gauge-status/pill" (emitted
 * by the gauge-status Pi extension in ~/.pi/agent/extensions/gauge-status)
 * to the browser over a package-paired channel, so the browser plugin can
 * render the pi-gauge pill in the status bar.
 *
 * Uses only the host "pi-session-events" capability (v1) — no pi-web
 * internals — so it survives pi-web updates as long as the host keeps
 * providing that capability.
 */
import { appendFileSync } from "node:fs";

const CHANNEL = "gauge-status/pill";

const PI_SESSION_EVENTS_CAPABILITY = Object.freeze({
    pluginId: "pi-web.host",
    id: "pi-session-events",
    version: 1,
    parse: (value) => {
        if (
            typeof value !== "object" ||
            value === null ||
            value.version !== 1 ||
            typeof value.connect !== "function"
        ) {
            throw new Error("Invalid pi-session-events capability value");
        }
        return Object.freeze({
            version: 1,
            connect: (selection) => value.connect(selection),
        });
    },
});

const MAX_TEXT_LENGTH = 500;

// TEMPORARY debug logging (gauge-status diagnostic)
const DEBUG_LOG = "/home/pito/.pi-web/gauge-debug.log";
function dbg(msg) {
    try {
        appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${msg}\n`);
    }
    catch {
        // best-effort
    }
}

const plugin = {
    apiVersion: 5,
    name: "Gauge Status",
    requires: [PI_SESSION_EVENTS_CAPABILITY],
    activate(context) {
        let events = undefined;
        return {
            start({ capabilities }) {
                events = capabilities.resolve(PI_SESSION_EVENTS_CAPABILITY);
            },
            peer: {
                async openChannel(ctx) {
                    const { scope, input, signal, send } = ctx;
                    if (scope?.kind !== "workspace") {
                        throw new Error("gauge-status requires a workspace scope");
                    }
                    const sessionId = input?.sessionId;
                    if (typeof sessionId !== "string" || sessionId.length === 0) {
                        throw new Error("gauge-status requires a non-empty sessionId");
                    }
                    if (events === undefined) {
                        throw new Error("gauge-status is not started");
                    }
                    dbg(`openChannel start sessionId=${sessionId}`);
                    const connection = await events.connect({
                        projectId: scope.project?.id,
                        workspaceId: scope.workspace?.id,
                        sessionId,
                    });
                    dbg(`openChannel connected sessionId=${sessionId}`);
                    let frameCount = 0;
                    const off = connection.on(CHANNEL, (data) => {
                        if (signal.aborted)
                            return;
                        if (typeof data?.text !== "string" || data.text.length > MAX_TEXT_LENGTH)
                            return;
                        frameCount += 1;
                        if (frameCount <= 3 || frameCount % 50 === 0)
                            dbg(`frame #${frameCount} sessionId=${sessionId} text=${JSON.stringify(data.text.slice(0, 40))} final=${data.final === true}`);
                        send({
                            text: data.text,
                            final: data.final === true,
                            ts: Number(data.ts) || Date.now(),
                        });
                    });
                    dbg(`openChannel subscribed sessionId=${sessionId}`);
                    const onAbort = () => off();
                    signal.addEventListener("abort", onAbort, { once: true });
                    if (signal.aborted)
                        off();
                    return {
                        receive: () => {
                            // Browser frames are not used by this channel.
                        },
                        close() {
                            off();
                        },
                    };
                },
            },
        };
    },
};

export default plugin;
