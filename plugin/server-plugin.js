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
                    const connection = await events.connect({
                        projectId: scope.project?.id,
                        workspaceId: scope.workspace?.id,
                        sessionId,
                    });
                    const off = connection.on(CHANNEL, (data) => {
                        if (signal.aborted)
                            return;
                        if (typeof data?.text !== "string" || data.text.length > MAX_TEXT_LENGTH)
                            return;
                        send({
                            text: data.text,
                            final: data.final === true,
                            ts: Number(data.ts) || Date.now(),
                        });
                    });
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
