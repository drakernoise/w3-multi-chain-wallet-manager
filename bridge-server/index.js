// Gravity bridge server: relays end-to-end encrypted messages between two
// devices that share a session code, for device pairing, remote signing and
// account transfer. It stores nothing and cannot read what it relays.
const http = require('http');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3030;
const MAX_SESSION_ID_LENGTH = 128;
// Large enough for an encrypted account transfer, small enough that one
// connection cannot exhaust memory.
const MAX_MESSAGE_BYTES = 1024 * 1024;

const server = http.createServer((req, res) => {
    if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', timestamp: new Date() }));
        return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
});

const io = new Server(server, {
    cors: { origin: '*', methods: ['GET', 'POST'] },
    maxHttpBufferSize: MAX_MESSAGE_BYTES,
});

// sessionId -> Map(socketId, { publicKey, role })
const participants = new Map();

function validSessionId(sessionId) {
    return typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= MAX_SESSION_ID_LENGTH;
}

function roomOf(sessionId) {
    return `sync-bridge:${sessionId}`;
}

io.on('connection', (socket) => {
    socket.data.sessionIds = new Set();

    socket.on('bridge_join', (data = {}, acknowledge) => {
        const { sessionId, publicKey, role } = data;
        const reply = typeof acknowledge === 'function' ? acknowledge : () => {};
        if (!validSessionId(sessionId)) {
            reply({ success: false, error: 'Invalid bridge session' });
            return;
        }

        let peers = participants.get(sessionId);
        if (!peers) {
            peers = new Map();
            participants.set(sessionId, peers);
        }

        // A device transfer has exactly one sender and one receiver.
        if (typeof role === 'string' && role.startsWith('device-transfer-')) {
            const taken = Array.from(peers.entries()).some(
                ([socketId, peer]) => socketId !== socket.id && peer.role === role
            );
            if (taken) {
                const error = 'This transfer role is already connected';
                socket.emit('bridge_session_error', { error });
                reply({ success: false, error });
                return;
            }
        }

        socket.join(roomOf(sessionId));
        socket.data.sessionIds.add(sessionId);

        if (publicKey) {
            // Introduce the newcomer and the peers already waiting to each other.
            for (const [peerSocketId, peer] of peers.entries()) {
                if (peerSocketId !== socket.id && peer.publicKey) {
                    socket.emit('bridge_signer_ready', { publicKey: peer.publicKey, role: peer.role });
                }
            }
            peers.set(socket.id, { publicKey, role });
            socket.to(roomOf(sessionId)).emit('bridge_signer_ready', { publicKey });
        }

        reply({ success: true, peers: peers.size - 1 });
    });

    // Every other event is relayed unchanged to the other members of the session.
    // Knowing the session code is the authorisation, and the payloads are
    // encrypted with a key the server never sees. A sender need not have joined:
    // after a reconnect, socket.io sends queued messages before the client can
    // join again.
    const relay = (event, pick) => {
        socket.on(event, (data = {}) => {
            if (!validSessionId(data.sessionId)) return;
            const payload = pick(data);
            if (!payload) return;
            socket.to(roomOf(data.sessionId)).emit(event, payload);
        });
    };
    relay('bridge_request', ({ encrypted }) => ({ encrypted }));
    relay('bridge_response', ({ encrypted }) => ({ encrypted }));
    relay('bridge_validate_pin', ({ encrypted }) => ({ encrypted }));
    relay('bridge_sync_accounts', ({ encrypted, transferId }) => ({ encrypted, transferId }));
    relay('bridge_sync_ack', ({ transferId, phase, error }) =>
        transferId && phase ? { transferId, phase, error } : null
    );

    socket.on('disconnect', () => {
        for (const sessionId of socket.data.sessionIds) {
            const peers = participants.get(sessionId);
            peers?.delete(socket.id);
            if (peers?.size === 0) participants.delete(sessionId);
        }
    });
});

server.listen(PORT, () => {
    console.log(`Gravity bridge server listening on port ${PORT}`);
});
