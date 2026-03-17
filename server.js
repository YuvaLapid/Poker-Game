const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: "*" } // Allows your frontend to connect
});

const VALID_CODE = process.env.ROOM_CODE || "ILOVEMYGRANDMA";
let hostId = null; // first player to sit becomes the host

let readyPlayers = new Set(); // socket IDs of players who pressed "Deal Hand"

let gameState = {
    players: [null, null, null, null, null, null, null, null],
    pot: 0,
    communityCards: [],
    currentTurn: -1,
    blindAmount: 20,
    dealerIndex: -1,
    smallBlindIndex: -1,
    bigBlindIndex: -1,
    highestBet: 0,
    bettingRound: 'preflop', // preflop, flop, turn, river, showdown
    started: false,
    deck: []
};

// This tells Express to serve your HTML, CSS, and JS files from the current folder
app.use(express.static(__dirname)); 

app.get('/', (req, res) => {
    res.sendFile(__dirname + '/index.html');
});

// Create and shuffle a standard 52-card deck
function createDeck() {
    const suits = ['♠', '♥', '♦', '♣'];
    const ranks = ['2','3','4','5','6','7','8','9','10','J','Q','K','A'];
    const deck = [];
    for (const suit of suits) {
        for (const rank of ranks) {
            deck.push({ rank, suit });
        }
    }
    // Fisher-Yates shuffle
    for (let i = deck.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    return deck;
}

// ─── Hand Evaluation ───

const RANK_VALUES = { '2':2,'3':3,'4':4,'5':5,'6':6,'7':7,'8':8,'9':9,'10':10,'J':11,'Q':12,'K':13,'A':14 };
const HAND_NAMES = ['High Card','One Pair','Two Pair','Three of a Kind','Straight','Flush','Full House','Four of a Kind','Straight Flush'];

// Get all C(n, k) combinations from an array
function combinations(arr, k) {
    if (k === 0) return [[]];
    if (arr.length < k) return [];
    const [first, ...rest] = arr;
    const withFirst = combinations(rest, k - 1).map(c => [first, ...c]);
    const withoutFirst = combinations(rest, k);
    return [...withFirst, ...withoutFirst];
}

// Score a 5-card hand: returns [handRank, ...tiebreakers] (higher = better)
function score5(cards) {
    const vals = cards.map(c => RANK_VALUES[c.rank]).sort((a, b) => b - a);
    const suits = cards.map(c => c.suit);

    // Count rank frequencies
    const freq = {};
    for (const v of vals) freq[v] = (freq[v] || 0) + 1;
    const groups = Object.entries(freq)
        .map(([v, c]) => ({ val: Number(v), count: c }))
        .sort((a, b) => b.count - a.count || b.val - a.val);

    const isFlush = suits.every(s => s === suits[0]);

    // Check straight (including A-2-3-4-5 wheel)
    let isStraight = false;
    let straightHigh = 0;
    if (vals[0] - vals[4] === 4 && new Set(vals).size === 5) {
        isStraight = true;
        straightHigh = vals[0];
    } else if (vals[0] === 14 && vals[1] === 5 && vals[2] === 4 && vals[3] === 3 && vals[4] === 2) {
        isStraight = true;
        straightHigh = 5; // wheel: 5-high straight
    }

    // Straight Flush
    if (isFlush && isStraight) return [8, straightHigh];
    // Four of a Kind
    if (groups[0].count === 4) return [7, groups[0].val, groups[1].val];
    // Full House
    if (groups[0].count === 3 && groups[1].count === 2) return [6, groups[0].val, groups[1].val];
    // Flush
    if (isFlush) return [5, ...vals];
    // Straight
    if (isStraight) return [4, straightHigh];
    // Three of a Kind
    if (groups[0].count === 3) return [3, groups[0].val, groups[1].val, groups[2].val];
    // Two Pair
    if (groups[0].count === 2 && groups[1].count === 2) {
        const pairHigh = Math.max(groups[0].val, groups[1].val);
        const pairLow = Math.min(groups[0].val, groups[1].val);
        return [2, pairHigh, pairLow, groups[2].val];
    }
    // One Pair
    if (groups[0].count === 2) return [1, groups[0].val, groups[1].val, groups[2].val, groups[3].val];
    // High Card
    return [0, ...vals];
}

// Evaluate the best 5-card hand from 7 cards (2 hole + 5 community)
function evaluateBestHand(holeCards, communityCards) {
    const all7 = [...holeCards, ...communityCards];
    const combos = combinations(all7, 5);
    let bestScore = null;
    let bestName = '';

    for (const combo of combos) {
        const s = score5(combo);
        if (!bestScore || compareScores(s, bestScore) > 0) {
            bestScore = s;
            bestName = HAND_NAMES[s[0]];
        }
    }

    return { score: bestScore, name: bestName };
}

// Compare two score arrays lexicographically: >0 if a wins, <0 if b wins, 0 if tie
function compareScores(a, b) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const diff = (a[i] || 0) - (b[i] || 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

// Determine winner(s) and award the pot
function resolveShowdown() {
    const results = [];

    for (let i = 0; i < 8; i++) {
        const p = gameState.players[i];
        if (p && !p.isFolded) {
            const hand = evaluateBestHand(p.cards, gameState.communityCards);
            results.push({ seatIndex: i, player: p, ...hand });
        }
    }

    // Sort by score descending
    results.sort((a, b) => compareScores(b.score, a.score));

    // Find all players tied for the best score
    const winners = results.filter(r => compareScores(r.score, results[0].score) === 0);

    // Split pot among winners
    const share = Math.floor(gameState.pot / winners.length);
    const remainder = gameState.pot - share * winners.length;

    winners.forEach((w, i) => {
        w.player.chips += share + (i === 0 ? remainder : 0);
    });

    gameState.pot = 0;

    // Store results for display
    gameState.showdownResults = results.map(r => ({
        seatIndex: r.seatIndex,
        name: r.player.name,
        handName: r.name,
        cards: r.player.cards,
        isWinner: winners.some(w => w.seatIndex === r.seatIndex)
    }));
}

// Find the next seated (non-null) player index, starting after `fromIndex`
function nextSeatFrom(fromIndex) {
    for (let i = 1; i <= 8; i++) {
        const idx = (fromIndex + i) % 8;
        if (gameState.players[idx] !== null) return idx;
    }
    return -1;
}

// Find the next active (seated + not folded) player after fromIndex
function nextActiveSeat(fromIndex) {
    for (let i = 1; i <= 8; i++) {
        const idx = (fromIndex + i) % 8;
        const p = gameState.players[idx];
        if (p && !p.isFolded) return idx;
    }
    return -1;
}

// Count players still in the hand (not folded)
function activePlayers() {
    return gameState.players.filter(p => p && !p.isFolded);
}

// Check if the betting round is complete:
// All active players must have acted AND matched the highest bet
function isBettingRoundOver() {
    const active = gameState.players.filter(p => p && !p.isFolded);
    return active.every(p => p.hasActed && p.currentBet === gameState.highestBet);
}

// Advance to the next betting phase (flop → turn → river → showdown)
function advanceBettingRound() {
    // Reset bets and action flags for the new round
    gameState.players.forEach(p => {
        if (p) {
            p.currentBet = 0;
            p.hasActed = false;
        }
    });
    gameState.highestBet = 0;

    if (gameState.bettingRound === 'preflop') {
        // Deal flop (3 cards)
        gameState.communityCards.push(gameState.deck.pop(), gameState.deck.pop(), gameState.deck.pop());
        gameState.bettingRound = 'flop';
    } else if (gameState.bettingRound === 'flop') {
        // Deal turn (1 card)
        gameState.communityCards.push(gameState.deck.pop());
        gameState.bettingRound = 'turn';
    } else if (gameState.bettingRound === 'turn') {
        // Deal river (1 card)
        gameState.communityCards.push(gameState.deck.pop());
        gameState.bettingRound = 'river';
    } else if (gameState.bettingRound === 'river') {
        // Go to showdown — evaluate hands and award pot
        gameState.bettingRound = 'showdown';
        gameState.currentTurn = -1;
        resolveShowdown();
        broadcastState();
        return;
    }

    // First to act post-flop = first active player after dealer
    gameState.currentTurn = nextActiveSeat(gameState.dealerIndex);
    broadcastState();
}

// Send each player a personalized game state (only their own cards visible)
function broadcastState() {
    const sockets = io.sockets.sockets;
    sockets.forEach((s) => {
        s.emit('updateTable', getStateForPlayer(s.id));
    });
}

function getStateForPlayer(playerId) {
    const isShowdown = gameState.bettingRound === 'showdown';

    const sanitized = gameState.players.map(p => {
        if (!p) return null;
        if (p.id === playerId) {
            return { ...p };
        }
        // At showdown, reveal non-folded players' cards
        if (isShowdown && !p.isFolded) {
            return { ...p };
        }
        // Otherwise hide cards
        return {
            id: p.id,
            name: p.name,
            chips: p.chips,
            isFolded: p.isFolded,
            currentBet: p.currentBet || 0,
            cardCount: p.cards.length,
            cards: []
        };
    });

    return {
        players: sanitized,
        pot: gameState.pot,
        communityCards: gameState.communityCards,
        currentTurn: gameState.currentTurn,
        blindAmount: gameState.blindAmount,
        dealerIndex: gameState.dealerIndex,
        smallBlindIndex: gameState.smallBlindIndex,
        bigBlindIndex: gameState.bigBlindIndex,
        highestBet: gameState.highestBet,
        bettingRound: gameState.bettingRound,
        started: gameState.started,
        showdownResults: gameState.showdownResults || null,
        readyCount: readyPlayers.size,
        seatedCount: gameState.players.filter(p => p !== null).length,
        isReady: readyPlayers.has(playerId),
        hostId
    };
}

// After a player acts, move to the next player or advance the round
function afterAction() {
    // Check if only one player remains (everyone else folded)
    const active = activePlayers();
    if (active.length === 1) {
        // Last player standing wins the pot
        active[0].chips += gameState.pot;
        gameState.showdownResults = [{
            seatIndex: gameState.players.indexOf(active[0]),
            name: active[0].name,
            handName: 'Everyone folded',
            cards: [],
            isWinner: true
        }];
        gameState.pot = 0;
        gameState.bettingRound = 'showdown';
        gameState.currentTurn = -1;
        broadcastState();
        return;
    }

    // Move to next active player
    const nextTurn = nextActiveSeat(gameState.currentTurn);
    gameState.currentTurn = nextTurn;

    // Check if betting round is complete
    if (isBettingRoundOver()) {
        advanceBettingRound();
    } else {
        broadcastState();
    }
}

// Deal a new hand — called when all seated players are ready
function startDeal() {
    readyPlayers.clear();

    const deck = createDeck();

    // Reset each seated player for the new hand
    gameState.players.forEach(p => {
        if (p) {
            p.cards = [deck.pop(), deck.pop()];
            p.isFolded = false;
            p.currentBet = 0;
            p.hasActed = false;
        }
    });

    // Move dealer to the next seated player
    gameState.dealerIndex = nextSeatFrom(gameState.dealerIndex);

    // Small blind = next seated after dealer
    gameState.smallBlindIndex = nextSeatFrom(gameState.dealerIndex);
    // Big blind = next seated after small blind
    gameState.bigBlindIndex = nextSeatFrom(gameState.smallBlindIndex);

    // Post blinds
    const sb = gameState.players[gameState.smallBlindIndex];
    const bb = gameState.players[gameState.bigBlindIndex];
    const smallAmount = gameState.blindAmount / 2;
    const bigAmount = gameState.blindAmount;

    sb.chips -= smallAmount;
    sb.currentBet = smallAmount;
    bb.chips -= bigAmount;
    bb.currentBet = bigAmount;

    gameState.pot = smallAmount + bigAmount;
    gameState.highestBet = bigAmount;
    gameState.bettingRound = 'preflop';

    // First to act = next active player after big blind
    gameState.currentTurn = nextActiveSeat(gameState.bigBlindIndex);

    gameState.deck = deck;
    gameState.communityCards = [];
    gameState.showdownResults = null;
    gameState.started = true;

    broadcastState();
}

io.on('connection', (socket) => {
    console.log('A user connected:', socket.id);

    // 1. The Join Request — only validates the room code
    socket.on('joinGame', ({ playerName, code }) => {
        if (code !== VALID_CODE) {
            socket.emit('error', 'Invalid Room Code!');
            return;
        }

        // Check if table is full (all 8 seats occupied)
        if (gameState.players.every(p => p !== null)) {
            socket.emit('error', 'Table is full!');
            return;
        }

        // Approve entry — player will pick a seat next
        socket.emit('codeApproved');
        // Send current table so they can see which seats are taken
        socket.emit('updateTable', getStateForPlayer(socket.id));
        console.log(`${playerName} entered the room.`);
    });

    socket.on('disconnect', () => {
        const idx = gameState.players.findIndex(p => p && p.id === socket.id);
        if (idx === -1) return;

        const wasTheirTurn = (idx === gameState.currentTurn);
        const handInProgress = gameState.started && gameState.bettingRound !== 'showdown';

        // If a hand is in progress, fold them first
        if (handInProgress && !gameState.players[idx].isFolded) {
            gameState.players[idx].isFolded = true;
            gameState.players[idx].hasActed = true;
        }

        // Remove the player from the seat
        gameState.players[idx] = null;

        // Remove from ready set
        readyPlayers.delete(socket.id);

        // If the host left, assign to the next seated player
        if (socket.id === hostId) {
            const nextHost = gameState.players.find(p => p !== null);
            hostId = nextHost ? nextHost.id : null;
        }

        // If it was their turn during an active hand, advance
        if (handInProgress && wasTheirTurn) {
            afterAction();
        } else {
            broadcastState();
        }
    });

    socket.on('sitDown', ({ name, seatIndex }) => {
        // Check if seat is taken
        if (gameState.players[seatIndex] !== null) {
            socket.emit('error', 'Seat already taken!');
            return;
        }

        // Check if this player is already seated somewhere
        const existingIdx = gameState.players.findIndex(p => p && p.id === socket.id);
        if (existingIdx !== -1) {
            socket.emit('error', 'You are already seated!');
            return;
        }

        // Add player to specific seat
        gameState.players[seatIndex] = {
            id: socket.id,
            name: name,
            chips: 1000,
            cards: [],
            isFolded: false
        };

        // First player to sit becomes the host
        if (!hostId) {
            hostId = socket.id;
        }

        broadcastState();
    });

    // Player presses "Deal Hand" to ready up
    socket.on('readyUp', () => {
        // Must be seated
        const idx = gameState.players.findIndex(p => p && p.id === socket.id);
        if (idx === -1) {
            socket.emit('error', 'You must be seated first!');
            return;
        }

        // Can't ready up during an active hand
        if (gameState.started && gameState.bettingRound !== 'showdown') {
            socket.emit('error', 'A hand is already in progress!');
            return;
        }

        readyPlayers.add(socket.id);

        // Check if all seated players are ready
        const seated = gameState.players.filter(p => p !== null);
        if (seated.length >= 2 && seated.every(p => readyPlayers.has(p.id))) {
            startDeal();
        } else {
            broadcastState();
        }
    });

    // Unready (toggle off)
    socket.on('unready', () => {
        readyPlayers.delete(socket.id);
        broadcastState();
    });

    // Helper: validate it's this player's turn
    function validateTurn(socket) {
        const seatIdx = gameState.players.findIndex(p => p && p.id === socket.id);
        if (seatIdx === -1 || seatIdx !== gameState.currentTurn) {
            socket.emit('error', "It's not your turn!");
            return -1;
        }
        return seatIdx;
    }

    // FOLD
    socket.on('fold', () => {
        const idx = validateTurn(socket);
        if (idx === -1) return;

        gameState.players[idx].isFolded = true;
        gameState.players[idx].hasActed = true;
        afterAction();
    });

    // CHECK
    socket.on('check', () => {
        const idx = validateTurn(socket);
        if (idx === -1) return;

        const player = gameState.players[idx];
        if (player.currentBet < gameState.highestBet) {
            socket.emit('error', "You can't check — there's a bet to match!");
            return;
        }

        player.hasActed = true;
        afterAction();
    });

    // CALL
    socket.on('call', () => {
        const idx = validateTurn(socket);
        if (idx === -1) return;

        const player = gameState.players[idx];
        const toCall = gameState.highestBet - player.currentBet;
        if (toCall <= 0) {
            socket.emit('error', 'Nothing to call — try check instead.');
            return;
        }

        const amount = Math.min(toCall, player.chips); // handle all-in
        player.chips -= amount;
        player.currentBet += amount;
        gameState.pot += amount;
        player.hasActed = true;

        afterAction();
    });

    // RAISE
    socket.on('raise', ({ amount }) => {
        const idx = validateTurn(socket);
        if (idx === -1) return;

        const player = gameState.players[idx];
        const raiseTotal = amount; // total bet the player wants to reach
        const toAdd = raiseTotal - player.currentBet;

        if (toAdd <= 0 || toAdd > player.chips) {
            socket.emit('error', 'Invalid raise amount!');
            return;
        }

        if (raiseTotal <= gameState.highestBet) {
            socket.emit('error', 'Raise must be higher than the current bet!');
            return;
        }

        player.chips -= toAdd;
        player.currentBet = raiseTotal;
        gameState.pot += toAdd;
        gameState.highestBet = raiseTotal;

        // Everyone else needs to act again after a raise
        gameState.players.forEach((p, i) => {
            if (p && !p.isFolded && i !== idx) {
                p.hasActed = false;
            }
        });
        player.hasActed = true;

        afterAction();
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Poker server running on port ${PORT}`));