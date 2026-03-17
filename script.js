const socket = io();

const bouncer = document.getElementById('bouncer-screen');
const mainApp = document.getElementById('main-app');
const joinBtn = document.getElementById('join-btn');
const errorMsg = document.getElementById('error-msg');
let playerName = "";

joinBtn.addEventListener('click', () => {
    playerName = document.getElementById('player-name').value.trim();
    const code = document.getElementById('room-code').value.trim();

    if (!playerName || !code) return;

    socket.emit('joinGame', { playerName, code });
});

// Room code accepted — show the table
socket.on('codeApproved', () => {
    bouncer.classList.add('hidden');
    mainApp.classList.remove('hidden');
    document.getElementById('controls-bar').classList.remove('hidden');
});

// Update the table whenever game state changes
socket.on('updateTable', (gameState) => {
    renderTable(gameState);
});

// Error messages
socket.on('error', (message) => {
    alert(message);
});

// Render the 8-seat table
function renderTable(state) {
    const container = document.getElementById('seats-container');
    container.innerHTML = '';

    const me = state.players.find(p => p && p.id === socket.id);
    const isSeated = !!me;

    for (let i = 0; i < 8; i++) {
        const player = state.players[i];
        const seat = document.createElement('div');
        seat.className = `player-seat pos-${i}`;

        if (player) {
            // Occupied seat
            const isMe = player.id === socket.id;
            const isCurrentTurn = (i === state.currentTurn);
            let cardsHtml = '';

            if (player.isFolded) {
                // Folded — dim the seat
                seat.classList.add('folded');
            }

            if (player.cards && player.cards.length > 0) {
                // Show face-up cards (own cards always, others at showdown)
                cardsHtml = `<div class="player-cards">
                    ${player.cards.map(c => `<div class="card mini ${cardColor(c)}">${c.rank}${c.suit}</div>`).join('')}
                </div>`;
            } else if (player.cardCount > 0 && !player.isFolded) {
                // Cards exist but hidden
                cardsHtml = `<div class="player-cards">
                    ${'<div class="card mini face-down"></div>'.repeat(player.cardCount)}
                </div>`;
            }

            // Role badge (D / SB / BB)
            let roleHtml = '';
            if (state.started) {
                if (i === state.dealerIndex) roleHtml = '<span class="role-badge dealer">D</span>';
                else if (i === state.smallBlindIndex) roleHtml = '<span class="role-badge sb">SB</span>';
                else if (i === state.bigBlindIndex) roleHtml = '<span class="role-badge bb">BB</span>';
            }

            // Check if this player won at showdown
            const isWinner = state.showdownResults &&
                state.showdownResults.some(r => r.seatIndex === i && r.isWinner);

            seat.innerHTML = `
                ${roleHtml}
                <div class="player-badge ${isMe ? 'me' : ''} ${isCurrentTurn ? 'active-turn' : ''} ${isWinner ? 'winner' : ''}">
                    <div class="player-name">${player.name}</div>
                    <div class="player-chips">$${player.chips}</div>
                </div>
                ${cardsHtml}
            `;
        } else {
            // Empty seat — only clickable if player hasn't sat down yet
            seat.classList.add('empty');
            if (!isSeated) {
                seat.innerHTML = `<div class="seat-placeholder">Sit</div>`;
                seat.onclick = () => {
                    socket.emit('sitDown', { name: playerName, seatIndex: i });
                };
            } else {
                seat.innerHTML = `<div class="seat-placeholder empty-locked"></div>`;
            }
        }
        container.appendChild(seat);
    }

    // Update pot
    const potDisplay = document.querySelector('.pot-display');
    if (potDisplay) potDisplay.textContent = `Pot: $${state.pot}`;

    // Update community cards
    renderCommunityCards(state.communityCards || []);

    // Update status message
    const statusMsg = document.getElementById('status-msg');
    const mySeatIdx = state.players.findIndex(p => p && p.id === socket.id);
    const isMyTurn = mySeatIdx === state.currentTurn;

    if (!isSeated) {
        statusMsg.textContent = 'Select an empty seat to join...';
    } else if (!state.started && state.readyCount > 0 && state.readyCount < state.seatedCount) {
        statusMsg.textContent = `Waiting for players... (${state.readyCount}/${state.seatedCount})`;
    } else if (state.bettingRound === 'showdown' && state.showdownResults) {
        const winners = state.showdownResults.filter(r => r.isWinner);
        const winnerNames = winners.map(w => w.name).join(', ');
        const handName = winners[0].handName;
        statusMsg.textContent = `${winnerNames} wins — ${handName}!`;
    } else if (isMyTurn) {
        statusMsg.textContent = 'Your turn!';
    } else if (state.started && state.currentTurn >= 0) {
        const turnPlayer = state.players[state.currentTurn];
        statusMsg.textContent = turnPlayer ? `${turnPlayer.name}'s turn...` : '';
    } else {
        statusMsg.textContent = '';
    }

    // Show "Deal Hand" button to all seated players when no hand is active
    const startBtn = document.getElementById('start-game-btn');
    const canReady = isSeated && (!state.started || state.bettingRound === 'showdown');
    if (canReady) {
        if (state.isReady) {
            startBtn.textContent = `WAITING (${state.readyCount}/${state.seatedCount})`;
            startBtn.classList.add('ready-waiting');
        } else {
            startBtn.textContent = 'DEAL HAND';
            startBtn.classList.remove('ready-waiting');
        }
        startBtn.classList.remove('hidden');
    } else {
        startBtn.classList.add('hidden');
    }

    // Enable/disable action buttons based on turn
    const controlsBar = document.getElementById('controls-bar');
    if (isMyTurn && me && !me.isFolded) {
        controlsBar.classList.remove('disabled');

        // Show check or call depending on whether there's a bet to match
        const callBtn = document.querySelector('.btn.call');
        const checkBtn = document.querySelector('.btn.check');
        const toCall = state.highestBet - (me.currentBet || 0);
        if (toCall > 0) {
            callBtn.classList.remove('hidden');
            callBtn.textContent = `CALL $${toCall}`;
            checkBtn.classList.add('hidden');
        } else {
            checkBtn.classList.remove('hidden');
            callBtn.classList.add('hidden');
        }
    } else {
        controlsBar.classList.add('disabled');
    }
}

// Card color helper
function cardColor(card) {
    return (card.suit === '♥' || card.suit === '♦') ? 'red' : 'black';
}

// Render community cards
function renderCommunityCards(cards) {
    const container = document.querySelector('.community-cards');
    container.innerHTML = '';
    for (let i = 0; i < 5; i++) {
        const card = cards[i];
        if (card) {
            container.innerHTML += `<div class="card ${cardColor(card)}">${card.rank}${card.suit}</div>`;
        } else {
            container.innerHTML += `<div class="card empty"></div>`;
        }
    }
}

// Deal Hand button — toggles ready state
document.getElementById('start-game-btn').addEventListener('click', () => {
    const btn = document.getElementById('start-game-btn');
    if (btn.classList.contains('ready-waiting')) {
        socket.emit('unready');
    } else {
        socket.emit('readyUp');
    }
});

// Action buttons
document.querySelector('.btn.fold').addEventListener('click', () => {
    socket.emit('fold');
});

document.querySelector('.btn.check').addEventListener('click', () => {
    socket.emit('check');
});

document.querySelector('.btn.call').addEventListener('click', () => {
    socket.emit('call');
});

document.querySelector('.btn.raise').addEventListener('click', () => {
    const amount = parseInt(document.getElementById('raise-input').value);
    if (isNaN(amount) || amount <= 0) return;
    socket.emit('raise', { amount });
});
