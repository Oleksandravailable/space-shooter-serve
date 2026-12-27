const http = require('http');
const WebSocket = require('ws');

const PORT = process.env.PORT || 8080;

// Create HTTP server to satisfy Render.com health checks & WSS upgrade handshakes
const server = http.createServer((req, res) => {
    res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Access-Control-Allow-Origin': '*'
    });
    res.end('🚀 Space Shooter WebSocket Relay Server is Running!\n');
});

const wss = new WebSocket.Server({ server });

const rooms = {};
const recentChatHistory = [];
const MAX_CHAT_HISTORY = 50;

function generateRoomCode() {
    return Math.floor(1000 + Math.random() * 9000).toString();
}

function broadcastRoomList() {
    const list = Object.keys(rooms)
        .filter(code => rooms[code].host && !rooms[code].guest)
        .map(code => ({
            roomCode: code,
            name: rooms[code].roomName || rooms[code].hostName || `Room ${code}`
        }));

    const payload = JSON.stringify({ type: 'ROOM_LIST', rooms: list });

    wss.clients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(payload);
        }
    });
}

function sendLobbyUpdate(code) {
    if (!rooms[code]) return;

    const room = rooms[code];
    const payload = JSON.stringify({
        type: 'LOBBY_UPDATE',
        roomCode: code,
        hostName: room.hostName || 'Host',
        guestName: room.guestName || 'Guest',
        hostReady: room.hostReady,
        guestReady: room.guestReady,
        hasGuest: !!room.guest,
        levelId: room.levelId || 1
    });

    if (room.host && room.host.readyState === WebSocket.OPEN) room.host.send(payload);
    if (room.guest && room.guest.readyState === WebSocket.OPEN) room.guest.send(payload);
}

function broadcastGlobalChat(senderName, message) {
    const chatItem = {
        type: 'GLOBAL_CHAT_MESSAGE',
        senderName: senderName || 'Pilot',
        message: message || '',
        timestamp: Date.now()
    };

    recentChatHistory.push(chatItem);
    if (recentChatHistory.length > MAX_CHAT_HISTORY) {
        recentChatHistory.shift();
    }

    const payload = JSON.stringify(chatItem);
    wss.clients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(payload);
        }
    });
}

function removeClientFromCurrentRooms(ws) {
    let changed = false;
    Object.keys(rooms).forEach(code => {
        const room = rooms[code];
        if (room.host === ws) {
            if (room.guest && room.guest.readyState === WebSocket.OPEN) {
                room.guest.send(JSON.stringify({ type: 'ROOM_DISBANDED', message: 'Host left the room.' }));
            }
            delete rooms[code];
            console.log(`Room ${code} disbanded by host disconnection/cleanup.`);
            changed = true;
        } else if (room.guest === ws) {
            room.guest = null;
            room.guestReady = false;
            if (room.host && room.host.readyState === WebSocket.OPEN) {
                room.host.send(JSON.stringify({ type: 'PARTNER_DISCONNECTED' }));
                sendLobbyUpdate(code);
            }
            changed = true;
        }
    });
    if (changed) {
        broadcastRoomList();
    }
}

// Socket Heartbeat Ping/Pong Interval
function noop() {}
function heartbeat() {
    this.isAlive = true;
}

const pingInterval = setInterval(() => {
    wss.clients.forEach((ws) => {
        if (ws.isAlive === false) return ws.terminate();
        ws.isAlive = false;
        ws.ping(noop);
    });
}, 30000);

wss.on('close', () => {
    clearInterval(pingInterval);
});

wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', heartbeat);

    broadcastRoomList();
    ws.send(JSON.stringify({ type: 'CHAT_HISTORY', messages: recentChatHistory }));

    ws.on('message', (message) => {
        try {
            const data = JSON.parse(message);

            switch (data.action) {
                case 'GET_ROOMS_LIST': {
                    broadcastRoomList();
                    break;
                }

                case 'SEND_GLOBAL_CHAT': {
                    if (data.message && typeof data.message === 'string' && data.message.trim().length > 0) {
                        const trimmedMsg = data.message.trim().substring(0, 300);
                        const trimmedSender = (data.senderName || "Pilot").trim().substring(0, 30);
                        broadcastGlobalChat(trimmedSender, trimmedMsg);
                    }
                    break;
                }

                case 'GET_CHAT_HISTORY': {
                    ws.send(JSON.stringify({ type: 'CHAT_HISTORY', messages: recentChatHistory }));
                    break;
                }

                case 'CREATE_ROOM': {
                    removeClientFromCurrentRooms(ws);
                    let code = generateRoomCode();
                    while (rooms[code]) {
                        code = generateRoomCode();
                    }
                    const hostName = (data.playerName || "Host").trim().substring(0, 30);
                    const roomName = (data.hostName || `${hostName}'s Room`).trim().substring(0, 40);
                    rooms[code] = {
                        host: ws,
                        guest: null,
                        hostName: hostName,
                        roomName: roomName,
                        guestName: "",
                        hostReady: false,
                        guestReady: false,
                        levelId: 1
                    };

                    ws.send(JSON.stringify({ type: 'ROOM_CREATED', roomCode: code, roomName: roomName }));
                    console.log(`Room ${code} (${roomName} by ${hostName}) created.`);
                    broadcastRoomList();
                    sendLobbyUpdate(code);
                    break;
                }

                case 'JOIN_ROOM': {
                    const code = data.roomCode;
                    const guestName = (data.playerName || "Guest").trim().substring(0, 30);
                    if (rooms[code] && rooms[code].host === ws) {
                        ws.send(JSON.stringify({ type: 'ERROR', message: 'You are the host of this room.' }));
                        break;
                    }
                    removeClientFromCurrentRooms(ws);
                    if (rooms[code] && !rooms[code].guest) {
                        rooms[code].guest = ws;
                        rooms[code].guestName = guestName;
                        rooms[code].guestReady = false;

                        ws.send(JSON.stringify({ type: 'PARTNER_JOINED', roomCode: code }));
                        if (rooms[code].host) {
                            rooms[code].host.send(JSON.stringify({ type: 'PARTNER_JOINED', roomCode: code }));
                        }
                        console.log(`Player ${guestName} joined room ${code}.`);
                        broadcastRoomList();
                        sendLobbyUpdate(code);
                    } else {
                        ws.send(JSON.stringify({ type: 'ERROR', message: 'Room full or closed' }));
                    }
                    break;
                }

                case 'TOGGLE_READY': {
                    const code = data.roomCode;
                    if (rooms[code]) {
                        if (ws === rooms[code].guest) {
                            rooms[code].guestReady = !!data.isReady;
                        } else if (ws === rooms[code].host) {
                            rooms[code].hostReady = !!data.isReady;
                            if (data.levelId) {
                                rooms[code].levelId = data.levelId;
                            }
                        }

                        sendLobbyUpdate(code);

                        if (rooms[code].host && rooms[code].guest && rooms[code].hostReady && rooms[code].guestReady) {
                            const countdownPayload = JSON.stringify({ type: 'START_COUNTDOWN', levelId: rooms[code].levelId });
                            if (rooms[code].host) rooms[code].host.send(countdownPayload);
                            if (rooms[code].guest) rooms[code].guest.send(countdownPayload);
                        } else {
                            const cancelPayload = JSON.stringify({ type: 'CANCEL_COUNTDOWN' });
                            if (rooms[code].host) rooms[code].host.send(cancelPayload);
                            if (rooms[code].guest) rooms[code].guest.send(cancelPayload);
                        }
                    }
                    break;
                }

                case 'START_GAME': {
                    const code = data.roomCode;
                    const levelId = data.levelId || 1;
                    if (rooms[code] && ws === rooms[code].host) {
                        rooms[code].levelId = levelId;
                        rooms[code].hostReady = false;
                        rooms[code].guestReady = false;
                        const payload = JSON.stringify({ type: 'GAME_STARTED', levelId: levelId });
                        if (rooms[code].host) rooms[code].host.send(payload);
                        if (rooms[code].guest) rooms[code].guest.send(payload);
                        console.log(`Room ${code} started game level ${levelId}.`);
                    }
                    break;
                }

                case 'PLAYER_STATE': {
                    const code = data.roomCode;
                    if (rooms[code]) {
                        const host = rooms[code].host;
                        const guest = rooms[code].guest;

                        const recipient = (ws === host) ? guest : host;
                        if (recipient && recipient.readyState === WebSocket.OPEN) {
                            recipient.send(JSON.stringify({
                                type: 'PARTNER_STATE',
                                lane: data.lane,
                                relX: data.relX !== undefined ? data.relX : 0.5,
                                relY: data.relY !== undefined ? data.relY : 0.72,
                                hp: data.hp,
                                isFiring: data.isFiring,
                                bulletType: data.bulletType,
                                body: data.body || "BASIC",
                                turret: data.turret || "NONE",
                                isSpectating: data.isSpectating || false
                            }));
                        }
                    }
                    break;
                }

                case 'BULLET_SPAWNED': {
                    const code = data.roomCode;
                    if (rooms[code]) {
                        const recipient = (ws === rooms[code].host) ? rooms[code].guest : rooms[code].host;
                        if (recipient && recipient.readyState === WebSocket.OPEN) {
                            recipient.send(JSON.stringify({
                                type: 'BULLET_SPAWNED',
                                x: data.x,
                                y: data.y,
                                vx: data.vx,
                                vy: data.vy,
                                isEnemy: data.isEnemy,
                                isMissile: data.isMissile,
                                radius: data.radius,
                                damage: data.damage
                            }));
                        }
                    }
                    break;
                }

                case 'SPECIAL_FIRED': {
                    const code = data.roomCode;
                    if (rooms[code]) {
                        const recipient = (ws === rooms[code].host) ? rooms[code].guest : rooms[code].host;
                        if (recipient && recipient.readyState === WebSocket.OPEN) {
                            recipient.send(JSON.stringify({
                                type: 'SPECIAL_FIRED',
                                ability: data.ability,
                                relX: data.relX
                            }));
                        }
                    }
                    break;
                }

                case 'HOST_WORLD_STATE': {
                    const code = data.roomCode;
                    if (rooms[code] && ws === rooms[code].host && rooms[code].guest) {
                        if (rooms[code].guest.readyState === WebSocket.OPEN) {
                            rooms[code].guest.send(JSON.stringify({
                                type: 'HOST_WORLD_STATE',
                                levelId: data.levelId || rooms[code].levelId || 1,
                                currentWaveIndex: data.currentWaveIndex,
                                enemies: data.enemies,
                                bossHp: data.bossHp,
                                bossMaxHp: data.bossMaxHp,
                                bossPhase: data.bossPhase,
                                bossLane: data.bossLane,
                                relBossX: data.relBossX !== undefined ? data.relBossX : 0.5,
                                relBossY: data.relBossY !== undefined ? data.relBossY : 0.2,
                                bossIsExhausted: data.bossIsExhausted,
                                bossExhaustTimer: data.bossExhaustTimer || 0,
                                bossExhaustMax: data.bossExhaustMax || 4200,
                                bossWeakSpotLane: data.bossWeakSpotLane,
                                bBattleStarted: data.bBattleStarted || false,
                                bFlyingAway: data.bFlyingAway || false,
                                bIntermissionWave: data.bIntermissionWave || 0,
                                bLockingOn: data.bLockingOn || false,
                                relLockX: data.relLockX !== undefined ? data.relLockX : 0.5,
                                relLockY: data.relLockY !== undefined ? data.relLockY : 0.7,
                                bChargingBeam: data.bChargingBeam || false,
                                bFiringBeam: data.bFiringBeam || false,
                                relLaserX1: data.relLaserX1 !== undefined ? data.relLaserX1 : 0.3,
                                relLaserX2: data.relLaserX2 !== undefined ? data.relLaserX2 : 0.7,
                                bossBeams: data.bossBeams || [],
                                mortarStrikes: data.mortarStrikes || [],
                                gameWon: !!data.gameWon
                            }));
                        }
                    }
                    break;
                }

                case 'GUEST_HIT_ENEMY': {
                    const code = data.roomCode;
                    if (rooms[code] && ws === rooms[code].guest && rooms[code].host) {
                        if (rooms[code].host.readyState === WebSocket.OPEN) {
                            rooms[code].host.send(JSON.stringify({
                                type: 'GUEST_HIT_ENEMY',
                                enemyIndex: data.enemyIndex,
                                damage: data.damage,
                                isBoss: data.isBoss || false
                            }));
                        }
                    }
                    break;
                }

                case 'PLAYER_DESTROYED': {
                    const code = data.roomCode;
                    if (rooms[code]) {
                        const recipient = (ws === rooms[code].host) ? rooms[code].guest : rooms[code].host;
                        if (recipient && recipient.readyState === WebSocket.OPEN) {
                            recipient.send(JSON.stringify({ type: 'PARTNER_DESTROYED' }));
                        }
                    }
                    break;
                }

                case 'PLAYER_RESPAWN': {
                    const code = data.roomCode;
                    if (rooms[code]) {
                        const recipient = (ws === rooms[code].host) ? rooms[code].guest : rooms[code].host;
                        if (recipient && recipient.readyState === WebSocket.OPEN) {
                            recipient.send(JSON.stringify({ type: 'PARTNER_RESPAWN' }));
                        }
                    }
                    break;
                }
            }
        } catch (e) {
            console.error('Error handling message:', e);
        }
    });

    ws.on('close', () => {
        removeClientFromCurrentRooms(ws);
    });
});

server.listen(PORT, () => {
    console.log(`🚀 Space Shooter Relay Server running on port ${PORT}`);
});
