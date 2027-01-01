/* ============================================
   OSRS Bingo Board - JavaScript
   ============================================

   Main application logic for the OSRS Bingo Board

   Features:
   - Bingo board management
   - Player view and filtering
   - Drop history tracking
   - Analytics dashboard
   - Admin controls
   - Real-time updates

   API Endpoint: https://osrsbingobot.onrender.com
   ============================================ */

        let editMode = false;
        let currentTileIndex = null;
        let isAdmin = false;
        let currentPlayer = null;
        let currentEventConfig = null; // last-loaded /event/config, used to gate the recap card until the event ends

        // Leaderboard "live standings" state — see updatePlayerStats()
        const LEADERBOARD_VISIT_KEY = 'leaderboardLastVisit';
        let previousPlayerRankOrder = null; // player names in last-rendered rank order, for move arrows + slide animation
        let visitBaselineCaptured = false;  // ensures we only read/overwrite the "last visit" snapshot once per page load
        let visitBaselineScores = null;     // player -> points as of the last time this browser opened the page
        let visitBaselineTimestamp = null;
        let bingoData = {
            boardSize: 5,
            tiles: [],
            completions: {},
            lineBonuses: {
                rows: [50, 50, 50, 50, 50],
                cols: [50, 50, 50, 50, 50],
                diags: [100, 100]
            }
        };

        const API_URL = 'https://osrsbingobot.onrender.com'; //Production ENV Oracle Cloud
        //const API_URL = 'http://localhost:5000'; //Local Testing

        // Multi-board (see js/boards.js). All of these quietly do nothing/return the old behaviour when the
        // original single board is showing, so existing URLs and requests are unchanged for it.
        const boardQ = () => (typeof BoardsUI !== 'undefined' ? BoardsUI.boardQuery() : '');
        const currentBoardId = () => (typeof BoardsUI !== 'undefined' ? BoardsUI.currentBoardId() : 'main');
        const statsScopeQ = (prefix) => (typeof BoardsUI !== 'undefined' ? BoardsUI.statsScopeQuery(prefix) : '');
        const analyticsScopeQ = (prefix) => (typeof BoardsUI !== 'undefined' ? BoardsUI.analyticsScopeQuery(prefix) : '');

        // Tenant & Plan tracking
        let currentTenant = null;
        let tenantPlan = 'free';
        let tenantFeatures = {};
        let tenantLimits = {};


        async function loadTenantInfo() {
            console.log('📊 Loading tenant info...');

            try {
                const response = await fetch(`${API_URL}/api/tenant/info`);

                if (!response.ok) {
                    console.error('Failed to load tenant info:', response.status);
                    return;
                }

                const data = await response.json();

                if (data.success) {
                    currentTenant = data.tenant;
                    tenantPlan = data.tenant.plan;
                    tenantFeatures = data.features;
                    tenantLimits = data.limits;

                    console.log('✅ Tenant loaded:', currentTenant.name);
                    console.log('   Plan:', tenantPlan);
                    console.log('   Features:', tenantFeatures);
                    console.log('   Limits:', tenantLimits);

                    // Update UI based on plan
                    updateUIForPlan();
                } else {
                    console.error('Tenant info error:', data.error);
                }

            } catch (error) {
                console.error('❌ Error loading tenant info:', error);
            }
        }

        function updateUIForPlan() {
            console.log('🎨 Updating UI for plan:', tenantPlan);

            const isPremium = tenantPlan === 'premium' || tenantPlan === 'owner';

            if (isPremium) {
                // Premium/Owner - show everything
                document.body.classList.add('plan-premium');
                document.body.classList.remove('plan-free');
                console.log('   ✅ Premium features enabled');
                return;
            }

            // Free tier - hide premium features
            document.body.classList.add('plan-free');
            document.body.classList.remove('plan-premium');

            // Hide premium buttons (UPDATED LIST)
            const premiumFeatures = [
                'analyticsBtn',
                'deathsBtn',
                'bossKCBtn',
                'eventTimerBtn',
                'exportBtn',
                'viewHistoryBtn',      // NEW
                'rankHistoryBtn'       // NEW
            ];

            premiumFeatures.forEach(btnId => {
                const btn = document.getElementById(btnId);
                if (btn) {
                    // Add premium badge
                    if (!btn.querySelector('.premium-badge')) {
                        const badge = document.createElement('span');
                        badge.className = 'premium-badge';
                        badge.textContent = '⭐';
                        badge.title = 'Premium feature';
                        btn.appendChild(badge);
                    }

                    // Override click to show upgrade modal
                    btn.onclick = (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        showUpgradeModal(btnId);
                    };

                    console.log('   🔒 Locked:', btnId);
                }
            });
        }

        function showUpgradeModal(featureName = '') {
            // Feature name mapping
            const featureNames = {
                'analyticsBtn': 'Analytics & Charts',
                'deathsBtn': 'Death Tracking',
                'bossKCBtn': 'Boss KC Tracking',
                'eventTimerBtn': 'Event Timer',
                'exportBtn': 'Export Data',
                'viewHistoryBtn': 'Drop History',
                'rankHistoryBtn': 'Rank History'
            };

            const feature = featureNames[featureName] || 'Premium Features';

            const modal = document.createElement('div');
            modal.className = 'modal active';
            modal.id = 'upgradeModal';

            modal.innerHTML = `
                <div class="modal-content upgrade-modal-content">
                    <button class="close-btn" onclick="closeUpgradeModal()">×</button>

                    <div class="upgrade-modal-icon">⭐</div>
                    <h2 class="upgrade-modal-title">Upgrade to Premium</h2>
                    <p class="upgrade-modal-subtitle">
                        Unlock <strong>${feature}</strong> and all premium features!
                    </p>

                    <div class="upgrade-pricing-box">
                        <div class="upgrade-price-container">
                            <div class="upgrade-price">£2.99</div>
                            <div class="upgrade-price-period">per month</div>
                        </div>

                        <div class="upgrade-features-title">
                            ✓ Everything in Free, plus:
                        </div>

                        <div class="upgrade-features-list">
                            ✓ Unlimited board size (up to 9x9)<br>
                            ✓ Unlimited drop history<br>
                            ✓ Full analytics & charts<br>
                            ✓ Death tracking & statistics<br>
                            ✓ Boss KC tracking<br>
                            ✓ Complete rank history<br>
                            ✓ Event timer with auto-filtering<br>
                            ✓ Export data (CSV/JSON)<br>
                            ✓ Priority support
                        </div>
                    </div>

                    <button class="upgrade-btn-primary" onclick="window.location.href='${API_URL}/upgrade'">
                        Upgrade Now - £2.99/month
                    </button>

                    <button class="upgrade-btn-secondary" onclick="closeUpgradeModal()">
                        Maybe Later
                    </button>

                    <p class="upgrade-guarantee">
                        7-day money-back guarantee • Cancel anytime
                    </p>
                </div>
            `;

            document.body.appendChild(modal);
        }

        function closeUpgradeModal() {
            const modal = document.getElementById('upgradeModal');
            if (modal) {
                modal.remove();
            }
        }

        function changePlayer() {
            currentPlayer = document.getElementById('playerSelect').value || null;
            localStorage.setItem('lastViewedPlayer', currentPlayer || '');
            renderBoard();
            updateFavoriteButton();
            updatePlayerStats();

            // Refresh bonus overlay if it's visible
            if (bonusOverlayVisible) {
                showBonusOverlay();
            }
        }

        function viewAsPlayer(player) {
            const select = document.getElementById('playerSelect');
            if (currentPlayer === player) {
                // Toggle off — go back to everyone
                select.value = '';
            } else {
                select.value = player;
            }
            changePlayer();
        }

        function toggleFavorite() {
            if (!currentPlayer) {
                alert('Please select a player first!');
                return;
            }

            const favoritePlayer = localStorage.getItem('favoritePlayer');
            if (favoritePlayer === currentPlayer) {
                localStorage.removeItem('favoritePlayer');
                alert(`${currentPlayer} removed from favorites`);
            } else {
                localStorage.setItem('favoritePlayer', currentPlayer);
                alert(`${currentPlayer} set as favorite! The board will load with this player's view next time.`);
            }
            updateFavoriteButton();
        }

        function updateFavoriteButton() {
            const btn = document.getElementById('favoriteBtn');
            const favoritePlayer = localStorage.getItem('favoritePlayer');

            if (currentPlayer && favoritePlayer === currentPlayer) {
                btn.classList.add('active');
                btn.textContent = '⭐ Favorited';
            } else {
                btn.classList.remove('active');
                btn.textContent = '⭐ Favorite';
            }

            // Recap card only makes sense once a specific player is selected, and stays
            // hidden from everyone but admins until the event actually ends — it's meant
            // to be a wrap-up reveal (MVP/badges/etc.), not a live leaderboard duplicate.
            const recapBtn = document.getElementById('recapBtn');
            if (recapBtn) {
                recapBtn.style.display = (currentPlayer && (isAdmin || isEventOver())) ? 'inline-block' : 'none';
            }
        }

        // ============================================
        // EVENT RECAP + ARCHIVE
        // ============================================

        // state: {loading:true} | {error:'...'} | {data:{...}}. The recap opens as a bare lightbox: just the
        // card on a dark backdrop with two buttons under it. Clicking the backdrop (or Esc, or the corner x) closes it.
        function renderRecapModalContent(state) {
            stopRecapStory();
            let bodyHtml = '';
            if (state.loading) {
                bodyHtml = '<div class="rc-msg">Loading your recap...</div>';
            } else if (state.error || !state.data) {
                bodyHtml = `<div class="rc-msg">${state.error || 'No recap data available.'}</div>`;
            }

            let modal = document.getElementById('recapModal');
            if (!modal) {
                document.body.insertAdjacentHTML('beforeend', `
                    <div class="modal recap-lightbox" id="recapModal" onclick="closeRecapModal()">
                        <button class="rc-close" onclick="closeRecapModal()" aria-label="Close">×</button>
                        <div class="recap-stage" id="recapModalBody" onclick="event.stopPropagation()"></div>
                    </div>
                `);
                modal = document.getElementById('recapModal');
            }
            document.getElementById('recapModalBody').innerHTML = bodyHtml;
            modal.classList.add('active');
            document.body.classList.add('recap-open');
            if (!state.loading && !state.error && state.data) startRecapStory(state.data);
        }

        function closeRecapModal() {
            stopRecapStory();
            const modal = document.getElementById('recapModal');
            if (modal) modal.remove();
            document.body.classList.remove('recap-open');
        }

        async function openRecapModal(player) {
            const targetPlayer = player || currentPlayer;
            if (!targetPlayer) {
                alert('Select a player first (use "View as" above)!');
                return;
            }

            renderRecapModalContent({ loading: true });

            // Admins can preview recaps before the event ends — pass along the session
            // password (as a header, not a query param, so it doesn't end up in server
            // logs/browser history/Referer headers) so the backend's own gate lets it through.
            const adminPassword = isAdmin ? sessionStorage.getItem('adminPassword') : null;
            const url = `${API_URL}/event/recap/${encodeURIComponent(targetPlayer)}`;

            try {
                const res = await fetch(url, {
                    headers: adminPassword ? { 'X-Admin-Password': adminPassword } : {}
                });
                const data = await res.json();
                if (!res.ok) {
                    renderRecapModalContent({ error: data.error || 'No recap available for this event yet.' });
                    return;
                }
                renderRecapModalContent({ data });
            } catch (e) {
                renderRecapModalContent({ error: 'Could not load recap — check your connection.' });
            }
        }

        async function downloadRecapImage() {
            const status = document.getElementById('recapActionStatus');
            const canvas = await captureRecapCanvas();
            if (!canvas) {
                if (status) status.textContent = '⚠️ Could not generate image.';
                return;
            }
            const link = document.createElement('a');
            link.href = canvas.toDataURL('image/png');
            link.download = 'bingo-event-recap.png';
            link.click();
            if (status) status.textContent = '✅ Downloaded!';
        }

        async function copyRecapImage() {
            const status = document.getElementById('recapActionStatus');
            const canvas = await captureRecapCanvas();
            if (!canvas) {
                if (status) status.textContent = '⚠️ Could not generate image.';
                return;
            }
            canvas.toBlob(async (blob) => {
                try {
                    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
                    if (status) status.textContent = '✅ Copied! Paste it into Discord.';
                } catch (e) {
                    if (status) status.textContent = '⚠️ Copy not supported in this browser — use Download instead.';
                }
            }, 'image/png');
        }

        // ---- Admin: Event Archive ----

        async function archiveCurrentEvent(force = false) {
            if (!isAdmin) {
                alert('⛔ Admin access required!');
                return;
            }

            if (!force) {
                const confirmed = confirm(
                    `📦 Archive ${currentEventConfig?.eventName || 'the current event'} now?\n\n` +
                    "This freezes the scores, board, luck, KC and PBs into Past Bingos.\n" +
                    "It does NOT reset or clear the live board.\n" +
                    "(Finished events are also archived automatically within an hour of ending.)\n\n" +
                    "Continue?"
                );
                if (!confirmed) return;
            }

            const password = sessionStorage.getItem('adminPassword');
            if (!password) {
                alert('Session expired. Please log in again.');
                return;
            }

            try {
                const response = await fetch(`${API_URL}/event/archive`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: password, force: force, event_id: currentEventConfig?.event_id })
                });
                const result = await response.json();

                if (response.ok && result.success) {
                    alert(`✅ ${result.message}\n\nView it anytime under "📚 Past Bingos".`);
                    if (document.getElementById('pastBingosModal') && typeof pbShowPicker === 'function') pbShowPicker();
                } else if (response.status === 409 && !force && confirm(`${result.error}\n\nDo it anyway?`)) {
                    archiveCurrentEvent(true);
                } else if (response.status !== 409) {
                    alert(`❌ ${result.error || 'Failed to archive event'}`);
                }
            } catch (e) {
                console.error('Archive error:', e);
                alert('❌ Could not connect to server. Make sure the API is running.');
            }
        }

        function updatePlayerDropdown() {
            const select = document.getElementById('playerSelect');
            const currentValue = select.value;

            const allPlayers = new Set();
            bingoData.tiles.forEach(tile => {
                tile.completedBy.forEach(player => allPlayers.add(player));
            });

            const sortedPlayers = Array.from(allPlayers).sort();

            select.innerHTML = '<option value="">Everyone (No Filter)</option>';
            sortedPlayers.forEach(player => {
                const option = document.createElement('option');
                option.value = player;
                option.textContent = player;
                select.appendChild(option);
            });

            if (currentValue && sortedPlayers.includes(currentValue)) {
                select.value = currentValue;
            } else if (currentPlayer && sortedPlayers.includes(currentPlayer)) {
                select.value = currentPlayer;
            } else {
                const favoritePlayer = localStorage.getItem('favoritePlayer');
                if (favoritePlayer && sortedPlayers.includes(favoritePlayer)) {
                    select.value = favoritePlayer;
                    currentPlayer = favoritePlayer;
                }
            }
        }

        function checkAdminStatus() {
            const savedAdmin = sessionStorage.getItem('isAdmin');
            if (savedAdmin === 'true') {
                isAdmin = true;
                showAdminControls();
            }
        }

        function openLoginModal() {
            document.getElementById('adminPasswordInput').value = '';
            document.getElementById('loginError').style.display = 'none';
            document.getElementById('loginModal').classList.add('active');
        }

        function closeLoginModal() {
            document.getElementById('loginModal').classList.remove('active');
        }

        async function attemptLogin() {
            const password = document.getElementById('adminPasswordInput').value;
            const errorElement = document.getElementById('loginError');

            errorElement.style.display = 'none';

            try {
                const response = await fetch(`${API_URL}/login`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({ password: password })
                });

                const result = await response.json();

                if (response.ok && result.success) {
                    isAdmin = true;
                    sessionStorage.setItem('isAdmin', 'true');
                    sessionStorage.setItem('adminPassword', password);
                    showAdminControls();
                    closeLoginModal();
                    alert('✅ Admin access granted!');
                } else {
                    errorElement.textContent = result.message || 'Incorrect password!';
                    errorElement.style.display = 'block';
                }
            } catch (error) {
                console.error('Login error:', error);
                errorElement.textContent = '❌ Could not connect to server. Make sure the API is running.';
                errorElement.style.display = 'block';
            }
        }

        function logout() {
            if (confirm('Logout from admin panel?')) {
                isAdmin = false;
                editMode = false;
                toggleSwapMode(false);
                sessionStorage.removeItem('isAdmin');
                sessionStorage.removeItem('adminPassword');
                hideAdminControls();
            }
        }

        function openManualOverrideModal() {
            if (!isAdmin) {
                alert('⛔ Admin access required!');
                return;
            }

            const totalTiles = bingoData.boardSize * bingoData.boardSize;
            document.getElementById('maxTileNum').textContent = totalTiles;
            document.getElementById('overrideTileNum').max = totalTiles;

            // Clear tile override section
            document.getElementById('overrideTileNum').value = '';
            document.getElementById('overridePlayerName').value = '';
            ['overrideItem', 'overrideSource', 'overrideWhen', 'manualDropSource', 'manualDropWhen']
                .forEach(id => { document.getElementById(id).value = ''; });
            document.getElementById('manualDropQuantity').value = 1;
            document.getElementById('manualDropApply').checked = true;
            document.getElementById('overrideTileName').textContent = '';
            document.querySelector('input[name="overrideAction"][value="add"]').checked = true;
            document.getElementById('overrideError').style.display = 'none';
            document.getElementById('overrideSuccess').style.display = 'none';

            // Clear manual drop section
            document.getElementById('manualDropPlayer').value = '';
            document.getElementById('manualDropItem').value = '';
            document.getElementById('manualDropError').style.display = 'none';
            document.getElementById('manualDropSuccess').style.display = 'none';

            resetFixPlayer();
            document.getElementById('manualOverrideModal').classList.add('active');
        }

        function closeManualOverrideModal() {
            document.getElementById('manualOverrideModal').classList.remove('active');
        }

        // Names the tile under the number box, so the admin can see they picked the right one.
        function showOverrideTileName() {
            const tile = bingoData.tiles[parseInt(document.getElementById('overrideTileNum').value) - 1];
            document.getElementById('overrideTileName').textContent = tile
                ? `→ ${tile.displayTitle || (tile.items || [])[0] || 'empty tile'}` : '';
        }

        // datetime-local value (the admin's own time) -> ISO, or undefined when blank
        const localWhen = id => {
            const value = document.getElementById(id).value;
            return value ? new Date(value).toISOString() : undefined;
        };

        async function executeTileOverride() {
            const tileNum = parseInt(document.getElementById('overrideTileNum').value);
            const playerName = document.getElementById('overridePlayerName').value.trim();
            const action = document.querySelector('input[name="overrideAction"]:checked').value;

            const errorEl = document.getElementById('overrideError');
            const successEl = document.getElementById('overrideSuccess');

            errorEl.style.display = 'none';
            successEl.style.display = 'none';

            const totalTiles = bingoData.boardSize * bingoData.boardSize;
            if (!tileNum || tileNum < 1 || tileNum > totalTiles) {
                errorEl.textContent = `Please enter a tile number between 1 and ${totalTiles}`;
                errorEl.style.display = 'block';
                return;
            }

            if (!playerName) {
                errorEl.textContent = 'Please enter a player name';
                errorEl.style.display = 'block';
                return;
            }

            const password = sessionStorage.getItem('adminPassword');
            if (!password) {
                errorEl.textContent = 'Session expired. Please log in again.';
                errorEl.style.display = 'block';
                return;
            }

            try {
                const response = await fetch(`${API_URL}/manual-override`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({
                        password: password,
                        tileIndex: tileNum - 1,
                        playerName: playerName,
                        action: action,
                        boardId: currentBoardId(),
                        item: document.getElementById('overrideItem').value.trim() || undefined,
                        source: document.getElementById('overrideSource').value.trim() || undefined,
                        timestamp: localWhen('overrideWhen')
                    })
                });

                const result = await response.json();

                if (response.ok && result.success) {
                    successEl.textContent = `✅ ${result.message}`;
                    successEl.style.display = 'block';

                    await refreshFromAPI();

                    // Clear inputs after success
                    setTimeout(() => {
                        document.getElementById('overrideTileNum').value = '';
                        document.getElementById('overridePlayerName').value = '';
                        successEl.style.display = 'none';
                    }, 2000);
                } else {
                    errorEl.textContent = result.error || result.message || 'Override failed';
                    errorEl.style.display = 'block';
                }
            } catch (error) {
                console.error('Manual override error:', error);
                errorEl.textContent = '❌ Could not connect to server';
                errorEl.style.display = 'block';
            }
        }

        async function executeManualDrop() {
            const playerName = document.getElementById('manualDropPlayer').value.trim();
            const itemName = document.getElementById('manualDropItem').value.trim();

            const errorEl = document.getElementById('manualDropError');
            const successEl = document.getElementById('manualDropSuccess');

            errorEl.style.display = 'none';
            successEl.style.display = 'none';

            // Validation
            if (!playerName) {
                errorEl.textContent = 'Please enter a player name';
                errorEl.style.display = 'block';
                return;
            }

            if (!itemName) {
                errorEl.textContent = 'Please enter an item name';
                errorEl.style.display = 'block';
                return;
            }

            // Get admin password from session
            const password = sessionStorage.getItem('adminPassword');
            if (!password) {
                errorEl.textContent = 'Session expired. Please log in again.';
                errorEl.style.display = 'block';
                return;
            }

            try {
                const response = await fetch(`${API_URL}/manual-drop`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({
                        password: password,
                        playerName: playerName,
                        itemName: itemName,
                        quantity: parseInt(document.getElementById('manualDropQuantity').value) || 1,
                        source: document.getElementById('manualDropSource').value.trim() || undefined,
                        timestamp: localWhen('manualDropWhen'),
                        applyToBoard: document.getElementById('manualDropApply').checked
                    })
                });

                const result = await response.json();

                if (response.ok && result.success) {
                    successEl.textContent = `✅ ${result.message}`;
                    successEl.style.display = 'block';

                    await refreshFromAPI();

                    // Clear inputs after success
                    setTimeout(() => {
                        document.getElementById('manualDropPlayer').value = '';
                        document.getElementById('manualDropItem').value = '';
                        successEl.style.display = 'none';
                    }, 5000);
                } else {
                    errorEl.textContent = result.error || result.message || 'Failed to add drop';
                    errorEl.style.display = 'block';
                }
            } catch (error) {
                console.error('Manual drop error:', error);
                errorEl.textContent = '❌ Could not connect to server';
                errorEl.style.display = 'block';
            }
        }

        function showAdminControls() {
            document.getElementById('adminControls').style.display = 'block';
            document.getElementById('loginBtn').style.display = 'none';
            updateFavoriteButton(); // admin can now see the recap button early, before the event ends
        }

        function hideAdminControls() {
            document.getElementById('adminControls').style.display = 'none';
            document.getElementById('loginBtn').style.display = 'block';
            const btn = document.getElementById('editBtn');
            btn.querySelector('.nav-label').textContent = 'Edit Mode';
            btn.style.background = 'linear-gradient(135deg, #cd8b2d 0%, #a67318 100%)';
            updateFavoriteButton(); // recap button goes back to hidden (unless the event has actually ended)
        }

        // Left-hand tree navigation - hamburger toggle collapses the sidebar
        // down to a slim icon-only rail, and expands it back to the full
        // labeled tree. The collapsed/expanded choice is remembered per-browser.
        const SIDE_NAV_COLLAPSED_KEY = 'sideNavCollapsed';

        function applySideNavState(collapsed) {
            const nav = document.getElementById('sideNav');
            if (!nav) return;
            nav.classList.toggle('collapsed', collapsed);
            // On narrow screens an expanded sidebar becomes an overlay - dim the page behind it
            const backdrop = document.getElementById('sideNavBackdrop');
            if (backdrop) {
                backdrop.classList.toggle('open', !collapsed && window.innerWidth <= 640);
            }
        }

        function toggleSideNav() {
            const nav = document.getElementById('sideNav');
            const collapsed = !nav.classList.contains('collapsed');
            applySideNavState(collapsed);
            try { localStorage.setItem(SIDE_NAV_COLLAPSED_KEY, collapsed ? '1' : '0'); } catch (e) {}
        }

        function closeSideNav() {
            applySideNavState(true);
            try { localStorage.setItem(SIDE_NAV_COLLAPSED_KEY, '1'); } catch (e) {}
        }

        function formatItemName(itemName) {
            if (itemName.includes('_')) {
                return itemName.trim();
            }
            return itemName.trim().replace(/\s+/g, '_');
        }

        // Wiki file names capitalize each word, except small connector words
        // (e.g. "Eye of Ayak" -> "Eye_of_Ayak"). Wiki renames occasionally change
        // just the capitalization of a word (e.g. "ayak" -> "Ayak"), so this is
        // tried as a fallback alongside the other casing variants below.
        const WIKI_TITLE_CASE_MINOR_WORDS = new Set(['of', 'the', 'a', 'an', 'in', 'on', 'to', 'and', 'or', 'for', 'with']);
        function toWikiTitleCase(itemName) {
            return itemName.trim().split(/\s+/).map((word, i) => {
                const lower = word.toLowerCase();
                if (i > 0 && WIKI_TITLE_CASE_MINOR_WORDS.has(lower)) return lower;
                return lower.charAt(0).toUpperCase() + lower.slice(1);
            }).join('_');
        }

        function loadItemImage(img, itemName) {
            const baseUrl = 'https://oldschool.runescape.wiki/images/';

            const formats = [
                formatItemName(itemName),
                itemName.trim().replace(/\s+/g, '_'),
                toWikiTitleCase(itemName),
                itemName.trim().toLowerCase().replace(/\s+/g, '_'),
                itemName.trim().toUpperCase().replace(/\s+/g, '_')
            ];

            let attemptIndex = 0;

            function tryNext() {
                if (attemptIndex >= formats.length) {
                    img.style.display = 'none';
                    return;
                }

                const format = formats[attemptIndex];
                attemptIndex++;

                img.onload = () => {
                    img.style.display = 'block';
                };

                img.onerror = () => {
                    tryNext();
                };

                img.src = `${baseUrl}${encodeURIComponent(format)}_detail.png`;
            }

            tryNext();
        }

        async function initBoard() {
            console.log('🚀 Initializing bingo board...');
            console.log(`API URL: ${API_URL}/bingo`);

            // Load tenant info FIRST
            await loadTenantInfo();

            // Which boards exist and which one to show (a no-op for the original single board)
            if (typeof BoardsUI !== 'undefined') await BoardsUI.init();

            try {
                const response = await fetch(`${API_URL}/bingo${boardQ()}`);
                console.log(`API Response Status: ${response.status}`);

                if (response.ok) {
                    bingoData = await response.json();
                    console.log('✅ Loaded bingo data from API:', bingoData);

                    if (!bingoData.boardSize) {
                        bingoData.boardSize = 5;
                    }

                    if (!bingoData.lineBonuses) {
                        bingoData.lineBonuses = createDefaultBonuses(bingoData.boardSize);
                    }

                    bingoData.tiles.forEach(tile => {
                        if (!tile.hasOwnProperty('displayTitle')) {
                            tile.displayTitle = '';
                        }
                    });
                } else {
                    console.log('❌ API returned error status');
                    throw new Error('API error');
                }
            } catch (err) {
                console.log('ℹ️  API not available, using localStorage');
                const saved = localStorage.getItem('bingoData');
                if (saved) {
                    bingoData = JSON.parse(saved);
                    console.log('✅ Loaded from localStorage');
                    if (!bingoData.boardSize) {
                        bingoData.boardSize = 5;
                    }
                    if (!bingoData.lineBonuses) {
                        bingoData.lineBonuses = createDefaultBonuses(bingoData.boardSize);
                    }
                    if (bingoData.adminPassword) {
                        delete bingoData.adminPassword;
                    }
                    bingoData.tiles.forEach(tile => {
                        if (!tile.hasOwnProperty('displayTitle')) {
                            tile.displayTitle = '';
                        }
                    });
                } else {
                    console.log('📝 Creating new empty board');
                    bingoData.boardSize = 5;
                    const totalTiles = bingoData.boardSize * bingoData.boardSize;
                    for (let i = 0; i < totalTiles; i++) {
                        bingoData.tiles.push({
                            items: [],
                            value: 10,
                            completedBy: [],
                            displayTitle: ''
                        });
                    }
                    bingoData.lineBonuses = createDefaultBonuses(bingoData.boardSize);
                }
            }

            document.documentElement.style.setProperty('--board-size', bingoData.boardSize);

            checkAdminStatus();

            updatePlayerDropdown();

            const favoritePlayer = localStorage.getItem('favoritePlayer');
            const lastViewedPlayer = localStorage.getItem('lastViewedPlayer');

            if (favoritePlayer) {
                currentPlayer = favoritePlayer;
                document.getElementById('playerSelect').value = favoritePlayer;
            } else if (lastViewedPlayer) {
                currentPlayer = lastViewedPlayer;
                document.getElementById('playerSelect').value = lastViewedPlayer;
            }

            updateFavoriteButton();
            renderBoard();
            updatePlayerStats();
            setInterval(refreshFromAPI, 5000);
            addCloseButtonsToModals();
            console.log('✅ Board initialized, auto-refresh every 5 seconds');
        }

        // A null line bonus is automatic: it is worked out from the tiles in the line.
        function createDefaultBonuses(size) {
            return {
                rows: Array(size).fill(null),
                cols: Array(size).fill(null),
                diags: [null, null]
            };
        }

        // The tile numbers in one line. kind is 'rows', 'cols' or 'diags'.
        function lineTileIndexes(kind, i, size) {
            return Array.from({ length: size }, (_, n) =>
                kind === 'rows' ? i * size + n
                    : kind === 'cols' ? n * size + i
                    : n * size + (i === 0 ? n : size - 1 - n));
        }

        // The admin's manual line bonuses (null = automatic). The old flat 50/100 defaults count as automatic
        // unless saved deliberately. Mirrors multiboard._line_overrides.
        function lineBonusOverrides() {
            const stored = bingoData.lineBonuses || {};
            const rows = stored.rows || [], cols = stored.cols || [], diags = stored.diags || [];
            if (!stored.custom && [...rows, ...cols].every(v => v === 50) && diags.every(v => v === 100)) {
                return { rows: [], cols: [], diags: [] };
            }
            return { rows, cols, diags };
        }

        // What a line is worth from its tiles alone (free squares score nothing).
        function autoLineBonus(kind, i) {
            const total = lineTileIndexes(kind, i, bingoData.boardSize).reduce((sum, index) => {
                const tile = bingoData.tiles[index];
                return sum + (tile && !tile.free ? Number(tile.value) || 0 : 0);
            }, 0);
            return Math.round(total * 100) / 100;
        }

        // Points each line is worth: the override where there is one, else automatic. Mirrors multiboard.line_bonuses.
        function effectiveLineBonuses() {
            const overrides = lineBonusOverrides();
            const build = (kind, count) => Array.from({ length: count }, (_, i) => overrides[kind][i] ?? autoLineBonus(kind, i));
            return {
                rows: build('rows', bingoData.boardSize),
                cols: build('cols', bingoData.boardSize),
                diags: build('diags', 2)
            };
        }

        // Switching boards: forget the previous board's rank order / "since last visit" baseline so nothing
        // animates or compares across two different boards.
        function resetBoardView() {
            toggleSwapMode(false);
            previousPlayerRankOrder = null;
            if (currentBoardId() !== 'main') visitBaselineScores = null;
        }

        async function refreshFromAPI(force = false) {
            if (saveInFlight) return;   // never replace the board with the server's copy while a save is on its way
            try {
                const boardAtRequest = currentBoardId();
                const response = await fetch(`${API_URL}/bingo${boardQ()}`,
                    { headers: typeof BoardsUI !== 'undefined' ? BoardsUI.readHeaders() : {} });
                if (response.ok && boardAtRequest === currentBoardId()) {
                    const newData = await response.json();

                    const oldDataStr = JSON.stringify(bingoData);
                    const newDataStr = JSON.stringify(newData);

                    if (force || oldDataStr !== newDataStr) {
                        console.log('📊 Data updated from API');
                        bingoData = newData;

                        if (!bingoData.boardSize) {
                            bingoData.boardSize = 5;
                        }

                        if (!bingoData.lineBonuses) {
                            bingoData.lineBonuses = createDefaultBonuses(bingoData.boardSize);
                        }

                        bingoData.tiles.forEach(tile => {
                            if (!tile.hasOwnProperty('displayTitle')) {
                                tile.displayTitle = '';
                            }
                        });

                        document.documentElement.style.setProperty('--board-size', bingoData.boardSize);

                        updatePlayerDropdown();
                        renderBoard();
                        updatePlayerStats();

                        if (currentBoardId() === 'main') localStorage.setItem('bingoData', JSON.stringify(bingoData));
                    }
                }
            } catch (err) {
                console.log('⚠️  Could not fetch from API:', err.message);
            }
        }

        // A free square counts as done for everybody when working out lines and sets.
        function tileDoneFor(tile, player) {
            return !!tile && (!!tile.free || (Array.isArray(tile.completedBy) && tile.completedBy.includes(player)));
        }

        // Counting-rule progress for one player: {have, need, done}. Mirrors multiboard.rule_progress.
        function ruleProgressFor(tile, player) {
            const rule = tile.rule;
            if (!rule) return null;
            const counts = ((tile.ruleProgress || {})[player]) || {};
            const c = name => Number(counts[name] || 0);
            const needProgress = items => ({ have: items.reduce((a, i) => a + Math.min(c(i.name), i.need), 0), need: items.reduce((a, i) => a + i.need, 0) });
            let r;
            if (rule.mode === 'SUM') {
                const have = Math.min(rule.items.reduce((a, n) => a + c(n), 0), rule.target);
                r = { have, need: rule.target };
            } else if (rule.mode === 'EACH') {
                r = needProgress(rule.items);
            } else if (rule.mode === 'AND_OR') {
                r = { have: rule.groups.filter(g => g.some(i => c(i.name) >= i.need)).length, need: rule.groups.length };
            } else {
                r = { have: 0, need: 1 };
                for (const option of rule.options) {
                    const p = needProgress(option);
                    if (p.have >= p.need) { r = p; break; }
                    if (p.have * r.need > r.have * p.need) r = p;
                }
            }
            r.done = r.have >= r.need;
            return r;
        }

        // Points a player earned from one tile they completed: its value times the bonus multiplier stamped when they
        // completed it, plus any scoring duplicate copies (the board's duplicateDecay). Mirrors multiboard.tile_points.
        function tilePointsFor(tile, player) {
            const value = tile.value || 0;
            let total = value * Number((tile.completedMult || {})[player] || 1);
            const decay = bingoData.duplicateDecay || [];
            ((tile.dupMults || {})[player] || []).slice(0, decay.length).forEach((mult, k) => {
                total += value * Number(mult || 1) * decay[k];
            });
            return Math.round(total * 100) / 100;
        }

        // Bonus multipliers that are live right now for a tile (item/tile ones; a boss one applies to a whole boss).
        function activeTileBonus(tile, index) {
            const now = Date.now();
            let best = 1;
            (bingoData.modifiers || []).forEach(mod => {
                if (mod.startDate && now < new Date(mod.startDate)) return;
                if (mod.endDate && now > new Date(mod.endDate)) return;
                const hit = mod.type === 'tile' ? mod.targets.includes(index)
                    : mod.type === 'item' ? (tile.items || []).some(it => mod.targets.some(t => String(t).toLowerCase() === String(it).toLowerCase()))
                    : false;
                if (hit) best = Math.max(best, Number(mod.multiplier) || 1);
            });
            return best;
        }

        const escapeHtml = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

        function renderModifierBanner() {
            const board = document.getElementById('bingoBoard');
            if (!board) return;
            let banner = document.getElementById('modifierBanner');
            if (!banner) {
                banner = document.createElement('div');
                banner.id = 'modifierBanner';
                board.parentNode.insertBefore(banner, board);
            }
            const now = Date.now();
            const live = (bingoData.modifiers || []).filter(m =>
                (!m.startDate || now >= new Date(m.startDate)) && (!m.endDate || now <= new Date(m.endDate)));
            const fmt = d => new Date(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
            const parts = live.map(m => {
                const what = m.type === 'tile' ? `tile${m.targets.length > 1 ? 's' : ''} ${m.targets.map(t => t + 1).join(', ')}`
                    : m.type === 'boss' ? `drops from ${m.targets.join(', ')}` : m.targets.join(', ');
                const until = m.endDate ? ` until ${fmt(m.endDate)}` : '';
                return `<span class="mod-chip">×${m.multiplier} ${m.label ? `${escapeHtml(m.label)}: ` : ''}${escapeHtml(what)}${until}</span>`;
            });
            const decay = describeDecay(bingoData.duplicateDecay || []);
            const draft = bingoData.draft ? '<span class="mod-chip mod-draft">📝 Draft - only admins can see this board</span>' : '';
            banner.innerHTML = draft + parts.join('') + (decay ? `<span class="mod-chip" title="Getting an item you already have again still earns a share of the tile's points">🔁 Repeat drops: ${decay}</span>` : '');
            banner.style.display = banner.innerHTML ? '' : 'none';
        }

        // "2nd 75% · 3rd 50% · 4th 25% · 5th–11th 10% · then nothing" - runs of the same share are joined up.
        function describeDecay(decay) {
            const nth = n => `${n}${['th', 'st', 'nd', 'rd'][(n % 100 >= 11 && n % 100 <= 13) ? 0 : Math.min(n % 10, 4) % 4]}`;
            const groups = [];
            decay.forEach((share, i) => {
                const copy = i + 2;   // the first copy is the normal completion, so the list starts at the 2nd
                const last = groups[groups.length - 1];
                if (last && last.share === share) last.to = copy; else groups.push({ share, from: copy, to: copy });
            });
            if (!groups.length) return '';
            const parts = groups.map(g => `${g.from === g.to ? nth(g.from) : `${nth(g.from)}\u2013${nth(g.to)}`} ${Math.round(g.share * 100)}%`);
            return `${parts.join(' · ')} · then nothing`;
        }

        function renderBoard() {
            renderModifierBanner();
            console.log('🔄 renderBoard called, bonusOverlayVisible:', bonusOverlayVisible);
            const board = document.getElementById('bingoBoard');
            if (!board) {
                console.error('Board element not found!');
                return;
            }

            board.innerHTML = '';

            bingoData.tiles.forEach((tile, index) => {
                const tileEl = document.createElement('div');
                tileEl.className = 'bingo-tile';

                // Check if tile is completed and by whom
                const isCompleted = tile.completedBy && tile.completedBy.length > 0;
                const completedByCurrentPlayer = currentPlayer && isCompleted && tile.completedBy.includes(currentPlayer);

                if (isCompleted) {
                    if (completedByCurrentPlayer) {
                        tileEl.classList.add('completed-by-current');
                    } else if (currentPlayer) {
                        tileEl.classList.add('completed-by-others');
                    } else {
                        tileEl.classList.add('completed-by-current');
                    }
                }

                const displayName = tile.displayTitle || (tile.items && tile.items.length > 0 ? tile.items[0] : 'Empty Tile');
                const players = isCompleted ? `✓ ${tile.completedBy.join(', ')}` : '';

                // Handle multi-item requirements
                let progressHtml = '';
                if (tile.requiredItems && tile.requiredItems.length > 1 && currentPlayer) {
                    const playerProgress = (tile.itemProgress && tile.itemProgress[currentPlayer]) ? tile.itemProgress[currentPlayer] : [];
                    const collected = playerProgress.length;
                    const total = tile.requiredItems.length;

                    if (collected > 0 && !completedByCurrentPlayer) {
                        progressHtml = `<div style="font-size: 11px; color: #cd8b2d; margin-top: 5px; font-weight: bold;">📦 ${collected}/${total} pieces</div>`;
                    }
                }

                let imagesHtml = '';
                if (tile.items && tile.items.length > 0) {
                    const displayItem = tile.items[0];
                    const imgId = `img-${index}`;
                    imagesHtml = `
                        <div class="tile-images">
                            <img id="${imgId}" class="item-icon" alt="${displayItem}">
                        </div>
                    `;
                }

                const itemCountHtml = tile.items && tile.items.length > 1
                    ? `<div style="font-size: 11px; color: ${tile.completedBy.length > 0 ? 'rgba(255,255,255,0.7)' : '#999'}; margin-top: 5px;">(${tile.items.length} item${tile.items.length !== 1 ? 's' : ''} ${tile.requireAllItems ? 'to complete' : 'can complete'})</div>`
                    : '';

                if (tile.free) {
                    tileEl.classList.add('free-tile');
                    tileEl.innerHTML = `<div class="tile-content">${tile.displayTitle || 'FREE'}</div><div class="tile-value">free square</div>`;
                    tileEl.onclick = () => handleTileClick(index);
                    board.appendChild(tileEl);
                    return;
                }

                tileEl.innerHTML = `
                    <div class="tile-content">${displayName}</div>
                    ${imagesHtml}
                    <div class="tile-value">${tile.value} points${activeTileBonus(tile, index) > 1 ? ` <span class="tile-bonus-badge" title="Bonus multiplier active">×${activeTileBonus(tile, index)}</span>` : ''}</div>
                    ${progressHtml}
                    ${itemCountHtml}
                    ${players ? `<div class="tile-players">${players}</div>` : ''}
                `;

                tileEl.onclick = () => handleTileClick(index);
                board.appendChild(tileEl);

                if (tile.items && tile.items.length > 0) {
                    const imgId = `img-${index}`;
                    const img = document.getElementById(imgId);
                    if (img) {
                        loadItemImage(img, tile.items[0]);
                    }
                }
            });

            // Restore bonus overlay if it was visible
            if (bonusOverlayVisible) {
                console.log('🎁 renderBoard finished - restoring bonus overlay');
                showBonusOverlay();
            }
        }

        // Simplified check functions that don't break if data is incomplete
        function checkRowComplete(player, row) {
            if (!player || !bingoData.tiles) return false;
            const size = bingoData.boardSize || 5;
            for (let col = 0; col < size; col++) {
                const index = row * size + col;
                const tile = bingoData.tiles[index];
                if (!tileDoneFor(tile, player)) {
                    return false;
                }
            }
            return true;
        }

        function checkColComplete(player, col) {
            if (!player || !bingoData.tiles) return false;
            const size = bingoData.boardSize || 5;
            for (let row = 0; row < size; row++) {
                const index = row * size + col;
                const tile = bingoData.tiles[index];
                if (!tileDoneFor(tile, player)) {
                    return false;
                }
            }
            return true;
        }

        function checkDiagonalComplete(player, diagIndex) {
            if (!player || !bingoData.tiles) return false;
            const size = bingoData.boardSize || 5;
            if (diagIndex === 0) {
                // Top-left to bottom-right
                for (let i = 0; i < size; i++) {
                    const index = i * size + i;
                    const tile = bingoData.tiles[index];
                    if (!tileDoneFor(tile, player)) {
                        return false;
                    }
                }
            } else {
                // Top-right to bottom-left
                for (let i = 0; i < size; i++) {
                    const index = i * size + (size - 1 - i);
                    const tile = bingoData.tiles[index];
                    if (!tileDoneFor(tile, player)) {
                        return false;
                    }
                }
            }
            return true;
        }

        let swapMode = false;
        let swapFirst = null;

        function updateSwapButton() {
            const btn = document.getElementById('swapBtn');
            if (!btn) return;
            btn.style.display = editMode && isAdmin ? '' : 'none';
            btn.classList.toggle('swap-active', swapMode);
            btn.querySelector('.nav-label').textContent = !swapMode ? 'Swap Tiles'
                : swapFirst === null ? 'Click the first tile…' : 'Now click the tile to swap with…';
        }

        function toggleSwapMode(on = !swapMode) {
            swapMode = on && editMode && isAdmin;
            swapFirst = null;
            document.querySelectorAll('.bingo-tile.swap-first').forEach(el => el.classList.remove('swap-first'));
            updateSwapButton();
        }

        async function swapClick(index) {
            const tileEls = document.getElementById('bingoBoard').children;
            if (swapFirst === null) {
                swapFirst = index;
                tileEls[index].classList.add('swap-first');
                updateSwapButton();
                return;
            }
            if (index === swapFirst) { toggleSwapMode(true); return; }   // clicked the same tile: start again
            const a = swapFirst, b = index;
            const played = bingoData.tiles.some(t => (t.completedBy || []).length);
            if (played && !confirm(`Swap tile ${a + 1} and tile ${b + 1}? Players' completions move with their tiles, so lines will be counted again from the new layout.`)) {
                toggleSwapMode(true);
                return;
            }
            const password = sessionStorage.getItem('adminPassword');
            try {
                const response = await fetch(`${API_URL}/admin/swap-tiles`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({ password, boardId: currentBoardId(), a, b })
                });
                const result = await response.json().catch(() => ({}));
                if (!response.ok) alert(`⚠️ Tiles were NOT swapped: ${result.error || 'server error ' + response.status}`);
            } catch (err) {
                alert(`⚠️ Tiles were NOT swapped: could not reach the server (${err.message}).`);
            }
            await refreshFromAPI(true);
            toggleSwapMode(true);   // stay in swap mode so several moves can be made in a row
        }

        function handleTileClick(index) {
            if (swapMode && editMode && isAdmin) {
                swapClick(index);
            } else if (editMode && isAdmin) {
                openEditModal(index);
            } else {
                // Use the new modal instead of alert()
                openTileInfoModal(index);
            }
        }

        function toggleEditMode() {
            if (!isAdmin) {
                alert('⛔ Admin access required!');
                return;
            }
            editMode = !editMode;
            const btn = document.getElementById('editBtn');
            btn.querySelector('.nav-icon').textContent = editMode ? '✓' : '📝';
            btn.querySelector('.nav-label').textContent = editMode ? 'Edit Mode ON' : 'Edit Mode';
            btn.style.background = editMode ? 'linear-gradient(135deg, #FF8C00 0%, #FF7000 100%)' : 'linear-gradient(135deg, #cd8b2d 0%, #a67318 100%)';
            if (!editMode) swapMode = false;
            toggleSwapMode(swapMode);
        }

        function openEditModal(index) {
            currentTileIndex = index;
            const tile = bingoData.tiles[index];
            document.getElementById('tileValue').value = tile.value || 10;
            document.getElementById('tileDisplayTitle').value = tile.displayTitle || '';
            document.getElementById('tileFree').checked = !!tile.free;
            document.getElementById('tileRepeat').checked = !!tile.ruleRepeat;
            fillTileForm(tileFormState(tile));
            refreshTileEditor();

            document.getElementById('editModal').classList.add('active');
        }

        function updateItemPreview(items) {
            const previewDiv = document.getElementById('itemPreview');

            if (items.length === 0) {
                previewDiv.style.display = 'none';
                return;
            }

            previewDiv.style.display = 'flex';

            if (items.length === 1) {
                previewDiv.innerHTML = `
                    <div class="item-preview-item">
                        <img id="preview-img-0" alt="${items[0]}">
                        <span>${items[0]}</span>
                    </div>
                `;
            } else {
                previewDiv.innerHTML = `
                    <div class="item-preview-item">
                        <img id="preview-img-0" alt="${items[0]}">
                        <span><strong>${items[0]}</strong> (Display)</span>
                    </div>
                    <div style="flex-basis: 100%; height: 0;"></div>
                    <div style="font-size: 11px; color: #2c1810; padding: 5px; width: 100%;">
                        <strong>Also uses:</strong> ${items.slice(1).join(', ')}
                    </div>
                `;
            }

            const img = document.getElementById('preview-img-0');
            if (img) {
                loadItemImage(img, items[0]);
            }
        }

        function closeModal() {
            document.getElementById('editModal').classList.remove('active');
        }

        async function saveTile() {
            const tile = bingoData.tiles[currentTileIndex];
            const free = document.getElementById('tileFree').checked;
            const result = tileFromForm(readTileForm());
            if (result.error && !free) {
                const errorEl = document.getElementById('tileEditError');
                errorEl.textContent = result.error;
                errorEl.style.display = 'block';
                return;
            }

            tile.items = result.items;
            tile.value = parseInt(document.getElementById('tileValue').value) || 10;
            tile.displayTitle = document.getElementById('tileDisplayTitle').value.trim();
            if (free) tile.free = true; else delete tile.free;

            const rule = free ? null : result.rule;
            if (rule) tile.rule = rule; else { delete tile.rule; delete tile.ruleProgress; }
            if (rule && document.getElementById('tileRepeat').checked) tile.ruleRepeat = true;
            else { delete tile.ruleRepeat; delete tile.repeatProgress; }

            if (!free && result.requireAll) {
                tile.requiredItems = result.items;
                tile.itemProgress = tile.itemProgress || {};
                tile.requireAllItems = true;
            } else {
                delete tile.requiredItems;
                delete tile.itemProgress;
                delete tile.requireAllItems;
            }

            closeModal();
            renderBoard();
            updatePlayerStats();   // a tile's points also feed its line bonuses
            await saveData();
        }

        function openBoardSizeModal() {
            if (!isAdmin) {
                alert('⛔ Admin access required!');
                return;
            }
            if (tenantPlan === 'free') {
                const select = document.getElementById('boardSizeSelect');
                const options = select.querySelectorAll('option');

                options.forEach(option => {
                    const size = parseInt(option.value);
                    if (size > tenantLimits.board_size) {
                        option.disabled = true;
                        option.textContent += ' (Premium)';
                    }
                });
            }
            document.getElementById('boardSizeSelect').value = bingoData.boardSize;
            document.getElementById('boardSizeModal').classList.add('active');
        }

        function closeBoardSizeModal() {
            document.getElementById('boardSizeModal').classList.remove('active');
        }

        function changeBoardSize() {
            const newSize = parseInt(document.getElementById('boardSizeSelect').value);

            if (tenantLimits.board_size && newSize > tenantLimits.board_size) {
                alert(`⭐ Board size ${newSize}x${newSize} requires Premium!\n\nFree tier is limited to ${tenantLimits.board_size}x${tenantLimits.board_size}.\n\nUpgrade to Premium for up to 9x9 boards.`);
                showUpgradeModal('boardSize');
                return;
            }

            if (confirm(`Change board to ${newSize}x${newSize}? This will clear all tiles and progress!`)) {
                bingoData = {
                    boardSize: newSize,
                    tiles: [],
                    completions: {},
                    lineBonuses: createDefaultBonuses(newSize)
                };

                const totalTiles = newSize * newSize;
                for (let i = 0; i < totalTiles; i++) {
                    bingoData.tiles.push({
                        items: [],
                        value: 10,
                        completedBy: [],
                        displayTitle: ''
                    });
                }

                document.documentElement.style.setProperty('--board-size', newSize);

                closeBoardSizeModal();
                renderBoard();
                updatePlayerStats();
                saveData();
            }
        }

        function openBonusConfig() {
            if (!isAdmin) {
                alert('⛔ Admin access required!');
                return;
            }
            const size = bingoData.boardSize;
            const overrides = lineBonusOverrides();
            const field = (id, label, kind, i) => `
                <div class="bonus-item">
                    <label for="${id}">${label}:</label>
                    <input type="number" id="${id}" class="line-bonus-input" min="0" step="any"
                           value="${overrides[kind][i] ?? ''}" placeholder="Auto: ${autoLineBonus(kind, i)}">
                </div>
            `;

            let rowsHtml = '';
            let colsHtml = '';
            for (let i = 0; i < size; i++) {
                rowsHtml += field(`row${i}`, `Row ${i + 1}`, 'rows', i);
                colsHtml += field(`col${i}`, `Column ${i + 1}`, 'cols', i);
            }

            const modalContent = document.querySelector('#bonusModal .modal-content');
            modalContent.innerHTML = `
                <h2>⚙️ Configure Line Bonuses</h2>
                <p style="color: #666; margin-bottom: 20px;">Each row, column and diagonal is automatically worth the total of its tiles' points. Type a number to override a line, or leave it blank to keep it automatic.</p>

                <div class="bonus-config-section">
                    <h3>Rows</h3>
                    <div class="bonus-grid">
                        ${rowsHtml}
                    </div>
                </div>

                <div class="bonus-config-section">
                    <h3>Columns</h3>
                    <div class="bonus-grid">
                        ${colsHtml}
                    </div>
                </div>

                <div class="bonus-config-section">
                    <h3>Diagonals</h3>
                    <div class="bonus-grid">
                        ${field('diag0', 'Diagonal ↘', 'diags', 0)}
                        ${field('diag1', 'Diagonal ↙', 'diags', 1)}
                    </div>
                </div>

                <div class="modal-buttons" style="margin-top: 30px;">
                    <button class="btn-cancel" onclick="closeBonusModal()">Cancel</button>
                    <button class="btn-cancel" onclick="resetBonusConfig()">Set all to automatic</button>
                    <button class="btn-save" onclick="saveBonusConfig()">Save</button>
                </div>
            `;

            document.getElementById('bonusModal').classList.add('active');
        }

        function closeBonusModal() {
            document.getElementById('bonusModal').classList.remove('active');
        }

        // Blanks every box; nothing changes until Save.
        function resetBonusConfig() {
            document.querySelectorAll('#bonusModal .line-bonus-input').forEach(input => { input.value = ''; });
        }

        function saveBonusConfig() {
            const size = bingoData.boardSize;
            const read = id => {
                const value = parseFloat(document.getElementById(id).value);
                return Number.isFinite(value) ? Math.max(0, value) : null;
            };

            // 'custom' marks these as deliberate, even if they happen to match the old 50/100 defaults.
            bingoData.lineBonuses = {
                rows: Array.from({ length: size }, (_, i) => read(`row${i}`)),
                cols: Array.from({ length: size }, (_, i) => read(`col${i}`)),
                diags: [read('diag0'), read('diag1')],
                custom: true
            };

            closeBonusModal();
            saveData();
            updatePlayerStats();
            if (bonusOverlayVisible) showBonusOverlay();
        }

        function parseValueFilter(filterText) {
            /**
             * Parse value filter strings like:
             * - ">100k" → { operator: '>', value: 100000 }
             * - "<1m" → { operator: '<', value: 1000000 }
             * - "=500k" → { operator: '=', value: 500000 }
             * - "100k-1m" → { operator: 'range', min: 100000, max: 1000000 }
             */

            if (!filterText || filterText.trim() === '') {
                return null;
            }

            filterText = filterText.trim().toLowerCase();

            // Check for range (e.g., "100k-1m")
            const rangeMatch = filterText.match(/^(\d+\.?\d*[km]?)\s*-\s*(\d+\.?\d*[km]?)$/);
            if (rangeMatch) {
                return {
                    operator: 'range',
                    min: parseValueShorthand(rangeMatch[1]),
                    max: parseValueShorthand(rangeMatch[2])
                };
            }

            // Check for operator (>, <, =, >=, <=)
            const operatorMatch = filterText.match(/^([><=]+)(\d+\.?\d*[km]?)$/);
            if (operatorMatch) {
                return {
                    operator: operatorMatch[1],
                    value: parseValueShorthand(operatorMatch[2])
                };
            }

            // Just a number (treat as exact match)
            const exactMatch = filterText.match(/^(\d+\.?\d*[km]?)$/);
            if (exactMatch) {
                return {
                    operator: '=',
                    value: parseValueShorthand(exactMatch[1])
                };
            }

            return null;
        }

        function parseValueShorthand(str) {
            /**
             * Convert shorthand to number:
             * - "100k" → 100000
             * - "2.5m" → 2500000
             * - "500" → 500
             */

            str = str.toLowerCase().trim();

            if (str.endsWith('m')) {
                return parseFloat(str.replace('m', '')) * 1000000;
            } else if (str.endsWith('k')) {
                return parseFloat(str.replace('k', '')) * 1000;
            } else {
                return parseFloat(str);
            }
        }

        function clearBoard() {
            if (confirm('Clear all tiles and player progress?\n\n📦 Reminder: if you want to keep this event\'s stats, click "Archive Current Event" FIRST — clearing the board does not archive anything.')) {
                const currentSize = bingoData.boardSize;
                bingoData = {
                    boardSize: currentSize,
                    tiles: [],
                    completions: {},
                    lineBonuses: createDefaultBonuses(currentSize)
                };
                const totalTiles = currentSize * currentSize;
                for (let i = 0; i < totalTiles; i++) {
                    bingoData.tiles.push({
                        items: [],
                        value: 10,
                        completedBy: [],
                        displayTitle: ''
                    });
                }
                renderBoard();
                updatePlayerStats();
            }
        }

        async function shuffleBoard() {
            if (!isAdmin) {
                alert('⛔ Admin access required!');
                return;
            }

            const confirmed = confirm(
                '🔀 Shuffle Board?\n\n' +
                'This will randomly reorder all tiles while keeping their content and completions intact.\n\n' +
                'Are you sure you want to shuffle?'
            );

            if (!confirmed) return;

            const password = sessionStorage.getItem('adminPassword');
            if (!password) {
                alert('Session expired. Please log in again.');
                return;
            }

            localStorage.setItem('previousBoardState', JSON.stringify(bingoData.tiles));

            try {
                const response = await fetch(`${API_URL}/shuffle-board`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({ password: password, boardId: currentBoardId() })
                });

                const result = await response.json();

                if (response.ok && result.success) {
                    alert(`✅ ${result.message}`);

                    // Update local data with shuffled tiles
                    bingoData.tiles = result.tiles;

                    // Re-render the board
                    renderBoard();
                    updatePlayerStats();
                } else {
                    alert(`❌ ${result.error || result.message || 'Shuffle failed'}`);
                }
            } catch (error) {
                console.error('Shuffle error:', error);
                alert('❌ Could not connect to server');
            }
        }

        function undoShuffle() {
            const previous = localStorage.getItem('previousBoardState');
            if (!previous) {
                alert('No previous board state to restore!');
                return;
            }

            if (confirm('Restore previous board layout?')) {
                bingoData.tiles = JSON.parse(previous);
                renderBoard();
                saveData();
                alert('✅ Board restored to previous state!');
            }
        }

        function exportBoard() {
            const dataStr = JSON.stringify(bingoData, null, 2);
            const dataBlob = new Blob([dataStr], {type: 'application/json'});
            const url = URL.createObjectURL(dataBlob);
            const link = document.createElement('a');
            link.href = url;
            link.download = 'bingo-board.json';
            link.click();
        }

        function importBoard() {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = '.json';
            input.onchange = (e) => {
                const file = e.target.files[0];
                const reader = new FileReader();
                reader.onload = (event) => {
                    try {
                        bingoData = JSON.parse(event.target.result);
                        if (!bingoData.lineBonuses) {
                            bingoData.lineBonuses = createDefaultBonuses(bingoData.boardSize || 5);
                        }
                        renderBoard();
                        updatePlayerStats();
                        alert('Board imported successfully!');
                    } catch (err) {
                        alert('Error importing board: ' + err.message);
                    }
                };
                reader.readAsText(file);
            };
            input.click();
        }

        let saveInFlight = false;

        async function saveData() {
            console.log('💾 Saving data...');

            const dataToSave = {...bingoData};
            if (dataToSave.adminPassword) {
                delete dataToSave.adminPassword;
            }

            if (currentBoardId() === 'main') localStorage.setItem('bingoData', JSON.stringify(dataToSave));

            const adminPw = sessionStorage.getItem('adminPassword');
            if (!adminPw) {
                console.log('⚠️  Not logged in as admin, skipping server sync');
                return;
            }

            saveInFlight = true;
            try {
                const response = await fetch(`${API_URL}/update`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({...dataToSave, password: adminPw, boardId: currentBoardId()})
                });

                if (response.ok) {
                    console.log('✅ Synced to API successfully');
                } else {
                    console.log('⚠️  API sync failed with status:', response.status);
                    const problem = await response.json().catch(() => ({}));
                    alert(`⚠️ The board was NOT saved: ${problem.error || 'server error ' + response.status}`);
                }
            } catch (err) {
                console.log('⚠️  Could not sync to API:', err.message);
                alert(`⚠️ The board was NOT saved: could not reach the server (${err.message}). Try again.`);
            } finally {
                saveInFlight = false;
            }
        }

        function checkLineCompletion(player) {
            const size = bingoData.boardSize;
            const completions = {
                rows: [],
                cols: [],
                diagonals: []
            };

            for (let row = 0; row < size; row++) {
                let complete = true;
                for (let col = 0; col < size; col++) {
                    const index = row * size + col;
                    if (!tileDoneFor(bingoData.tiles[index], player)) {
                        complete = false;
                        break;
                    }
                }
                if (complete) completions.rows.push(row);
            }

            for (let col = 0; col < size; col++) {
                let complete = true;
                for (let row = 0; row < size; row++) {
                    const index = row * size + col;
                    if (!tileDoneFor(bingoData.tiles[index], player)) {
                        complete = false;
                        break;
                    }
                }
                if (complete) completions.cols.push(col);
            }

            let diag1 = true, diag2 = true;
            for (let i = 0; i < size; i++) {
                if (!tileDoneFor(bingoData.tiles[i * size + i], player)) diag1 = false;
                if (!tileDoneFor(bingoData.tiles[i * size + (size - 1 - i)], player)) diag2 = false;
            }
            if (diag1) completions.diagonals.push(0);
            if (diag2) completions.diagonals.push(1);

            return completions;
        }

        function updatePlayerStats() {
            // Combined / team standings come from the server (see js/boards.js); a plain individual board
            // keeps the exact live calculation below.
            if (typeof BoardsUI !== 'undefined' && BoardsUI.needsServerLeaderboard()) {
                BoardsUI.renderServerLeaderboard();
                return;
            }
            const statsDiv = document.getElementById('playerStats');
            const playerScores = {};

            bingoData.tiles.forEach(tile => {
                tile.completedBy.forEach(player => {
                    if (!playerScores[player]) {
                        playerScores[player] = {
                            tiles: 0,
                            points: 0,
                            lineBonus: 0,
                            lines: {rows: [], cols: [], diagonals: []}
                        };
                    }
                    playerScores[player].tiles++;
                    playerScores[player].points += tilePointsFor(tile, player);
                });
            });

            // Admin point corrections (+/-).
            (bingoData.adjustments || []).forEach(adj => {
                if (!playerScores[adj.player]) {
                    playerScores[adj.player] = { tiles: 0, points: 0, lineBonus: 0, lines: {rows: [], cols: [], diagonals: []} };
                }
                playerScores[adj.player].points += Number(adj.points) || 0;
            });

            // Lines banked by "line capture" boards: their tiles were reset, but the points stay.
            Object.entries(bingoData.captures || {}).forEach(([player, records]) => {
                if (!playerScores[player]) {
                    playerScores[player] = { tiles: 0, points: 0, lineBonus: 0, lines: {rows: [], cols: [], diagonals: []} };
                }
                (records || []).forEach(rec => {
                    playerScores[player].tiles += rec.tiles || 0;
                    playerScores[player].points += (rec.tile_points || 0) + (rec.line_bonus || 0);
                    playerScores[player].banked = (playerScores[player].banked || 0) + 1;
                });
            });

            Object.keys(playerScores).forEach(player => {
                const lines = checkLineCompletion(player);
                playerScores[player].lines = lines;

                (bingoData.setBonuses || []).forEach(group => {
                    if (group.tiles && group.tiles.length && group.tiles.every(i => tileDoneFor(bingoData.tiles[i], player))) {
                        playerScores[player].points += group.bonus || 0;
                        (playerScores[player].sets = playerScores[player].sets || []).push(group.name);
                    }
                });

                const bonuses = effectiveLineBonuses();
                let totalBonus = 0;
                lines.rows.forEach(rowIdx => {
                    totalBonus += bonuses.rows[rowIdx];
                });
                lines.cols.forEach(colIdx => {
                    totalBonus += bonuses.cols[colIdx];
                });
                lines.diagonals.forEach(diagIdx => {
                    totalBonus += bonuses.diags[diagIdx];
                });
                totalBonus = Math.round(totalBonus * 100) / 100;

                playerScores[player].lineBonus = totalBonus;
                playerScores[player].points += totalBonus;
            });

            // Capture the "since your last visit" baseline exactly once per page load — the
            // very first call here (from initBoard) has the freshly-loaded, real standings.
            // We read the previous snapshot for the delta below, then immediately overwrite it
            // so *this* load becomes the baseline for the next time this browser opens the page.
            if (!visitBaselineCaptured) {
                visitBaselineCaptured = true;
                try {
                    const stored = JSON.parse(localStorage.getItem(LEADERBOARD_VISIT_KEY) || 'null');
                    if (stored && stored.scores) {
                        visitBaselineScores = stored.scores;
                        visitBaselineTimestamp = stored.timestamp;
                    }
                } catch (e) { /* corrupt snapshot, ignore */ }

                try {
                    const snapshot = {};
                    Object.keys(playerScores).forEach(p => { snapshot[p] = playerScores[p].points; });
                    localStorage.setItem(LEADERBOARD_VISIT_KEY, JSON.stringify({ scores: snapshot, timestamp: Date.now() }));
                } catch (e) { /* localStorage unavailable, ignore */ }
            }

            if (Object.keys(playerScores).length === 0) {
                statsDiv.innerHTML = '<div class="no-players">No drops recorded yet!</div>';
                return;
            }

            const sorted = Object.entries(playerScores).sort((a, b) => b[1].points - a[1].points);

            const rankEmojis = ['🥇', '🥈', '🥉'];

            // FLIP animation setup: remember where each card currently sits before we
            // rebuild the list, so we can slide it from its old spot to its new one.
            const oldRects = {};
            statsDiv.querySelectorAll('.player-card').forEach(el => {
                oldRects[el.dataset.player] = el.getBoundingClientRect();
            });

            // Map of player -> previous rank index, to work out who moved up/down since the last render.
            const oldRankIndex = {};
            if (previousPlayerRankOrder) {
                previousPlayerRankOrder.forEach((p, i) => { oldRankIndex[p] = i; });
            }

            statsDiv.innerHTML = sorted.map(([player, stats], index) => {
                const rankClass = index < 3 ? `rank-${index + 1}` : '';
                const rankEmoji = index < 3 ? rankEmojis[index] : '';
                const isCurrentView = player === currentPlayer ? 'current-view' : '';

                const lineText = [];
                if (stats.lines.rows.length > 0) lineText.push(`${stats.lines.rows.length} row${stats.lines.rows.length > 1 ? 's' : ''}`);
                if (stats.lines.cols.length > 0) lineText.push(`${stats.lines.cols.length} col${stats.lines.cols.length > 1 ? 's' : ''}`);
                if (stats.lines.diagonals.length > 0) lineText.push(`${stats.lines.diagonals.length} diagonal${stats.lines.diagonals.length > 1 ? 's' : ''}`);

                // Rank-change arrow: only shown when we actually have a previous render to compare against.
                let rankArrowHtml = '';
                if (previousPlayerRankOrder) {
                    const oldIdx = oldRankIndex[player];
                    if (oldIdx === undefined) {
                        rankArrowHtml = `<span class="rank-arrow rank-arrow-new">NEW</span>`;
                    } else if (oldIdx > index) {
                        rankArrowHtml = `<span class="rank-arrow rank-arrow-up">▲${oldIdx - index}</span>`;
                    } else if (oldIdx < index) {
                        rankArrowHtml = `<span class="rank-arrow rank-arrow-down">▼${index - oldIdx}</span>`;
                    }
                }

                // "Since your last visit" — compares live points to the snapshot from the last time
                // this browser had the page open. Recomputed every render, so it ticks up live too.
                let visitGainHtml = '';
                if (visitBaselineScores) {
                    const gained = stats.points - (visitBaselineScores[player] || 0);
                    if (gained > 0) {
                        const agoLabel = visitBaselineTimestamp ? getTimeAgo(new Date(visitBaselineTimestamp)) : '';
                        visitGainHtml = `<div class="visit-gain-badge">📈 +${gained.toLocaleString()} since your last visit${agoLabel ? ` (${agoLabel})` : ''}</div>`;
                    }
                }

                return `
                    <div class="player-card ${rankClass} ${isCurrentView}" data-player="${player.replace(/"/g, '&quot;')}" onclick="viewAsPlayer('${player.replace(/'/g, "\\'")}')" style="cursor: pointer;" title="Click to filter board by ${player}">
                        ${rankEmoji ? `<div class="player-rank">${rankEmoji}</div>` : ''}
                        ${rankArrowHtml}
                        <div class="player-name">${player}</div>
                        <div class="player-score">${stats.points.toLocaleString()} points</div>
                        <div class="player-stats">
                            ${stats.tiles} tiles completed
                            ${stats.lineBonus > 0 ? `<span class="bonus-badge">+${stats.lineBonus} bonus</span>` : ''}
                        </div>
                        ${lineText.length > 0 ? `<div class="player-stats" style="margin-top: 5px;">✓ ${lineText.join(', ')}</div>` : ''}
                        ${visitGainHtml}
                    </div>
                `;
            }).join('');

            // FLIP animation playback: slide each card from its old position to its new one.
            statsDiv.querySelectorAll('.player-card').forEach(el => {
                const before = oldRects[el.dataset.player];
                if (!before) return; // new card, nothing to animate from
                const after = el.getBoundingClientRect();
                const deltaY = before.top - after.top;
                if (Math.abs(deltaY) < 1) return;
                el.style.transition = 'none';
                el.style.transform = `translateY(${deltaY}px)`;
                requestAnimationFrame(() => {
                    el.style.transition = 'transform 0.5s cubic-bezier(0.22, 1, 0.36, 1)';
                    el.style.transform = '';
                });
            });

            previousPlayerRankOrder = sorted.map(([player]) => player);
        }

        function showApiInfo() {
            document.getElementById('apiUrl').value = `${API_URL}/drop`;
            document.getElementById('apiModal').classList.add('active');
        }

        function closeApiModal() {
            document.getElementById('apiModal').classList.remove('active');
        }

        // ---- Plugin sync status (admin) -------------------------------------------------------------
        function _timeAgo(iso) {
            if (!iso) return 'never';
            const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
            if (seconds < 90) return 'just now';
            const minutes = seconds / 60;
            if (minutes < 90) return `${Math.round(minutes)} min ago`;
            const hours = minutes / 60;
            if (hours < 36) return `${Math.round(hours)} h ago`;
            return `${Math.round(hours / 24)} days ago`;
        }

        function openSyncStatusModal() {
            if (!isAdmin) {
                alert('⛔ Admin access required!');
                return;
            }
            document.getElementById('syncStatusModal').classList.add('active');
            loadSyncStatus();
        }

        function closeSyncStatusModal() {
            document.getElementById('syncStatusModal').classList.remove('active');
        }

        async function loadSyncStatus() {
            const body = document.getElementById('syncStatusBody');
            const meta = document.getElementById('syncStatusMeta');
            body.textContent = 'Loading...';
            try {
                const response = await fetch(`${API_URL}/admin/plugin-sync-status`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: sessionStorage.getItem('adminPassword') })
                });
                const result = await response.json();
                if (!response.ok || !result.success) throw new Error(result.error || 'Request failed');
                meta.textContent = `${result.master_pages.length} collection log pages known · plugin token ${result.has_token ? 'active' : 'not created yet'}`;
                renderSyncStatus(result, body);
            } catch (error) {
                body.textContent = `❌ Could not load sync status: ${error.message}`;
            }
        }

        // Built with the DOM (textContent) rather than HTML strings, so a player name can never inject markup.
        function renderSyncStatus(result, body) {
            const STATUS = {
                active: { label: 'Active', color: '#2e7d32' },
                quiet: { label: 'Quiet', color: '#b8860b' },
                stale: { label: 'Stale', color: '#c62828' },
                never: { label: 'Never synced', color: '#8b7355' }
            };
            const el = (tag, text, style) => {
                const node = document.createElement(tag);
                if (text !== undefined) node.textContent = text;
                if (style) node.style.cssText = style;
                return node;
            };

            body.textContent = '';
            if (!result.players.length) {
                body.appendChild(el('p', 'No players yet.'));
                return;
            }

            const total = result.master_pages.length;
            result.players.forEach(p => {
                const st = STATUS[p.status] || STATUS.never;
                const details = document.createElement('details');
                details.style.cssText = 'padding: 8px 10px; background: rgba(255,255,255,0.3); border-radius: 4px; margin-bottom: 6px;';

                const summary = document.createElement('summary');
                summary.style.cssText = 'cursor: pointer; display: grid; grid-template-columns: 150px 110px 1fr; gap: 10px; align-items: center;';
                summary.appendChild(el('strong', p.player));
                summary.appendChild(el('span', st.label, `color: ${st.color}; font-weight: bold; font-size: 12px;`));
                const tick = ok => (ok ? '✅' : '❌');
                const hasDoom = p.doom_completions > 0;
                const bits = [
                    `Pages ${tick(p.clog_pages > 0)} ${p.clog_pages}/${total}`,
                    `KC ${tick(p.kc_counters > 0)}`,
                    `Doom ${tick(hasDoom)}`,
                    `Raids ${tick(p.raids_plugin > 0)}`
                ];
                summary.appendChild(el('span', bits.join('   '), 'font-size: 12px; color: #444;'));
                details.appendChild(summary);

                // What has arrived, by kind, with times - so "is Doom synced?" has a plain yes/no answer.
                const levelsText = hasDoom
                    ? p.doom_levels.map((n, i) => `L${i + 1}: ${n.toLocaleString()}`).join('  ') + `  8+: ${p.doom_past8.toLocaleString()}`
                    : '';
                const synced = [
                    [p.clog_pages > 0, 'Collection log pages', p.clog_pages > 0 ? `${p.clog_pages} of ${total} pages, last ${_timeAgo(p.clog_last)}` : 'nothing received yet - open pages in the collection log with the plugin on'],
                    [p.kc_counters > 0, 'Kill counters', p.kc_counters > 0 ? `${p.kc_counters} counters, last ${_timeAgo(p.kc_last)}` : 'nothing received yet (sent after opening collection log pages)'],
                    [hasDoom, 'Doom of Mokhaiotl delves', hasDoom ? `${p.doom_completions.toLocaleString()} delves, last ${_timeAgo(p.doom_last)} - ${levelsText}` : 'not synced - open the Doom scoreboard in the lobby once with the plugin on'],
                    [p.raids_plugin > 0, 'Raids (from the plugin)', p.raids_plugin > 0 ? `${p.raids_plugin} raids, last ${_timeAgo(p.raids_last)}` : 'none yet - recorded as each raid is finished'],
                    [p.raids_screenshot > 0, 'Raids (from screenshots)', p.raids_screenshot > 0 ? `${p.raids_screenshot} raids` : 'none uploaded']
                ];
                const syncedBox = el('div', '', 'margin: 8px 0; padding: 8px 10px; background: rgba(255,255,255,0.4); border-radius: 4px; font-size: 12px;');
                syncedBox.appendChild(el('div', 'Data synced', 'font-weight: bold; margin-bottom: 4px;'));
                synced.forEach(([ok, name, detail]) => {
                    const line = el('div', '', 'padding: 1px 0;');
                    line.appendChild(el('span', `${tick(ok)} ${name}: `, ok ? 'font-weight: 500;' : 'font-weight: 500; color: #c62828;'));
                    line.appendChild(el('span', detail, 'color: #666;'));
                    syncedBox.appendChild(line);
                });
                details.appendChild(syncedBox);

                const sent = new Map(p.pages.map(pg => [pg.page, pg]));
                const missing = result.master_pages.filter(name => !sent.has(name));

                const toolbar = el('div', '', 'margin: 8px 0 6px; font-size: 12px; display: flex; gap: 12px; align-items: center;');
                toolbar.appendChild(el('span', `✅ ${sent.size} sent · ❌ ${missing.length} not sent`, 'font-weight: bold;'));
                const label = document.createElement('label');
                label.style.cssText = 'display: flex; align-items: center; gap: 4px; cursor: pointer;';
                const onlyMissing = document.createElement('input');
                onlyMissing.type = 'checkbox';
                label.appendChild(onlyMissing);
                label.appendChild(document.createTextNode('Show only missing'));
                toolbar.appendChild(label);
                details.appendChild(toolbar);

                const grid = el('div', '', 'display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 2px 14px;');
                const cells = result.master_pages.map(name => {
                    const pg = sent.get(name);
                    const cell = el('div', '', 'font-size: 12px; padding: 1px 0;');
                    cell.dataset.sent = pg ? '1' : '0';
                    cell.appendChild(el('span', pg ? '✅ ' : '❌ '));
                    cell.appendChild(el('span', name, pg ? '' : 'color: #c62828;'));
                    if (pg) cell.appendChild(el('span', ` ${pg.obtained}/${pg.total} · ${_timeAgo(pg.updated_at)}`, 'color: #8b7355; font-size: 11px;'));
                    grid.appendChild(cell);
                    return cell;
                });
                onlyMissing.addEventListener('change', () => {
                    cells.forEach(c => { c.style.display = (onlyMissing.checked && c.dataset.sent === '1') ? 'none' : ''; });
                });
                details.appendChild(grid);
                body.appendChild(details);
            });
        }

        async function openPluginTokenModal() {
            if (!isAdmin) {
                alert('⛔ Admin access required!');
                return;
            }
            document.getElementById('pluginTokenNewBox').style.display = 'none';
            document.getElementById('pluginTokenValue').value = '';
            const status = document.getElementById('pluginTokenStatus');
            const btn = document.getElementById('pluginTokenRotateBtn');
            status.textContent = 'Checking...';
            document.getElementById('pluginTokenModal').classList.add('active');
            try {
                const response = await fetch(`${API_URL}/admin/plugin-token/status`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: sessionStorage.getItem('adminPassword') })
                });
                const result = await response.json();
                if (!response.ok || !result.success) throw new Error(result.error || 'Request failed');
                if (result.has_token) {
                    status.textContent = `Token active - last rotated ${new Date(result.rotated_at).toLocaleString()}`;
                    btn.textContent = 'Rotate token';
                } else {
                    status.textContent = 'No token yet.';
                    btn.textContent = 'Generate token';
                }
            } catch (error) {
                status.textContent = `❌ Could not check token: ${error.message}`;
            }
        }

        function closePluginTokenModal() {
            document.getElementById('pluginTokenModal').classList.remove('active');
            document.getElementById('pluginTokenValue').value = '';
            document.getElementById('pluginTokenNewBox').style.display = 'none';
        }

        async function rotatePluginToken() {
            if (!isAdmin) return;
            const btn = document.getElementById('pluginTokenRotateBtn');
            if (btn.textContent === 'Rotate token' &&
                !confirm('Rotate the plugin token?\n\nThe old token stops working immediately and everyone will need to paste the new one.')) {
                return;
            }
            try {
                const response = await fetch(`${API_URL}/admin/plugin-token/rotate`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: sessionStorage.getItem('adminPassword') })
                });
                const result = await response.json();
                if (!response.ok || !result.success) throw new Error(result.error || 'Request failed');
                document.getElementById('pluginTokenValue').value = result.token;
                document.getElementById('pluginTokenNewBox').style.display = 'block';
                document.getElementById('pluginTokenStatus').textContent = 'Token active - just rotated';
                btn.textContent = 'Rotate token';
            } catch (error) {
                alert(`❌ Failed to rotate token: ${error.message}`);
            }
        }

        function copyPluginToken() {
            const input = document.getElementById('pluginTokenValue');
            input.select();
            navigator.clipboard.writeText(input.value).catch(() => document.execCommand('copy'));
        }

        function openHistoryModal() {
            document.getElementById('historyModal').classList.add('active');
            populateYearSelector();
            updateHistoryPlayerFilter();
            setDateFilter('all'); // Default to all time - also triggers the first loadHistory()
            setupHistoryLazyLoad(); // no-op after the first call, the listener stays attached
        }

        function closeHistoryModal() {
            document.getElementById('historyModal').classList.remove('active');
        }

        function populateYearSelector() {
            const yearSelect = document.getElementById('yearSelect');
            const currentYear = new Date().getFullYear();

            yearSelect.innerHTML = '<option value="">Select Year...</option>';

            // Add years from 2020 to current year
            for (let year = currentYear; year >= 2020; year--) {
                const option = document.createElement('option');
                option.value = year;
                option.textContent = year;
                yearSelect.appendChild(option);
            }
        }

        function setDateFilter(filter) {
            const today = new Date();
            const startDateInput = document.getElementById('startDate');
            const endDateInput = document.getElementById('endDate');
            const monthSelect = document.getElementById('monthSelect');
            const yearSelect = document.getElementById('yearSelect');

            // Update active button
            document.querySelectorAll('.date-filter-btn').forEach(btn => {
                btn.classList.remove('active');
            });

            if (filter !== 'custom') {
                const activeBtn = document.querySelector(`[data-filter="${filter}"]`);
                if (activeBtn) activeBtn.classList.add('active');
            }

            // Reset month selector
            monthSelect.value = '';
            yearSelect.value = '';

            switch(filter) {
                case 'today':
                    const todayStr = today.toISOString().split('T')[0];
                    startDateInput.value = todayStr;
                    endDateInput.value = todayStr;
                    break;

                case 'week':
                    const weekAgo = new Date(today);
                    weekAgo.setDate(today.getDate() - 7);
                    startDateInput.value = weekAgo.toISOString().split('T')[0];
                    endDateInput.value = today.toISOString().split('T')[0];
                    break;

                case 'month':
                    const monthAgo = new Date(today);
                    monthAgo.setMonth(today.getMonth() - 1);
                    startDateInput.value = monthAgo.toISOString().split('T')[0];
                    endDateInput.value = today.toISOString().split('T')[0];
                    break;

                case 'all':
                    startDateInput.value = '';
                    endDateInput.value = '';
                    break;

                case 'custom':
                    // Just mark as custom, don't change dates
                    break;
            }

            loadHistory();
        }

        function setSpecificMonth() {
            const month = document.getElementById('monthSelect').value;
            const year = document.getElementById('yearSelect').value;

            if (month && year) {
                // Set date range to cover the entire month
                const startDate = new Date(year, parseInt(month) - 1, 1);
                const endDate = new Date(year, parseInt(month), 0); // Last day of month

                document.getElementById('startDate').value = startDate.toISOString().split('T')[0];
                document.getElementById('endDate').value = endDate.toISOString().split('T')[0];

                // Mark custom as active
                setDateFilter('custom');
            }
        }

        function clearDateFilter() {
            document.getElementById('startDate').value = '';
            document.getElementById('endDate').value = '';
            document.getElementById('monthSelect').value = '';
            document.getElementById('yearSelect').value = '';
            setDateFilter('all');
        }

        // Populates the player dropdown from the /players endpoint (every player who's
        // ever had a drop logged) rather than from whatever history page happens to be
        // loaded - with lazy-loading, the currently-loaded page is only a slice of
        // history and could easily miss someone whose drops are all further back.
        async function updateHistoryPlayerFilter() {
            const select = document.getElementById('historyPlayerFilter');
            const currentValue = select.value;

            let sortedPlayers = [];
            try {
                const response = await fetch(`${API_URL}/players`);
                const data = await response.json();
                sortedPlayers = (data.players || []).slice().sort();
            } catch (error) {
                console.error('Failed to load player list:', error);
                // Fall back to tile completions so the dropdown isn't just empty
                const allPlayers = new Set();
                bingoData.tiles.forEach(tile => tile.completedBy.forEach(p => allPlayers.add(p)));
                sortedPlayers = Array.from(allPlayers).sort();
            }

            select.innerHTML = '<option value="">All Players</option>';
            sortedPlayers.forEach(player => {
                const option = document.createElement('option');
                option.value = player;
                option.textContent = player;
                select.appendChild(option);
            });

            // Restore selection
            if (currentValue && sortedPlayers.includes(currentValue)) {
                select.value = currentValue;
            }
        }

        // ── History modal: lazy-loaded, server-filtered ──────────────────────────
        // Used to fetch a huge history in one go (as many as 1000 drops at once),
        // then filtered client-side by hiding/showing whatever happened to already
        // be on the page. That broke down once history grew past that cap - the
        // oldest drops were silently missing, not just "not shown yet" - and every
        // filter (Type/Search/Value) only ever searched what was already loaded.
        //
        // Now every filter (player/date/type/search/value) is sent to the API as a
        // real query param, and results come back in bounded pages: 75 at a time,
        // newest first. Scrolling #historyContent near its bottom fetches the next
        // page and appends it - the modal never holds more in the DOM than what's
        // actually been scrolled to, however large history gets.
        const HISTORY_PAGE_SIZE = 75;
        let _historyOffset = 0;
        let _historyTotal = 0;
        let _historyLoading = false;
        let _historyDebounceTimer = null;
        let _historyLazyLoadAttached = false;

        // Builds the shared filter query params (player/date/type/search/value) -
        // used by both the first page and every "load more" page so they're always
        // scoped identically.
        function buildHistoryFilterParams() {
            const params = new URLSearchParams();
            const playerFilter = document.getElementById('historyPlayerFilter').value;
            const typeFilter = document.getElementById('historyTypeFilter').value;
            const searchFilter = document.getElementById('historySearchFilter').value.trim();
            const startDate = document.getElementById('startDate').value;
            const endDate = document.getElementById('endDate').value;
            const valueFilter = parseValueFilter(document.getElementById('historyValueFilter').value);

            if (playerFilter) params.append('player', playerFilter);
            if (typeFilter) params.append('type', typeFilter);
            if (searchFilter) params.append('search', searchFilter);
            if (startDate) params.append('start_date', `${startDate}T00:00:00Z`);
            if (endDate) params.append('end_date', `${endDate}T23:59:59Z`);

            // Every value filter shape translates to a min/max pair the API's
            // minValue/maxValue ($gte/$lte) can apply directly, so pagination and the
            // "showing X of Y" total stay exact instead of guessing around a filter
            // applied only to whatever page happened to load.
            if (valueFilter) {
                if (valueFilter.operator === 'range') {
                    params.append('minValue', Math.floor(valueFilter.min));
                    params.append('maxValue', Math.ceil(valueFilter.max));
                } else if (valueFilter.operator === '=') {
                    // ±10% tolerance for an exact-match filter, same as this app's other "=" value filters
                    params.append('minValue', Math.floor(valueFilter.value * 0.9));
                    params.append('maxValue', Math.ceil(valueFilter.value * 1.1));
                } else if (valueFilter.operator === '>' || valueFilter.operator === '>=') {
                    params.append('minValue', Math.floor(valueFilter.value));
                } else if (valueFilter.operator === '<' || valueFilter.operator === '<=') {
                    params.append('maxValue', Math.ceil(valueFilter.value));
                }
            }
            return params;
        }

        function renderHistoryRecordHtml(record) {
            const timestamp = new Date(record.timestamp);
            const timeAgo = getTimeAgo(timestamp);
            const dateStr = timestamp.toLocaleDateString();
            const timeStr = timestamp.toLocaleTimeString();

            let valueDisplay = '';
            if (record.value && record.value > 0) {
                if (record.value >= 1000000) {
                    valueDisplay = `<span style="color: #4CAF50; font-weight: bold; margin-left: 10px;">(${(record.value / 1000000).toFixed(2)}M gp)</span>`;
                } else if (record.value >= 1000) {
                    valueDisplay = `<span style="color: #4CAF50; font-weight: bold; margin-left: 10px;">(${(record.value / 1000).toFixed(0)}K gp)</span>`;
                } else {
                    valueDisplay = `<span style="color: #4CAF50; font-weight: bold; margin-left: 10px;">(${record.value.toLocaleString()} gp)</span>`;
                }
            }

            const tileInfo = record.tileCompleted && record.tilesInfo && record.tilesInfo.length > 0
                ? `<div style="margin-top: 5px; padding: 5px; background: rgba(76,175,80,0.2); border-radius: 3px; font-size: 11px;">
                     ✅ Completed Tile ${record.tilesInfo[0].tile}: ${record.tilesInfo[0].items.join(', ')} (+${record.tilesInfo[0].value} points)
                   </div>`
                : '<div style="margin-top: 5px; font-size: 11px; color: #999;">No tile completed</div>';

            const deleteBtn = isAdmin
                ? `<button onclick="deleteHistoryEntry('${record.player}', '${record.item}', '${record.timestamp}')"
                           style="padding: 4px 8px; background: linear-gradient(135deg, #8b1a1a 0%, #660000 100%); color: white; border: 1px solid #4d0000; border-radius: 3px; cursor: pointer; font-size: 10px; font-weight: bold; margin-left: 10px;">
                     🗑️ Delete
                   </button>`
                : '';

            const collectionLogBadge = record.drop_type === 'collection_log'
                ? '<span style="background: #4CAF50; color: white; padding: 2px 6px; border-radius: 3px; font-size: 10px; margin-left: 8px; font-weight: bold;">📖 COLLECTION LOG</span>'
                : '';

            return `
                <div data-drop-row style="background: white; padding: 12px; border-radius: 5px; margin-bottom: 10px; border-left: 4px solid ${record.tileCompleted ? '#4CAF50' : '#8B6914'};">
                    <div style="display: flex; justify-content: space-between; align-items: start; margin-bottom: 5px;">
                        <div style="flex: 1;">
                            <strong style="color: #ffcc33; background: #2c1810; padding: 2px 8px; border-radius: 3px; font-size: 13px;">${record.player}</strong>
                            <span style="color: #2c1810; margin-left: 10px; font-weight: bold;">received</span>
                            <strong style="color: #cd8b2d; margin-left: 5px;">${record.item}</strong>
                            ${collectionLogBadge}
                            ${valueDisplay}
                            ${deleteBtn}
                        </div>
                        <div style="text-align: right; font-size: 11px; color: #666;">
                            <div>${timeAgo}</div>
                            <div>${dateStr} ${timeStr}</div>
                        </div>
                    </div>
                    ${tileInfo}
                </div>
            `;
        }

        function updateHistoryCountLabel() {
            const countSpan = document.getElementById('historyCount');
            const loadedCount = document.querySelectorAll('#historyContent > div[data-drop-row]').length;
            countSpan.textContent = _historyTotal > 0
                ? `(showing ${loadedCount.toLocaleString()} of ${_historyTotal.toLocaleString()} drop${_historyTotal !== 1 ? 's' : ''})`
                : '(0 drops)';
        }

        // Fresh load - resets to page 1. Called whenever a filter changes or the modal opens.
        async function loadHistory() {
            const contentDiv = document.getElementById('historyContent');
            contentDiv.innerHTML = '<div style="text-align: center; color: #666; padding: 40px;">Loading history...</div>';
            document.getElementById('historyCount').textContent = '';
            _historyOffset = 0;
            _historyTotal = 0;

            try {
                const params = buildHistoryFilterParams();
                params.append('limit', HISTORY_PAGE_SIZE);
                params.append('skip', 0);

                const response = await fetch(`${API_URL}/history?${params}`);
                if (!response.ok) throw new Error('Failed to fetch history');

                const data = await response.json();
                _historyTotal = data.total ?? data.count ?? 0;

                if (!data.history || data.history.length === 0) {
                    contentDiv.innerHTML = '<div style="text-align: center; color: #666; padding: 40px;">No drops found for this time period!</div>';
                    document.getElementById('historyCount').textContent = '(0 drops)';
                    return;
                }

                contentDiv.innerHTML = data.history.map(renderHistoryRecordHtml).join('');
                _historyOffset = data.history.length;
                appendHistoryFooter();
                updateHistoryCountLabel();
                maybeAutoFillPage();

            } catch (error) {
                console.error('Error loading history:', error);
                contentDiv.innerHTML = '<div style="text-align: center; color: #8b1a1a; padding: 40px;">❌ Failed to load history. Make sure the API is running.</div>';
                document.getElementById('historyCount').textContent = '';
            }
        }

        // Appends the next page after whatever's currently loaded. No-ops if
        // everything matching the current filters is already on the page.
        async function loadMoreHistory() {
            if (_historyLoading || _historyOffset >= _historyTotal) return;
            _historyLoading = true;

            const footer = document.getElementById('historyLoadMoreFooter');
            if (footer) footer.textContent = '⏳ Loading more…';

            try {
                const params = buildHistoryFilterParams();
                params.append('limit', HISTORY_PAGE_SIZE);
                params.append('skip', _historyOffset);

                const response = await fetch(`${API_URL}/history?${params}`);
                if (!response.ok) throw new Error('Failed to fetch more history');

                const data = await response.json();
                _historyTotal = data.total ?? _historyTotal;

                const contentDiv = document.getElementById('historyContent');
                if (footer) footer.remove();
                contentDiv.insertAdjacentHTML('beforeend', (data.history || []).map(renderHistoryRecordHtml).join(''));
                _historyOffset += (data.history || []).length;

                appendHistoryFooter();
                updateHistoryCountLabel();
            } catch (error) {
                console.error('Error loading more history:', error);
                if (footer) footer.textContent = '⚠️ Failed to load more - scroll to retry';
            } finally {
                _historyLoading = false;
                maybeAutoFillPage();
            }
        }

        // If a loaded page doesn't even fill the modal's scrollable area (a tall
        // viewport, or a near-empty final page), there's no scrollbar for the user to
        // scroll, so the scroll-triggered loader in setupHistoryLazyLoad() would never
        // fire even though more history exists. Keeps fetching until the page is
        // actually scrollable or history runs out.
        function maybeAutoFillPage() {
            const contentDiv = document.getElementById('historyContent');
            if (_historyOffset < _historyTotal && contentDiv.scrollHeight <= contentDiv.clientHeight + 10) {
                loadMoreHistory();
            }
        }

        function appendHistoryFooter() {
            const contentDiv = document.getElementById('historyContent');
            const old = document.getElementById('historyLoadMoreFooter');
            if (old) old.remove();

            const footer = document.createElement('div');
            footer.id = 'historyLoadMoreFooter';
            footer.style.cssText = 'text-align:center; padding:12px; color:#888; font-size:12px;';
            footer.textContent = _historyOffset < _historyTotal ? 'Scroll for more…' : '— end of history —';
            contentDiv.appendChild(footer);
        }

        // Attached once - #historyContent is the modal's own scrollable area
        // (max-height + overflow-y: auto), so watching its scroll position (rather
        // than the window's) is what actually detects "user reached the bottom".
        function setupHistoryLazyLoad() {
            if (_historyLazyLoadAttached) return;
            _historyLazyLoadAttached = true;
            const contentDiv = document.getElementById('historyContent');
            contentDiv.addEventListener('scroll', () => {
                const nearBottom = contentDiv.scrollTop + contentDiv.clientHeight >= contentDiv.scrollHeight - 150;
                if (nearBottom) loadMoreHistory();
            });
        }

        // Every filter control calls this. Text inputs (Search/Value) fire on every
        // keystroke, so this debounces to one request ~350ms after typing stops
        // rather than one per character; dropdown/date changes just pay that same
        // short, imperceptible delay.
        function filterHistory() {
            clearTimeout(_historyDebounceTimer);
            _historyDebounceTimer = setTimeout(loadHistory, 350);
        }

        function clearAllFilters() {
            document.getElementById('historyPlayerFilter').value = '';
            document.getElementById('historyValueFilter').value = '';
            document.getElementById('historySearchFilter').value = '';
            loadHistory();
        }

        function getTimeAgo(date) {
            const seconds = Math.floor((new Date() - date) / 1000);

            if (seconds < 60) return 'Just now';
            if (seconds < 3600) return `${Math.floor(seconds / 60)} minutes ago`;
            if (seconds < 86400) return `${Math.floor(seconds / 3600)} hours ago`;
            if (seconds < 604800) return `${Math.floor(seconds / 86400)} days ago`;
            return `${Math.floor(seconds / 604800)} weeks ago`;
        }

        async function deleteHistoryEntry(player, item, timestamp) {
            if (!confirm(`Delete this drop?\n\nPlayer: ${player}\nItem: ${item}\n\nThis cannot be undone!`)) {
                return;
            }

            const password = sessionStorage.getItem('adminPassword');
            if (!password) {
                alert('Session expired. Please log in again.');
                return;
            }

            try {
                const response = await fetch(`${API_URL}/delete-history`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({
                        password: password,
                        playerName: player,
                        itemName: item,
                        timestamp: timestamp
                    })
                });

                const result = await response.json();

                if (response.ok && result.success) {
                    alert(`✅ ${result.message}`);
                    loadHistory(); // Refresh history list
                } else {
                    alert(`❌ ${result.error || result.message || 'Failed to delete'}`);
                }
            } catch (error) {
                console.error('Delete history error:', error);
                alert('❌ Could not connect to server');
            }
        }

        // Analytics Functions
        let analyticsCharts = {};
        let _analyticsMode = 'bingo'; // 'bingo' = current event only, 'alltime' = full history
        let _analyticsEventConfig = null;
        let _lootTableViewMode = 'everyone'; // 'everyone' = one combined table, 'byPlayer' = one table per player
        let _lootTableDrops = []; // last-rendered filtered drops, cached so the view toggle can re-render without refetching
        let _gearContributionListMode = 'boss_unique'; // 'boss_unique' or 'tier' - see js/gear-data.js
        let _gearContributionDrops = []; // last-rendered deduped drops, cached so the list toggle can re-render without refetching

        function openAnalyticsModal() {
            document.getElementById('analyticsModal').classList.add('active');
            if (typeof BoardsUI !== 'undefined') BoardsUI.populateAnalyticsScope();
            loadAnalyticsEventConfig().then(() => loadAnalytics());
        }

        // Total Value Looted widget -> jump straight to the Loot Table (By Value)
        function openLootValueTable() {
            openAnalyticsModal();
            showAnalyticsTab('items');
            requestAnimationFrame(() => {
                document.getElementById('lootValueTableSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
            });
        }

        // Fetch the active event's config so analytics can be scoped to "current bingo"
        async function loadAnalyticsEventConfig() {
            try {
                _analyticsEventConfig = await fetchCurrentEvent();
            } catch (error) {
                console.error('Failed to load event config for analytics:', error);
                _analyticsEventConfig = null;
            }
            updateAnalyticsModeLabel();
        }

        function updateAnalyticsModeLabel() {
            const label = document.getElementById('analyticsModeLabel');
            if (!label) return;

            const hasEvent = _analyticsEventConfig && _analyticsEventConfig.enabled && _analyticsEventConfig.startDate;

            if (!hasEvent) {
                label.textContent = 'No active event configured — showing all-time data';
                document.getElementById('analyticsModeBingo').disabled = true;
                document.getElementById('analyticsModeBingo').classList.remove('active');
                document.getElementById('analyticsModeAlltime').classList.add('active');
                return;
            }

            document.getElementById('analyticsModeBingo').disabled = false;
            if (_analyticsMode === 'bingo') {
                const start = new Date(_analyticsEventConfig.startDate);
                label.textContent = `Showing drops since ${start.toLocaleDateString()} (${_analyticsEventConfig.eventName || 'current event'})`;
            } else {
                label.textContent = 'Showing all-time drop history';
            }
        }

        function switchAnalyticsMode(mode) {
            const hasEvent = _analyticsEventConfig && _analyticsEventConfig.enabled && _analyticsEventConfig.startDate;
            if (mode === 'bingo' && !hasEvent) return; // nothing to scope to

            if (typeof BoardsUI !== 'undefined') BoardsUI.clearAnalyticsScope();
            _analyticsMode = mode;
            document.getElementById('analyticsModeBingo').classList.toggle('active', mode === 'bingo');
            document.getElementById('analyticsModeAlltime').classList.toggle('active', mode === 'alltime');
            updateAnalyticsModeLabel();

            // Reload with whatever filters are currently applied
            loadAnalyticsWithFilters();
        }

        // Returns the start_date query param to scope fetches to the current event, or null for all-time
        function getAnalyticsStartDate() {
            if (typeof BoardsUI !== 'undefined' && BoardsUI.hasAnalyticsScope()) return null; // the server scope covers it
            if (_analyticsMode !== 'bingo') return null;
            if (!_analyticsEventConfig || !_analyticsEventConfig.enabled || !_analyticsEventConfig.startDate) return null;
            return _analyticsEventConfig.startDate;
        }

        // Dink can send two separate Discord messages for one physical item pickup - a "Loot
        // Drop" message and, if it's a new slot, a "Collection Log" message - and both get
        // saved as their own row in drop_history. That's correct for the raw History log, but
        // it double-counts a single drop everywhere Analytics counts "number of drops". This
        // collapses same player+item rows that land within a few seconds of each other (i.e.
        // a loot/collection_log pair for the same pickup) into one, before any chart/stat sees
        // them. Does not touch the underlying data - only affects what Analytics computes.
        //
        // windowSeconds default is 60, not 5 - checking real history turned up loot/
        // collection_log pairs for the same physical pickup arriving anywhere from under a
        // second up to ~47 seconds apart (notable/rare drops seem to take longer, maybe extra
        // Discord formatting), so 5s was silently double-counting some of them. An independent
        // second copy of the same rare item within 60s of the first is effectively impossible
        // (it'd require another full kill that fast), so this is safe in the other direction too.
        function dedupeDropsForAnalytics(drops, windowSeconds = 60) {
            const byPlayer = {};
            drops.forEach(d => {
                (byPlayer[d.player] = byPlayer[d.player] || []).push(d);
            });

            const result = [];
            Object.values(byPlayer).forEach(playerDrops => {
                const sorted = [...playerDrops].sort((a, b) => a.timestamp - b.timestamp);
                const kept = [];
                sorted.forEach(d => {
                    const match = kept.find(k =>
                        k.item === d.item &&
                        Math.abs(k.timestamp - d.timestamp) / 1000 <= windowSeconds
                    );
                    if (match) {
                        // Same physical drop - keep whichever entry actually carries a GP value
                        if (!match.value && d.value) {
                            match.value = d.value;
                            match.value_string = d.value_string;
                        }
                        // ...and whichever carries a real quantity (backfilled docs may have
                        // it on only one side of the loot/collection_log pair).
                        if (!match.quantity && d.quantity) {
                            match.quantity = d.quantity;
                        }
                    } else {
                        kept.push(d);
                    }
                });
                result.push(...kept);
            });
            return result;
        }

        function closeAnalyticsModal() {
            document.getElementById('analyticsModal').classList.remove('active');
            // Destroy charts to prevent memory leaks
            Object.values(analyticsCharts).forEach(chart => {
                if (chart) chart.destroy();
            });
            analyticsCharts = {};
        }

        function showAnalyticsTab(tab) {
            document.querySelectorAll('.analytics-tab-content').forEach(el => el.classList.remove('active'));
            document.querySelectorAll('.analytics-tab').forEach(el => el.classList.remove('active'));

            const suffix = tab.charAt(0).toUpperCase() + tab.slice(1);
            document.getElementById(`analyticsTabContent${suffix}`).classList.add('active');
            document.getElementById(`analyticsTab${suffix}`).classList.add('active');

            // Charts in a tab that was hidden at creation time render at 0x0 —
            // resize them now that their canvas is actually visible.
            Object.values(analyticsCharts).forEach(chart => chart && chart.resize());
        }

        // Format an hour (0-23) as a short 12-hour label, e.g. 20 -> "8 PM"
        function formatHourLabel(hour) {
            if (hour === 0) return '12 AM';
            if (hour < 12) return `${hour} AM`;
            if (hour === 12) return '12 PM';
            return `${hour - 12} PM`;
        }

        // ============================================================
        // Tile Race Timeline
        // ============================================================
        // completedBy only stores WHO finished a tile. Since v2.11.0 the /drop
        // and /manual-override endpoints also stamp a parallel completedAt map
        // (player -> ISO timestamp) on each tile, which is what we use here.
        // Tiles completed before that shipped won't have a stamp, so as a
        // fallback we cross-reference drop history: the earliest drop of a
        // matching item is treated as that tile's completion moment.
        let timelineBarChartInstance = null;

        function openTimelineModal() {
            document.getElementById('timelineModal').classList.add('active');
            document.getElementById('timelineLoading').style.display = 'block';
            document.getElementById('timelineEmpty').style.display = 'none';
            document.getElementById('timelineContent').style.display = 'none';
            loadTimeline();
        }

        function closeTimelineModal() {
            document.getElementById('timelineModal').classList.remove('active');
            if (timelineBarChartInstance) {
                timelineBarChartInstance.destroy();
                timelineBarChartInstance = null;
            }
        }

        // Earliest history entry by `player` whose item exactly matches one of
        // itemsLower - mirrors the /drop endpoint's single-item completion check.
        function findFirstMatchingDrop(drops, player, itemsLower) {
            for (const d of drops) {
                if (d.player !== player) continue;
                if (itemsLower.includes(d.item.trim().toLowerCase())) return d.timestamp;
            }
            return null;
        }

        // For multi-item (requiredItems) tiles, mirrors the /drop endpoint's
        // substring-based required-item matching. A tile only completes once
        // every required item is collected, so its completion time is the
        // *latest* of each required item's own earliest matching drop.
        function findMultiItemCompletionTime(drops, player, requiredLower) {
            let latest = null;
            for (const reqItem of requiredLower) {
                let earliestForItem = null;
                for (const d of drops) {
                    if (d.player !== player) continue;
                    const itemClean = d.item.trim().toLowerCase();
                    if (reqItem === itemClean || reqItem.includes(itemClean) || itemClean.includes(reqItem)) {
                        earliestForItem = d.timestamp;
                        break; // drops is sorted ascending, so first hit is earliest
                    }
                }
                if (!earliestForItem) return null; // this required item was never matched in history - unresolved
                if (!latest || earliestForItem > latest) latest = earliestForItem;
            }
            return latest;
        }

        async function loadTimeline() {
            let eventConfig = null;
            try {
                eventConfig = await fetchCurrentEvent();
            } catch (error) {
                console.error('Failed to load event config for timeline:', error);
            }

            const hasEvent = !!(eventConfig && eventConfig.enabled && eventConfig.startDate);
            const eventStart = hasEvent ? new Date(eventConfig.startDate) : null;

            document.getElementById('timelineEventStart').textContent = hasEvent
                ? `Event started: ${eventStart.toLocaleDateString()}`
                : 'No active event configured — grouping by calendar date';

            try {
                const params = new URLSearchParams({ limit: 10000 });
                if (hasEvent) params.append('start_date', eventConfig.startDate);

                const response = await fetch(`${API_URL}/history?${params}`);
                if (!response.ok) throw new Error('Failed to fetch history');
                const data = await response.json();

                // Oldest first, and collapse the loot/collection_log duplicate
                // messages Dink can send for a single pickup (see dedupeDropsForAnalytics).
                const drops = dedupeDropsForAnalytics((data.history || []).map(d => ({
                    ...d,
                    timestamp: new Date(d.timestamp)
                }))).sort((a, b) => a.timestamp - b.timestamp);

                renderTimeline(drops, hasEvent, eventStart);
            } catch (error) {
                console.error('Error loading timeline:', error);
                document.getElementById('timelineLoading').innerHTML =
                    '<div style="text-align: center; padding: 60px; color: #8b1a1a;">Failed to load timeline data.</div>';
            }
        }

        function renderTimeline(drops, hasEvent, eventStart) {
            const loadingDiv = document.getElementById('timelineLoading');
            const emptyDiv = document.getElementById('timelineEmpty');
            const contentDiv = document.getElementById('timelineContent');

            // Resolve a completion timestamp for every player on every completed tile
            const resolved = [];
            const unmatched = [];

            (bingoData.tiles || []).forEach((tile, index) => {
                if (!tile.completedBy || tile.completedBy.length === 0) return;
                const displayName = tile.displayTitle || (tile.items.length > 0 ? tile.items[0] : 'Empty Tile');
                const isMultiItem = tile.requiredItems && tile.requiredItems.length > 1;
                const itemsLower = (tile.items || []).map(i => i.trim().toLowerCase());
                const requiredLower = isMultiItem ? tile.requiredItems.map(i => i.trim().toLowerCase()) : null;

                tile.completedBy.forEach(player => {
                    // The backend has stamped completedAt since v2.11.0 - trust it when present,
                    // and only fall back to cross-referencing drop history for older completions
                    // (or tiles completed on a tenant that hasn't picked up the backend change yet).
                    const stamped = tile.completedAt && tile.completedAt[player];
                    const timestamp = stamped
                        ? new Date(stamped)
                        : (isMultiItem
                            ? findMultiItemCompletionTime(drops, player, requiredLower)
                            : findFirstMatchingDrop(drops, player, itemsLower));

                    const entry = { tileName: displayName, iconItem: tile.items[0], player, timestamp };
                    if (timestamp) resolved.push(entry);
                    else unmatched.push(entry);
                });
            });

            if (resolved.length === 0 && unmatched.length === 0) {
                loadingDiv.style.display = 'none';
                emptyDiv.style.display = 'block';
                contentDiv.style.display = 'none';
                return;
            }

            resolved.sort((a, b) => a.timestamp - b.timestamp);

            // --- Group completions by day (days with no completions are left out) ---
            // dayNumber still counts from the event start, so gaps in the numbering
            // (Day 1, Day 2, Day 5) are expected and show the quiet days were skipped.
            const dayStart = d => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
            const oneDay = 24 * 60 * 60 * 1000;

            const firstDay = hasEvent
                ? dayStart(eventStart)
                : dayStart(resolved.length ? resolved[0].timestamp : new Date());

            const dayMap = new Map();
            resolved.forEach(entry => {
                const day = dayStart(entry.timestamp);
                const idx = Math.round((day - firstDay) / oneDay);
                if (idx < 0) return; // completed before the event started
                if (!dayMap.has(idx)) dayMap.set(idx, { dayNumber: idx + 1, date: day, entries: [] });
                dayMap.get(idx).entries.push(entry);
            });
            const days = [...dayMap.values()].sort((a, b) => a.dayNumber - b.dayNumber);
            days.forEach(day => day.entries.sort((a, b) => a.timestamp - b.timestamp));

            // --- Render day-by-day timeline ---
            document.getElementById('timelineDays').innerHTML = days.length > 0
                ? days.map(day => renderTimelineDay(day, hasEvent)).join('')
                : '<p style="text-align: center; color: #999; font-style: italic;">No completions with a known time yet</p>';

            // --- Unmatched completions ---
            const unmatchedSection = document.getElementById('timelineUnmatched');
            if (unmatched.length > 0) {
                unmatchedSection.style.display = 'block';
                document.getElementById('timelineUnmatchedList').innerHTML = unmatched.map(e =>
                    `<span class="completion-badge">${e.tileName} — ✓ ${e.player}</span>`
                ).join('');
            } else {
                unmatchedSection.style.display = 'none';
            }

            renderTimelineBarChart(days, hasEvent);
            renderTimelineMostActive(days, hasEvent);

            loadingDiv.style.display = 'none';
            emptyDiv.style.display = 'none';
            contentDiv.style.display = 'block';
        }

        function renderTimelineDay(day, hasEvent) {
            const dateLabel = day.date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
            const heading = hasEvent ? `Day ${day.dayNumber}` : dateLabel;

            return `
                <div class="timeline-day">
                    <div class="timeline-day-header">
                        <span>📅 ${heading} • ${day.entries.length} tile${day.entries.length === 1 ? '' : 's'}</span>
                        ${hasEvent ? `<span class="timeline-day-date">${dateLabel}</span>` : ''}
                    </div>
                    <div class="timeline-entries">${day.entries.map(renderTimelineEntry).join('')}</div>
                </div>
            `;
        }

        function renderTimelineEntry(entry) {
            const time = entry.timestamp.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
            const iconUrl = entry.iconItem
                ? `https://oldschool.runescape.wiki/images/${encodeURIComponent(entry.iconItem.trim().replace(/\s+/g, '_'))}_detail.png`
                : '';

            return `
                <div class="timeline-entry">
                    <span class="timeline-entry-time">🕐 ${time}</span>
                    ${iconUrl ? `<img src="${iconUrl}" class="timeline-entry-icon" onerror="this.style.display='none'">` : ''}
                    <div class="timeline-entry-body">
                        <span class="timeline-entry-tile">${entry.tileName}</span>
                        <span class="timeline-entry-player">✓ ${entry.player}</span>
                    </div>
                </div>
            `;
        }

        function renderTimelineBarChart(days, hasEvent) {
            const ctx = document.getElementById('timelineBarChart').getContext('2d');
            const labels = days.map(d => hasEvent ? `Day ${d.dayNumber}` : d.date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
            const counts = days.map(d => d.entries.length);
            const horizontal = days.length > 10; // long ranges read better as a horizontal bar chart

            if (timelineBarChartInstance) timelineBarChartInstance.destroy();
            timelineBarChartInstance = null;
            if (days.length === 0) return;

            timelineBarChartInstance = new Chart(ctx, {
                type: 'bar',
                data: {
                    labels,
                    datasets: [{
                        label: 'Tiles Completed',
                        data: counts,
                        backgroundColor: '#cd8b2d',
                        borderColor: '#8B6914',
                        borderWidth: 2
                    }]
                },
                options: {
                    indexAxis: horizontal ? 'y' : 'x',
                    responsive: true,
                    maintainAspectRatio: true,
                    plugins: { legend: { display: false } },
                    scales: {
                        [horizontal ? 'x' : 'y']: { beginAtZero: true, ticks: { stepSize: 1 } }
                    }
                }
            });
        }

        function renderTimelineMostActive(days, hasEvent) {
            const container = document.getElementById('timelineMostActive');
            const active = days.filter(d => d.entries.length > 0)
                .sort((a, b) => b.entries.length - a.entries.length || a.dayNumber - b.dayNumber)
                .slice(0, 3);

            if (active.length === 0) {
                container.innerHTML = '<p style="text-align: center; color: #999; font-style: italic;">No completions yet</p>';
                return;
            }

            const medals = ['🥇', '🥈', '🥉'];
            container.innerHTML = active.map((d, i) => {
                const label = hasEvent ? `Day ${d.dayNumber}` : d.date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
                return `<div class="timeline-most-active-item"><span>${medals[i] || '•'} ${label}</span><span>${d.entries.length} tile${d.entries.length === 1 ? '' : 's'} completed</span></div>`;
            }).join('');
        }

        // Open a drilldown panel showing filtered drops when a chart bar/point is clicked
        async function openHistoryFromChart({ dateStart = null, dateEnd = null, player = null, itemSearch = null, dayOfWeek = null, hour = null } = {}) {
            const dayNames = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
            const monthNames = ['January','February','March','April','May','June','July','August','September','October','November','December'];

            // --- Build title from the chart dimension that was clicked ---
            let titleIcon = '📊';
            let titleText = 'Drops';
            if (dayOfWeek !== null && hour !== null) { titleIcon = '🗓️'; titleText = `Drops on ${dayNames[dayOfWeek]}s at ${formatHourLabel(hour)}`; }
            else if (dayOfWeek !== null)  { titleIcon = '📅'; titleText = `Drops on ${dayNames[dayOfWeek]}s`; }
            else if (hour !== null)       { titleIcon = '🕐'; titleText = `Drops at ${formatHourLabel(hour)}`; }
            else if (player)              { titleIcon = '👤'; titleText = `Drops by ${player}`; }
            else if (itemSearch)          { titleIcon = '🎯'; titleText = `Drops — "${itemSearch}"`; }
            else if (dateStart && dateEnd) {
                if (dateStart === dateEnd) {
                    const d = new Date(dateStart + 'T12:00:00');
                    titleIcon = '📆'; titleText = `Drops on ${d.getDate()} ${monthNames[d.getMonth()]} ${d.getFullYear()}`;
                } else {
                    const ds = new Date(dateStart + 'T12:00:00');
                    titleIcon = '📆'; titleText = `Drops in ${monthNames[ds.getMonth()]} ${ds.getFullYear()}`;
                }
            }

            // Show panel immediately with loading state
            document.getElementById('drilldownPanelTitle').textContent = `${titleIcon}  ${titleText}`;
            document.getElementById('drilldownPanelMeta').textContent = 'Loading…';
            document.getElementById('drilldownPanelContent').innerHTML = '';
            document.getElementById('drilldownFiltersBar').style.display = 'none';
            document.getElementById('drilldownPanelFilters').innerHTML = '';
            document.getElementById('drilldownPanel').classList.add('active');

            // --- Read current analytics filters ---
            const analyticsType   = document.getElementById('analyticsTypeFilter')?.value || '';
            const analyticsValue  = parseInt(document.getElementById('analyticsValueFilter')?.value || '0');
            const analyticsSearch = document.getElementById('analyticsSearchFilter')?.value || '';

            // --- Build filter chips ---
            const chips = [];

            // Context chip — what dimension was clicked
            if (dayOfWeek !== null && hour !== null) chips.push({ label: `🗓️ ${dayNames[dayOfWeek]}s @ ${formatHourLabel(hour)}`, color: '#1565C0', bg: '#E3F2FD' });
            else if (dayOfWeek !== null)   chips.push({ label: `📅 ${dayNames[dayOfWeek]}s`, color: '#1565C0', bg: '#E3F2FD' });
            else if (hour !== null)        chips.push({ label: `🕐 ${formatHourLabel(hour)}`, color: '#1565C0', bg: '#E3F2FD' });
            else if (player)               chips.push({ label: `👤 ${player}`, color: '#6A1B9A', bg: '#F3E5F5' });
            else if (itemSearch)           chips.push({ label: `🎯 "${itemSearch}"`, color: '#BF360C', bg: '#FBE9E7' });
            else if (dateStart && dateEnd) chips.push({ label: titleText.replace('Drops ', ''), color: '#1565C0', bg: '#E3F2FD' });

            // Analytics filter chips
            if (analyticsType)    chips.push({ label: analyticsType === 'loot' ? '📦 Loot only' : '📗 Collection Log only', color: '#E65100', bg: '#FFF3E0' });
            if (analyticsValue > 0) {
                const fmt = analyticsValue >= 1_000_000 ? `${analyticsValue/1_000_000}M+` : `${analyticsValue/1_000}K+`;
                chips.push({ label: `💰 ≥${fmt}`, color: '#2E7D32', bg: '#E8F5E9' });
            }
            if (analyticsSelectedPlayers.length === 1 && !player) chips.push({ label: `👤 ${analyticsSelectedPlayers[0]}`, color: '#6A1B9A', bg: '#F3E5F5' });
            if (analyticsSelectedPlayers.length > 1)  chips.push({ label: `👥 ${analyticsSelectedPlayers.length} players`, color: '#6A1B9A', bg: '#F3E5F5' });
            if (analyticsSearch && !itemSearch)        chips.push({ label: `🔍 "${analyticsSearch}"`, color: '#BF360C', bg: '#FBE9E7' });

            if (chips.length > 0) {
                const filtersBar = document.getElementById('drilldownFiltersBar');
                const filtersEl  = document.getElementById('drilldownPanelFilters');
                filtersEl.innerHTML = chips.map(c =>
                    `<span style="display:inline-flex;align-items:center;background:${c.bg};color:${c.color};border:1px solid ${c.color}40;padding:3px 9px;border-radius:12px;font-size:12px;font-weight:600;">${c.label}</span>`
                ).join('');
                filtersBar.style.display = 'block';
            }

            // --- Fetch data ---
            const params = new URLSearchParams({ limit: 1000 });
            if (analyticsType)  params.append('type', analyticsType);
            if (analyticsValue > 0) params.append('minValue', analyticsValue);
            const effectiveSearch = itemSearch || analyticsSearch;
            if (effectiveSearch) params.append('search', effectiveSearch);

            const singleAnalyticsPlayer = analyticsSelectedPlayers.length === 1 ? analyticsSelectedPlayers[0] : null;
            const targetPlayer = player || singleAnalyticsPlayer;
            if (targetPlayer) params.append('player', targetPlayer);
            if (dateStart) params.append('start_date', `${dateStart}T00:00:00Z`);
            if (dateEnd)   params.append('end_date',   `${dateEnd}T23:59:59Z`);
            // If the drilldown wasn't opened from a date-scoped chart click, still respect
            // the current-event scoping (Bingo mode) that the underlying charts were built with —
            // otherwise a player/item click bypasses it and pulls their all-time history instead.
            if (!dateStart) {
                const eventStartDate = getAnalyticsStartDate();
                if (eventStartDate) params.append('start_date', eventStartDate);
                if (typeof BoardsUI !== 'undefined') BoardsUI.applyAnalyticsScope(params);
            }

            try {
                const response = await fetch(`${API_URL}/history?${params}`);
                const data = await response.json();
                let drops = (data.history || []).map(d => ({ ...d, timestamp: new Date(d.timestamp) }));

                // Client-side filters (day-of-week and hour have no API equivalent)
                if (dayOfWeek !== null) drops = drops.filter(d => d.timestamp.getDay() === dayOfWeek);
                if (hour !== null)      drops = drops.filter(d => d.timestamp.getHours() === hour);
                if (analyticsSelectedPlayers.length > 1) drops = drops.filter(d => analyticsSelectedPlayers.includes(d.player));

                // --- Meta line ---
                const totalValue = drops.reduce((sum, d) => sum + (d.value || 0), 0);
                const totalFmt = totalValue >= 1_000_000 ? `${(totalValue/1_000_000).toFixed(1)}M gp` : totalValue >= 1_000 ? `${(totalValue/1_000).toFixed(0)}K gp` : `${totalValue.toLocaleString()} gp`;
                const metaEl = document.getElementById('drilldownPanelMeta');
                metaEl.innerHTML = `<strong style="color:#ffcc33;">${drops.length}</strong> drop${drops.length !== 1 ? 's' : ''}` +
                    (totalValue > 0 ? `&nbsp; · &nbsp;Total value: <strong style="color:#a8d8a8;">${totalFmt}</strong>` : '');

                if (drops.length === 0) {
                    document.getElementById('drilldownPanelContent').innerHTML =
                        '<div style="text-align:center;padding:50px 20px;color:#888;"><div style="font-size:36px;margin-bottom:12px;">🔍</div>No drops match this selection.</div>';
                    return;
                }

                // --- Render drop rows ---
                const content = document.getElementById('drilldownPanelContent');
                content.innerHTML = drops.map(record => {
                    const v = record.value || 0;
                    const isCL = record.drop_type === 'collection_log';

                    // Left border & value badge colour tiers
                    let borderColor, valueBg, valueColor;
                    if (isCL)          { borderColor = '#2E7D32'; valueBg = '#E8F5E9'; valueColor = '#2E7D32'; }
                    else if (v >= 10_000_000) { borderColor = '#F9A825'; valueBg = '#FFF8E1'; valueColor = '#F57F17'; }
                    else if (v >= 1_000_000)  { borderColor = '#7B1FA2'; valueBg = '#F3E5F5'; valueColor = '#6A1B9A'; }
                    else if (v >= 100_000)    { borderColor = '#1565C0'; valueBg = '#E3F2FD'; valueColor = '#1565C0'; }
                    else                      { borderColor = '#bbb';    valueBg = null;      valueColor = '#666'; }

                    const valueFmt = v >= 1_000_000 ? `${(v/1_000_000).toFixed(2)}M` : v >= 1_000 ? `${(v/1_000).toFixed(0)}K` : v > 0 ? v.toLocaleString() : null;
                    const valueTag = valueFmt
                        ? `<span style="background:${valueBg || '#f5f5f5'};color:${valueColor};border:1px solid ${borderColor}40;padding:1px 7px;border-radius:10px;font-size:11px;font-weight:bold;white-space:nowrap;">${valueFmt} gp</span>`
                        : '';
                    const clTag = isCL
                        ? `<span style="background:#2E7D32;color:white;padding:1px 6px;border-radius:10px;font-size:10px;font-weight:bold;">CL</span>`
                        : '';

                    const dateStr = record.timestamp.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
                    const timeStr = record.timestamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                    const source  = record.source ? `<span style="color:#888;font-size:11px;">📍 ${record.source}</span>` : '';

                    return `<div style="background:white;border-radius:7px;border-left:4px solid ${borderColor};box-shadow:0 1px 3px rgba(0,0,0,0.06);padding:10px 14px;">
                        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;">
                            <div style="flex:1;min-width:0;">
                                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px;">
                                    <span style="background:#2c1810;color:#ffcc33;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:bold;">${record.player}</span>
                                    <span style="color:#bbb;font-size:12px;">→</span>
                                    <span style="color:#2c1810;font-size:13px;font-weight:600;">${record.item}</span>
                                    ${clTag}${valueTag}
                                </div>
                                ${source}
                            </div>
                            <div style="text-align:right;font-size:11px;color:#aaa;white-space:nowrap;flex-shrink:0;line-height:1.5;">
                                <div>${dateStr}</div>
                                <div>${timeStr}</div>
                            </div>
                        </div>
                    </div>`;
                }).join('');

            } catch (err) {
                console.error('Drilldown error:', err);
                document.getElementById('drilldownPanelContent').innerHTML =
                    '<div style="text-align:center;padding:40px;color:#8b1a1a;">❌ Failed to load drops.</div>';
                document.getElementById('drilldownPanelMeta').textContent = '';
            }
        }

        function closeDrilldownPanel() {
            document.getElementById('drilldownPanel').classList.remove('active');
        }

        // Bonus Overlay Toggle
        let bonusOverlayVisible = false;

        function toggleBonusOverlay() {
            bonusOverlayVisible = !bonusOverlayVisible;
            console.log(`🎁 Toggle overlay: ${bonusOverlayVisible ? 'SHOW' : 'HIDE'}`);
            const btn = document.getElementById('bonusToggleBtn');

            if (bonusOverlayVisible) {
                btn.querySelector('.nav-label').textContent = 'Hide Bonuses';
                btn.style.background = 'linear-gradient(135deg, #FF8C00 0%, #FF7000 100%)';
                showBonusOverlay();
            } else {
                btn.querySelector('.nav-label').textContent = 'Show Bonuses';
                btn.style.background = 'linear-gradient(135deg, #2196F3 0%, #0b7dda 100%)';
                hideBonusOverlay();
            }
        }

        function showBonusOverlay() {
            console.log('🎁 showBonusOverlay called');
            const board = document.getElementById('bingoBoard');
            const boardContainer = document.querySelector('.board-container');

            if (!board || !bingoData.lineBonuses) {
                console.log('❌ Cannot show overlay - board or bonuses missing');
                return;
            }

            // Remove any existing overlay
            hideBonusOverlay();

            const size = bingoData.boardSize || 5;
            const bonuses = effectiveLineBonuses();

            // Create main overlay container
            const overlayContainer = document.createElement('div');
            overlayContainer.id = 'bonusOverlay';
            overlayContainer.className = 'bonus-overlay-container';
            overlayContainer.style.cssText = `
                position: absolute;
                top: 0;
                left: 0;
                width: 100%;
                height: 100%;
                pointer-events: none;
            `;

            // Row bonuses (right side)
            const rowContainer = document.createElement('div');
            rowContainer.className = 'bonus-overlay-row';

            for (let i = 0; i < size; i++) {
                const isComplete = currentPlayer ? checkRowComplete(currentPlayer, i) : false;
                const bonusDiv = document.createElement('div');
                bonusDiv.className = 'bonus-overlay-item' + (isComplete ? ' completed' : '');
                bonusDiv.innerHTML = `+${bonuses.rows[i]}`;
                bonusDiv.title = `Row ${i + 1} bonus` + (isComplete ? ' (Completed!)' : '');
                rowContainer.appendChild(bonusDiv);
            }
            overlayContainer.appendChild(rowContainer);

            // Column bonuses (bottom)
            const colContainer = document.createElement('div');
            colContainer.className = 'bonus-overlay-col';

            for (let i = 0; i < size; i++) {
                const isComplete = currentPlayer ? checkColComplete(currentPlayer, i) : false;
                const bonusDiv = document.createElement('div');
                bonusDiv.className = 'bonus-overlay-item' + (isComplete ? ' completed' : '');
                bonusDiv.innerHTML = `+${bonuses.cols[i]}`;
                bonusDiv.title = `Column ${i + 1} bonus` + (isComplete ? ' (Completed!)' : '');
                colContainer.appendChild(bonusDiv);
            }
            overlayContainer.appendChild(colContainer);

            // Diagonal bonuses (corners)
            const diag1Complete = currentPlayer ? checkDiagonalComplete(currentPlayer, 0) : false;
            const diag1Div = document.createElement('div');
            diag1Div.className = 'bonus-overlay-diag top-left' + (diag1Complete ? ' completed' : '');
            diag1Div.innerHTML = `↘ +${bonuses.diags[0]}`;
            diag1Div.title = 'Diagonal bonus (top-left to bottom-right)' + (diag1Complete ? ' (Completed!)' : '');
            overlayContainer.appendChild(diag1Div);

            const diag2Complete = currentPlayer ? checkDiagonalComplete(currentPlayer, 1) : false;
            const diag2Div = document.createElement('div');
            diag2Div.className = 'bonus-overlay-diag top-right' + (diag2Complete ? ' completed' : '');
            diag2Div.innerHTML = `↙ +${bonuses.diags[1]}`;
            diag2Div.title = 'Diagonal bonus (top-right to bottom-left)' + (diag2Complete ? ' (Completed!)' : '');
            overlayContainer.appendChild(diag2Div);

            board.appendChild(overlayContainer);

            // Add extra padding to board container so bonuses don't get cut off
            boardContainer.style.paddingRight = '90px';
            boardContainer.style.paddingBottom = '70px';

            console.log('✅ Overlay added successfully');
        }

        function hideBonusOverlay() {
            console.log('🎁 hideBonusOverlay called');
            const overlay = document.getElementById('bonusOverlay');
            const boardContainer = document.querySelector('.board-container');

            if (overlay) {
                console.log('  → Removing overlay');
                overlay.remove();
            }

            // Remove extra padding
            if (boardContainer) {
                boardContainer.style.paddingRight = '';
                boardContainer.style.paddingBottom = '';
            }
        }

        async function loadAnalytics() {
            const loadingDiv = document.getElementById('analyticsLoading');
            const contentDiv = document.getElementById('analyticsContent');

            loadingDiv.style.display = 'none';
            contentDiv.style.display = 'block';

            // Initialize expandable charts
            setTimeout(() => {
                initializeExpandableCharts();
            }, 100);

            try {
                // Fetch history data, scoped to the current event unless in All Time mode
                const params = new URLSearchParams({ limit: 10000 });
                const startDate = getAnalyticsStartDate();
                if (startDate) params.append('start_date', startDate);
                const scopedAnalytics = typeof BoardsUI !== 'undefined' && BoardsUI.applyAnalyticsScope(params);

                const [response] = await Promise.all([
                    fetch(`${API_URL}/history?${params}`),
                    GearData.loadGearData()
                ]);
                if (!response.ok) throw new Error('Failed to fetch history');

                const data = await response.json();

                if (!data.history || data.history.length === 0) {
                    const msg = (startDate || scopedAnalytics) ? 'No drops recorded yet for the current event!' : 'No data available yet!';
                    loadingDiv.innerHTML = `<div style="text-align: center; padding: 60px; color: #666;">${msg}</div>`;
                    loadingDiv.style.display = 'block';
                    contentDiv.style.display = 'none';
                    return;
                }

                // Process data - convert timestamps to Date objects, then collapse
                // loot/collection_log pairs so drop counts reflect real events
                const drops = dedupeDropsForAnalytics(data.history.map(d => ({
                    ...d,
                    timestamp: new Date(d.timestamp)
                })));

                // Populate player filter (for filtering feature)
                populateAnalyticsPlayerFilter(drops);

                // Initialize filters
                analyticsSelectedPlayers = [];
                updateAnalyticsPlayerButton();
                renderAnalyticsFilterChips();

                // Generate all analytics with filtering support
                const players = analyticsSelectedPlayers.length > 0
                    ? analyticsSelectedPlayers
                    : [...new Set(drops.map(r => r.player))];

                const playerColors = assignPlayerColors(players);

                // Use new chart update functions that support multi-player
                updateDropsOverTimeChart(drops, players, playerColors);
                updateTopItemsChart(drops, players, playerColors);
                renderActivityHeatmapGrid(drops);

                // Also generate the other charts
                generateKeyStats(drops);
                generatePlayerActivityChart(drops);
                generateValueLeaderboardChart(drops);
                generateLootValueTable(drops);
                generateMonthComparisonChart(drops);

                // Gear Contribution is deliberately ALWAYS all-time, independent of the
                // Bingo/All Time toggle above - the whole point of this widget is "who has
                // contributed the most/least gear ever", so silently scoping it to the
                // current event's start date would hide anything from before the event began
                // (found the hard way: a Twisted bow from Nov 2025 vanished because the event
                // didn't start until Jan 2026). Only re-fetch if we're not already all-time.
                if (startDate) {
                    fetch(`${API_URL}/history?limit=10000`)
                        .then(r => r.ok ? r.json() : Promise.reject(new Error('Failed to fetch all-time history')))
                        .then(allTimeData => {
                            const allTimeDrops = dedupeDropsForAnalytics((allTimeData.history || []).map(d => ({
                                ...d,
                                timestamp: new Date(d.timestamp)
                            })));
                            renderGearContribution(allTimeDrops);
                        })
                        .catch(err => console.error('Error loading all-time gear contribution data:', err));
                } else {
                    renderGearContribution(drops);
                }

                loadingDiv.style.display = 'none';
                contentDiv.style.display = 'block';

            } catch (error) {
                console.error('Error loading analytics:', error);
                loadingDiv.innerHTML = '<div style="text-align: center; padding: 60px; color: #8b1a1a;">❌ Failed to load analytics</div>';
            }
        }

        // Chart expansion functionality
        let currentExpandedChart = null;
        let expandedChartInstance = null;

        function makeChartExpandable(chartId, chartTitle) {
            const canvas = document.getElementById(chartId);
            if (!canvas) return;

            // Add cursor pointer style
            canvas.style.cursor = 'pointer';

            // Only expand when clicking on empty chart space — element clicks are handled by chart's onClick drilldown
            canvas.onclick = function(e) {
                const chart = Chart.getChart(canvas);
                if (chart) {
                    const elements = chart.getElementsAtEventForMode(e, 'nearest', { intersect: true }, false);
                    if (elements.length > 0) return; // drilldown onClick will handle it
                }
                expandChart(chartId, chartTitle);
            };
        }

        function expandChart(chartId, chartTitle) {
            const sourceCanvas = document.getElementById(chartId);
            if (!sourceCanvas) return;

            const overlay = document.getElementById('expandedChartOverlay');
            const expandedCanvas = document.getElementById('expandedChartCanvas');
            const titleElement = document.getElementById('expandedChartTitle');

            // Store references
            currentExpandedChart = chartId;
            expandedChartType = chartId;

            // Sync filters from main view
            syncFiltersToExpanded();

            // Set title
            titleElement.textContent = chartTitle;

            // Destroy previous expanded chart if exists
            if (expandedChartInstance) {
                expandedChartInstance.destroy();
            }

            // Get the original chart instance
            const originalChart = Chart.getChart(sourceCanvas);
            if (!originalChart) {
                console.error('No chart found for', chartId);
                return;
            }

            // Clone the chart configuration
            const config = {
                type: originalChart.config.type,
                data: JSON.parse(JSON.stringify(originalChart.config.data)), // Deep clone
                options: JSON.parse(JSON.stringify(originalChart.config.options || {}))
            };

            // Enhance options for larger display
            if (!config.options) config.options = {};
            if (!config.options.plugins) config.options.plugins = {};
            if (!config.options.plugins.legend) config.options.plugins.legend = {};
            config.options.plugins.legend.labels = {
                ...config.options.plugins.legend.labels,
                font: { size: 14 },
                padding: 15
            };
            config.options.maintainAspectRatio = false;

            // Show overlay
            overlay.style.display = 'flex';

            // Create expanded chart
            const ctx = expandedCanvas.getContext('2d');
            expandedChartInstance = new Chart(ctx, config);

            // Re-attach drilldown click handlers (stripped by JSON cloning)
            attachDrilldownToExpandedChart(expandedChartInstance, chartId);
        }

        // Re-attach chart drilldown onClick/onHover after JSON-cloning strips them
        function attachDrilldownToExpandedChart(chartInstance, chartId) {
            let clickHandler = null;

            switch (chartId) {
                case 'dropsPerDayChart':
                    clickHandler = (elements, chart) => {
                        if (!elements.length) return;
                        const label = chart.data.labels[elements[0].index];
                        const dateStr = window._drilldownDateMap?.[label];
                        if (dateStr) openHistoryFromChart({ dateStart: dateStr, dateEnd: dateStr });
                    };
                    break;
                case 'playerActivityChart':
                case 'valueLeaderboardChart':
                    clickHandler = (elements, chart) => {
                        if (!elements.length) return;
                        openHistoryFromChart({ player: chart.data.labels[elements[0].index] });
                    };
                    break;
                case 'monthComparisonChart':
                    clickHandler = (elements, chart) => {
                        if (!elements.length) return;
                        const label = chart.data.labels[elements[0].index];
                        const monthKey = window._drilldownMonthMap?.[label];
                        if (monthKey) {
                            const [year, month] = monthKey.split('-');
                            const startDate = `${year}-${month}-01`;
                            const lastDay = new Date(parseInt(year), parseInt(month), 0).getDate();
                            openHistoryFromChart({ dateStart: startDate, dateEnd: `${year}-${month}-${String(lastDay).padStart(2, '0')}` });
                        }
                    };
                    break;
                case 'topItemsChart': {
                    const chartTitle = chartInstance.options?.plugins?.title?.text || '';
                    if (chartTitle.startsWith('Top Items') || chartTitle === '') {
                        clickHandler = (elements, chart) => {
                            if (!elements.length) return;
                            openHistoryFromChart({ itemSearch: chart.data.labels[elements[0].index] });
                        };
                    } else {
                        clickHandler = (elements, chart) => {
                            if (!elements.length) return;
                            openHistoryFromChart({ player: chart.data.labels[elements[0].index] });
                        };
                    }
                    break;
                }
            }

            if (clickHandler) {
                chartInstance.options.onClick = (event, elements, chart) => clickHandler(elements, chart);
                chartInstance.options.onHover = (event, elements) => {
                    if (event.native) event.native.target.style.cursor = elements.length ? 'pointer' : 'default';
                };
            }
        }

        function closeExpandedChart() {
            const overlay = document.getElementById('expandedChartOverlay');
            overlay.style.display = 'none';

            // Sync filters back to main analytics view
            syncFiltersToMain();

            // Destroy expanded chart instance
            if (expandedChartInstance) {
                expandedChartInstance.destroy();
                expandedChartInstance = null;
            }

            currentExpandedChart = null;
            expandedChartType = null;
        }

        function syncFiltersToMain() {
            // Copy filter values from expanded view back to main analytics
            const expandedType = document.getElementById('expandedTypeFilter')?.value || '';
            const expandedValue = document.getElementById('expandedValueFilter')?.value || '0';
            const expandedSearch = document.getElementById('expandedSearchFilter')?.value || '';

            document.getElementById('analyticsTypeFilter').value = expandedType;
            document.getElementById('analyticsValueFilter').value = expandedValue;
            document.getElementById('analyticsSearchFilter').value = expandedSearch;

            // Copy selected players back
            analyticsSelectedPlayers = [...expandedSelectedPlayers];
            updateAnalyticsPlayerButton();

            // Reload main analytics with updated filters
            if (expandedType || expandedValue !== '0' || expandedSearch || expandedSelectedPlayers.length > 0) {
                applyAnalyticsFilters();
            }
        }

        // Expanded chart filter functionality
        let expandedSelectedPlayers = [];
        let expandedChartData = null;
        let expandedChartType = null;

        function syncFiltersToExpanded() {
            // Copy filter values from main analytics to expanded view
            const mainType = document.getElementById('analyticsTypeFilter')?.value || '';
            const mainValue = document.getElementById('analyticsValueFilter')?.value || '0';
            const mainSearch = document.getElementById('analyticsSearchFilter')?.value || '';

            document.getElementById('expandedTypeFilter').value = mainType;
            document.getElementById('expandedValueFilter').value = mainValue;
            document.getElementById('expandedSearchFilter').value = mainSearch;

            // Copy selected players
            expandedSelectedPlayers = [...analyticsSelectedPlayers];
            updateExpandedPlayerButton();
            populateExpandedPlayerDropdown();
        }

        function toggleExpandedPlayerDropdown() {
            const dropdown = document.getElementById('expandedPlayerDropdown');
            dropdown.style.display = dropdown.style.display === 'none' ? 'block' : 'none';
        }

        function populateExpandedPlayerDropdown() {
            if (!expandedChartData) return;

            const dropdown = document.getElementById('expandedPlayerDropdown');
            const players = [...new Set(expandedChartData.map(d => d.player))].sort();

            dropdown.innerHTML = players.map(player => {
                const isChecked = expandedSelectedPlayers.includes(player);
                return `
                    <label style="display: block; padding: 8px 12px; cursor: pointer; color: #333; ${isChecked ? 'background: rgba(205, 139, 45, 0.2);' : ''}">
                        <input type="checkbox"
                               ${isChecked ? 'checked' : ''}
                               onchange="toggleExpandedPlayer('${player.replace(/'/g, "\\'")}')">
                        ${player}
                    </label>
                `;
            }).join('');
        }

        function toggleExpandedPlayer(player) {
            const index = expandedSelectedPlayers.indexOf(player);
            if (index === -1) {
                expandedSelectedPlayers.push(player);
            } else {
                expandedSelectedPlayers.splice(index, 1);
            }
            updateExpandedPlayerButton();
            applyExpandedChartFilters();
        }

        function updateExpandedPlayerButton() {
            const button = document.getElementById('expandedPlayerButton');
            if (!button) return;

            if (expandedSelectedPlayers.length === 0) {
                button.textContent = 'All Players';
            } else if (expandedSelectedPlayers.length === 1) {
                button.textContent = expandedSelectedPlayers[0];
            } else {
                button.textContent = `${expandedSelectedPlayers.length} Players Selected`;
            }
        }

        async function applyExpandedChartFilters() {
            if (!expandedChartType || !currentExpandedChart) return;

            renderExpandedFilterChips();

            // Get filter values
            const typeFilter = document.getElementById('expandedTypeFilter')?.value || '';
            const valueFilter = parseInt(document.getElementById('expandedValueFilter')?.value || '0');
            const searchFilter = document.getElementById('expandedSearchFilter')?.value.toLowerCase() || '';

            // Build query parameters
            const params = new URLSearchParams({ limit: 10000 });
            if (typeFilter) params.append('type', typeFilter);
            if (valueFilter > 0) params.append('minValue', valueFilter);
            if (searchFilter) params.append('search', searchFilter);
            const expandedEventStartDate = getAnalyticsStartDate();
            if (expandedEventStartDate) params.append('start_date', expandedEventStartDate);
            if (typeof BoardsUI !== 'undefined') BoardsUI.applyAnalyticsScope(params);

            try {
                const response = await fetch(`${API_URL}/history?${params}`);
                const data = await response.json();

                let filteredHistory = dedupeDropsForAnalytics((data.history || []).map(d => ({
                    ...d,
                    timestamp: new Date(d.timestamp)
                })));

                // Store for player dropdown
                expandedChartData = filteredHistory;

                // Get players to display
                const players = expandedSelectedPlayers.length > 0
                    ? expandedSelectedPlayers
                    : [...new Set(filteredHistory.map(r => r.player))];

                const playerColors = assignPlayerColors(players);

                // Update the expanded chart based on type
                updateExpandedChartWithData(currentExpandedChart, filteredHistory, players, playerColors);

            } catch (error) {
                console.error('Failed to apply expanded chart filters:', error);
            }
        }

function updateExpandedChartWithData(chartId, drops, players, playerColors) {
            if (!expandedChartInstance) return;

            // Destroy current chart
            expandedChartInstance.destroy();

            // Get the canvas context
            const ctx = document.getElementById('expandedChartCanvas').getContext('2d');

            // Create chart based on type using the ACTUAL chart creation logic
            let config;

            switch(chartId) {
                case 'dropsPerDayChart':
                    // Recreate drops over time chart with filtered data
                    const last30Days = [];
                    const dayCounts = {};
                    const today = new Date();

                    for (let i = 29; i >= 0; i--) {
                        const date = new Date(today);
                        date.setDate(today.getDate() - i);
                        const dateStr = date.toISOString().split('T')[0];
                        last30Days.push(dateStr);
                        players.forEach(player => {
                            if (!dayCounts[player]) dayCounts[player] = {};
                            dayCounts[player][dateStr] = 0;
                        });
                    }

                    drops.forEach(d => {
                        const dateStr = d.timestamp.toISOString().split('T')[0];
                        if (last30Days.includes(dateStr)) {
                            if (dayCounts[d.player]) {
                                dayCounts[d.player][dateStr] = (dayCounts[d.player][dateStr] || 0) + 1;
                            }
                        }
                    });

                    const datasets = players.map(player => ({
                        label: player,
                        data: last30Days.map(date => dayCounts[player]?.[date] || 0),
                        borderColor: playerColors[player],
                        backgroundColor: playerColors[player] + '20',
                        tension: 0.4,
                        fill: true
                    }));

                    config = {
                        type: 'line',
                        data: {
                            labels: last30Days.map(d => {
                                const date = new Date(d);
                                return `${date.getMonth() + 1}/${date.getDate()}`;
                            }),
                            datasets: datasets
                        },
                        options: {
                            responsive: true,
                            maintainAspectRatio: false,
                            plugins: {
                                title: {
                                    display: true,
                                    text: 'Drops Over Time (Last 30 Days)',
                                    font: { size: 16 }
                                },
                                legend: {
                                    labels: { font: { size: 14 }, padding: 15 }
                                }
                            },
                            scales: {
                                y: {
                                    beginAtZero: true,
                                    ticks: { stepSize: 1 }
                                }
                            }
                        }
                    };
                    break;

                case 'topItemsChart':
                    // Recreate top items chart with filtered data
                    const itemValues = {};
                    drops.forEach(d => {
                        const value = d.value || 0;
                        if (itemValues[d.item]) {
                            itemValues[d.item] += value;
                        } else {
                            itemValues[d.item] = value;
                        }
                    });

                    const sortedItems = Object.entries(itemValues)
                        .sort((a, b) => b[1] - a[1])
                        .slice(0, 10);

                    config = {
                        type: 'bar',
                        data: {
                            labels: sortedItems.map(item => item[0]),
                            datasets: [{
                                label: 'Total Value (GP)',
                                data: sortedItems.map(item => item[1]),
                                backgroundColor: '#cd8b2d',
                                borderColor: '#8B6914',
                                borderWidth: 2
                            }]
                        },
                        options: {
                            responsive: true,
                            maintainAspectRatio: false,
                            indexAxis: 'y',
                            plugins: {
                                title: {
                                    display: true,
                                    text: 'Top 10 Most Valuable Drops',
                                    font: { size: 16 }
                                },
                                legend: {
                                    display: false
                                }
                            },
                            scales: {
                                x: {
                                    beginAtZero: true,
                                    ticks: {
                                        callback: function(value) {
                                            if (value >= 1000000) {
                                                return (value / 1000000).toFixed(1) + 'M';
                                            } else if (value >= 1000) {
                                                return (value / 1000).toFixed(0) + 'K';
                                            }
                                            return value;
                                        }
                                    }
                                }
                            }
                        }
                    };
                    break;

                case 'playerActivityChart':
                    // Recreate player activity chart with filtered data
                    const playerCounts = {};
                    drops.forEach(d => {
                        playerCounts[d.player] = (playerCounts[d.player] || 0) + 1;
                    });

                    const sortedPlayers = Object.entries(playerCounts)
                        .sort((a, b) => b[1] - a[1]);

                    config = {
                        type: 'doughnut',
                        data: {
                            labels: sortedPlayers.map(p => p[0]),
                            datasets: [{
                                data: sortedPlayers.map(p => p[1]),
                                backgroundColor: sortedPlayers.map(p => playerColors[p[0]] || '#cd8b2d'),
                                borderColor: '#8B6914',
                                borderWidth: 2
                            }]
                        },
                        options: {
                            responsive: true,
                            maintainAspectRatio: false,
                            plugins: {
                                title: {
                                    display: true,
                                    text: 'Player Activity Distribution',
                                    font: { size: 16 }
                                },
                                legend: {
                                    labels: { font: { size: 14 }, padding: 15 }
                                }
                            }
                        }
                    };
                    break;

                case 'valueLeaderboardChart':
                    // Recreate drop value leaderboard with filtered data
                    const playerValues2 = {};
                    drops.forEach(d => {
                        playerValues2[d.player] = (playerValues2[d.player] || 0) + (d.value || 0);
                    });

                    const sortedPlayerValues = Object.entries(playerValues2)
                        .sort((a, b) => b[1] - a[1]);

                    config = {
                        type: 'bar',
                        data: {
                            labels: sortedPlayerValues.map(p => p[0]),
                            datasets: [{
                                label: 'Total Value Looted (GP)',
                                data: sortedPlayerValues.map(p => p[1]),
                                backgroundColor: sortedPlayerValues.map(p => playerColors[p[0]] || '#cd8b2d'),
                                borderColor: '#8B6914',
                                borderWidth: 2
                            }]
                        },
                        options: {
                            responsive: true,
                            maintainAspectRatio: false,
                            indexAxis: 'y',
                            plugins: {
                                title: {
                                    display: true,
                                    text: 'Drop Value Leaderboard',
                                    font: { size: 16 }
                                },
                                legend: { display: false },
                                tooltip: {
                                    callbacks: {
                                        label: (context) => `${formatGP(context.parsed.x)} gp`
                                    }
                                }
                            },
                            scales: {
                                x: {
                                    beginAtZero: true,
                                    ticks: {
                                        callback: (value) => formatGP(value)
                                    }
                                }
                            }
                        }
                    };
                    break;

                case 'monthComparisonChart':
                    // Recreate month comparison chart with filtered data
                    const monthNames2 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
                    const monthCounts2 = {};

                    drops.forEach(d => {
                        const monthKey = `${d.timestamp.getFullYear()}-${String(d.timestamp.getMonth() + 1).padStart(2, '0')}`;
                        monthCounts2[monthKey] = (monthCounts2[monthKey] || 0) + 1;
                    });

                    const sortedMonths = Object.entries(monthCounts2)
                        .sort((a, b) => a[0].localeCompare(b[0]))
                        .slice(-6);

                    config = {
                        type: 'bar',
                        data: {
                            labels: sortedMonths.map(m => {
                                const [year, month] = m[0].split('-');
                                return `${monthNames2[parseInt(month) - 1]} ${year}`;
                            }),
                            datasets: [{
                                label: 'Drops',
                                data: sortedMonths.map(m => m[1]),
                                backgroundColor: '#cd8b2d',
                                borderColor: '#8B6914',
                                borderWidth: 2
                            }]
                        },
                        options: {
                            responsive: true,
                            maintainAspectRatio: false,
                            plugins: {
                                title: {
                                    display: true,
                                    text: 'Monthly Drop Comparison (Last 6 Months)',
                                    font: { size: 16 }
                                },
                                legend: {
                                    display: false
                                }
                            },
                            scales: {
                                y: {
                                    beginAtZero: true,
                                    ticks: { stepSize: 1 }
                                }
                            }
                        }
                    };
                    break;

                default:
                    console.error('Unknown chart type:', chartId);
                    return;
            }

            // Create the new chart
            expandedChartInstance = new Chart(ctx, config);
        }

        function renderExpandedFilterChips() {
            const container = document.getElementById('expandedAppliedFilters');
            if (!container) return;

            const chips = [];

            // Player chips
            if (expandedSelectedPlayers.length > 0) {
                expandedSelectedPlayers.forEach(player => {

                    chips.push(`
                        <span style="background: linear-gradient(135deg, #cd8b2d 0%, #a67318 100%); color: white; padding: 4px 10px; border-radius: 12px; font-size: 11px; display: inline-flex; align-items: center; gap: 5px;">
                            👤 ${player}
                            <button onclick="toggleExpandedPlayer('${player.replace(/'/g, "\\'")}'); event.stopPropagation();"
                                    style="background: none; border: none; color: white; cursor: pointer; font-size: 14px; padding: 0; line-height: 1;">✕</button>
                        </span>
                    `);
                });
            }

            // Type chip
            const typeFilter = document.getElementById('expandedTypeFilter')?.value;
            if (typeFilter) {
                const typeLabel = typeFilter === 'loot' ? 'Loot Drop' : 'Collection Log';
                chips.push(`
                    <span style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; padding: 4px 10px; border-radius: 12px; font-size: 11px; display: inline-flex; align-items: center; gap: 5px;">
                        📦 ${typeLabel}
                        <button onclick="document.getElementById('expandedTypeFilter').value=''; applyExpandedChartFilters(); event.stopPropagation();"
                                style="background: none; border: none; color: white; cursor: pointer; font-size: 14px; padding: 0; line-height: 1;">✕</button>
                    </span>
                `);
            }

            // Value chip
            const valueFilter = document.getElementById('expandedValueFilter')?.value;
            if (valueFilter && valueFilter !== '0') {
                const valueLabel = parseInt(valueFilter) >= 1000000
                    ? `${parseInt(valueFilter) / 1000000}M+`
                    : `${parseInt(valueFilter) / 1000}K+`;
                chips.push(`
                    <span style="background: linear-gradient(135deg, #f093fb 0%, #f5576c 100%); color: white; padding: 4px 10px; border-radius: 12px; font-size: 11px; display: inline-flex; align-items: center; gap: 5px;">
                        💰 ${valueLabel}
                        <button onclick="document.getElementById('expandedValueFilter').value='0'; applyExpandedChartFilters(); event.stopPropagation();"
                                style="background: none; border: none; color: white; cursor: pointer; font-size: 14px; padding: 0; line-height: 1;">✕</button>
                    </span>
                `);
            }

            // Search chip
            const searchFilter = document.getElementById('expandedSearchFilter')?.value;
            if (searchFilter) {
                chips.push(`
                    <span style="background: linear-gradient(135deg, #4facfe 0%, #00f2fe 100%); color: white; padding: 4px 10px; border-radius: 12px; font-size: 11px; display: inline-flex; align-items: center; gap: 5px;">
                        🔍 "${searchFilter}"
                        <button onclick="document.getElementById('expandedSearchFilter').value=''; applyExpandedChartFilters(); event.stopPropagation();"
                                style="background: none; border: none; color: white; cursor: pointer; font-size: 14px; padding: 0; line-height: 1;">✕</button>
                    </span>
                `);
            }

            container.innerHTML = chips.join('');
        }

        // Close dropdown when clicking outside
        document.addEventListener('click', function(event) {
            const dropdown = document.getElementById('expandedPlayerDropdown');
            const button = document.getElementById('expandedPlayerButton');
            if (dropdown && button && !dropdown.contains(event.target) && !button.contains(event.target)) {
                dropdown.style.display = 'none';
            }
        });

        // Make all charts expandable after they're created
        function initializeExpandableCharts() {
            makeChartExpandable('dropsPerDayChart', '📊 Drops Over Time');
            makeChartExpandable('topItemsChart', '🏆 Most Valuable Drops');
            makeChartExpandable('playerActivityChart', '👥 Player Activity');
            makeChartExpandable('valueLeaderboardChart', '💰 Drop Value Leaderboard');
            makeChartExpandable('monthComparisonChart', '📆 Monthly Comparison');
        }

        function generateKeyStats(drops) {
            // Total drops
            document.getElementById('totalDrops').textContent = drops.length.toLocaleString();

            // Total value looted
            const totalValue = drops.reduce((sum, d) => sum + (d.value || 0), 0);
            document.getElementById('totalValueLooted').textContent = formatGP(totalValue) + ' gp';

            // Unique players
            const uniquePlayers = new Set(drops.map(d => d.player));
            document.getElementById('uniquePlayers').textContent = uniquePlayers.size;

            // Tiles completed
            const tilesCompleted = drops.filter(d => d.tileCompleted).length;
            document.getElementById('tilesCompleted').textContent = tilesCompleted.toLocaleString();

            // Most active day
            const dayCount = {};
            drops.forEach(d => {
                const dateStr = d.timestamp.toISOString().split('T')[0];
                dayCount[dateStr] = (dayCount[dateStr] || 0) + 1;
            });
            const mostActiveDay = Object.entries(dayCount).sort((a, b) => b[1] - a[1])[0];
            if (mostActiveDay) {
                const date = new Date(mostActiveDay[0]);
                document.getElementById('mostActiveDay').textContent = `${date.toLocaleDateString()} (${mostActiveDay[1]} drops)`;
            }

            // Best month
            const monthCount = {};
            const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
            drops.forEach(d => {
                const monthKey = `${d.timestamp.getFullYear()}-${String(d.timestamp.getMonth() + 1).padStart(2, '0')}`;
                monthCount[monthKey] = (monthCount[monthKey] || 0) + 1;
            });
            const bestMonth = Object.entries(monthCount).sort((a, b) => b[1] - a[1])[0];
            if (bestMonth) {
                const [year, month] = bestMonth[0].split('-');
                document.getElementById('bestMonth').textContent = `${monthNames[parseInt(month) - 1]} ${year} (${bestMonth[1]} drops)`;
            }
        }

        // Renders the combined Day x Hour activity heatmap as a plain HTML/CSS grid
        // (not a Chart.js canvas) into #activityHeatmapGrid. Replaces the old separate
        // "Activity by Day of Week" and "Activity by Hour of Day" bar charts — a single
        // 7x24 grid can actually show something like "busiest Saturday evenings",
        // which two independent 1-D breakdowns can't distinguish from e.g. Tuesday mornings.
        function renderActivityHeatmapGrid(drops) {
            const container = document.getElementById('activityHeatmapGrid');
            if (!container) return;

            const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
            const dayNamesFull = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

            // counts[day][hour]
            const counts = Array.from({ length: 7 }, () => Array(24).fill(0));
            drops.forEach(d => {
                counts[d.timestamp.getDay()][d.timestamp.getHours()]++;
            });

            const maxCount = Math.max(1, ...counts.flat());

            // Find the single busiest cell for the summary callout
            let best = { day: 0, hour: 0, count: 0 };
            counts.forEach((row, day) => row.forEach((count, hour) => {
                if (count > best.count) best = { day, hour, count };
            }));

            const summary = document.getElementById('heatmapSummary');
            if (summary) {
                summary.textContent = best.count > 0
                    ? `🔥 Most active: ${dayNamesFull[best.day]}s around ${formatHourLabel(best.hour)} (${best.count} drops)`
                    : '';
            }

            // Header row (hour labels, shown every 3 hours to avoid clutter)
            let html = `<div class="heatmap-row"><div class="heatmap-day-label"></div>`;
            for (let h = 0; h < 24; h++) {
                html += `<div class="heatmap-hour-label">${h % 3 === 0 ? formatHourLabel(h).replace(' ', '') : ''}</div>`;
            }
            html += `</div>`;

            dayLabels.forEach((dayLabel, day) => {
                html += `<div class="heatmap-row"><div class="heatmap-day-label">${dayLabel}</div>`;
                for (let h = 0; h < 24; h++) {
                    const count = counts[day][h];
                    const intensity = count / maxCount;
                    const bg = count === 0 ? 'rgba(139,105,20,0.08)' : `rgba(205, 139, 45, ${0.15 + intensity * 0.85})`;
                    const cellLabel = `${dayNamesFull[day]} ${formatHourLabel(h)}: ${count} drop${count === 1 ? '' : 's'}`;
                    html += `<div class="heatmap-cell" style="background:${bg}" title="${cellLabel}" onclick="openHistoryFromChart({dayOfWeek: ${day}, hour: ${h}})"></div>`;
                }
                html += `</div>`;
            });

            container.innerHTML = html;
        }

        function generatePlayerActivityChart(drops) {
            const ctx = document.getElementById('playerActivityChart').getContext('2d');

            const playerCounts = {};
            drops.forEach(d => {
                playerCounts[d.player] = (playerCounts[d.player] || 0) + 1;
            });

            const sortedPlayers = Object.entries(playerCounts)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 10); // Top 10 players

            if (analyticsCharts.playerActivity) analyticsCharts.playerActivity.destroy();

            analyticsCharts.playerActivity = new Chart(ctx, {
                type: 'bar',
                data: {
                    labels: sortedPlayers.map(p => p[0]),
                    datasets: [{
                        label: 'Drops',
                        data: sortedPlayers.map(p => p[1]),
                        backgroundColor: '#4CAF50',
                        borderColor: '#2d7a2f',
                        borderWidth: 2
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: true,
                    indexAxis: 'y',
                    plugins: {
                        legend: { display: false }
                    },
                    scales: {
                        x: {
                            beginAtZero: true,
                            ticks: { stepSize: 1 }
                        }
                    },
                    onHover: (event, elements) => {
                        if (event.native) event.native.target.style.cursor = elements.length ? 'pointer' : 'default';
                    },
                    onClick: (event, elements, chart) => {
                        if (!elements.length) return;
                        const player = chart.data.labels[elements[0].index];
                        openHistoryFromChart({ player: player });
                    }
                }
            });
        }

        // Format a raw GP number as a short string, e.g. 450300000 -> "450.3M"
        function formatGP(value) {
            const abs = Math.abs(value);
            if (abs >= 1000000000) return (value / 1000000000).toFixed(2) + 'B';
            if (abs >= 1000000) return (value / 1000000).toFixed(1) + 'M';
            if (abs >= 1000) return (value / 1000).toFixed(0) + 'K';
            return value.toLocaleString();
        }

        function generateValueLeaderboardChart(drops) {
            const canvas = document.getElementById('valueLeaderboardChart');
            if (!canvas) return;
            const ctx = canvas.getContext('2d');

            // Sum drop value per player
            const playerValues = {};
            drops.forEach(d => {
                playerValues[d.player] = (playerValues[d.player] || 0) + (d.value || 0);
            });

            const sortedPlayers = Object.entries(playerValues)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 10); // Top 10 players

            if (analyticsCharts.valueLeaderboard) analyticsCharts.valueLeaderboard.destroy();

            analyticsCharts.valueLeaderboard = new Chart(ctx, {
                type: 'bar',
                data: {
                    labels: sortedPlayers.map(p => p[0]),
                    datasets: [{
                        label: 'Total Value Looted (GP)',
                        data: sortedPlayers.map(p => p[1]),
                        backgroundColor: '#cd8b2d',
                        borderColor: '#8B6914',
                        borderWidth: 2
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: true,
                    indexAxis: 'y',
                    plugins: {
                        legend: { display: false },
                        tooltip: {
                            callbacks: {
                                label: (context) => `${formatGP(context.parsed.x)} gp`
                            }
                        }
                    },
                    scales: {
                        x: {
                            beginAtZero: true,
                            ticks: {
                                callback: (value) => formatGP(value)
                            }
                        }
                    },
                    onHover: (event, elements) => {
                        if (event.native) event.native.target.style.cursor = elements.length ? 'pointer' : 'default';
                    },
                    onClick: (event, elements, chart) => {
                        if (!elements.length) return;
                        const player = chart.data.labels[elements[0].index];
                        openHistoryFromChart({ player: player });
                    }
                }
            });
        }

        // Reusable value-tier styling (mirrors the drilldown panel's row colours) so the
        // loot table's badges look consistent with the ones you see after clicking through.
        function lootValueTierStyle(value, isCL) {
            if (isCL)                return { border: '#2E7D32', bg: '#E8F5E9', color: '#2E7D32' };
            if (value >= 10_000_000) return { border: '#F9A825', bg: '#FFF8E1', color: '#F57F17' };
            if (value >= 1_000_000)  return { border: '#7B1FA2', bg: '#F3E5F5', color: '#6A1B9A' };
            if (value >= 100_000)    return { border: '#1565C0', bg: '#E3F2FD', color: '#1565C0' };
            return { border: '#bbb', bg: '#f5f5f5', color: '#666' };
        }

        let _lootTableExpandOpen = false;

        function switchLootTableView(mode) {
            _lootTableViewMode = mode;
            document.getElementById('lootTableViewEveryone').classList.toggle('active', mode === 'everyone');
            document.getElementById('lootTableViewByPlayer').classList.toggle('active', mode === 'byPlayer');
            document.getElementById('lootTableViewEveryoneExpanded').classList.toggle('active', mode === 'everyone');
            document.getElementById('lootTableViewByPlayerExpanded').classList.toggle('active', mode === 'byPlayer');
            renderLootValueTable(_lootTableDrops, 'lootValueTableWrap', 'lootValueTableMeta');
            if (_lootTableExpandOpen) renderLootValueTable(_lootTableDrops, 'lootValueTableWrapExpanded', 'lootValueTableMetaExpanded');
        }

        // Called alongside the other generate*Chart functions with the same filtered drop set
        // (already scoped to Current Bingo / All Time and the analytics filter bar) — cached so
        // the Everyone / By Player toggle (and the expand modal) can re-render instantly without
        // a refetch.
        function generateLootValueTable(drops) {
            _lootTableDrops = drops;
            renderLootValueTable(drops, 'lootValueTableWrap', 'lootValueTableMeta');
            if (_lootTableExpandOpen) renderLootValueTable(drops, 'lootValueTableWrapExpanded', 'lootValueTableMetaExpanded');
        }

        // Opens a big modal version of the loot table — same data, same view-mode toggle, just
        // full-size with nothing capped (the inline card view is unlimited too, this is purely
        // about screen real estate, same as expanding one of the Chart.js charts).
        function openLootTableExpand() {
            _lootTableExpandOpen = true;
            document.getElementById('lootTableExpandModal').classList.add('active');
            renderLootValueTable(_lootTableDrops, 'lootValueTableWrapExpanded', 'lootValueTableMetaExpanded');
        }

        function closeLootTableExpand() {
            _lootTableExpandOpen = false;
            document.getElementById('lootTableExpandModal').classList.remove('active');
        }

        // ── Gear Contribution (👑 Boss/Raid Uniques vs ⚔️ Rune-tier+ PvM Gear) ──
        // See js/gear-data.js for what each list actually counts and why they're
        // separate definitions rather than one. Reuses the same deduped drop set
        // (loot + collection_log pairs already collapsed) as the rest of Analytics.

        const GEAR_LIST_DESCRIPTIONS = {
            boss_unique: 'The actual chase items - twisted bow, scythe, DT2 weapons, GWD sets, boss-exclusive rings, plus shared PvM tools (Dragon pickaxe, Granite hammer). Excludes anything that\'s just GE-buyable/craftable, even if it happens to drop from a boss\'s junk table too.',
            tier: 'Any rune-tier-or-better weapon, armour, or shield from a real PvM drop (not a shop, clue casket, or minigame reward) - no value cutoff, and no jewelry or ammo in this list.'
        };

        function switchGearContributionList(mode) {
            _gearContributionListMode = mode;
            document.getElementById('gearListBtnBossUnique').classList.toggle('active', mode === 'boss_unique');
            document.getElementById('gearListBtnTier').classList.toggle('active', mode === 'tier');
            renderGearContributionList();
        }

        // Called alongside the other generate*Chart functions with the same filtered drop set.
        function renderGearContribution(drops) {
            _gearContributionDrops = drops;
            renderGearContributionList();
        }

        function renderGearContributionList() {
            const container = document.getElementById('gearContributionContent');
            const descEl = document.getElementById('gearContributionDescription');
            if (!container) return;
            descEl.textContent = GEAR_LIST_DESCRIPTIONS[_gearContributionListMode];

            const isBossUnique = _gearContributionListMode === 'boss_unique';
            const classify = isBossUnique
                ? (d => GearData.getBossUniqueInfo(d.item))
                : (d => (GearData.isTierGear(d.item) ? {} : null));

            const byPlayer = {}; // player -> { count, value, items: { itemName -> { count, value, source } } }
            _gearContributionDrops.forEach(d => {
                const info = classify(d);
                if (!info) return;
                // A single drop event can be a stack ("3x Echo crystal") - quantity defaults to 1
                // for older docs saved before quantity tracking existed (run !backfill_rarity to
                // fill those in retroactively).
                const qty = d.quantity || 1;
                const p = (byPlayer[d.player] = byPlayer[d.player] || { count: 0, value: 0, items: {} });
                p.count += qty;
                p.value += d.value || 0;
                const itemEntry = (p.items[d.item] = p.items[d.item] || { count: 0, value: 0, source: info.source });
                itemEntry.count += qty;
                itemEntry.value += d.value || 0;
            });

            const leaderboard = Object.entries(byPlayer)
                .map(([player, stats]) => ({ player, ...stats }))
                .sort((a, b) => b.count - a.count);

            if (leaderboard.length === 0) {
                container.innerHTML = '<div style="text-align: center; color: #666; padding: 40px;">No matching gear drops in this range yet.</div>';
                return;
            }

            const rowClass = (i) => i === 0 ? 'rank-gold' : i === 1 ? 'rank-silver' : i === 2 ? 'rank-bronze' : '';
            const totalCount = leaderboard.reduce((sum, e) => sum + e.count, 0);
            const totalValue = leaderboard.reduce((sum, e) => sum + e.value, 0);

            let rows = '';
            leaderboard.forEach((entry, i) => {
                const detailId = `gearDetail_${i}`;
                const itemRows = Object.entries(entry.items)
                    .sort((a, b) => b[1].count - a[1].count)
                    .map(([name, stats]) => `
                        <tr>
                            <td style="padding:5px 10px;">${name}${stats.source ? ` <span style="color:#888;font-size:11px;">(${stats.source})</span>` : ''}</td>
                            <td style="padding:5px 10px;text-align:center;">${stats.count}</td>
                            <td style="padding:5px 10px;text-align:right;">${stats.value > 0 ? formatGP(stats.value) + ' gp' : '-'}</td>
                        </tr>`).join('');

                rows += `
                    <tr class="${rowClass(i)}" onclick="toggleGearDetail('${detailId}')" style="cursor:pointer;">
                        <td>${entry.player}</td>
                        <td>${entry.count}</td>
                        <td>${formatGP(entry.value)} gp</td>
                    </tr>
                    <tr id="${detailId}" hidden>
                        <td colspan="3" style="background:rgba(0,0,0,0.03);padding:8px 12px;">
                            <table style="width:100%;border-collapse:collapse;font-size:12px;">
                                <thead><tr style="color:#888;text-align:left;">
                                    <th style="padding:5px 10px;">Item</th>
                                    <th style="padding:5px 10px;text-align:center;">Count</th>
                                    <th style="padding:5px 10px;text-align:right;">Value</th>
                                </tr></thead>
                                <tbody>${itemRows}</tbody>
                            </table>
                        </td>
                    </tr>`;
            });

            container.innerHTML = `
                <div style="font-size:11px;color:#a89878;margin-bottom:8px;">Click a row to see which items count towards it</div>
                <table class="boss-contribution-table">
                    <thead>
                        <tr><th>Player</th><th>Gear Items</th><th>Total Value</th></tr>
                    </thead>
                    <tbody>
                        ${rows}
                        <tr class="rank-total">
                            <td>Total</td>
                            <td>${totalCount}</td>
                            <td>${formatGP(totalValue)} gp</td>
                        </tr>
                    </tbody>
                </table>
            `;
        }

        window.toggleGearDetail = function (id) {
            const el = document.getElementById(id);
            if (el) el.hidden = !el.hidden;
        };

        function renderLootValueTable(drops, wrapId, metaId) {
            const wrap = document.getElementById(wrapId);
            const meta = document.getElementById(metaId);
            if (!wrap) return;

            // Loot only — drops with an actual GE value. Collection Log completions for
            // untradeable items (or ones the price lookup missed) carry no GP value at all, and
            // showing those in a table titled "by value" just fills it with meaningless "no
            // value" rows. This is a different, narrower count than "Most Dropped Items" /
            // "Total Drops by Player" on purpose — those count every drop event, this counts loot.
            const valued = drops.filter(d => (d.value || 0) > 0).sort((a, b) => (b.value || 0) - (a.value || 0));

            if (valued.length === 0) {
                meta.textContent = '';
                wrap.innerHTML = '<div style="text-align:center;padding:30px;color:#888;">No valued drops match the current filters.</div>';
                return;
            }

            const rowHtml = (d, showPlayer) => {
                const v = d.value || 0;
                const isCL = d.drop_type === 'collection_log';
                const tier = lootValueTierStyle(v, isCL);
                const dateStr = d.timestamp.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
                const clTag = isCL ? `<span style="background:#2E7D32;color:white;padding:1px 6px;border-radius:10px;font-size:10px;font-weight:bold;margin-left:5px;">CL</span>` : '';
                return `<tr style="border-left:4px solid ${tier.border};">
                    ${showPlayer ? `<td style="padding:7px 10px;white-space:nowrap;"><span style="background:#2c1810;color:#ffcc33;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:bold;">${d.player}</span></td>` : ''}
                    <td style="padding:7px 10px;">${d.item}${clTag}</td>
                    <td style="padding:7px 10px;text-align:right;white-space:nowrap;"><span style="background:${tier.bg};color:${tier.color};border:1px solid ${tier.border}40;padding:1px 8px;border-radius:10px;font-size:11px;font-weight:bold;">${formatGP(v)} gp</span></td>
                    <td style="padding:7px 10px;color:#999;font-size:11px;white-space:nowrap;">${dateStr}</td>
                </tr>`;
            };

            const tableOpen = (showPlayer) => `<table style="width:100%;border-collapse:collapse;font-size:13px;">
                <thead style="position:sticky;top:0;background:#2c1810;color:#ffcc33;">
                    <tr>
                        ${showPlayer ? '<th style="padding:8px 10px;text-align:left;">Player</th>' : ''}
                        <th style="padding:8px 10px;text-align:left;">Item</th>
                        <th style="padding:8px 10px;text-align:right;">Value</th>
                        <th style="padding:8px 10px;text-align:left;">Date</th>
                    </tr>
                </thead>
                <tbody>`;
            const tableClose = '</tbody></table>';

            const totalValue = valued.reduce((sum, d) => sum + (d.value || 0), 0);

            if (_lootTableViewMode === 'everyone') {
                meta.innerHTML = `<strong style="color:#cd8b2d;">${valued.length}</strong> valued drop${valued.length !== 1 ? 's' : ''} &nbsp;·&nbsp; Total: <strong>${formatGP(totalValue)} gp</strong>`;
                wrap.innerHTML = tableOpen(true) + valued.map(d => rowHtml(d, true)).join('') + tableClose;
            } else {
                // Group by player, order players by their combined value (richest first)
                const byPlayer = {};
                valued.forEach(d => { (byPlayer[d.player] = byPlayer[d.player] || []).push(d); });
                const players = Object.keys(byPlayer).sort((a, b) =>
                    byPlayer[b].reduce((s, d) => s + (d.value || 0), 0) - byPlayer[a].reduce((s, d) => s + (d.value || 0), 0)
                );

                meta.innerHTML = `<strong style="color:#cd8b2d;">${players.length}</strong> player${players.length !== 1 ? 's' : ''} &nbsp;·&nbsp; Total: <strong>${formatGP(totalValue)} gp</strong>`;

                wrap.innerHTML = players.map(player => {
                    const rows = byPlayer[player];
                    const playerTotal = rows.reduce((s, d) => s + (d.value || 0), 0);
                    return `<div style="margin-bottom:4px;">
                        <div style="background:#f4ecdc;padding:6px 10px;font-weight:bold;color:#2c1810;font-size:13px;display:flex;justify-content:space-between;position:sticky;top:0;">
                            <span>👤 ${player}</span>
                            <span style="color:#8b6914;">${formatGP(playerTotal)} gp · ${rows.length} drop${rows.length !== 1 ? 's' : ''}</span>
                        </div>
                        ${tableOpen(false) + rows.map(d => rowHtml(d, false)).join('') + tableClose}
                    </div>`;
                }).join('');
            }
        }

        function generateMonthComparisonChart(drops) {
            const ctx = document.getElementById('monthComparisonChart').getContext('2d');

            const monthCounts = {};
            const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

            drops.forEach(d => {
                const monthKey = `${d.timestamp.getFullYear()}-${String(d.timestamp.getMonth() + 1).padStart(2, '0')}`;
                monthCounts[monthKey] = (monthCounts[monthKey] || 0) + 1;
            });

            const sortedMonths = Object.entries(monthCounts)
                .sort((a, b) => a[0].localeCompare(b[0]))
                .slice(-12); // Last 12 months

            const labels = sortedMonths.map(m => {
                const [year, month] = m[0].split('-');
                return `${monthNames[parseInt(month) - 1]} ${year.substring(2)}`;
            });

            // Build label → month key map for drilldown (also stored globally for expanded chart)
            const monthKeyMap = {};
            sortedMonths.forEach(m => {
                const [year, month] = m[0].split('-');
                monthKeyMap[`${monthNames[parseInt(month) - 1]} ${year.substring(2)}`] = m[0];
            });
            window._drilldownMonthMap = monthKeyMap;

            if (analyticsCharts.monthComparison) analyticsCharts.monthComparison.destroy();

            analyticsCharts.monthComparison = new Chart(ctx, {
                type: 'line',
                data: {
                    labels: labels,
                    datasets: [{
                        label: 'Drops',
                        data: sortedMonths.map(m => m[1]),
                        borderColor: '#2196F3',
                        backgroundColor: 'rgba(33, 150, 243, 0.2)',
                        fill: true,
                        tension: 0.4
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: true,
                    plugins: {
                        legend: { display: false }
                    },
                    scales: {
                        y: {
                            beginAtZero: true,
                            ticks: { stepSize: 1 }
                        }
                    },
                    onHover: (event, elements) => {
                        if (event.native) event.native.target.style.cursor = elements.length ? 'pointer' : 'default';
                    },
                    onClick: (event, elements, chart) => {
                        if (!elements.length) return;
                        const label = chart.data.labels[elements[0].index];
                        const monthKey = monthKeyMap[label];
                        if (monthKey) {
                            const [year, month] = monthKey.split('-');
                            const startDate = `${year}-${month}-01`;
                            const lastDay = new Date(parseInt(year), parseInt(month), 0).getDate();
                            const endDate = `${year}-${month}-${String(lastDay).padStart(2, '0')}`;
                            openHistoryFromChart({ dateStart: startDate, dateEnd: endDate });
                        }
                    }
                }
            });
        }

        // Analytics Filter State
        let analyticsSelectedPlayers = []; // Empty = All players

        function toggleAnalyticsPlayerDropdown() {
            const dropdown = document.getElementById('analyticsPlayerDropdown');
            dropdown.style.display = dropdown.style.display === 'none' ? 'block' : 'none';
        }

        // Close dropdown when clicking outside
        document.addEventListener('click', (e) => {
            const dropdown = document.getElementById('analyticsPlayerDropdown');
            const button = document.getElementById('analyticsPlayerButton');
            if (dropdown && button && !dropdown.contains(e.target) && !button.contains(e.target)) {
                dropdown.style.display = 'none';
            }
        });

        function populateAnalyticsPlayerFilter(historyData) {
            const dropdown = document.getElementById('analyticsPlayerDropdown');
            if (!dropdown) return;

            // Get unique players from history
            const allPlayers = new Set();
            historyData.forEach(record => {
                if (record.player) {
                    allPlayers.add(record.player);
                }
            });

            const sortedPlayers = Array.from(allPlayers).sort();

            // Build checkbox list
            let html = '';

            // "All Players" checkbox
            html += `
                <label style="display: flex; align-items: center; padding: 8px 12px; cursor: pointer; border-bottom: 1px solid #eee;">
                    <input type="checkbox"
                           id="analyticsPlayerAll"
                           onchange="toggleAllAnalyticsPlayers(this)"
                           ${analyticsSelectedPlayers.length === 0 ? 'checked' : ''}
                           style="margin-right: 8px;">
                    <span style="color: #333; font-weight: bold;">All Players</span>
                </label>
            `;

            // Individual players
            sortedPlayers.forEach(player => {
                const checked = analyticsSelectedPlayers.length === 0 || analyticsSelectedPlayers.includes(player);
                html += `
                    <label style="display: flex; align-items: center; padding: 8px 12px; cursor: pointer; color: #333;">
                        <input type="checkbox"
                               class="analyticsPlayerCheckbox"
                               value="${player}"
                               onchange="toggleAnalyticsPlayer('${player}')"
                               ${checked ? 'checked' : ''}
                               style="margin-right: 8px;">
                        ${player}
                    </label>
                `;
            });

            dropdown.innerHTML = html;
        }

        function toggleAllAnalyticsPlayers(checkbox) {
            if (checkbox.checked) {
                // Select all
                analyticsSelectedPlayers = [];
                document.querySelectorAll('.analyticsPlayerCheckbox').forEach(cb => {
                    cb.checked = true;
                });
            } else {
                // Deselect all
                analyticsSelectedPlayers = [];
                document.querySelectorAll('.analyticsPlayerCheckbox').forEach(cb => {
                    cb.checked = false;
                });
            }
            updateAnalyticsPlayerButton();
            applyAnalyticsFilters();
        }

function toggleAnalyticsPlayer(player) {
            const allCheckbox = document.getElementById('analyticsPlayerAll');
            const playerCheckbox = document.querySelector(`.analyticsPlayerCheckbox[value="${player}"]`);

            if (analyticsSelectedPlayers.length === 0) {
                // Was "all", now selecting just one player
                if (playerCheckbox && playerCheckbox.checked) {
                    // Player checkbox is checked - select ONLY this player
                    analyticsSelectedPlayers = [player];
                } else {
                    // Player checkbox is unchecked - select everyone EXCEPT this player
                    const checkboxes = document.querySelectorAll('.analyticsPlayerCheckbox');
                    analyticsSelectedPlayers = [];
                    checkboxes.forEach(cb => {
                        if (cb.value !== player) {
                            analyticsSelectedPlayers.push(cb.value);
                        }
                    });
                }
                allCheckbox.checked = false;
            } else {
                // Toggle individual player
                const index = analyticsSelectedPlayers.indexOf(player);
                if (index > -1) {
                    // Player is in list - remove them
                    analyticsSelectedPlayers.splice(index, 1);
                } else {
                    // Player not in list - add them
                    analyticsSelectedPlayers.push(player);
                }

                // Check if all are selected
                const checkboxes = document.querySelectorAll('.analyticsPlayerCheckbox');
                const allSelected = Array.from(checkboxes).every(cb => cb.checked);
                if (allSelected) {
                    analyticsSelectedPlayers = [];
                    allCheckbox.checked = true;
                } else {
                    allCheckbox.checked = false;
                }
            }

            updateAnalyticsPlayerButton();
            applyAnalyticsFilters();
        }

        function updateAnalyticsPlayerButton() {
            const button = document.getElementById('analyticsPlayerButton');
            if (!button) return;

            if (analyticsSelectedPlayers.length === 0) {
                button.textContent = 'All Players';
            } else if (analyticsSelectedPlayers.length === 1) {
                button.textContent = analyticsSelectedPlayers[0];
            } else {
                button.textContent = `${analyticsSelectedPlayers.length} Players Selected`;
            }
        }

        function getAnalyticsFilterChips() {
            const chips = [];

            // Player chips
            if (analyticsSelectedPlayers.length > 0) {
                analyticsSelectedPlayers.forEach(player => {
                    chips.push({
                        type: 'player',
                        label: player,
                        value: player
                    });
                });
            }

            // Type filter
            const typeFilter = document.getElementById('analyticsTypeFilter')?.value;
            if (typeFilter) {
                chips.push({
                    type: 'type',
                    label: typeFilter === 'loot' ? 'Loot Drop' : 'Collection Log',
                    value: typeFilter
                });
            }

            // Value filter
            const valueFilter = document.getElementById('analyticsValueFilter')?.value;
            if (valueFilter && valueFilter !== '0') {
                const valueMil = parseInt(valueFilter) / 1000000;
                chips.push({
                    type: 'value',
                    label: `${valueMil}M+ value`,
                    value: valueFilter
                });
            }

            // Search filter
            const searchFilter = document.getElementById('analyticsSearchFilter')?.value;
            if (searchFilter) {
                chips.push({
                    type: 'search',
                    label: `"${searchFilter}"`,
                    value: searchFilter
                });
            }

            return chips;
        }

        function renderAnalyticsFilterChips() {
            const container = document.getElementById('analyticsAppliedFilters');
            if (!container) return;

            const chips = getAnalyticsFilterChips();

            if (chips.length === 0) {
                container.innerHTML = '';
                return;
            }

            let html = '<div style="font-size: 12px; color: #999; margin-right: 10px;">Active filters:</div>';
            chips.forEach(chip => {
                html += `
                    <span style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; padding: 4px 10px; border-radius: 12px; font-size: 11px; display: inline-flex; align-items: center; gap: 5px;">
                        ${chip.label}
                        <span onclick="removeAnalyticsFilter('${chip.type}', '${chip.value}')"
                              style="cursor: pointer; opacity: 0.8; font-weight: bold;">✕</span>
                    </span>
                `;
            });

            container.innerHTML = html;
        }

        function removeAnalyticsFilter(type, value) {
            switch (type) {
                case 'player':
                    toggleAnalyticsPlayer(value);
                    break;
                case 'type':
                    document.getElementById('analyticsTypeFilter').value = '';
                    break;
                case 'value':
                    document.getElementById('analyticsValueFilter').value = '0';
                    break;
                case 'search':
                    document.getElementById('analyticsSearchFilter').value = '';
                    break;
            }
            applyAnalyticsFilters();
        }

        function applyAnalyticsFilters() {
            renderAnalyticsFilterChips();
            // Reload analytics with filtered data
            loadAnalyticsWithFilters();
        }

async function loadAnalyticsWithFilters() {
            // Get filter values
            const typeFilter = document.getElementById('analyticsTypeFilter')?.value || '';
            const valueFilter = parseInt(document.getElementById('analyticsValueFilter')?.value || '0');
            const searchFilter = document.getElementById('analyticsSearchFilter')?.value.toLowerCase() || '';

            // Build query parameters
            const params = new URLSearchParams({
                limit: 10000
            });

            if (typeFilter) params.append('type', typeFilter);
            if (valueFilter > 0) params.append('minValue', valueFilter);
            if (searchFilter) params.append('search', searchFilter);

            const eventStartDate = getAnalyticsStartDate();
            if (eventStartDate) params.append('start_date', eventStartDate);
            if (typeof BoardsUI !== 'undefined') BoardsUI.applyAnalyticsScope(params);

            try {
                const response = await fetch(`${API_URL}/history?${params}`);
                const data = await response.json();

                let filteredHistory = data.history || [];

                //Process data - convert timestamps to Date objects
                filteredHistory = filteredHistory.map(d => ({
                    ...d,
                    timestamp: new Date(d.timestamp)
                }));

                // Collapse loot/collection_log pairs so drop counts reflect real events
                filteredHistory = dedupeDropsForAnalytics(filteredHistory);

                // Apply player filter (client-side for multi-select)
                if (analyticsSelectedPlayers.length > 0) {
                    filteredHistory = filteredHistory.filter(record =>
                        analyticsSelectedPlayers.includes(record.player)
                    );
                }

                // Get player list and colors
                const players = analyticsSelectedPlayers.length > 0
                    ? analyticsSelectedPlayers
                    : [...new Set(filteredHistory.map(r => r.player))];

                const playerColors = assignPlayerColors(players);

                // Update multi-player charts
                updateDropsOverTimeChart(filteredHistory, players, playerColors);
                updateTopItemsChart(filteredHistory, players, playerColors);
                renderActivityHeatmapGrid(filteredHistory);

                // Update other charts
                generateKeyStats(filteredHistory);
                generatePlayerActivityChart(filteredHistory);
                generateValueLeaderboardChart(filteredHistory);
                generateLootValueTable(filteredHistory);
                generateMonthComparisonChart(filteredHistory);

            } catch (error) {
                console.error('Failed to load analytics:', error);
            }
        }

        async function cleanupDeathMarkdown() {
            if (!isAdmin) {
                alert('Admin access required!');
                return;
            }

            if (!confirm('Clean markdown links from all death records in database?\n\nThis will fix old data that has [NPC Name](url) format.')) {
                return;
            }

            try {
                const response = await fetch(`${API_URL}/deaths/cleanup-markdown`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: sessionStorage.getItem('adminPassword') })
                });

                const result = await response.json();

                if (response.ok && result.success) {
                    alert(`✅ Cleanup complete!\n\nUpdated: ${result.updated} records\nTotal checked: ${result.total_checked}`);
                    // Reload deaths to show cleaned data
                    loadDeathStats();
                } else {
                    alert(`❌ Cleanup failed: ${result.error || 'Unknown error'}`);
                }
            } catch (error) {
                console.error('Cleanup error:', error);
                alert(`❌ Failed to clean death data: ${error.message}`);
            }
        }


        function updateDropsOverTimeChart(historyData, players, playerColors) {
            const ctx = document.getElementById('dropsPerDayChart').getContext('2d');

            // Get last 30 days
            const last30Days = [];
            const today = new Date();

            for (let i = 29; i >= 0; i--) {
                const date = new Date(today);
                date.setDate(today.getDate() - i);
                const dateStr = date.toISOString().split('T')[0];
                last30Days.push(dateStr);
            }

            const labels = last30Days.map(d => {
                const date = new Date(d + 'T12:00:00');
                return `${date.getMonth() + 1}/${date.getDate()}`;
            });

            // Build label → date string map for drilldown (also stored globally for expanded chart)
            const dateMap = {};
            last30Days.forEach(d => {
                const date = new Date(d + 'T12:00:00');
                dateMap[`${date.getMonth() + 1}/${date.getDate()}`] = d;
            });
            window._drilldownDateMap = dateMap;

            // Create datasets for each player
            const datasets = players.map(player => {
                const dayCounts = {};
                last30Days.forEach(d => dayCounts[d] = 0);

                historyData.forEach(drop => {
                    if (drop.player === player) {
                        const dateStr = drop.timestamp.toISOString().split('T')[0];
                        if (dayCounts.hasOwnProperty(dateStr)) {
                            dayCounts[dateStr]++;
                        }
                    }
                });

                const data = last30Days.map(d => dayCounts[d]);
                const color = playerColors[player] || '#cd8b2d';

                return {
                    label: player,
                    data: data,
                    borderColor: color,
                    backgroundColor: color + '33',
                    fill: false,
                    tension: 0.4,
                    pointRadius: 3,
                    pointHoverRadius: 5
                };
            });

            if (analyticsCharts.dropsPerDay) analyticsCharts.dropsPerDay.destroy();

            analyticsCharts.dropsPerDay = new Chart(ctx, {
                type: 'line',
                data: {
                    labels: labels,
                    datasets: datasets
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: true,
                    plugins: {
                        legend: {
                            display: players.length > 1,
                            position: 'top',
                            labels: {
                                boxWidth: 12,
                                font: { size: 10 }
                            }
                        },
                        title: {
                            display: true,
                            text: 'Drops Over Time (Last 30 Days)',
                            font: { size: 14, weight: 'bold' }
                        }
                    },
                    scales: {
                        y: {
                            beginAtZero: true,
                            ticks: { stepSize: 1 }
                        }
                    },
                    onHover: (event, elements) => {
                        if (event.native) event.native.target.style.cursor = elements.length ? 'pointer' : 'default';
                    },
                    onClick: (event, elements, chart) => {
                        if (!elements.length) return;
                        const label = chart.data.labels[elements[0].index];
                        const dateStr = dateMap[label];
                        if (dateStr) openHistoryFromChart({ dateStart: dateStr, dateEnd: dateStr });
                    }
                }
            });
        }

        function updateTopItemsChart(historyData, players, playerColors) {
            const ctx = document.getElementById('topItemsChart').getContext('2d');

            if (players.length === 1) {
                const itemCounts = {};
                historyData.forEach(d => {
                    if (d.player === players[0]) {
                        itemCounts[d.item] = (itemCounts[d.item] || 0) + 1;
                    }
                });

                const sortedItems = Object.entries(itemCounts)
                    .sort((a, b) => b[1] - a[1])
                    .slice(0, 10);

                if (analyticsCharts.topItems) analyticsCharts.topItems.destroy();

                analyticsCharts.topItems = new Chart(ctx, {
                    type: 'doughnut',
                    data: {
                        labels: sortedItems.map(i => i[0]),
                        datasets: [{
                            data: sortedItems.map(i => i[1]),
                            backgroundColor: [
                                '#FFD700', '#C0C0C0', '#CD7F32', '#4CAF50', '#2196F3',
                                '#FF9800', '#9C27B0', '#E91E63', '#00BCD4', '#8BC34A'
                            ],
                            borderColor: '#8B6914',
                            borderWidth: 2
                        }]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: true,
                        plugins: {
                            legend: {
                                position: 'right',
                                labels: {
                                    boxWidth: 15,
                                    font: { size: 11 }
                                }
                            },
                            title: {
                                display: true,
                                text: `Top Items - ${players[0]}`,
                                font: { size: 14, weight: 'bold' }
                            }
                        },
                        onHover: (event, elements) => {
                            if (event.native) event.native.target.style.cursor = elements.length ? 'pointer' : 'default';
                        },
                        onClick: (event, elements, chart) => {
                            if (!elements.length) return;
                            const itemName = chart.data.labels[elements[0].index];
                            openHistoryFromChart({ itemSearch: itemName });
                        }
                    }
                });
            } else {
                const playerDropCounts = {};
                players.forEach(player => {
                    playerDropCounts[player] = historyData.filter(d => d.player === player).length;
                });

                const sortedPlayers = Object.entries(playerDropCounts)
                    .sort((a, b) => b[1] - a[1]);

                const colors = sortedPlayers.map(([player]) => playerColors[player] || '#cd8b2d');

                if (analyticsCharts.topItems) analyticsCharts.topItems.destroy();

                analyticsCharts.topItems = new Chart(ctx, {
                    type: 'doughnut',
                    data: {
                        labels: sortedPlayers.map(p => p[0]),
                        datasets: [{
                            data: sortedPlayers.map(p => p[1]),
                            backgroundColor: colors,
                            borderColor: '#8B6914',
                            borderWidth: 2
                        }]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: true,
                        plugins: {
                            legend: {
                                position: 'right',
                                labels: {
                                    boxWidth: 15,
                                    font: { size: 11 }
                                }
                            },
                            title: {
                                display: true,
                                text: 'Total Drops by Player',
                                font: { size: 14, weight: 'bold' }
                            }
                        },
                        onHover: (event, elements) => {
                            if (event.native) event.native.target.style.cursor = elements.length ? 'pointer' : 'default';
                        },
                        onClick: (event, elements, chart) => {
                            if (!elements.length) return;
                            const player = chart.data.labels[elements[0].index];
                            openHistoryFromChart({ player: player });
                        }
                    }
                });
            }
        }


        function assignPlayerColors(players) {
            const colors = [
                '#667eea', '#764ba2', '#f093fb', '#4facfe',
                '#43e97b', '#fa709a', '#fee140', '#30cfd0',
                '#a8edea', '#fed6e3', '#c471f5', '#fa71cd'
            ];

            const colorMap = {};
            players.forEach((player, index) => {
                colorMap[player] = colors[index % colors.length];
            });

            return colorMap;
        }

        // Helper function to clean markdown links from Dink messages
        function cleanMarkdownLinks(text) {
            if (!text) return text;

            // Convert markdown links [text](url) to just the text
            // Regex: \[([^\]]+)\]\([^\)]+\)
            return text.replace(/\[([^\]]+)\]\([^\)]+\)/g, '$1');
        }


        // ===========================
        // ENHANCED DEATH TRACKING
        // ===========================

        function openDeathsModal() {
            document.getElementById('deathsModal').classList.add('active');
            loadDeathStats();
        }

        function closeDeathsModal() {
            document.getElementById('deathsModal').classList.remove('active');
        }

        async function loadDeathStats() {
            const loadingDiv = document.getElementById('deathsLoading');
            const contentDiv = document.getElementById('deathsContent');

            loadingDiv.style.display = 'block';
            contentDiv.style.display = 'none';

            try {
                // Fetch player deaths, NPC deaths, AND player-NPC breakdown
                const [playerResponse, npcResponse, playerNpcResponse] = await Promise.all([
                    fetch(`${API_URL}/deaths${analyticsScopeQ()}`),
                    fetch(`${API_URL}/deaths/by-npc${analyticsScopeQ()}`),
                    fetch(`${API_URL}/deaths/by-player-npc${analyticsScopeQ()}`)  // ⭐ NEW ENDPOINT
                ]);

                if (!playerResponse.ok) {
                    throw new Error('Failed to fetch death statistics');
                }

                const playerData = await playerResponse.json();
                const npcData = npcResponse.ok ? await npcResponse.json() : { npc_stats: [] };
                const playerNpcData = playerNpcResponse.ok ? await playerNpcResponse.json() : { player_npc_deaths: {} };  // ⭐ NEW DATA

                // Update total deaths
                document.getElementById('totalDeathsCount').textContent = playerData.total_deaths.toLocaleString();

                // Build player stats HTML
                const playerStatsDiv = document.getElementById('deathPlayerStats');

                if (playerData.player_stats.length === 0) {
                    playerStatsDiv.innerHTML = '<div style="text-align: center; padding: 40px; color: #666;">No deaths recorded yet!</div>';
                } else {
                    let html = '<div style="display: grid; gap: 15px;">';

                    playerData.player_stats.forEach((player, index) => {
                        const rank = index + 1;
                        const medal = rank === 1 ? '🥇' : rank === 2 ? '🥈' : rank === 3 ? '🥉' : '';
                        const rankClass = rank <= 3 ? `rank-${rank}` : '';

                        // Format last death date
                        let lastDeathText = '';
                        if (player.last_death) {
                            const date = new Date(player.last_death);
                            const now = new Date();
                            const diffMs = now - date;
                            const diffMins = Math.floor(diffMs / 60000);
                            const diffHours = Math.floor(diffMs / 3600000);
                            const diffDays = Math.floor(diffMs / 86400000);

                            if (diffMins < 60) {
                                lastDeathText = `${diffMins} minute${diffMins !== 1 ? 's' : ''} ago`;
                            } else if (diffHours < 24) {
                                lastDeathText = `${diffHours} hour${diffHours !== 1 ? 's' : ''} ago`;
                            } else {
                                lastDeathText = `${diffDays} day${diffDays !== 1 ? 's' : ''} ago`;
                            }
                        }

                        // ⭐ UPDATED: Get player's nemesis with EXACT death count
                        let nemesisHtml = '';
                        if (playerNpcData.player_npc_deaths && playerNpcData.player_npc_deaths[player.player]) {
                            // Get all NPCs this player died to, sorted by death count
                            const playerNpcs = Object.entries(playerNpcData.player_npc_deaths[player.player])
                                .sort((a, b) => b[1] - a[1]);  // Sort by death count descending

                            if (playerNpcs.length > 0) {
                                const [nemesisNpc, nemesisDeaths] = playerNpcs[0];  // Get #1 deadliest
                                const cleanNemesisNpc = cleanMarkdownLinks(nemesisNpc);
                                nemesisHtml = `<div style="font-size: 12px; color: #8B0000; margin-top: 3px;">
                                    💀 Nemesis: ${cleanNemesisNpc} (${nemesisDeaths} death${nemesisDeaths !== 1 ? 's' : ''})
                                </div>`;
                            }
                        }

                        // Last death NPC
                        let lastNpcHtml = '';
                        if (player.last_npc) {
                            // Clean up NPC display
                            let npcDisplay = cleanMarkdownLinks(player.last_npc);

                            // If it's Unknown or %NPC%, style it differently
                            if (npcDisplay === 'Unknown' || npcDisplay === '%NPC%') {
                                npcDisplay = '<span style="color: #999; font-style: italic;">Unknown cause</span>';
                            }

                            lastNpcHtml = `<div style="font-size: 12px; color: #666; margin-top: 3px;">
                                ⚔️ Last death: ${npcDisplay}${lastDeathText ? ` (${lastDeathText})` : ''}
                            </div>`;
                        } else if (lastDeathText) {
                            lastNpcHtml = `<div style="font-size: 12px; color: #666; margin-top: 3px;">
                                ⏱️ Last death: ${lastDeathText}
                            </div>`;
                        }

                        html += `
                            <div style="background: ${rankClass ? 'linear-gradient(135deg, rgba(139,0,0,0.1) 0%, rgba(107,0,0,0.05) 100%)' : 'rgba(0,0,0,0.03)'};
                                        padding: 20px;
                                        border-radius: 8px;
                                        border-left: 4px solid ${rank === 1 ? '#FFD700' : rank === 2 ? '#C0C0C0' : rank === 3 ? '#CD7F32' : '#8B0000'};
                                        display: grid;
                                        grid-template-columns: auto 1fr auto;
                                        align-items: center;
                                        gap: 15px;">

                                <div style="font-size: 32px;">${medal || '💀'}</div>

                                <div>
                                    <div style="font-weight: bold; font-size: 18px; color: #2c1810; margin-bottom: 5px;">
                                        #${rank} ${player.player}
                                    </div>
                                    ${nemesisHtml}
                                    ${lastNpcHtml}
                                </div>

                                <div style="text-align: right;">
                                    <div style="font-size: 28px; font-weight: bold; color: #8B0000;">
                                        ${player.deaths}
                                    </div>
                                    <div style="font-size: 12px; color: #666;">
                                        death${player.deaths !== 1 ? 's' : ''}
                                    </div>
                                </div>
                            </div>
                        `;
                    });

                    html += '</div>';
                    playerStatsDiv.innerHTML = html;
                }

                // Build deadliest bosses section (UNCHANGED)
                const deadliestBossesDiv = document.getElementById('deadliestBosses');

                if (!npcData.npc_stats || npcData.npc_stats.length === 0) {
                    deadliestBossesDiv.innerHTML = '<div style="text-align: center; padding: 40px; color: #666;">No NPC death data available!</div>';
                } else {
                    let bossHtml = '<div style="display: grid; gap: 12px;">';

                    npcData.npc_stats.slice(0, 10).forEach((npc, index) => {
                        const rank = index + 1;
                        const medal = rank === 1 ? '👑' : rank === 2 ? '💀' : rank === 3 ? '⚔️' : `${rank}.`;
                        const barWidth = Math.max(10, (npc.deaths / npcData.npc_stats[0].deaths) * 100);

                        let lastVictimHtml = '';
                        if (npc.last_victim) {
                            let timeAgo = '';
                            if (npc.last_death_time) {
                                const date = new Date(npc.last_death_time);
                                const now = new Date();
                                const diffMs = now - date;
                                const diffMins = Math.floor(diffMs / 60000);
                                const diffHours = Math.floor(diffMs / 3600000);
                                const diffDays = Math.floor(diffMs / 86400000);
                                if (diffMins < 60) {
                                    timeAgo = `${diffMins} min${diffMins !== 1 ? 's' : ''} ago`;
                                } else if (diffHours < 24) {
                                    timeAgo = `${diffHours} hr${diffHours !== 1 ? 's' : ''} ago`;
                                } else {
                                    timeAgo = `${diffDays} day${diffDays !== 1 ? 's' : ''} ago`;
                                }
                            }
                            lastVictimHtml = `<div style="font-size: 11px; color: #8B0000; margin-top: 2px;">🎯 Last killed: ${npc.last_victim}${timeAgo ? ` (${timeAgo})` : ''}</div>`;
                        }

                        bossHtml += `
                            <div style="background: rgba(139,0,0,0.05); padding: 15px; border-radius: 8px; border-left: 4px solid #8B0000;">
                                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                                    <div style="display: flex; align-items: center; gap: 12px; flex: 1;">
                                        <div style="font-size: 20px; min-width: 30px;">${medal}</div>
                                        <div>
                                            <div style="font-weight: bold; font-size: 16px; color: #2c1810;">${cleanMarkdownLinks(npc.npc)}</div>
                                            <div style="font-size: 11px; color: #666; margin-top: 2px;">
                                                ${npc.unique_players} player${npc.unique_players !== 1 ? 's' : ''} killed
                                            </div>
                                            ${lastVictimHtml}
                                        </div>
                                    </div>
                                    <div style="text-align: right;">
                                        <div style="font-size: 24px; font-weight: bold; color: #8B0000;">${npc.deaths}</div>
                                        <div style="font-size: 11px; color: #666;">kills</div>
                                    </div>
                                </div>
                                <div style="background: rgba(139,0,0,0.1); height: 8px; border-radius: 4px; overflow: hidden;">
                                    <div style="background: linear-gradient(90deg, #8B0000 0%, #CD5C5C 100%); height: 100%; width: ${barWidth}%; transition: width 0.5s;"></div>
                                </div>
                            </div>
                        `;
                    });

                    bossHtml += '</div>';
                    deadliestBossesDiv.innerHTML = bossHtml;
                }

                loadingDiv.style.display = 'none';
                contentDiv.style.display = 'block';

            } catch (error) {
                console.error('Error loading death stats:', error);
                loadingDiv.innerHTML = `
                    <div style="text-align: center; padding: 40px;">
                        <div style="font-size: 48px; margin-bottom: 20px;">❌</div>
                        <div style="color: #d32f2f; font-weight: bold; font-size: 18px;">Failed to load death statistics</div>
                        <div style="color: #666; font-size: 14px; margin-top: 10px;">${error.message}</div>
                    </div>
                `;
            }
        }

        // ============================================
        // DEATHS VIEW SWITCHING
        // ============================================

        function switchDeathsView(view) {
            // Update button states
            document.getElementById('deathsViewOverview').classList.toggle('active', view === 'overview');
            document.getElementById('deathsViewBreakdown').classList.toggle('active', view === 'breakdown');

            // Toggle content visibility
            document.getElementById('deathsOverviewContent').style.display = view === 'overview' ? 'grid' : 'none';
            document.getElementById('deathsBreakdownContent').style.display = view === 'breakdown' ? 'block' : 'none';

            // Load breakdown data if switching to that view
            if (view === 'breakdown') {
                loadDeathsBreakdown();
            }
        }

        async function loadDeathsBreakdown() {
            const container = document.getElementById('deathsBreakdownContent');

            // Don't reload if already loaded (unless empty)
            if (container.children.length > 0 && !container.textContent.includes('Loading')) {
                return;
            }

            container.innerHTML = '<div class="loading-message"><div class="loading-spinner"></div><p>Loading death breakdown...</p></div>';

            try {
                const response = await fetch(`${API_URL}/deaths/by-player-npc${analyticsScopeQ()}`);
                const data = await response.json();

                if (!data.player_npc_deaths || Object.keys(data.player_npc_deaths).length === 0) {
                    container.innerHTML = '<div style="text-align: center; padding: 60px; color: #666;">No death data available!</div>';
                    return;
                }

                renderDeathsBreakdown(data.player_npc_deaths);

            } catch (error) {
                console.error('Failed to load deaths breakdown:', error);
                container.innerHTML = '<div style="text-align: center; padding: 60px; color: #8B0000;">❌ Failed to load breakdown data</div>';
            }
        }

        function renderDeathsBreakdown(playerNpcData) {
            const container = document.getElementById('deathsBreakdownContent');

            // Aggregate all NPCs across all players
            const npcTotals = {};
            Object.values(playerNpcData).forEach(npcs => {
                Object.entries(npcs).forEach(([npc, count]) => {
                    npcTotals[npc] = (npcTotals[npc] || 0) + count;
                });
            });

            // Sort NPCs by total deaths
            const sortedNPCs = Object.entries(npcTotals)
                .sort((a, b) => b[1] - a[1]);

            if (sortedNPCs.length === 0) {
                container.innerHTML = '<div style="text-align: center; padding: 60px; color: #666;">No NPC death data found!</div>';
                return;
            }

            // Create accordion-style cards for each NPC
            let html = '<div style="display: grid; gap: 15px;">';

            sortedNPCs.forEach(([npc, totalDeaths]) => {
                const cleanNpc = cleanMarkdownLinks(npc);
                const npcId = `boss-${cleanNpc.replace(/[^a-zA-Z0-9]/g, '')}`;

                // Get all players who died to this NPC
                const playerDeaths = [];
                Object.entries(playerNpcData).forEach(([player, npcs]) => {
                    if (npcs[npc]) {
                        playerDeaths.push({ player, deaths: npcs[npc] });
                    }
                });

                // Sort players by death count
                playerDeaths.sort((a, b) => b.deaths - a.deaths);

                // Create player rankings HTML
                let playersHtml = '<div style="display: grid; gap: 8px; margin-top: 15px;" class="boss-death-players" id="' + npcId + '-players" style="display: none;">';
                playerDeaths.forEach((pd, index) => {
                    const rank = index + 1;
                    const rankIcon = rank === 1 ? '🥇' : rank === 2 ? '🥈' : rank === 3 ? '🥉' : `${rank}.`;

                    playersHtml += `
                        <div style="background: rgba(139,0,0,0.03); padding: 12px; border-radius: 6px; display: flex; justify-content: space-between; align-items: center; border-left: 3px solid ${rank === 1 ? '#FFD700' : rank === 2 ? '#C0C0C0' : rank === 3 ? '#CD7F32' : '#8B0000'};">
                            <div style="display: flex; align-items: center; gap: 12px;">
                                <span style="font-size: 18px; min-width: 30px;">${rankIcon}</span>
                                <span style="font-weight: bold; color: #2c1810;">${pd.player}</span>
                            </div>
                            <div style="text-align: right;">
                                <div style="font-size: 20px; font-weight: bold; color: #8B0000;">${pd.deaths}</div>
                                <div style="font-size: 11px; color: #666;">death${pd.deaths !== 1 ? 's' : ''}</div>
                            </div>
                        </div>
                    `;
                });
                playersHtml += '</div>';

                html += `
                    <div style="background: rgba(139,0,0,0.05); padding: 20px; border-radius: 8px; border-left: 4px solid #8B0000; cursor: pointer;" onclick="toggleBossDeathDetail('${npcId}')">
                        <div style="display: flex; justify-content: space-between; align-items: center;">
                            <div>
                                <div style="font-weight: bold; font-size: 18px; color: #2c1810; margin-bottom: 5px;">
                                    💀 ${cleanNpc}
                                </div>
                                <div style="font-size: 12px; color: #666;">
                                    ${playerDeaths.length} player${playerDeaths.length !== 1 ? 's' : ''} died here • Click to expand
                                </div>
                            </div>
                            <div style="text-align: right;">
                                <div style="font-size: 28px; font-weight: bold; color: #8B0000;">${totalDeaths}</div>
                                <div style="font-size: 12px; color: #666;">total deaths</div>
                            </div>
                        </div>
                        ${playersHtml}
                    </div>
                `;
            });

            html += '</div>';
            container.innerHTML = html;
        }

        function toggleBossDeathDetail(bossId) {
            const playersDiv = document.getElementById(`${bossId}-players`);
            if (playersDiv) {
                const isHidden = playersDiv.style.display === 'none';
                playersDiv.style.display = isHidden ? 'block' : 'none';
            }
        }

        function openTileInfoModal(index) {
            const tile = bingoData.tiles[index];
            const displayName = tile.displayTitle || (tile.items.length > 0 ? tile.items[0] : 'Empty Tile');

            // Build items list HTML
            let itemsHtml = '<ul class="tile-info-list">';
            if (tile.items.length === 0) {
                itemsHtml += '<li style="color: #999;">No items configured</li>';
            } else {
                tile.items.forEach((item, idx) => {
                    if (idx === 0) {
                        itemsHtml += `<li><strong>${item}</strong> (Display item)</li>`;
                    } else {
                        itemsHtml += `<li>${item}</li>`;
                    }
                });
            }
            itemsHtml += '</ul>';
            if (tile.rule) {
                const rule = tile.rule;
                const fmtItem = i => `${i.name}${i.need > 1 ? ` ×${i.need}` : ''}`;
                const lines = {
                    SUM: () => `Collect <strong>${rule.target}</strong> in total from: ${rule.items.join(', ')}`,
                    EACH: () => `Collect <strong>all</strong> of: ${rule.items.map(fmtItem).join(', ')}`,
                    AND_OR: () => `Get <strong>one from every group</strong>: ${rule.groups.map(g => '(' + g.map(fmtItem).join(' or ') + ')').join(' and ')}`,
                    OR_AND: () => `Complete <strong>any one set</strong>: ${rule.options.map(o => '(' + o.map(fmtItem).join(' + ') + ')').join(' or ')}`,
                };
                itemsHtml += `<p style="font-size: 12px; color: #666; margin-top: 10px;"><em>${lines[rule.mode]()}</em></p>`;
                const rp = currentPlayer ? ruleProgressFor(tile, currentPlayer) : null;
                if (rp) itemsHtml += `<p style="font-size: 12px; color: #cd8b2d;"><strong>Your progress: ${rp.have}/${rp.need}</strong></p>`;
            }

            // Build completions HTML
            let completionsHtml = '';
            if (tile.completedBy.length > 0) {
                completionsHtml = '<div class="tile-completions">';
                tile.completedBy.forEach(player => {
                    completionsHtml += `<span class="completion-badge">✓ ${player}</span>`;
                });
                completionsHtml += '</div>';
            } else {
                completionsHtml = '<p style="color: #999; font-style: italic;">Nobody has completed this tile yet!</p>';
            }

            // Generate wiki link (using first item)
            let wikiLinkHtml = '';
            if (tile.items.length > 0) {
                const wikiItemName = tile.items[0].trim().replace(/\s+/g, '_');
                const wikiUrl = `https://oldschool.runescape.wiki/w/${encodeURIComponent(wikiItemName)}`;
                wikiLinkHtml = `
                    <a href="${wikiUrl}" target="_blank" class="wiki-link-btn">
                        📖 View on OSRS Wiki
                    </a>
                `;
            }

            // Build icon HTML
            let iconHtml = '';
            if (tile.items.length > 0) {
                iconHtml = `<img src="https://oldschool.runescape.wiki/images/${encodeURIComponent(tile.items[0].trim().replace(/\s+/g, '_'))}_detail.png"
                                 class="tile-info-icon"
                                 onerror="this.style.display='none'">`;
            }

            // Create modal HTML
            const modalHtml = `
                <div class="modal tile-info-modal" id="tileInfoModal">
                    <div class="modal-content">
                        <button class="close-btn" onclick="closeTileInfoModal()">×</button>

                        <div class="tile-info-header">
                            ${iconHtml}
                            <div class="tile-info-title">
                                <h2>${displayName}</h2>
                                <div class="tile-info-subtitle">Tile #${index + 1} • ${tile.value} points</div>
                            </div>
                        </div>

                        <div class="tile-info-section">
                            <h3>📋 Items</h3>
                            ${itemsHtml}
                            ${tile.items.length > 1 ? `<p style="font-size: 12px; color: #666; margin-top: 10px;"><em>${tile.requireAllItems ? 'All of these items are required to complete this tile' : 'Any of these items will complete this tile'}</em></p>` : ''}
                            ${wikiLinkHtml}
                        </div>

                        <div class="tile-info-section">
                            <h3>✓ Completed By</h3>
                            ${completionsHtml}
                        </div>
                    </div>
                </div>
            `;

            // Remove existing modal if present
            const existingModal = document.getElementById('tileInfoModal');
            if (existingModal) {
                existingModal.remove();
            }

            // Add modal to body
            document.body.insertAdjacentHTML('beforeend', modalHtml);

            // Show modal
            document.getElementById('tileInfoModal').classList.add('active');
        }

        function closeTileInfoModal() {
            const modal = document.getElementById('tileInfoModal');
            if (modal) {
                modal.classList.remove('active');
                setTimeout(() => modal.remove(), 300);
            }
        }

        // KC global state
        let _kcAllData = {};
        let _kcEffortData = {};
        let _kcMode = 'bingo';
        let _kcCurrentData = {};

        // Luck global state
        let _luckData = null;
        let _luckDataAllTime = null;

        async function openKCModal() {
            document.getElementById('kcModal').classList.add('active');
            if (typeof BoardsUI !== 'undefined') BoardsUI.mountStatsScope('kcScopeHost');

            // Show admin controls if admin
            if (isAdmin) {
                document.getElementById('kcAdminControls').style.display = 'block';
            }

            // Show loading state in Overview tab
            const overviewContainer = document.getElementById('kcTabContentOverview');
            if (overviewContainer) {
                overviewContainer.innerHTML = `
                    <div class="loading-message">
                        <div class="loading-spinner"></div>
                        <p>Loading Boss Kill Counts...</p>
                    </div>
                `;
            }

            // Load data
            await loadKCData();

            showKCTab('overview');
        }

        function closeKCModal() {
            document.getElementById('kcModal').classList.remove('active');
        }

        function showKCTab(tab) {
            // Hide all tabs
            document.querySelectorAll('.kc-tab-content').forEach(el => el.style.display = 'none');
            // Only the top-row tabs (kcTabOverview etc.) - sub-toggles inside a tab
            // (Player/Boss View, Drops/Kills) share the .kc-tab style and keep their own state.
            document.querySelectorAll('.kc-tab[id^="kcTab"]').forEach(el => el.classList.remove('active'));

            // Show selected tab
            document.getElementById(`kcTabContent${tab.charAt(0).toUpperCase() + tab.slice(1)}`).style.display = 'block';
            document.getElementById(`kcTab${tab.charAt(0).toUpperCase() + tab.slice(1)}`).classList.add('active');
        }

        function showEffortView(view) {
            // Toggle buttons
            document.getElementById('effortViewPlayer').classList.toggle('active', view === 'player');
            document.getElementById('effortViewBoss').classList.toggle('active', view === 'boss');

            // Toggle content
            document.getElementById('effortPlayerView').style.display = view === 'player' ? 'block' : 'none';
            document.getElementById('effortBossView').style.display = view === 'boss' ? 'block' : 'none';
        }

        async function loadKCData() {
            try {
                const [allResp, effortResp, luckResp, luckAllTimeResp] = await Promise.all([
                    fetch(`${API_URL}/kc/all`),
                    fetch(`${API_URL}/kc/effort${statsScopeQ()}`),
                    fetch(`${API_URL}/event/luck${statsScopeQ()}`),
                    fetch(`${API_URL}/event/luck?all_time=true`)
                ]);
                _kcAllData = await allResp.json();
                _kcEffortData = await effortResp.json();
                // Not every tenant has an active event configured - that's a normal
                // empty state for the Luck tab's Current Bingo mode, not a failure of
                // the rest of the modal. All Time mode doesn't need an event at all.
                _luckData = luckResp.ok ? await luckResp.json() : null;
                _luckDataAllTime = luckAllTimeResp.ok ? await luckAllTimeResp.json() : null;
                _renderAllKCTabs();
            } catch (error) {
                console.error('Failed to load KC data:', error);
            }
        }

        function effortToKCFormat(effortData) {
            const result = {};
            if (!effortData || !effortData.success || !effortData.players) return result;
            effortData.players.forEach(p => {
                result[p.player] = { bosses: p.effort || {}, timestamp: p.current_timestamp };
            });
            return result;
        }

        function _renderAllKCTabs() {
            _kcCurrentData = _kcMode === 'bingo' ? effortToKCFormat(_kcEffortData) : _kcAllData;
            renderKCOverview(_kcCurrentData);
            renderKCLeaderboards(_kcCurrentData);
            renderKCDetails(_kcMode);
            renderKCBossContribution(_kcCurrentData);
            renderLuck();
        }

        // Luck follows the same Current Bingo/All Time toggle as the rest of this modal.
        function renderLuck() {
            const luckData = _kcMode === 'bingo' ? _luckData : _luckDataAllTime;
            renderLuckPlayerView(luckData || {}, document.getElementById('luckPlayerView'));
            renderLuckBossView(luckData || {}, document.getElementById('luckBossView'));
            const luckDesc = document.getElementById('luckDescription');
            if (luckDesc) {
                let text = "Every drop is worth its own drop rate in kills (a 1/400 counts as 400 kills, a 1/50 as 50), so rarer drops count for more. Shown as kills ahead of or behind rate - click a boss to see each item.";
                if (_kcMode !== 'bingo') {
                    text += " Also includes each player's full collection log, since Dink drop tracking doesn't go back as far as some accounts do.";
                }
                luckDesc.textContent = text;
            }
        }

        // What the KC screen's "Current Bingo" side is showing, in words (names the chosen board/event/range)
        function kcModeLabelText(mode) {
            if (mode !== 'bingo') return 'Total account KC';
            if (typeof BoardsUI !== 'undefined' && BoardsUI.hasStatsScope() && _kcEffortData) {
                let text = `Gains during ${_kcEffortData.label || 'the chosen period'}`;
                if (_kcEffortData.spans_gaps) text += ' (covers the gap between boards)';
                const n = (_kcEffortData.unavailable || []).length;
                if (n) text += ` - ${n} player${n > 1 ? 's' : ''} could not be fetched from WiseOldMan`;
                return text;
            }
            return 'Gains since bingo start';
        }

        function switchKCMode(mode) {
            _kcMode = mode;
            document.getElementById('kcModeBingo').classList.toggle('active', mode === 'bingo');
            document.getElementById('kcModeAlltime').classList.toggle('active', mode === 'alltime');
            const label = document.getElementById('kcModeLabel');
            if (label) label.textContent = kcModeLabelText(mode);
            // The scope picker is for gains/luck over a period; All Time is a lifetime total, so it has no scope.
            const scopeHost = document.getElementById('kcScopeHost');
            if (scopeHost) scopeHost.style.display = mode === 'bingo' ? '' : 'none';
            _renderAllKCTabs();
        }

        // Scope picker (js/boards.js) changed: reload KC gained + luck for that period. Gains only make sense on
        // the Current Bingo side, so pick it.
        async function kcScopeChanged() {
            const modal = document.getElementById('kcModal');
            if (!modal || !modal.classList.contains('active')) return;
            const label = document.getElementById('kcModeLabel');
            if (label) label.textContent = 'Loading (a new period can take a few seconds)...';
            await loadKCData();
            switchKCMode('bingo');
        }

        function renderKCDetails(mode) {
            const bingoView = document.getElementById('detailsBingoView');
            const alltimeView = document.getElementById('detailsAlltimeView');
            if (!bingoView || !alltimeView) return;
            bingoView.style.display = mode === 'bingo' ? 'block' : 'none';
            alltimeView.style.display = mode === 'alltime' ? 'block' : 'none';
            if (mode === 'bingo') {
                renderKCEffort();
            } else {
                renderKCOverall(_kcAllData);
            }
        }

        function renderKCOverview(data) {
            const container = document.getElementById('kcTabContentOverview');
            if (!container) {
                console.error('KC Overview container not found');
                return;
            }

            console.log('Rendering KC Overview with data:', data);

            if (!data || Object.keys(data).length === 0) {
                container.innerHTML = '<div class="loading-message" style="padding: 40px;">No KC data yet! Click "Fetch All Players KC" to get started.</div>';
                return;
            }

            let html = '<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(400px, 1fr)); gap: 20px;">';

            for (const [player, playerData] of Object.entries(data)) {
                const bosses = playerData.bosses || {};
                const bossEntries = Object.entries(bosses).sort((a, b) => b[1] - a[1]);
                const topBosses = bossEntries.slice(0, 5);

                const lastUpdate = playerData.timestamp ? new Date(playerData.timestamp).toLocaleString() : 'Unknown';

                html += `
                    <div class="player-kc-card">
                        <h3>${player}</h3>
                        <div style="font-size: 11px; color: #8b7355; margin-bottom: 15px;">Last updated: ${lastUpdate}</div>
                        <div>
                `;

                if (topBosses.length > 0) {
                    topBosses.forEach(([boss, kc]) => {
                        html += `<div class="boss-kc-item">
                            <span>${boss}</span>
                            <span class="kc-value">${kc.toLocaleString()} KC</span>
                        </div>`;
                    });
                } else {
                    html += '<div style="color: #8b7355; font-style: italic; text-align: center; padding: 20px;">No boss KC found</div>';
                }

                html += `
                        </div>
                        <button onclick="showPlayerKCDetail('${player}')" class="btn-primary" style="margin-top: 15px; width: 100%;">
                            View All Bosses
                        </button>
                    </div>
                `;
            }

            html += '</div>';
            container.innerHTML = html;
            console.log('KC Overview rendered successfully');
        }

        function renderKCLeaderboards(data) {
            const container = document.getElementById('kcTabContentLeaderboards');
            if (!container) {
                console.error('KC Leaderboards container not found');
                return;
            }

            console.log('Rendering KC Leaderboards with data:', data);

            if (!data || Object.keys(data).length === 0) {
                container.innerHTML = '<div style="text-align: center; color: #666; padding: 40px;">No KC data available</div>';
                return;
            }

            // Aggregate all bosses
            const allBosses = new Set();
            Object.values(data).forEach(playerData => {
                if (playerData.bosses) {
                    Object.keys(playerData.bosses).forEach(boss => allBosses.add(boss));
                }
            });

            const sortedBosses = Array.from(allBosses).sort();

            let html = `
                <div style="margin-bottom: 20px;">
                    <label style="display: block; margin-bottom: 10px; font-weight: bold;">Select Boss:</label>
                    <select id="bossLeaderboardSelect" onchange="updateBossLeaderboard(this.value)" style="width: 100%; padding: 10px; border-radius: 4px; border: 1px solid #ddd; background: white; color: #333; font-size: 14px;">
                        <option value="">-- Select a Boss --</option>
            `;

            sortedBosses.forEach(boss => {
                html += `<option value="${boss}">${boss}</option>`;
            });

            html += `
                    </select>
                </div>
                <div id="bossLeaderboardContent" style="margin-top: 20px;">
                    <div style="text-align: center; color: #666; padding: 40px;">Please select a boss to view leaderboard</div>
                </div>
            `;

            container.innerHTML = html;
            console.log('KC Leaderboards rendered successfully');
        }

        function renderKCOverall(data) {
            const container = document.getElementById('detailsAlltimeView');
            if (!container) return;

            if (!data || Object.keys(data).length === 0) {
                container.innerHTML = '<div style="text-align: center; color: #666; padding: 40px;">No KC data available</div>';
                return;
            }

            // Collect all players and all bosses that have at least one kill
            const players = Object.keys(data).sort();
            const bossSet = new Set();
            players.forEach(p => {
                if (data[p].bosses) Object.keys(data[p].bosses).forEach(b => bossSet.add(b));
            });
            const bosses = Array.from(bossSet).sort();

            // Sort players by total KC descending
            const playerTotals = {};
            players.forEach(p => {
                playerTotals[p] = bosses.reduce((sum, b) => sum + (data[p].bosses?.[b] || 0), 0);
            });
            const sortedPlayers = [...players].sort((a, b) => playerTotals[b] - playerTotals[a]);

            // Build header row
            let headerCells = '<th>Boss</th>';
            sortedPlayers.forEach(p => { headerCells += `<th>${p}</th>`; });

            // Build boss rows (only bosses where at least one player has KC > 0)
            let bodyRows = '';
            bosses.forEach(boss => {
                const hasKC = sortedPlayers.some(p => (data[p].bosses?.[boss] || 0) > 0);
                if (!hasKC) return;

                let cells = `<td class="overall-boss-name">${boss}</td>`;
                sortedPlayers.forEach(p => {
                    const kc = data[p].bosses?.[boss] || 0;
                    cells += kc > 0
                        ? `<td class="overall-kc-cell overall-kc-has">${kc.toLocaleString()}</td>`
                        : `<td class="overall-kc-cell overall-kc-empty">-</td>`;
                });
                bodyRows += `<tr>${cells}</tr>`;
            });

            // Build total row
            let totalCells = '<td class="overall-boss-name overall-total-label">Total KC</td>';
            sortedPlayers.forEach(p => {
                totalCells += `<td class="overall-kc-cell overall-kc-total">${playerTotals[p].toLocaleString()}</td>`;
            });

            container.innerHTML = `
                <p style="color: #888; font-size: 13px; margin: 0 0 12px 0;">
                    Total boss KC on each account at last data fetch — not limited to this bingo.
                </p>
                <div class="overall-kc-scroll">
                    <table class="overall-kc-table">
                        <thead>
                            <tr>${headerCells}</tr>
                        </thead>
                        <tbody>
                            ${bodyRows}
                            <tr class="overall-total-row">${totalCells}</tr>
                        </tbody>
                    </table>
                </div>
            `;
        }

        window.updateBossLeaderboard = function(boss) {
            const container = document.getElementById('bossLeaderboardContent');
            if (!container) return;
            if (!boss) {
                container.innerHTML = '<div style="text-align: center; color: #666; padding: 40px;">Please select a boss</div>';
                return;
            }
            updateBossLeaderboardWithData(boss, _kcCurrentData);
        };

        // Notable drop rates for common bosses: boss name -> { item, rate, label }
        const BOSS_NOTABLE_DROPS = {
            'Corrupted Gauntlet': { item: 'Enhanced crystal weapon seed', rate: 400, label: 'Enhanced' },
            'The Gauntlet': { item: 'Enhanced crystal weapon seed', rate: 2000, label: 'Enhanced' },
            'Zulrah': { item: 'Tanzanite mutagen', rate: 6500, label: 'Mutagen' },
            'Vorkath': { item: 'Jar of decay', rate: 3000, label: 'Jar of Decay' },
            'Cerberus': { item: 'Jar of souls', rate: 2000, label: 'Jar of Souls' },
            'Kraken': { item: 'Jar of dirt', rate: 1000, label: 'Jar of Dirt' },
            'Thermonuclear Smoke Devil': { item: 'Jar of smoke', rate: 1000, label: 'Jar of Smoke' },
            'Alchemical Hydra': { item: 'Jar of chemicals', rate: 3000, label: 'Jar of Chemicals' },
            'Chaos Elemental': { item: 'Pet chaos elemental', rate: 300, label: 'Pet' },
            'King Black Dragon': { item: 'Prince black dragon', rate: 3000, label: 'Prince' },
            'Scorpia': { item: "Scorpia's offspring", rate: 2016, label: 'Offspring' },
        };

        function updateBossLeaderboardWithData(boss, data) {
            const container = document.getElementById('bossLeaderboardContent');
            if (!container) return;

            const leaderboard = [];
            Object.entries(data).forEach(([player, playerData]) => {
                if (playerData.bosses && playerData.bosses[boss]) {
                    leaderboard.push({ player, kc: playerData.bosses[boss] });
                }
            });

            leaderboard.sort((a, b) => b.kc - a.kc);

            if (leaderboard.length === 0) {
                container.innerHTML = `<div style="text-align: center; color: #666; padding: 40px;">No one has KC for ${boss}</div>`;
                return;
            }

            let html = '<div style="background: rgba(255,255,255,0.05); padding: 20px; border-radius: 8px;">';
            leaderboard.forEach((entry, index) => {
                const medal = index === 0 ? '🥇' : index === 1 ? '🥈' : index === 2 ? '🥉' : '';
                html += `
                    <div style="display: flex; justify-content: space-between; padding: 12px; margin-bottom: 8px; background: rgba(255,255,255,0.03); border-radius: 4px;">
                        <span style="font-size: 16px;">${medal} #${index + 1} ${entry.player}</span>
                        <span style="color: #4CAF50; font-weight: bold; font-size: 16px;">${entry.kc.toLocaleString()} KC</span>
                    </div>
                `;
            });
            html += '</div>';
            container.innerHTML = html;
        }

        // ── Admin-only Boss Contribution (Excel-style spreadsheet) ──────────────

        function renderKCBossContribution(data) {
            const container = document.getElementById('kcTabContentContribution');
            if (!container) return;

            if (!data || Object.keys(data).length === 0) {
                container.innerHTML = '<div style="text-align: center; color: #666; padding: 40px;">No KC data available</div>';
                return;
            }

            const allBosses = new Set();
            Object.values(data).forEach(pd => {
                if (pd.bosses) Object.keys(pd.bosses).forEach(b => allBosses.add(b));
            });
            const sortedBosses = Array.from(allBosses).sort();

            let html = `
                <div style="margin-bottom: 20px;">
                    <label style="display: block; margin-bottom: 10px; font-weight: bold;">Select Boss:</label>
                    <select id="bossContributionSelect" onchange="updateBossContribution(this.value)"
                            style="width: 100%; padding: 10px; border-radius: 4px; border: 1px solid #ddd; background: white; color: #333; font-size: 14px;">
                        <option value="">-- Select a Boss --</option>
            `;
            sortedBosses.forEach(b => { html += `<option value="${b}">${b}</option>`; });
            html += `
                    </select>
                </div>
                <div id="bossContributionContent" style="margin-top: 20px;">
                    <div style="text-align: center; color: #666; padding: 40px;">Select a boss to view contribution breakdown</div>
                </div>
            `;
            container.innerHTML = html;
        }

        window.updateBossContribution = function(boss) {
            if (!boss) return;
            updateBossContributionWithData(boss, _kcCurrentData);
        };

        function updateBossContributionWithData(boss, data) {
            const container = document.getElementById('bossContributionContent');
            if (!container) return;

            const leaderboard = [];
            Object.entries(data).forEach(([player, playerData]) => {
                if (playerData.bosses && playerData.bosses[boss]) {
                    leaderboard.push({ player, kc: playerData.bosses[boss] });
                }
            });

            leaderboard.sort((a, b) => b.kc - a.kc);

            if (leaderboard.length === 0) {
                container.innerHTML = `<div style="text-align: center; color: #666; padding: 40px;">No one has KC for ${boss}</div>`;
                return;
            }

            const totalKC = leaderboard.reduce((sum, e) => sum + e.kc, 0);

            const rowClass = (i) => i === 0 ? 'rank-gold' : i === 1 ? 'rank-silver' : i === 2 ? 'rank-bronze' : '';

            let rows = '';
            leaderboard.forEach((entry, i) => {
                const pct = totalKC > 0 ? ((entry.kc / totalKC) * 100).toFixed(2) : '0.00';
                rows += `
                    <tr class="${rowClass(i)}">
                        <td>${entry.player}</td>
                        <td>${entry.kc.toLocaleString()}</td>
                        <td>${pct}%</td>
                    </tr>
                `;
            });

            container.innerHTML = `
                <table class="boss-contribution-table">
                    <thead>
                        <tr><th>Username</th><th>KC</th><th>% Contribution</th></tr>
                    </thead>
                    <tbody>
                        ${rows}
                        <tr class="rank-total">
                            <td>Total</td>
                            <td>${totalKC.toLocaleString()}</td>
                            <td></td>
                        </tr>
                    </tbody>
                </table>
            `;

            // Drop rate stats only in All Time mode
            const notableDrop = _kcMode === 'alltime' ? BOSS_NOTABLE_DROPS[boss] : null;
            if (notableDrop) {
                const expectedDrops = (totalKC / notableDrop.rate).toFixed(4);
                const statsDiv = document.createElement('div');
                statsDiv.className = 'boss-drop-stats';
                statsDiv.innerHTML = `
                    <table>
                        <tr><td>Expected ${notableDrop.label}</td><td>${expectedDrops}</td></tr>
                        <tr><td>Actual ${notableDrop.label}</td><td id="actualDropVal">...</td></tr>
                    </table>
                `;
                container.appendChild(statsDiv);

                fetch(`${API_URL}/kc/notable-drops?item=${encodeURIComponent(notableDrop.item)}`)
                    .then(r => r.json())
                    .then(d => {
                        const el = document.getElementById('actualDropVal');
                        if (el) el.textContent = d.count ?? 0;
                    })
                    .catch(() => {
                        const el = document.getElementById('actualDropVal');
                        if (el) el.textContent = '?';
                    });
            }
        }

        async function renderKCEffort() {
            const playerContainer = document.getElementById('effortPlayerView');
            const bossContainer = document.getElementById('effortBossView');

            if (!playerContainer || !bossContainer) {
                console.error('Effort containers not found');
                return;
            }

            try {
                // Already loaded for the chosen scope by loadKCData - asking again without it showed the wrong period.
                const effortData = _kcEffortData || {};

                console.log('Effort API Response:', effortData);

                if (!effortData.success) {
                    const message = effortData.message || 'Unable to calculate effort';
                    playerContainer.innerHTML = `
                        <div class="loading-message" style="padding: 40px;">
                            <p>⚠️ ${message}</p>
                            ${message.includes('snapshot') ? '<p style="margin-top: 20px;">Use the "Mark as Bingo Start" button in admin controls to set a baseline.</p>' : ''}
                        </div>
                    `;
                    bossContainer.innerHTML = playerContainer.innerHTML;
                    return;
                }

                // Transform API data to match expected format
                const transformedData = {
                    success: true,
                    players: effortData.players.map(player => {
                        const bossesArray = Object.entries(player.effort || {}).map(([boss, gained]) => ({
                            boss: boss,
                            gained: gained,
                            start: 0,  // API doesn't provide this in current format
                            current: gained  // Approximation
                        }));

                        const totalKills = bossesArray.reduce((sum, b) => sum + b.gained, 0);

                        return {
                            player: player.player,
                            totalKills: totalKills,
                            bosses: bossesArray
                        };
                    })
                };

                console.log('Transformed Data:', transformedData);

                // Render both views
                renderEffortPlayerView(transformedData, playerContainer);
                renderEffortBossView(transformedData, bossContainer);

            } catch (error) {
                console.error('Failed to load effort data:', error);
                const errorHtml = `
                    <div class="loading-message" style="padding: 40px;">
                        <p>Failed to load effort data</p>
                        <p style="font-size: 12px; color: #8b7355; margin-top: 10px;">Error: ${error.message}</p>
                    </div>
                `;
                playerContainer.innerHTML = errorHtml;
                bossContainer.innerHTML = errorHtml;
            }
        }

        function renderEffortPlayerView(effortData, container) {
            const players = effortData.players || [];

            if (players.length === 0) {
                container.innerHTML = `
                    <div class="loading-message" style="padding: 40px;">
                        <p>No effort data available yet!</p>
                        <p style="margin-top: 20px;">Fetch KC after marking bingo start to track progress.</p>
                    </div>
                `;
                return;
            }

            // Sort players by total kills gained
            players.sort((a, b) => b.totalKills - a.totalKills);

            let html = '<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(400px, 1fr)); gap: 20px;">';

            players.forEach((player, index) => {
                const rankEmojis = ['🥇', '🥈', '🥉'];
                const rankEmoji = index < 3 ? rankEmojis[index] : `#${index + 1}`;

                html += `
                    <div class="player-kc-card">
                        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 15px;">
                            <h3 style="margin: 0;">${player.player}</h3>
                            <span style="font-size: 24px;">${rankEmoji}</span>
                        </div>
                        <div style="background: rgba(205, 139, 45, 0.1); padding: 10px; border-radius: 5px; margin-bottom: 15px; text-align: center;">
                            <div style="font-size: 24px; font-weight: bold; color: #cd8b2d;">${player.totalKills.toLocaleString()}</div>
                            <div style="font-size: 12px; color: #8b7355;">Total KC Gained</div>
                        </div>
                `;

                if (player.bosses && player.bosses.length > 0) {
                    // Sort bosses by gains
                    const sortedBosses = [...player.bosses].sort((a, b) => b.gained - a.gained);
                    const topBosses = sortedBosses.slice(0, 5);

                    topBosses.forEach(boss => {
                        html += `
                            <div class="boss-kc-item">
                                <span>${boss.boss}</span>
                                <span class="kc-value">+${boss.gained.toLocaleString()}</span>
                            </div>
                        `;
                    });

                    if (sortedBosses.length > 5) {
                        html += `<div style="text-align: center; color: #8b7355; font-size: 12px; margin-top: 10px; font-style: italic;">+${sortedBosses.length - 5} more bosses</div>`;
                    }
                } else {
                    html += '<div style="text-align: center; color: #8b7355; font-style: italic; padding: 20px;">No gains yet</div>';
                }

                html += `</div>`;
            });

            html += '</div>';
            container.innerHTML = html;
        }

        function renderEffortBossView(effortData, container) {
            const players = effortData.players || [];

            if (players.length === 0) {
                container.innerHTML = `
                    <div class="loading-message" style="padding: 40px;">
                        <p>No effort data available yet!</p>
                    </div>
                `;
                return;
            }

            // Aggregate boss data across all players
            const bossMap = new Map();

            players.forEach(player => {
                if (player.bosses) {
                    player.bosses.forEach(boss => {
                        if (!bossMap.has(boss.boss)) {
                            bossMap.set(boss.boss, []);
                        }
                        bossMap.get(boss.boss).push({
                            player: player.player,
                            gained: boss.gained,
                            start: boss.start,
                            current: boss.current
                        });
                    });
                }
            });

            // Convert to array and sort by total gains
            const bossList = Array.from(bossMap.entries()).map(([boss, playerData]) => {
                const totalGains = playerData.reduce((sum, p) => sum + p.gained, 0);
                // Sort players by gains for this boss
                playerData.sort((a, b) => b.gained - a.gained);
                return { boss, playerData, totalGains };
            }).sort((a, b) => b.totalGains - a.totalGains);

            if (bossList.length === 0) {
                container.innerHTML = '<div class="loading-message" style="padding: 40px;">No boss gains recorded yet!</div>';
                return;
            }

            // Create accordion-style boss cards
            let html = '<div style="display: flex; flex-direction: column; gap: 15px;">';

            bossList.forEach(({ boss, playerData, totalGains }) => {
                html += `
                    <div class="player-kc-card" style="cursor: pointer;" onclick="toggleBossDetail('${boss.replace(/'/g, "\\'")}')">
                        <div style="display: flex; justify-content: space-between; align-items: center;">
                            <h3 style="margin: 0;">🎯 ${boss}</h3>
                            <div style="text-align: right;">
                                <div class="kc-value" style="font-size: 20px;">+${totalGains.toLocaleString()}</div>
                                <div style="font-size: 11px; color: #8b7355;">Total Gained</div>
                            </div>
                        </div>

                        <!-- Expandable Player List -->
                        <div id="boss-detail-${boss.replace(/[^a-zA-Z0-9]/g, '_')}" style="display: none; margin-top: 15px; padding-top: 15px; border-top: 2px solid rgba(205, 139, 45, 0.3);">
                            <div style="font-size: 13px; font-weight: bold; color: #8b7355; margin-bottom: 10px;">📊 Player Rankings:</div>
                `;

                playerData.forEach((player, index) => {
                    const rankEmojis = ['🥇', '🥈', '🥉'];
                    const rankIcon = index < 3 ? rankEmojis[index] : `${index + 1}.`;

                    html += `
                        <div style="display: flex; justify-content: space-between; align-items: center; padding: 8px; background: rgba(255, 255, 255, 0.3); border-radius: 4px; margin-bottom: 6px;">
                            <div style="display: flex; align-items: center; gap: 10px;">
                                <span style="font-size: 16px; min-width: 30px;">${rankIcon}</span>
                                <span style="font-weight: 500;">${player.player}</span>
                            </div>
                            <div style="text-align: right;">
                                <div class="kc-value">+${player.gained.toLocaleString()}</div>
                                <div style="font-size: 10px; color: #8b7355;">${player.start} → ${player.current} KC</div>
                            </div>
                        </div>
                    `;
                });

                html += `
                        </div>
                    </div>
                `;
            });

            html += '</div>';
            container.innerHTML = html;
        }

        function toggleBossDetail(boss) {
            const elementId = `boss-detail-${boss.replace(/[^a-zA-Z0-9]/g, '_')}`;
            const element = document.getElementById(elementId);
            if (element) {
                element.style.display = element.style.display === 'none' ? 'block' : 'none';
            }
        }

        function showLuckView(view) {
            document.getElementById('luckViewPlayer').classList.toggle('active', view === 'player');
            document.getElementById('luckViewBoss').classList.toggle('active', view === 'boss');
            document.getElementById('luckPlayerView').style.display = view === 'player' ? 'block' : 'none';
            document.getElementById('luckBossView').style.display = view === 'boss' ? 'block' : 'none';
        }

        // Diffs are whole kills ahead (green) / behind (red) drop rate.
        function _luckDiffColor(diff) {
            if (diff > 0) return '#2e7d32';
            if (diff < 0) return '#c62828';
            return '#8b7355';
        }

        function _formatLuck(diff) {
            return `${diff > 0 ? '+' : ''}${Math.round(diff).toLocaleString()}`;
        }

        // Expandable per-item rows under a boss - each item's own rate, expected,
        // actual, and how many kills ahead/behind it puts the player.
        function _luckItemsHtml(items) {
            return (items || []).map(i => {
                const name = i.item.charAt(0).toUpperCase() + i.item.slice(1);
                const rate = Number(i.rarity_1_in.toFixed(1)).toLocaleString();
                return `
                    <div style="display: flex; justify-content: space-between; gap: 8px; font-size: 11px; padding: 3px 0 3px 10px; border-left: 2px solid rgba(205, 139, 45, 0.3);">
                        <span>${name} <span style="color: #8b7355;">&middot; 1/${rate} &middot; exp ${i.expected.toFixed(2)} &middot; got ${i.actual}</span></span>
                        <span style="color: ${_luckDiffColor(i.diff)}; white-space: nowrap;">${_formatLuck(i.diff)}</span>
                    </div>
                `;
            }).join('');
        }

        // Raid rows (CoX / ToB / ToA) carry a per-mode breakdown. The score itself stays combined because the
        // collection log can't say which mode a unique came from, but the raids and expected uniques per mode are known.
        const _RAID_MODE_LABELS = { NORMAL: 'Normal', CHALLENGE: 'Challenge Mode', ENTRY: 'Entry', EXPERT: 'Expert', HARD: 'Hard', STORY: 'Story' };
        function _luckModesHtml(modes) {
            if (!modes || modes.length === 0) return '';
            const rows = modes.map(m => {
                const label = _RAID_MODE_LABELS[m.mode] || m.mode;
                const known = m.known < m.raids ? ` (${m.known} known)` : '';
                const note = m.counted === false ? ' &middot; not counted, too few known' : ` &middot; exp ${m.expected.toFixed(2)}`;
                return `
                    <div style="font-size: 11px; padding: 2px 0 2px 10px; border-left: 2px solid rgba(139, 115, 85, 0.35); color: #8b7355;">
                        <span style="color: inherit;">${label}</span> &middot; ${m.raids.toLocaleString()} raids${known}${note}
                    </div>
                `;
            }).join('');
            return `<div style="margin-bottom: 6px;"><div style="font-size: 10px; color: #8b7355; margin-bottom: 2px;">By mode</div>${rows}</div>`;
        }

        function renderLuckPlayerView(data, container) {
            const players = Object.entries(data.players || {});

            if (players.length === 0) {
                container.innerHTML = `
                    <div class="loading-message" style="padding: 40px;">
                        <p>No luck data available yet!</p>
                        <p style="margin-top: 20px;">Needs KC plus a known droprate for at least one boss someone's killed.</p>
                    </div>
                `;
                return;
            }

            players.sort((a, b) => b[1].luck_score - a[1].luck_score);

            let html = '<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(420px, 1fr)); gap: 20px;">';

            players.forEach(([player, pdata]) => {
                const score = pdata.luck_score;

                html += `
                    <div class="player-kc-card">
                        <div style="margin-bottom: 15px;">
                            <h3 style="margin: 0;">${player}</h3>
                        </div>
                        <div style="background: rgba(205, 139, 45, 0.1); padding: 10px; border-radius: 5px; margin-bottom: 15px; text-align: center;">
                            <div style="font-size: 24px; font-weight: bold; color: ${_luckDiffColor(score)};">${_formatLuck(score)}</div>
                            <div style="font-size: 12px; color: #8b7355;">Luck Score (kills ahead/behind drop rate)</div>
                        </div>
                `;

                const sortedBosses = [...pdata.bosses].sort((a, b) => a.diff - b.diff);
                sortedBosses.forEach(boss => {
                    html += `
                        <details class="boss-kc-item" style="display: block;">
                            <summary style="cursor: pointer; list-style: none;">
                                <div style="display: flex; justify-content: space-between;">
                                    <span>${boss.boss}</span>
                                    <span class="kc-value" style="color: ${_luckDiffColor(boss.diff)};">${_formatLuck(boss.diff)}</span>
                                </div>
                                <div style="font-size: 10px; color: #8b7355;">${boss.kc_gained.toLocaleString()} KC &middot; expected ${boss.expected.toFixed(2)} &middot; actual ${boss.actual}${boss.tracked_since ? ' &middot; counted since ' + new Date(boss.tracked_since).toLocaleDateString() : ''}</div>
                            </summary>
                            <div style="margin-top: 6px;">${_luckModesHtml(boss.modes)}${_luckItemsHtml(boss.items)}</div>
                        </details>
                    `;
                });

                html += `</div>`;
            });

            html += '</div>';
            container.innerHTML = html;
        }

        // idPrefix keeps element ids unique when a second copy is on the page (Past Bingos next to the Luck tab)
        function renderLuckBossView(data, container, idPrefix = '') {
            const players = Object.entries(data.players || {});

            const bossMap = new Map();
            players.forEach(([player, pdata]) => {
                (pdata.bosses || []).forEach(boss => {
                    if (!bossMap.has(boss.boss)) bossMap.set(boss.boss, []);
                    bossMap.get(boss.boss).push({ player, ...boss });
                });
            });

            if (bossMap.size === 0) {
                container.innerHTML = '<div class="loading-message" style="padding: 40px;"><p>No luck data available yet!</p></div>';
                return;
            }

            const bossList = Array.from(bossMap.entries()).map(([boss, rows]) => {
                const totalKc = rows.reduce((sum, r) => sum + r.kc_gained, 0);
                rows.sort((a, b) => a.diff - b.diff);
                return { boss, rows, totalKc };
            }).sort((a, b) => b.totalKc - a.totalKc);

            let html = '<div style="display: flex; flex-direction: column; gap: 15px;">';

            bossList.forEach(({ boss, rows, totalKc }) => {
                html += `
                    <div class="player-kc-card" style="cursor: pointer;" onclick="toggleLuckBossDetail('${boss.replace(/'/g, "\\'")}', '${idPrefix}')">
                        <div style="display: flex; justify-content: space-between; align-items: center;">
                            <h3 style="margin: 0;">🎯 ${boss}</h3>
                            <div style="text-align: right;">
                                <div class="kc-value" style="font-size: 20px;">${totalKc.toLocaleString()}</div>
                                <div style="font-size: 11px; color: #8b7355;">Team KC Gained</div>
                            </div>
                        </div>
                        <div id="${idPrefix}luck-boss-detail-${boss.replace(/[^a-zA-Z0-9]/g, '_')}" style="display: none; margin-top: 15px; padding-top: 15px; border-top: 2px solid rgba(205, 139, 45, 0.3);">
                `;

                rows.forEach(row => {
                    // stopPropagation so expanding a player's items doesn't also
                    // trigger the boss card's own collapse toggle.
                    html += `
                        <details onclick="event.stopPropagation()" style="padding: 8px; background: rgba(255, 255, 255, 0.3); border-radius: 4px; margin-bottom: 6px;">
                            <summary style="cursor: pointer; list-style: none; display: flex; justify-content: space-between; align-items: center;">
                                <div>
                                    <span style="font-weight: 500;">${row.player}</span>
                                    <div style="font-size: 10px; color: #8b7355;">${row.kc_gained.toLocaleString()} KC &middot; expected ${row.expected.toFixed(2)} &middot; actual ${row.actual}</div>
                                </div>
                                <span class="kc-value" style="color: ${_luckDiffColor(row.diff)};">${_formatLuck(row.diff)}</span>
                            </summary>
                            <div style="margin-top: 6px;">${_luckModesHtml(row.modes)}${_luckItemsHtml(row.items)}</div>
                        </details>
                    `;
                });

                html += `</div></div>`;
            });

            html += '</div>';
            container.innerHTML = html;
        }

        function toggleLuckBossDetail(boss, idPrefix = '') {
            const elementId = `${idPrefix}luck-boss-detail-${boss.replace(/[^a-zA-Z0-9]/g, '_')}`;
            const element = document.getElementById(elementId);
            if (element) {
                element.style.display = element.style.display === 'none' ? 'block' : 'none';
            }
        }

        function showPlayerKCDetail(player) {
            fetch(`${API_URL}/kc/all`)
                .then(r => r.json())
                .then(data => {
                    if (!data[player]) {
                        alert(`No KC data found for ${player}`);
                        return;
                    }

                    const bosses = data[player].bosses || {};
                    const bossEntries = Object.entries(bosses).sort((a, b) => b[1] - a[1]);

                    // Set title
                    document.getElementById('playerKCDetailTitle').textContent = `📊 ${player}'s Boss Kill Counts`;

                    // Generate boss list HTML
                    let html = '<div style="display: flex; flex-direction: column; gap: 10px;">';

                    if (bossEntries.length === 0) {
                        html += '<div style="text-align: center; color: #8b7355; padding: 40px; font-style: italic;">No boss KC found</div>';
                    } else {
                        bossEntries.forEach(([boss, kc]) => {
                            html += `
                                <div class="boss-kc-item">
                                    <span>${boss}</span>
                                    <span class="kc-value">${kc.toLocaleString()} KC</span>
                                </div>
                            `;
                        });
                    }

                    html += '</div>';

                    // Populate and show modal
                    document.getElementById('playerKCDetailContent').innerHTML = html;
                    document.getElementById('playerKCDetailModal').classList.add('active');
                })
                .catch(err => {
                    console.error('Failed to load player detail:', err);
                    alert('Failed to load player details');
                });
        }

        function closePlayerKCDetailModal() {
            document.getElementById('playerKCDetailModal').classList.remove('active');
        }

        async function fetchAllPlayersKC() {
            if (!confirm('Fetch current KC for all players?\n\nNote: Players must be tracked on WiseOldMan.net first.\nIf a player isn\'t found, add them at: https://wiseoldman.net')) {
                return;
            }

            console.log('='.repeat(60));
            console.log('🚀 FETCHING KC FROM WISEOLDMAN API');
            console.log('='.repeat(60));

            try {
                const response = await fetch(`${API_URL}/kc/snapshot`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({ type: 'current' })
                });

                const result = await response.json();

                // Log all debug info to console
                console.log('\n📊 API RESPONSE:');
                console.log(result);

                if (result.debug) {
                    console.log('\n🔍 DEBUG LOG:');
                    result.debug.forEach(line => console.log(line));
                }

                if (result.results) {
                    console.log('\n👥 PER-PLAYER RESULTS:');
                    result.results.forEach(player => {
                        console.log(`\n${player.player}:`);
                        if (player.debug) {
                            player.debug.forEach(line => console.log(`  ${line}`));
                        }
                    });
                }

                console.log('\n' + '='.repeat(60));

                const successful = result.successful || 0;
                const total = result.snapshots || 0;
                const failed = result.results?.filter(r => !r.success) || [];

                let message = '';

                if (successful > 0) {
                    message = `✅ Fetched KC for ${successful}/${total} players!\n\n`;
                    if (failed.length > 0) {
                        message += `⚠️ ${failed.length} player(s) not found on WiseOldMan:\n`;
                        failed.forEach(f => {
                            message += `  • ${f.player}\n`;
                        });
                        message += `\nAdd them at: https://wiseoldman.net`;
                    }
                    alert(message);
                    loadKCData();
                } else {
                    message = `❌ No players found on WiseOldMan!\n\n`;
                    message += `Players need to be added to WiseOldMan first.\n`;
                    message += `Visit: https://wiseoldman.net\n\n`;
                    message += `Check browser console (F12) for details.`;
                    alert(message);
                }

            } catch (error) {
                console.error('❌ FETCH ERROR:', error);
                alert('❌ Failed to fetch KC\n\nCheck browser console (F12) for details.');
            }
        }

        async function markBingoStart() {
            if (!confirm('Mark current KC as bingo start? This sets the baseline for effort tracking.')) {
                return;
            }

            try {
                const response = await fetch(`${API_URL}/kc/snapshot`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({ type: 'start' })
                });

                const result = await response.json();
                alert(`✅ Marked bingo start for ${result.snapshots} players`);
                loadKCData();
            } catch (error) {
                alert('❌ Failed to mark bingo start');
                console.error(error);
            }
        }

        // ============================================
        // EXPORT DATA MODAL
        // ============================================

        const EXPORT_DATASET_ICONS = {
            history: '📜',
            kc: '⚔️',
            personal_bests: '🏆',
            rank_history: '📈'
        };

        function openExportModal() {
            document.getElementById('exportModal').classList.add('active');
            document.getElementById('exportLoading').style.display = 'block';
            document.getElementById('exportList').style.display = 'none';
            document.getElementById('exportList').innerHTML = '';
            loadExportMeta();
        }

        function closeExportModal() {
            document.getElementById('exportModal').classList.remove('active');
        }

        async function loadExportMeta() {
            const loadingEl = document.getElementById('exportLoading');
            const listEl = document.getElementById('exportList');

            try {
                const response = await fetch(`${API_URL}/export/meta`);
                const data = await response.json();

                if (!data.datasets || data.datasets.length === 0) {
                    listEl.innerHTML = '<p style="text-align:center; color:#666;">No data available to export yet.</p>';
                } else {
                    listEl.innerHTML = data.datasets.map(ds => `
                        <div style="display:flex; justify-content:space-between; align-items:center; gap:15px; background: rgba(255,255,255,0.3); border: 2px solid #8B6914; border-radius: 8px; padding: 15px 18px; margin-bottom: 12px;">
                            <div>
                                <div style="font-weight:bold; color:#2c1810; font-size:15px;">${EXPORT_DATASET_ICONS[ds.key] || '📄'} ${ds.label}</div>
                                <div style="font-size:12px; color:#666; margin-top:3px;">${ds.description}</div>
                                <div style="font-size:11px; color:#8b7355; margin-top:5px;">${ds.count.toLocaleString()} record${ds.count === 1 ? '' : 's'}</div>
                            </div>
                            <button class="btn-save" style="white-space:nowrap;" onclick="downloadExport('${ds.key}')" ${ds.count === 0 ? 'disabled' : ''}>⬇️ Download CSV</button>
                        </div>
                    `).join('');
                }

                loadingEl.style.display = 'none';
                listEl.style.display = 'block';
            } catch (error) {
                console.error('Failed to load export metadata:', error);
                loadingEl.innerHTML = '<p style="color:#8b1a1a; text-align:center;">Failed to load export data. Please try again.</p>';
            }
        }

        // Downloads via a real navigation (not fetch), so the browser just saves the
        // file using the server's Content-Disposition header - no CORS involved.
        function downloadExport(key) {
            const link = document.createElement('a');
            link.href = `${API_URL}/export/${key}`;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
        }

        // ============================================
        // PERSONAL BESTS MODAL
        // ============================================

        function openPBsModal() {
            document.getElementById('pbsModal').classList.add('active');
            if (typeof BoardsUI !== 'undefined') BoardsUI.mountStatsScope('pbScopeHost');
            loadPBs();
        }

        function pbScopeChanged() {
            const modal = document.getElementById('pbsModal');
            if (modal && modal.classList.contains('active')) loadPBs();
        }

        function closePBsModal() {
            document.getElementById('pbsModal').classList.remove('active');
        }

        let _pbData = {};  // boss -> list of records, kept in memory for dropdowns

        async function loadPBs() {
            const loadingDiv = document.getElementById('pbsLoading');
            const contentDiv = document.getElementById('pbsContent');

            loadingDiv.style.display = 'block';
            contentDiv.style.display = 'none';
            contentDiv.innerHTML = '';

            try {
                const response = await fetch(`${API_URL}/pbs${statsScopeQ()}`);
                const data = await response.json();
                const pbs = data.personal_bests || [];

                if (pbs.length === 0 && typeof BoardsUI !== 'undefined' && BoardsUI.hasStatsScope()) {
                    contentDiv.innerHTML = '<div style="text-align:center;padding:60px;color:#666;">No personal bests were set in that period.</div>';
                    loadingDiv.style.display = 'none';
                    contentDiv.style.display = 'block';
                    return;
                }
                if (pbs.length === 0) {
                    contentDiv.innerHTML = '<div style="text-align:center;padding:60px;color:#666;">No personal bests recorded yet.<br><br>Use <strong>!import_pbs</strong> in Discord to backfill from history.</div>';
                    loadingDiv.style.display = 'none';
                    contentDiv.style.display = 'block';
                    return;
                }

                // Group by boss name
                _pbData = {};
                pbs.forEach(pb => {
                    const boss = pb.boss || 'Unknown';
                    if (!_pbData[boss]) _pbData[boss] = [];
                    _pbData[boss].push(pb);
                });

                const sortedBosses = Object.keys(_pbData).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

                const selectStyle = `width: 100%; padding: 10px; border-radius: 4px; border: 1px solid #ddd; background: white; color: #333; font-size: 14px;`;
                let html = `
                    <div style="margin-bottom: 20px;">
                        <label style="display: block; margin-bottom: 10px; font-weight: bold;">Select Boss:</label>
                        <select id="pbBossSelect" onchange="updatePBView()" style="${selectStyle}">
                            <option value="">-- Select a Boss --</option>`;
                sortedBosses.forEach(b => { html += `<option value="${b}">${b}</option>`; });
                html += `
                        </select>
                    </div>
                    <div id="pbPartySizeFilter" style="margin-bottom: 20px; display: none;">
                        <label style="display: block; margin-bottom: 10px; font-weight: bold;">Party Size:</label>
                        <select id="pbPartySizeSelect" onchange="renderPBContent()" style="${selectStyle}"></select>
                    </div>
                    <div id="pbInvocFilter" style="margin-bottom: 20px; display: none;">
                        <label style="display: block; margin-bottom: 10px; font-weight: bold;">Invocation Level:</label>
                        <select id="pbInvocSelect" onchange="renderPBContent()" style="${selectStyle}"></select>
                    </div>
                    <div id="pbTableContent" style="margin-top: 20px;">
                        <div style="text-align: center; color: #666; padding: 40px;">Select a boss to view personal bests</div>
                    </div>`;

                contentDiv.innerHTML = html;
                loadingDiv.style.display = 'none';
                contentDiv.style.display = 'block';

            } catch (err) {
                console.error('PB load error:', err);
                contentDiv.innerHTML = '<div style="text-align:center;padding:40px;color:#8b1a1a;">❌ Failed to load personal bests.</div>';
                loadingDiv.style.display = 'none';
                contentDiv.style.display = 'block';
            }
        }

        const isTOA = name => /tombs?\s+of\s+amascut|toa/i.test(name);
        const pbSizeLabel = size => size === 1 ? 'Solo' : size === 2 ? 'Duo' : size === 3 ? 'Trio' : `${size}-man`;

        window.updatePBView = function() {
            const boss = document.getElementById('pbBossSelect').value;
            const partySizeFilter = document.getElementById('pbPartySizeFilter');
            const partySizeSelect = document.getElementById('pbPartySizeSelect');
            const invocFilter = document.getElementById('pbInvocFilter');
            const invocSelect = document.getElementById('pbInvocSelect');

            if (!boss) {
                partySizeFilter.style.display = 'none';
                invocFilter.style.display = 'none';
                document.getElementById('pbTableContent').innerHTML = '<div style="text-align: center; color: #666; padding: 40px;">Select a boss to view personal bests</div>';
                return;
            }

            const records = _pbData[boss] || [];

            // Party size dropdown — shown for all bosses if more than one size exists
            const sizes = [...new Set(records.map(pb => pb.party_size || 1))].sort((a, b) => a - b);
            if (sizes.length > 1) {
                partySizeSelect.innerHTML = '<option value="">-- All --</option>';
                sizes.forEach(s => { partySizeSelect.innerHTML += `<option value="${s}">${pbSizeLabel(s)}</option>`; });
                partySizeFilter.style.display = 'block';
            } else {
                partySizeFilter.style.display = 'none';
            }

            // Invocation dropdown — TOA only
            if (isTOA(boss)) {
                const invocs = [...new Set(records.map(pb => pb.invocation_level != null ? pb.invocation_level : '?'))]
                    .sort((a, b) => (a === '?' ? 1 : b === '?' ? -1 : a - b));
                invocSelect.innerHTML = '<option value="">-- All --</option>';
                invocs.forEach(inv => {
                    const label = inv === '?' ? 'Unknown' : `Invoc ${inv}`;
                    invocSelect.innerHTML += `<option value="${inv}">${label}</option>`;
                });
                invocFilter.style.display = 'block';
            } else {
                invocFilter.style.display = 'none';
            }

            renderPBContent();
        };

        window.renderPBContent = function() {
            const boss = document.getElementById('pbBossSelect').value;
            const sizeVal = document.getElementById('pbPartySizeSelect') ? document.getElementById('pbPartySizeSelect').value : '';
            const invocVal = document.getElementById('pbInvocSelect') ? document.getElementById('pbInvocSelect').value : '';
            const container = document.getElementById('pbTableContent');
            if (!boss || !container) return;

            let records = _pbData[boss] || [];

            // Apply party size filter
            if (sizeVal) {
                records = records.filter(pb => (pb.party_size || 1) === Number(sizeVal));
            }

            // Apply invocation filter (TOA only)
            if (isTOA(boss) && invocVal) {
                records = records.filter(pb => {
                    const inv = pb.invocation_level != null ? String(pb.invocation_level) : '?';
                    return inv === invocVal;
                });
            }

            if (records.length === 0) {
                container.innerHTML = `<div style="text-align: center; color: #666; padding: 40px;">No records found for this selection</div>`;
                return;
            }

            // If no filters applied, group by the relevant dimensions
            const noFilter = !sizeVal && !invocVal;
            if (noFilter) {
                const sizes = [...new Set(records.map(pb => pb.party_size || 1))].sort((a, b) => a - b);
                if (sizes.length > 1 || isTOA(boss)) {
                    let html = '';
                    sizes.forEach(size => {
                        const sizeGroup = records.filter(pb => (pb.party_size || 1) === size);
                        if (isTOA(boss)) {
                            const invocs = [...new Set(sizeGroup.map(pb => pb.invocation_level != null ? pb.invocation_level : '?'))]
                                .sort((a, b) => (a === '?' ? 1 : b === '?' ? -1 : a - b));
                            invocs.forEach(inv => {
                                const invGroup = sizeGroup.filter(pb => (pb.invocation_level != null ? pb.invocation_level : '?') === inv);
                                const label = `${pbSizeLabel(size)} · Invoc ${inv === '?' ? 'Unknown' : inv}`;
                                html += `<div style="font-weight:bold;color:#8B6914;margin:14px 0 6px 0;padding:4px 10px;background:rgba(205,139,45,0.12);border-left:3px solid #cd8b2d;">⚔️ ${label}</div>`;
                                html += renderPBTable(invGroup);
                            });
                        } else {
                            html += `<div style="font-weight:bold;color:#8B6914;margin:14px 0 6px 0;padding:4px 10px;background:rgba(205,139,45,0.12);border-left:3px solid #cd8b2d;">👥 ${pbSizeLabel(size)}</div>`;
                            html += renderPBTable(sizeGroup);
                        }
                    });
                    container.innerHTML = html;
                    return;
                }
            }

            // When filtered, show the columns for whatever wasn't used as the filter
            const showPartyCol = !!invocVal && !sizeVal;   // filtered by invoc only → show party size
            const showInvocCol = isTOA(boss) && (!!sizeVal && !invocVal);  // filtered by party only → show invoc
            const showBothCols = isTOA(boss) && !sizeVal && !invocVal;    // no filter, single group → show both

            container.innerHTML = renderPBTable(records, {
                showParty: showPartyCol || showBothCols,
                showInvoc: showInvocCol || showBothCols
            });
        };

        function renderPBTable(records, opts) {
            const showParty = opts && opts.showParty;
            const showInvoc = opts && opts.showInvoc;
            const sorted = [...records].sort((a, b) => a.time_seconds - b.time_seconds);
            const medals = ['🥇', '🥈', '🥉'];
            const rowClass = i => i === 0 ? 'rank-gold' : i === 1 ? 'rank-silver' : i === 2 ? 'rank-bronze' : '';

            let rows = '';
            sorted.forEach((pb, i) => {
                const medal = medals[i] || `#${i + 1}`;
                const date = pb.timestamp ? new Date(pb.timestamp).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
                const partyCell = showParty ? `<td>${pbSizeLabel(pb.party_size || 1)}</td>` : '';
                const invocCell = showInvoc ? `<td>${pb.invocation_level != null ? pb.invocation_level : '—'}</td>` : '';
                rows += `
                    <tr class="${rowClass(i)}">
                        <td style="text-align:center;font-size:15px;">${medal}</td>
                        <td style="font-weight:bold;font-family:monospace;">${pb.time_string || '—'}</td>
                        <td>${pb.player}</td>
                        ${partyCell}${invocCell}
                        <td style="color:#666;font-size:12px;">${date}</td>
                    </tr>`;
            });

            const partyHeader = showParty ? '<th>Party</th>' : '';
            const invocHeader = showInvoc ? '<th>Invoc</th>' : '';

            return `
                <table class="boss-contribution-table">
                    <thead><tr>
                        <th style="width:36px;"></th>
                        <th>Time</th>
                        <th>Player</th>
                        ${partyHeader}${invocHeader}
                        <th>Date</th>
                    </tr></thead>
                    <tbody>${rows}</tbody>
                </table>`;
        }

        // ============================================
        // CHANGELOG MODAL
        // ============================================

        // Changelog data (update this manually or load from JSON file)
        const changelogData = [
            {
                version: "v2.22.0",
                date: "2027-01-01",
                title: "Countdown follows your board",
                changes: [
                    { type: "fix", text: "The countdown now runs to the end of the board you are viewing, instead of the end of the whole event." },
                    { type: "improvement", text: "Finished bingos no longer appear in the board buttons while a new one is running. You can still find them under Past Bingos." }
                ]
            },
            {
                version: "v2.21.1",
                date: "2027-01-01",
                title: "Total Value Looted fix",
                changes: [
                    { type: "fix", text: "Total Value Looted counted some drops twice. It now matches the totals in Past Bingos, and shows the loot for the board you are viewing." }
                ]
            },
            {
                version: "v2.21.0",
                date: "2027-01-01",
                title: "The site follows the live bingo",
                changes: [
                    { type: "improvement", text: "The title, countdown, Boss KC, luck, analytics, timeline and total loot now follow whichever bingo is running, and the site opens on a live board instead of a finished one. Finished bingos, including your Year in Review, are under Past Bingos." }
                ]
            },
            {
                version: "v2.20.1",
                date: "2027-01-01",
                title: "Boss KC scope fix",
                changes: [
                    { type: "fix", text: "The boss effort breakdown in Boss Kill Counts now follows the board, event or date range you choose, instead of always showing the default period." }
                ]
            },
            {
                version: "v2.20.0",
                date: "2027-01-01",
                title: "Automatic line bonuses",
                changes: [
                    { type: "feature", text: "Row, column and diagonal bonuses are now worked out automatically: each line is worth the total points of its tiles. For example, a row of five 20-point tiles gives a 100-point bonus." },
                    { type: "improvement", text: "Admins can still set their own bonus for any line under Configure Bonuses. Leave a box blank to keep that line automatic." }
                ]
            },
            {
                version: "v2.19.1",
                date: "2027-01-01",
                title: "Year in Review card fix",
                changes: [
                    { type: "fix", text: "Player names were cut off on some downloaded Year in Review cards, mainly those with 5 or 6 trophies." }
                ]
            },
            {
                version: "v2.19.0",
                date: "2026-12-31",
                title: "Year in Review is now a story",
                changes: [
                    { type: "feature", text: "Your Year in Review now plays as a set of animated pages: your total loot and top 5 drops, your rarest drops and luck, your journey through the event, and a trophy cabinet, finishing on the card you can download and share. Tap to move forwards or back, and hold to pause." },
                    { type: "fix", text: "GP amounts of round tens or hundreds of millions no longer lose a zero (180M was showing as 18M)." }
                ]
            },
            {
                version: "v2.18.7",
                date: "2026-12-31",
                title: "Year in Review KC count",
                changes: [
                    { type: "fix", text: "The Year in Review now counts kills at bosses tracked only by the plugin, such as Tormented Demons, so KC Gained and the Top Grinder trophy match the Effort tab." }
                ]
            },
            {
                version: "v2.18.6",
                date: "2026-12-31",
                title: "Every trophy on show",
                changes: [
                    { type: "fix", text: "The Year in Review card now shows every trophy you earned, instead of stopping at 9 with a \"+1 more\" note. Trophies shrink to fit when you have lots." }
                ]
            },
            {
                version: "v2.18.5",
                date: "2026-12-31",
                title: "Tidier tiles",
                changes: [
                    { type: "improvement", text: "Removed the small chart icon and counter from under tiles. You can still see your progress by clicking a tile." }
                ]
            },
            {
                version: "v2.18.4",
                date: "2026-12-28",
                title: "Swap tiles around",
                changes: [
                    { type: "feature", text: "Admins can swap two tiles on a board: turn on Edit Mode, press Swap Tiles, then click the two tiles. Completions, set bonuses and tile bonuses move with them, so a finished board can be rearranged without rebuilding it." }
                ]
            },
            {
                version: "v2.18.3",
                date: "2026-12-28",
                title: "Clearer repeat-drop scoring",
                changes: [
                    { type: "improvement", text: "The repeat-drop banner on a board is easier to read: runs of the same share are joined up, for example \"2nd 75% \u00b7 3rd 50% \u00b7 4th 25% \u00b7 5th\u201311th 10% \u00b7 then nothing\"." }
                ]
            },
            {
                version: "v2.18.2",
                date: "2026-12-28",
                title: "Tile edits save again",
                changes: [
                    { type: "fix", text: "Editing a tile and pressing Save now saves it to the board. Before, the change showed for a few seconds and was then replaced by the old tile." }
                ]
            },
            {
                version: "v2.18.1",
                date: "2026-12-28",
                title: "Change a board's size",
                changes: [
                    { type: "improvement", text: "A board's size can now be changed after it is made (for example 4x4 to 5x5) from its Edit form in Events & Boards. Tiles stay in the same row and column, and set bonuses and tile bonuses move with them. It only works until someone has completed a tile on that board." }
                ]
            },
            {
                version: "v2.18.0",
                date: "2026-12-17",
                title: "New tile types",
                changes: [
                    { type: "feature", text: "Progress tiles: a tile can now ask for a running total (e.g. 10 of any of several items), every item a set number of times, one item from each group, or one complete set from several options. Your progress shows on the tile, like 6/10." },
                    { type: "feature", text: "Boards can have set bonuses: finish every tile in a named group of tiles for a bonus." },
                    { type: "feature", text: "Free squares: a tile that counts as done for everyone when working out lines and sets." },
                    { type: "feature", text: "Line capture boards: finishing a line banks its points and resets those tiles, so lines can be won again and again." },
                    { type: "feature", text: "Progress tiles can optionally score again when repeated." },
                    { type: "improvement", text: "Admins: the Edit Tile window now asks how the tile is completed in plain English and shows what players will need to do. Set bonuses and bonus tiles are picked by clicking them on a small copy of the board." },
                    { type: "improvement", text: "Admins: a missed drop can now be added so it counts on the board, and ticking a tile by hand applies bonus multipliers and line capture." },
                    { type: "feature", text: "Admins can check any player and fix mistakes: edit or remove completions and progress, undo a banked line, remove drops added by hand, and add or take away points with a reason." }
                ]
            },
            {
                version: "v2.17.0",
                date: "2026-12-11",
                title: "Bonus multipliers and duplicate drops",
                changes: [
                    { type: "feature", text: "Boards can now have bonus multipliers: a boss of the month, bonus items, or a set of double-points tiles, each with its own dates. Live bonuses are shown above the board and as a badge on the affected tiles." },
                    { type: "feature", text: "Admins can roll a random set of tiles to be worth extra points for a month." },
                    { type: "feature", text: "Boards can now score duplicate drops: a repeat of an item you already have earns a share of the tile's points (for example 50% for the second copy, 25% for the third)." },
                    { type: "improvement", text: "The Year in Review points now include bonus multipliers and duplicate drops." }
                ]
            },
            {
                version: "v2.16.2",
                date: "2026-12-11",
                title: "Fairer Year in Review trophies",
                changes: [
                    { type: "improvement", text: "Last-Minute Hero now goes to whoever completes the most tiles in the final month of the bingo, instead of just the final 24 hours." },
                    { type: "improvement", text: "Speed Demon now goes to whoever completes the most tiles in any single week, instead of a single day." }
                ]
            },
            {
                version: "v2.16.1",
                date: "2026-10-16",
                title: "Look at any board, any month",
                changes: [
                    { type: "feature", text: "KC gained, the Luck tracker and Personal Bests can now be filtered to any board, a whole event, or a custom date range - so you can look back at, say, just February's board or a 6 month board. Doom delves, raids and the plugin's kill counts are included for whatever period you pick. All Time views are unchanged." },
                    { type: "improvement", text: "When an event has lots of boards (like a year of monthly boards), the board switcher now shows the long boards as buttons and the monthly ones in a dropdown with previous and next arrows, so it's easy to go back and look at January." },
                    { type: "improvement", text: "KC gained now also counts the bosses only the RuneLite plugin tracks - Tormented Demons, the gorillas and the raid entry modes - for the current bingo and for any period you pick." },
                    { type: "improvement", text: "Drops and deaths that happen outside the event's dates are now properly ignored." }
                ]
            },
            {
                version: "v2.16.0",
                date: "2026-10-15",
                title: "Multiple boards",
                changes: [
                    { type: "feature", text: "An event can now run more than one board at once - for example a long board running underneath with shorter seasonal or monthly boards on top. Switch between them with the buttons above the board." },
                    { type: "feature", text: "A drop now counts on every board it's on while that board is live, so one item can score on several boards at once." },
                    { type: "feature", text: "The leaderboard can show a single board, a combined leaderboard that adds up each board's points, or any boards you pick yourself." },
                    { type: "feature", text: "Analytics can now be filtered by board, by a whole event, or by a custom date range." },
                    { type: "feature", text: "Boards can be set up as team boards, where tiles and lines count for the team instead of the individual." },
                    { type: "improvement", text: "Past Bingos now keeps every board from an event together, with each board's standings, its board, and the combined standings." }
                ]
            },
            {
                version: "v2.15.1",
                date: "2026-10-09",
                title: "Cleaner Year in Review view",
                changes: [
                    { type: "improvement", text: "The Year in Review now opens as just the card on its own, with no box around it and no scroll bar. Click anywhere outside it (or press Esc) to close it." },
                    { type: "improvement", text: "The Download PNG and Copy to Clipboard buttons now match the card's dark and gold look." }
                ]
            },
            {
                version: "v2.15.0",
                date: "2026-10-08",
                title: "Year in Review makeover",
                changes: [
                    { type: "feature", text: "Brand new Year in Review card: a dark and gold design with custom artwork, a big GP figure, your stats and highlights, and a trophy cabinet. Still downloadable as a PNG or copyable straight into Discord." },
                    { type: "feature", text: "Your final place on the points leaderboard (1st, 2nd, 3rd...) now shows big on the card, with a line to either celebrate or roast it." },
                    { type: "feature", text: "12 new trophies to win: Completionist, Bingo!, Gold Hoarder, Boss Hopper, Specialist, Last-Minute Hero, Speed Demon, Lone Wolf, Night Owl, Dry Spell Survivor, Weekend Warrior and Weekday Warrior. Every trophy has its own artwork." },
                    { type: "improvement", text: "Hover over (or tap) a trophy to see what it's for. The downloaded image still spells every trophy out, since a picture can't be hovered." },
                    { type: "improvement", text: "The little comments on the card are different for different people now, and depend on where you finished on points and on GP looted. Expect some banter." },
                    { type: "improvement", text: "The page is now called 'Unsociables 2026 Bingo' (tab title, header and the default event name)." }
                ]
            },
            {
                version: "v2.14.0",
                date: "2026-10-07",
                title: "Past Bingos",
                changes: [
                    { type: "feature", text: "Added '📚 Past Bingos' (under Progress). Every finished bingo is kept so you can look back at it any time: the final standings, the board with who completed what, boss kills, luck, drops and personal bests." },
                    { type: "feature", text: "Click anyone in a past bingo's standings to see their recap card, and use 'Player history' to see how a player did in every bingo they've played." },
                    { type: "improvement", text: "A bingo is saved automatically soon after it ends, so nothing is lost when the next one starts." }
                ]
            },
            {
                version: "v2.13.46",
                date: "2026-10-06",
                title: "Fixed Tormented Demon and gorilla luck",
                changes: [
                    { type: "fix", text: "Tormented Demons and the gorillas no longer show a player's whole lifetime kill count against zero drops on the Luck tab when their plugin first synced without that boss. Kills are now counted from the first sync that included the boss." }
                ]
            },
            {
                version: "v2.13.45",
                date: "2026-10-06",
                title: "Doom kills match the in-game count",
                changes: [
                    { type: "fix", text: "Doom of Mokhaiotl in Boss KC now shows just two lines, Delve 8 and Delve 9+, which together equal the in-game kill count (it starts at delve 8). Delves 1 to 7 no longer count as kills there; they still count towards Doom's luck." }
                ]
            },
            {
                version: "v2.13.44",
                date: "2026-10-06",
                title: "Doom delves shown level by level in Boss KC",
                changes: [
                    { type: "improvement", text: "Doom of Mokhaiotl now shows in Effort, Boss Contribution and the other Boss KC pages as one line per delve level (Delve 1 to 8, then Delve 9+), using your real delve counts from the RuneLite plugin instead of the hiscores' deep-delve-only number. Players whose plugin hasn't synced Doom yet keep the old single line." }
                ]
            },
            {
                version: "v2.13.43",
                date: "2026-10-05",
                title: "Eye of Ayak counts, and Tormented Demon / gorilla luck for the current bingo",
                changes: [
                    { type: "fix", text: "Drops the game names with '(uncharged)' on the end, like the Eye of Ayak, now count towards bingo tiles and the Luck tab. Before, they were missed because the name didn't match exactly." },
                    { type: "feature", text: "Tormented Demons and the gorillas now get luck for the current bingo too. Their kills are counted from each player's first plugin sync, and only drops from then on count, so it's approximate and the Luck tab shows the date it's counted since." },
                ]
            },
            {
                version: "v2.13.42",
                date: "2026-10-05",
                title: "Plugin sync status shows Doom and each kind of data",
                changes: [
                    { type: "improvement", text: "The Plugin Sync Status view now puts a clear tick or cross next to each kind of data - collection log pages, kill counters, Doom delves and raids - right on each player's line. Expanding a player shows exactly what has arrived and when, including their delve counts for each Doom level, and says what to do if something hasn't synced." },
                ]
            },
            {
                version: "v2.13.41",
                date: "2026-10-05",
                title: "Plugin sync status for admins",
                changes: [
                    { type: "feature", text: "Admins can now see what each player's RuneLite plugin has sent, from the Admin menu (Data > Plugin Sync Status). It shows who is syncing and when they last did, plus a tick list of every collection log page showing which ones have arrived and which haven't, so it's easy to spot when someone's plugin isn't sending properly." },
                ]
            },
            {
                version: "v2.13.40",
                date: "2026-10-05",
                title: "Raid luck now shows each mode",
                changes: [
                    { type: "improvement", text: "Chambers of Xeric, Theatre of Blood and Tombs of Amascut rows now have a 'By mode' breakdown when you expand them - how many raids you've done in Normal, Challenge Mode, Entry, Expert or Hard, how many of those we have points for, and the uniques each mode should have given you. The luck score itself stays one combined number per raid, because the collection log can't tell which mode a unique came from." },
                ]
            },
            {
                version: "v2.13.39",
                date: "2026-10-05",
                title: "Doom of Mokhaiotl luck uses your real delves",
                changes: [
                    { type: "improvement", text: "Doom's luck used to count only the deep delves the hiscores show, each at the lowest drop rate, which was far too harsh. With the RuneLite plugin it now counts every delve you've completed at every level (read from the Doom scoreboard, then kept up to date after each delve) against the real drop rate for that level. This applies to both the current bingo and All Time." },
                ]
            },
            {
                version: "v2.13.38",
                date: "2026-10-04",
                title: "Raid luck for Chambers of Xeric, Theatre of Blood and Tombs of Amascut",
                changes: [
                    { type: "feature", text: "The Luck tab now scores the three raids. Your chance of a unique each raid comes from your own points (and the raid level for Tombs), so your luck is worked out from what you actually earned. All Time covers every raid we know about against your whole collection log; the current bingo only counts raids dated inside the event. Older raids are picked up from your saved RuneLite raid screenshots, so previous raids count as well." },
                ]
            },
            {
                version: "v2.13.37",
                date: "2026-10-03",
                title: "RuneLite plugin token",
                changes: [
                    { type: "feature", text: "Admins can now generate and rotate a RuneLite plugin token from the Admin menu (Data > RuneLite Plugin Token). It's what your group's members paste into the Bingo Luck Sync plugin, and it only works for the plugin - it can't change your bingo. Rotating it instantly stops the old one working." },
                ]
            },
            {
                version: "v2.13.36",
                date: "2026-10-02",
                title: "Fixed Hueycoatl hides counting 3x in All Time Luck",
                changes: [
                    { type: "fix", text: "The Hueycoatl drops its hide as a stack of 3, and the collection log counts items received rather than drops - so one hide drop was showing up as 3 in All Time Luck. It's now counted as one drop. Hueycoatl hide is the only tracked drop that comes in a stack, so nothing else was affected." },
                ]
            },
            {
                version: "v2.13.35",
                date: "2026-10-02",
                title: "Luck now weighs rare drops properly",
                changes: [
                    { type: "improvement", text: "Luck used to count every notable drop as 1, so a 1/400 Enhanced crystal weapon seed counted the same as a 1/50 armour seed. Every drop is now worth its own drop rate in kills (a 1/400 counts as 400, a 1/50 as 50), and scores are shown as kills ahead of or behind rate - so getting a rare drop early now actually shows up as the luck it is. Click any boss to see each item's own rate, expected, and actual. This also feeds the Tiny Violin and Silver Spoon recap badges." },
                ]
            },
            {
                version: "v2.13.34",
                date: "2026-10-02",
                title: "Added Kraken tentacle to Kraken's luck calc",
                changes: [
                    { type: "feature", text: "Kraken tentacle (1/400) wasn't curated at all, so it never factored into Kraken's \"expected\" drops. It's also droppable from ordinary Cave krakens (not the boss, not KC-tracked) at a much rarer 1/1200 though, so - same as Grotesque Guardians' Granite maul - it's excluded from the All Time collection-log boost specifically, since a logged copy can't be told apart from a Cave kraken one. A live Dink-captured drop with a clean Kraken source still counts normally." },
                ]
            },
            {
                version: "v2.13.33",
                date: "2026-10-02",
                title: "Fixed Trident of the seas never counting at Kraken",
                changes: [
                    { type: "fix", text: "Kraken's own unique was curated as \"Trident of the seas\", but the real item (in Dink, the wiki, and the collection log) is called \"Trident of the seas (full)\" - the name never matched, so not a single Trident drop has ever counted toward Kraken's luck, for anyone, in either mode. Fixed the name and refreshed Kraken's droprate file, which also removes a side-effect double-count the old stale name was quietly causing." },
                ]
            },
            {
                version: "v2.13.32",
                date: "2026-10-02",
                title: "Fixed blank-source drops being lost in Current Bingo Luck too",
                changes: [
                    { type: "fix", text: "A drop with no source on the Discord message (Dink occasionally omits it) falls back to the item's own known boss - but for an item shared between a few bosses (Crystal weapon seed, godsword shards, etc.) that fallback couldn't actually pick one, so the drop silently didn't count anywhere. This was already fixed for the All Time collection-log boost, but the same gap was also quietly losing real drops from Current Bingo's own numbers (and All Time's non-collection-log drops) - found when a player's All Time and Current Bingo actual counts for the same boss didn't match despite having the exact same KC in both. Now resolved the same way everywhere: whichever of the named bosses the player has the most KC in." },
                ]
            },
            {
                version: "v2.13.31",
                date: "2026-10-02",
                title: "Godsword shards and DT2 materials now count in All Time Luck",
                changes: [
                    { type: "fix", text: "Godsword shards (General Graardor/Zilyana/Kree'arra/K'ril) and the DT2 bosses' shared Virtus pieces + Chromium ingot (Duke Sucellus/Leviathan/Whisperer/Vardorvis) were being counted in \"expected\" for all the bosses they can drop from, but could never count toward \"actual\" in All Time - their source was a generic group label with no single boss to attribute a collection-log copy to, so real pre-Dink drops of them were invisible. Now attributed to whichever of the group the player has the most KC in, same as the earlier Gauntlet/Callisto fix - General Graardor's expected-vs-actual alone picked up 5 extra real shards for one player." },
                ]
            },
            {
                version: "v2.13.30",
                date: "2026-10-02",
                title: "Fixed several bosses' drops not counting in All Time Luck",
                changes: [
                    { type: "fix", text: "The Dagannoth Kings' rings (Berserker, Warrior, Archers, Seers) were curated under a generic \"Dagannoth Kings\" source instead of the specific one each actually drops from, so the collection-log boost couldn't match them to a real boss and silently skipped them - a player with real DK ring drops could still show 0. Corrected to the right individual boss (e.g. Berserker/Warrior ring → Dagannoth Rex) for each." },
                    { type: "fix", text: "Fixed the same issue for the Royal Titans (was listed under the two titans' individual names instead of the single combined boss), TzKal-Zuk/TzTok-Jad's capes (had a parenthetical note attached that broke the match), and Sol Heredit's Colosseum uniques (were listed under the activity's name, Fortis Colosseum, instead of the boss itself)." },
                    { type: "fix", text: "Items genuinely shared between two bosses (e.g. Callisto/Artio's Claws of Callisto and Tyrannical ring) weren't getting the All Time boost at all when the curated source used a plain \"/\" instead of \" / \" with spaces - both formats are now handled the same way." },
                ]
            },
            {
                version: "v2.13.29",
                date: "2026-10-02",
                title: "Adjusted The Hueycoatl's droprates for mass worlds",
                changes: [
                    { type: "fix", text: "The Hueycoatl's wiki droprates are per-kill at 100% contribution (i.e. solo) - the wiki's own page notes the real chance is \"individual per player and scaled by contribution\", which massively inflated \"expected\" drops for anyone farming it the normal way, in a mass. There's no way to know each kill's actual contribution share, so this is a rough approximation rather than an exact fix: rates are now divided by 20, the player cap of World 420 (the standard Hueycoatl mass world). Still an estimate, and it'll run the other way for anyone who solos/duos it, but it's much closer than treating every kill as solo." },
                ]
            },
            {
                version: "v2.13.28",
                date: "2026-10-02",
                title: "Fixed The Gauntlet using Corrupted Gauntlet's droprates",
                changes: [
                    { type: "fix", text: "The Gauntlet's \"expected\" drops in Luck were calculated using Corrupted Gauntlet's rates (1/50) instead of its own - the wiki page lists both modes' full reward tables separately, and the scraper was only keeping whichever one it read last. The Gauntlet now correctly uses its own real rates (1/120 for the seeds, 1/2000 for Enhanced crystal weapon seed, which turns out to not be Corrupted-exclusive after all) - Corrupted Gauntlet's own numbers were already right and are unaffected." },
                ]
            },
            {
                version: "v2.13.27",
                date: "2026-10-02",
                title: "Fixed two All Time Luck accuracy bugs",
                changes: [
                    { type: "fix", text: "Grotesque Guardians was showing drops that never happened - Granite maul is also dropped by ordinary Gargoyles (unrelated, far more common), and the collection log boost couldn't tell those apart, so it was crediting Grotesque Guardians for every Granite maul ever obtained from either source. It's now excluded from the collection-log boost specifically (a real Dink-tracked Grotesque Guardians drop still counts fine)." },
                    { type: "fix", text: "Crystal weapon seed / Crystal armour seed (dropped by both The Gauntlet and Corrupted Gauntlet) were being skipped by the collection-log boost entirely, since it had no way to tell which mode they came from - undercounting Corrupted Gauntlet specifically, since that's almost always the one people actually grind. It now attributes them to whichever of the two a player has more kill count in." },
                ]
            },
            {
                version: "v2.13.26",
                date: "2026-10-01",
                title: "All Time Luck now uses full collection log history",
                changes: [
                    { type: "feature", text: "All Time Luck was undercounting everyone's real drops, since Dink drop tracking only goes back to whenever it was first installed on each account - any notable item obtained before that was invisible to it. All Time now also checks each player's full collection log (synced via groupiron.men) for a much more complete picture of what's actually been obtained over the account's whole history. Current Bingo luck is unaffected - it's still based purely on this event's own tracked drops." },
                ]
            },
            {
                version: "v2.13.25",
                date: "2026-10-01",
                title: "Fixed Gauntlet/Hueycoatl/Leviathan/Whisperer missing from Luck",
                changes: [
                    { type: "fix", text: "The Gauntlet, Corrupted Gauntlet, The Hueycoatl, The Leviathan and The Whisperer weren't showing up in the Luck tab at all, for anyone - a key-naming mismatch meant their wiki-sourced droprates were silently unused. Also fixed Corrupted Gauntlet's droprates being missing entirely (its wiki page shares The Gauntlet's drop table) and corrected which crystal seed items actually drop from which mode." },
                ]
            },
            {
                version: "v2.13.24",
                date: "2026-10-01",
                title: "Luck Tracker now supports All Time",
                changes: [
                    { type: "feature", text: "The '🍀 Luck' tab now follows the Current Bingo/All Time toggle like the rest of Boss Kill Counts - All Time compares each player's total account KC per boss against every notable drop they've ever gotten, not just this event." },
                ]
            },
            {
                version: "v2.13.23",
                date: "2026-10-01",
                title: "New: Luck Tracker",
                changes: [
                    { type: "feature", text: "Added a '🍀 Luck' tab to Boss Kill Counts, alongside Effort and Boss Contribution, showing how everyone's actual drops compare to what their kill count should've produced - overall per player, and broken down boss by boss. Unlike the Tiny Violin/Silver Spoon badges on the end-of-event recap, this is viewable any time during the event." },
                ]
            },
            {
                version: "v2.13.22",
                date: "2026-10-01",
                title: "Fixed drops missing from the luck badges",
                changes: [
                    { type: "fix", text: "Tiny Violin and Silver Spoon were undercounting a player's drops when Discord's own drop message didn't say which boss it came from (this happens occasionally and is out of our control) - those drops are now matched to the right boss using the item itself, since several drops only ever come from one specific boss anyway." },
                ]
            },
            {
                version: "v2.13.21",
                date: "2026-10-01",
                title: "Fixed incorrect KC Gained numbers",
                changes: [
                    { type: "fix", text: "Boss KC Effort and each player's KC Gained were pulling wrong numbers for some bosses, because our very first 'starting KC' snapshot was missing data for them — a boss missing from that snapshot showed a player's entire lifetime kill count as 'gained' instead of just what they'd done since the event started. KC Gained is now calculated directly from WiseOldMan's own 'gained' endpoint using the event's actual start date, refreshed automatically every few hours." },
                ]
            },
            {
                version: "v2.13.20",
                date: "2026-09-30",
                title: "Event Recap gets two new luck badges",
                changes: [
                    { type: "feature", text: "Added '🎻 Tiny Violin' and '🥄 Silver Spoon' to the Event Recap card — awarded to the driest and luckiest players on the team, based on how their actual notable drops compared to what their kill count should've produced" },
                ]
            },
            {
                version: "v2.13.19",
                date: "2026-09-29",
                title: "Rank widget links to Rank History",
                changes: [
                    { type: "improvement", text: "The Group rank/prestige/XP widget at the top of the page now opens Group Rank History when clicked, on top of the existing menu link - so there are two quick ways to get there." },
                ]
            },
            {
                version: "v2.13.18",
                date: "2026-09-29",
                title: "Total Value Looted links to the Loot Table",
                changes: [
                    { type: "improvement", text: "Clicking the 💰 Total Value Looted widget at the top of the page now jumps straight to the Loot Table (By Value) in Analytics instead of doing nothing." },
                ]
            },
            {
                version: "v2.13.17",
                date: "2026-09-30",
                title: "Drop History no longer caps out at 1000",
                changes: [
                    { type: "fix", text: "Drop History was silently capped at the 1000 most recent drops, so older ones simply didn't appear no matter how far you scrolled. It now keeps loading more as you scroll down, all the way back through your full history." },
                    { type: "improvement", text: "Type/Search/Value filters in Drop History now search your entire history instead of only whatever was already on screen." },
                ]
            },
            {
                version: "v2.13.16",
                date: "2026-09-28",
                title: "Changelog closes on click-off",
                changes: [
                    { type: "fix", text: "The Changelog window now closes when you click outside it, matching every other popup window instead of requiring you to scroll up to find the X button." },
                ]
            },
            {
                version: "v2.13.15",
                date: "2026-09-25",
                title: "New menu layouts",
                changes: [
                    { type: "feature", text: "The long row of buttons up top is replaced by a proper menu, grouped into Drops, Bosses and Progress. Every sub-page (Trends, Activity, Items & Value, Gear Contribution, and Boss KC's Overview, Leaderboards, Effort and Boss Contribution) is now listed right in the menu, so one click takes you straight to it." },
                    { type: "feature", text: "Choose the menu layout you like best - a left-hand sidebar (the default), a top bar with dropdowns, or a ☰ Menu button that slides the menu out from the left. Switch any time from the banner at the top and message me in Discord to say which one you prefer. Your choice is remembered." },
                    { type: "improvement", text: "Show Bonuses now sits just above the board, and Export Data, Changelog and Admin Login are tucked away at the bottom of the menu." },
                ]
            },
            {
                version: "v2.13.14",
                date: "2026-09-24",
                title: "Cleaner Tile Race timeline",
                changes: [
                    { type: "improvement", text: "The Tile Race timeline now skips days where no tiles were completed - both the day-by-day list and the bar chart only show days with activity (day numbers still count from the event start, so a gap like Day 2 → Day 5 means nothing happened in between)" },
                ]
            },
            {
                version: "v2.13.13",
                date: "2026-09-10",
                title: "Gear Contribution tracking",
                changes: [
                    { type: "feature", text: "New \"🛡️ Gear Contribution\" tab in Analytics shows who's actually brought in the most gear all-time - toggle between 👑 Boss/Raid Uniques (twisted bow, DT2 weapons, GWD sets, etc.) and ⚔️ Rune-tier+ PvM Gear (any rune-tier-or-better weapon/armour/shield from a real drop), and click a player to see exactly which items count" },
                    { type: "fix", text: "Drop counts everywhere in Analytics (charts, loot tables, timeline, Gear Contribution) were quietly double-counting some rare drops when the Loot Drop and Collection Log messages for the same pickup arrived more than 5 seconds apart - the matching window is now 60 seconds" },
                    { type: "improvement", text: "Drops for a stack of the same item (e.g. \"3x Echo crystal\") now count as 3 instead of 1, once backfilled with the updated !backfill_rarity" },
                ]
            },
            {
                version: "v2.13.12",
                date: "2026-08-27",
                title: "Fixed missing item icons",
                changes: [
                    { type: "fix", text: "Item icons could disappear after the OSRS Wiki renamed a page (e.g. Eye of Ayak) - icon lookups now also try proper title-case capitalization when matching the wiki's image file names." },
                ]
            },
            {
                version: "v2.13.11",
                date: "2026-08-26",
                title: "Fixed broken charts",
                changes: [
                    { type: "fix", text: "Rank History, Analytics, and Timeline had all stopped rendering their charts - a stray HTML comment was silently commenting out the Chart.js library include, so none of the charting screens had access to it. Fixed." },
                ]
            },
            {
                version: "v2.13.10",
                date: "2026-08-22",
                title: "Confetti congrats popup",
                changes: [
                    { type: "feature", text: "First-time visitors now get a one-off congratulations popup with a confetti blast, celebrating MothersFeet as the first in the group to complete both the Inferno (Infernal Cape) and the Quiver of Completion" },
                ]
            },
            {
                version: "v2.13.9",
                date: "2026-08-17",
                title: "Export your own data",
                changes: [
                    { type: "feature", text: "New 📤 Export Data button lets anyone download the raw drop history, boss kill counts, personal bests, and rank history as CSV files, ready to open in Excel/Sheets for your own analytics" },
                ]
            },
            {
                version: "v2.13.8",
                date: "2026-08-16",
                title: "Drop source formatting fix",
                changes: [
                    { type: "fix", text: "Collection log drop sources (e.g. \"Tombs of Amascut: Expert Mode\") no longer show stray code-block formatting characters around the name in the analytics drilldown" },
                ]
            },
            {
                version: "v2.13.7",
                date: "2026-08-16",
                title: "Loot value table",
                changes: [
                    { type: "feature", text: "Added a Loot Table to Analytics → Items & Value — every priced drop sorted highest to lowest (unlimited, nothing capped), with a toggle between one combined list for everyone and separate lists per player. Click it to pop it open full-size, same as the other charts. Respects the Current Bingo / All Time toggle and the existing filters" },
                ]
            },
            {
                version: "v2.13.6",
                date: "2026-08-15",
                title: "Analytics drilldown scoping fix",
                changes: [
                    { type: "fix", text: "Clicking a player in the Items & Value drop-down leaderboards (or other chart drilldowns) now correctly shows only drops from the current bingo event instead of that player's all-time history" },
                ]
            },
            {
                version: "v2.13.5",
                date: "2026-08-13",
                title: "Badge meanings explained",
                changes: [
                    { type: "improvement", text: "Event Recap badges (MVP, Top Grinder, Rarest Drop, etc.) now come with a plain-English explanation baked right into the card, so it's still clear what they mean once it's downloaded or shared in Discord — not just a hover tooltip on the site" },
                ]
            },
            {
                version: "v2.13.4",
                date: "2026-08-13",
                title: "Rarest Drop text cleanup",
                changes: [
                    { type: "fix", text: "Fixed the Rarest Drop line on the Event Recap card showing raw \"```\" code-block formatting around the odds (e.g. \"```1 in 500.0 (0.2%)```\") instead of just the odds themselves" },
                ]
            },
            {
                version: "v2.13.3",
                date: "2026-08-13",
                title: "Event Recap gets a proper ceremony",
                changes: [
                    { type: "improvement", text: "Event Recap card now has a proper ribbon banner for the event name and a laurel flourish around the GP figure — styled after Old School's own \"Year in Review\" emails, in the site's existing gold/parchment colors" },
                ]
            },
            {
                version: "v2.13.2",
                date: "2026-08-13",
                title: "Event Recap card redesign",
                changes: [
                    { type: "improvement", text: "Redesigned the Event Recap card — GP looted now gets its own headline figure, badges (MVP, Biggest Drop, etc.) show as gold wax-seal medallions instead of small tags, and the Drops/Tiles/KC stats are color-coded so the card doesn't read as one flat wall of identical boxes" },
                ]
            },
            {
                version: "v2.13.1",
                date: "2026-08-13",
                title: "Event Recap stays a surprise until the event ends",
                changes: [
                    { type: "fix", text: "'🎁 My Event Recap' now stays hidden for everyone until the event's end date has actually passed, instead of showing live mid-event stats and badges — admins can still log in to preview it early" },
                ]
            },
            {
                version: "v2.13.0",
                date: "2026-08-13",
                title: "Personal Event Recap cards + Event Archive",
                changes: [
                    { type: "feature", text: "Added '🎁 My Event Recap' — a personal, shareable stats card (GP looted, drops logged, tiles completed, KC gained, most valuable & rarest drops, first/last tile completed) plus badges like 🏆 MVP, 💰 Biggest Drop, 💎 Rarest Drop, 📅 Most Consistent, ⚔️ Top Grinder, 🥇 First Blood and 🌒 Closer" },
                    { type: "feature", text: "Recap cards can be downloaded as a PNG or copied straight to your clipboard to paste into Discord" },
                    { type: "feature", text: "Added an Event Archive so past events' recaps stick around and stay viewable after a new event starts (admins: use '📦 Archive Current Event' before clearing the board)" },
                ]
            },
            {
                version: "v2.12.3",
                date: "2026-08-12",
                title: "Leaderboard gets some life",
                changes: [
                    { type: "feature", text: "Player cards now smoothly slide into their new position when the standings shuffle, instead of just snapping" },
                    { type: "feature", text: "A ▲/▼ badge briefly flashes on a player's card when they move up or down the leaderboard" },
                    { type: "feature", text: "Added a '📈 +X since your last visit' badge showing how many points a player has gained since you last had the board open" },
                ]
            },
            {
                version: "v2.12.2",
                date: "2026-08-12",
                title: "Timeline fix for long-running events",
                changes: [
                    { type: "fix", text: "Fixed the Timeline showing the wrong 'Day 1' and dropping early completions for events running longer than 180 days — its safety cap was cutting off and sliding the window forward on this year-long event" },
                ]
            },
            {
                version: "v2.12.1",
                date: "2026-08-11",
                title: "Changelog notification badge",
                changes: [
                    { type: "feature", text: "The Changelog button now shows a 'NEW' badge whenever there are entries you haven't seen yet" },
                ]
            },
            {
                version: "v2.12.0",
                date: "2026-08-11",
                title: "Activity Heatmap, tabbed Analytics, and a checkbox fix",
                changes: [
                    { type: "feature", text: "Replaced the separate 'Activity by Day of Week' and 'Busiest Hours' charts with a single Day x Hour Activity Heatmap grid — actually shows things like 'busiest Saturday evenings' instead of two 1-D breakdowns that can't tell that apart from e.g. Tuesday mornings" },
                    { type: "feature", text: "Heatmap calls out the single busiest day/hour combo up top, and clicking any cell drills into that exact slice of history" },
                    { type: "improvement", text: "Reorganized the Analytics dashboard into Trends / Activity / Items & Value tabs instead of one long wall of 7 charts" },
                    { type: "fix", text: "Fixed the Analytics player-filter checkboxes rendering full-width and out of line with their names — a modal-wide input style meant for text fields was stretching checkboxes too" },
                    { type: "fix", text: "Fixed a scrollbar popping in and out when hovering heatmap cells near the edge of the grid — the hover 'pop' used a scale transform, which counts as scrollable overflow and jostled the horizontal scrollbar; swapped it for an inset highlight that never leaves the cell's box" },
                    { type: "feature", text: "Boss KC leaderboard data now refreshes automatically every 3 hours instead of only when an admin clicks 'Fetch All Players' KC'" },
                ]
            },
            {
                version: "v2.11.2",
                date: "2026-08-06",
                title: "Renamed the board, decluttered the controls bar",
                changes: [
                    { type: "improvement", text: "Renamed the page from 'OSRS Bingo Board' to 'Unsociables Bingo Board'" },
                    { type: "improvement", text: "Removed the 'Refresh Now' button — the board already auto-refreshes every 5 seconds, so it was a redundant, purely cosmetic click" },
                ]
            },
            {
                version: "v2.11.1",
                date: "2026-08-06",
                title: "Timeline now records real completion times",
                changes: [
                    { type: "improvement", text: "The /drop and manual-override endpoints now stamp each tile completion with an exact timestamp instead of the Timeline having to guess it from drop history" },
                    { type: "improvement", text: "Timeline falls back to the drop-history guess only for completions from before this change" },
                ]
            },
            {
                version: "v2.11.0",
                date: "2026-08-06",
                title: "Tile Race Timeline",
                changes: [
                    { type: "feature", text: "Added a 📅 Timeline button showing a day-by-day feed of when each tile was completed and by whom, reconstructed from drop history" },
                    { type: "feature", text: "Timeline includes a 'Tiles per Day' chart and a 'Most Active Days' leaderboard to highlight momentum swings" },
                ]
            },
            {
                version: "v2.10.1",
                date: "2026-08-06",
                title: "Drop value leaderboard, event-scoped analytics, and a main board GP total",
                changes: [
                    { type: "feature", text: "Added a Drop Value Leaderboard chart to Analytics — see who's looted the most GP this event" },
                    { type: "feature", text: "Added a 'Total Value Looted' stat card to the Analytics dashboard" },
                    { type: "feature", text: "Added a 'Current Bingo' / 'All Time' toggle to the Analytics dashboard, defaulting to just the active event's drops instead of all-time history" },
                    { type: "fix", text: "Dink can send a separate 'Collection Log' message alongside a 'Loot Drop' message for the same item pickup — the Boss KC 'Actual drops' stat and Analytics drop counts were counting both as two drops. Both now correctly count as one." },
                    { type: "feature", text: "Added a 'Total Value Looted' widget to the main board for an at-a-glance total of GP looted this bingo" },
                    { type: "improvement", text: "Moved the colour legend to a smaller strip directly under the title, freeing up space in the controls bar" },
                ]
            },
            {
                version: "v2.10.0",
                date: "2026-08-01",
                title: "Smarter Boss KC tracking, removed Deaths screen",
                changes: [
                    { type: "improvement", text: "Boss KC now automatically picks up every boss from the highscores instead of a fixed list, so newly added OSRS bosses show up without needing a code update" },
                    { type: "improvement", text: "Removed the Deaths tracking screen and its admin cleanup tool" },
                ]
            },
            {
                version: "v2.9.5",
                date: "2026-06-27",
                title: "Found the real cause of the board wipe bug",
                changes: [
                    { type: "fix", text: "The board-save endpoint had no authentication, so it could be silently overwritten by an unauthenticated request — saving now requires admin login" },
                    { type: "fix", text: "The site no longer silently tries to sync board changes to the server unless you're actually logged in as admin" },
                ]
            },
            {
                version: "v2.9.4",
                date: "2026-06-20",
                title: "Board data wipe fallback",
                changes: [
                    { type: "fix", text: "Added a fallback to recover board tile data from the legacy collection if the board ever appeared wiped after a cold start" },
                ]
            },
            {
                version: "v2.9.3",
                date: "2026-06-06",
                title: "Fixed the GIM highscores widget (again)",
                changes: [
                    { type: "fix", text: "GIM highscores widget was being blocked by Cloudflare — switched to ScraperAPI for reliable fetching" },
                    { type: "improvement", text: "Reduced highscore refresh frequency from hourly to every 3 days to stay within API limits" },
                ]
            },
            {
                version: "v2.9.2",
                date: "2026-05-01",
                title: "Hosting changes",
                changes: [
                    { type: "improvement", text: "Briefly trialed Oracle Cloud + Cloudflare tunnel hosting for the API, then moved back to Render" },
                ]
            },
            {
                version: "v2.9.1",
                date: "2026-04-14",
                title: "Personal Bests import & UI improvements",
                changes: [
                    { type: "feature", text: "Added boss selection, party size, and invocation level dropdowns to Personal Bests" },
                    { type: "feature", text: "Party size is now automatically inferred from grouped PBs with the same boss and time" },
                    { type: "improvement", text: "PB import now updates live as it scans, and retries automatically on Discord rate limits" },
                    { type: "improvement", text: "Filtered out seasonal embeds and cleaned up boss name casing/sorting" },
                    { type: "improvement", text: "Improved table filtering in the Personal Bests view" },
                    { type: "fix", text: "Fixed the PB parser misreading some completion-count embeds and boss names" },
                ]
            },
                       {
                version: "v2.9.0",
                date: "2025-04-13",
                title: "Personal Bests and more details analytics",
                changes: [
                    { type: "feature", text: "Added a personal best section to keep track of PB's" },
                    { type: "feature", text: "More details to analytics. Click on info within charts to see an item breakdown" },
                ]
            },
                        {
                version: "v2.8.2",
                date: "2025-04-10",
                title: "Button styling",
                changes: [
                    { type: "improvement", text: "Fixed button styling in Boss KC" },
                ]
            },
                       {
                version: "v2.8.1",
                date: "2025-04-10",
                title: "Moo",
                changes: [
                    { type: "fix", text: "Removed Brutus from all time 'effort' - It's not a boss." },
                ]
            },
                      {
                version: "v2.8.0",
                date: "2025-04-09",
                title: "Boss KC updates",
                changes: [
                    { type: "feature", text: "Added a new all time section for Boss KC" },
                    { type: "feature", text: "Added a 'contribution' section (Thanks Jordan)" },
                ]
            },
                     {
                version: "v2.7.0",
                date: "2025-03-27",
                title: "Leaderboard filtering",
                changes: [
                    { type: "feature", text: "Leaderboard can now be clicked to filter by that player" },
                ]
            },
                                {
                version: "v2.6.2",
                date: "2025-02-06",
                title: "GIM Widget proxy issues",
                changes: [
                    { type: "fix", text: "Fixed GIM widget not correctly pulling data. Proxy issue." },
                    { type: "fix", text: "Moved GIM widget to Github actions for highscore data pulling" },
                ]
            },
                        {
                version: "v2.6.2",
                date: "2025-01-26",
                title: "Event timer and GIM widget improvements.",
                changes: [
                    { type: "improvement", text: "More event timer styling and GIM widget styling + positioning." },
                ]
            },
                {
                version: "v2.6.1",
                date: "2025-01-21",
                title: "Event timer added.",
                changes: [
                    { type: "fix", text: "Fixed event timer not displaying correctly." },
                    { type: "improvement", text: "Event timer styling." },
                ]
            },
                            {
                version: "v2.6.0",
                date: "2025-01-21",
                title: "Added an event timer. Configureable on the admin panel",
                changes: [
                    { type: "feature", text: "Added an event timer. Configure on the admin panel" },
                ]
            },
                            {
                version: "v2.5.0",
                date: "2025-01-21",
                title: "Added shuffle functionality",
                changes: [
                    { type: "feature", text: "Added the ability for admin to shuffle and undo shuffle the bingo board" },
                ]
            },
                            {
                version: "v2.4.1",
                date: "2025-01-13",
                title: "Fixed deaths and KC modal",
                changes: [
                    { type: "fix", text: "Fixed deaths modal with bosses. Wasn't displaying some things correctly" },
                    { type: "fix", text: "Fixed Boss KC modal not having an X button" },
                ]
            },
                              {
                version: "v2.4.0",
                date: "2025-01-13",
                title: "Added Boss Breakdown in Deaths statistics",
                changes: [
                    { type: "feature", text: "Added a new Boss breakdown in death statistics which shows deaths per boss" },
                ]
            },
                              {
                version: "v2.3.0",
                date: "2025-01-09",
                title: "Rank History Modal",
                changes: [
                    { type: "feature", text: "Added new Rank History modal that tracks progress and ranks overtime" },
                ]
            },
                             {
                version: "v2.2.1",
                date: "2025-01-07",
                title: "Fixed NPC Urls in name",
                changes: [
                    { type: "fix", text: "Fixed NPC Urls in name" },
                ]
            },
                            {
                version: "v2.2.1",
                date: "2025-01-06",
                title: "Expanded chart filters not working",
                changes: [
                    { type: "fix", text: "Expanded chart filters not working" },
                ]
            },
                            {
                version: "v2.2.0",
                date: "2025-01-06",
                title: "Added expandable charts",
                changes: [
                    { type: "feature", text: "Added expandable charts (Click on a chart to expand)" },
                    { type: "feature", text: "Added filtes to the expandable charts" },
                ]
            },
                           {
                version: "v2.1.0",
                date: "2025-01-06",
                title: "Added new effort tab with Boss/Player view",
                changes: [
                    { type: "feature", text: "Added new effort tab with Boss/Player view" },
                    { type: "fix", text: "Fixed view all boss modal opening underneath BossKC modal" },
                ]
            },
                           {
                version: "v2.0.2",
                date: "2025-01-05",
                title: "Modal change to BossKC",
                changes: [
                    { type: "improvement", text: "Updated view all BossKC modal. No longer an alert." },
                ]
            },
                           {
                version: "v2.0.1",
                date: "2025-01-05",
                title: "Lots of styling changes and fixed BossKC not loading correctly",
                changes: [
                    { type: "improvement", text: "Updated some styling across the site" },
                    { type: "fix", text: "BossKC Modal wouldn't always load without switching tabs. Should be fixed" },
                ]
            },
                          {
                version: "v2.0.0",
                date: "2025-01-05",
                title: "Highscore scraping and more styling improvements",
                changes: [
                    { type: "feature", text: "Added highscores which pulls overall highscore and scrapes for prestige highscore" },
                    { type: "improvement", text: "Improved BossKC modal styling to match others" },
                ]
            },
                          {
                version: "v1.9.2",
                date: "2025-01-04",
                title: "Clan highscore widget improvements",
                changes: [
                    { type: "improvement", text: "Improved clan highscore widget" },
                ]
            },
                          {
                version: "v1.9.1",
                date: "2025-01-04",
                title: "Clan highscore widget and styling",
                changes: [
                    { type: "feature", text: "Added a new clan highscore widget" },
                    { type: "improvement", text: "Improved styling on the Boss KC modal" },
                ]
            },
                          {
                version: "v1.9.0",
                date: "2025-01-02",
                title: "Fixed bot hosting and tile finding logic",
                changes: [
                    { type: "fix", text: "Hopefully fixed weird discord bot rate limit issue" },
                    { type: "fix", text: "Fixed death display with URLs" },
                    { type: "fix", text: "Fixed death display incase no NPC" },
                    { type: "fix", text: "Fixed tile finding logic. Shouldn't trigger on part names anymore.." },
                ]
            },
                          {
                version: "v1.8.2",
                date: "2025-01-02",
                title: "Track Collection Log and Loot Drop Separately",
                changes: [
                    { type: "fix", text: "Added some missing functions for boss KC" },
                ]
            },
                          {
                version: "v1.8.1",
                date: "2025-01-02",
                title: "Track Collection Log and Loot Drop Separately",
                changes: [
                    { type: "fix", text: "Fix filters on Analytics" },
                    { type: "fix", text: "Fixed Boss KC Tracking page" },
                ]
            },
                         {
                version: "v1.8.0",
                date: "2025-01-02",
                title: "Track Collection Log and Loot Drop Separately",
                changes: [
                    { type: "feature", text: "Added new Boss Kill Counts section" },
                    { type: "feature", text: "Tracks KC overtime (Start of Bingo -> Current)" },
                    { type: "feature", text: "Calculate Effort (KC Gained)" },
                    { type: "feature", text: "Added a Boss Leaderboard" },
                    { type: "feature", text: "Added player KC comparison" },
                    { type: "feature", text: "Added admin controls to fetch/snapshot KC" }
                ]
            },
                        {
                version: "v1.7.1",
                date: "2025-01-02",
                title: "Track Collection Log and Loot Drop Separately",
                changes: [
                    { type: "fix", text: "Fixed filters on Analytics page" },
                ]
            },
                        {
                version: "v1.7.0",
                date: "2025-01-02",
                title: "Track Collection Log and Loot Drop Separately",
                changes: [
                    { type: "feature", text: "Added new filters into the Analytics page. Similar to History" },
                    { type: "feature", text: "Updated chart code to allow comparison between players with multi-colours" },
                    { type: "feature", text: "Added a small legend to show chart colour assigned to players" }
                ]
            },
                       {
                version: "v1.6.3",
                date: "2025-01-02",
                title: "Track Collection Log and Loot Drop Separately",
                changes: [
                    { type: "fix", text: "Fixed player filters in History. Now filters based on History data and not tile completions" }
                ]
            },
                      {
                version: "v1.6.2",
                date: "2025-01-02",
                title: "Track Collection Log and Loot Drop Separately",
                changes: [
                    { type: "fix", text: "Fixed background import logic for item values" }
                ]
            },
                     {
                version: "v1.6.1",
                date: "2025-01-02",
                title: "Track Collection Log and Loot Drop Separately",
                changes: [
                    { type: "improvement", text: "Fixed import history endpoint for duplicates. It will now add them both as a loot and collection log" }
                ]
            },
                    {
                version: "v1.6.0",
                date: "2025-01-02",
                title: "Track Collection Log and Loot Drop Separately",
                changes: [
                    { type: "feature", text: "Collection Log and Loot Drop entries now tracked separately" },
                    { type: "feature", text: "Loot Drop values always saved - never lost!" },
                    { type: "improvement", text: "Removed deduplication - simpler, more reliable code" }
                ]
            },
                    {
                version: "v1.5.2",
                date: "2025-01-01",
                title: "History Display & Filter Fixes",
                changes: [
                    { type: "fix", text: "Fixed item names appearing twice in drop history" },
                    { type: "fix", text: "Fixed drop type filter not working (now properly filters Loot vs Collection Log)" }
                ]
            },
                    {
                version: "v1.5.1",
                date: "2025-01-01",
                title: "Collection Log Detection Fix",
                changes: [
                    { type: "fix", text: "Fixed Collection Log drops now properly detected and labeled" },
                    { type: "improvement", text: "Added Collection Log badge in history for easy identification" },
                ]
            },
                    {
                version: "v1.5.0",
                date: "2025-01-01",
                title: "Drop Value Tracking & Advanced History Filters",
                changes: [
                    { type: "feature", text: "Added drop value tracking - all loot drops now record their GP value" },
                    { type: "feature", text: "Advanced value filters in history modal (>100k, <1m, ranges, etc.)" },
                    { type: "feature", text: "Formatted value display in history (2.95M gp, 150K gp, etc.)" },
                    { type: "feature", text: "Item name search filter for history" },
                    { type: "improvement", text: "Discord bot now sends item values when recording drops" },
                    { type: "improvement", text: "History reimport now includes values from Dink messages" }
                ]
            },
                    {
                version: "v1.4.4",
                date: "2024-12-31",
                title: "Require-All Items Clarity Update",
                changes: [
                    { type: "fix", text: "Bugfix to fix the previous changelog" },
                    { type: "improvement", text: "Changed Deadliest Bosses to Deadliest NPCs" },
                ]
            },
            {
                version: "v1.4.3",
                date: "2024-12-31",
                title: "Require-All Items Clarity Update",
                changes: [
                    { type: "improvement", text: "Updated board display: tiles requiring all items now show '3 items to complete' instead of '3 items can complete'" },
                    { type: "improvement", text: "Updated tile info modal: clearly indicates if all items are required vs. any item" },
                    { type: "improvement", text: "Improved user clarity for multi-item tile requirements" }
                ]
            },
            {
                version: "v1.4.2",
                date: "2024-12-31",
                title: "Death Tracking & UI Improvements",
                changes: [
                    { type: "fix", text: "Removed modal close button at the bottom. Only X is now visible" },
                ]
            },
            {
                version: "v1.4.1",
                date: "2024-12-31",
                title: "Death Tracking & UI Improvements",
                changes: [
                    { type: "fix", text: "Modal close button now actually inside the modal" },
                ]
            },
            {
                version: "v1.4.0",
                date: "2024-12-31",
                title: "Death Tracking & UI Improvements",
                changes: [
                    { type: "feature", text: "Updated death tracking with player rankings" },
                    { type: "feature", text: "Deadliest bosses leaderboard with last victim tracking" },
                    { type: "feature", text: "Exact nemesis death counts" },
                    { type: "improvement", text: "Moved close buttons to top right with X icon" },
                    { type: "improvement", text: "Replaced alert popups with themed tile info modals" },
                    { type: "feature", text: "Added wiki links for items in tile info" },
                    { type: "feature", text: "Added changelog to track all updates" }
                ]
            },
            {
                version: "v1.3.0",
                date: "2024-12-30",
                title: "MongoDB Integration & History Import",
                changes: [
                    { type: "feature", text: "Discord history import with automatic deduplication" },
                    { type: "feature", text: "Analytics dashboard with drop trends" },
                    { type: "feature", text: "Collection Log support" },
                    { type: "feature", text: "Personalized player views with favorites" },
                    { type: "fix", text: "Fixed Collection Log item detection" }
                ]
            },
            {
                version: "v1.2.0",
                date: "2024-12-30",
                title: "Line Bonuses & Multi-Item Tiles",
                changes: [
                    { type: "feature", text: "Configurable line bonuses (rows, columns, diagonals)" },
                    { type: "feature", text: "Multi-item tile support (any item can complete tile)" },
                    { type: "feature", text: "Bonus overlay toggle to visualize completed lines" },
                    { type: "improvement", text: "Leaderboard now shows line completion bonuses" }
                ]
            },
            {
                version: "v1.1.0",
                date: "2024-12-30",
                title: "Initial Release",
                changes: [
                    { type: "feature", text: "Core bingo board functionality" },
                    { type: "feature", text: "Discord bot integration with Dink plugin" },
                    { type: "feature", text: "Admin panel for board configuration" },
                    { type: "feature", text: "Real-time drop tracking" },
                    { type: "feature", text: "Leaderboard with player scores" }
                ]
            }
        ];

        // Lets returning visitors know new changelog entries exist since they last checked,
        // via a small badge on the Changelog button. Tracked per-browser in localStorage —
        // no backend involved, so it's just "have I personally opened the changelog since
        // this version was published", not a per-account read receipt.
        const CHANGELOG_SEEN_KEY = 'bingoLastSeenChangelogVersion';

        function checkForNewChangelog() {
            const badge = document.getElementById('changelogBadge');
            if (!badge || changelogData.length === 0) return;

            const latestVersion = changelogData[0].version;
            const lastSeenVersion = localStorage.getItem(CHANGELOG_SEEN_KEY);
            badge.style.display = (latestVersion !== lastSeenVersion) ? 'inline-flex' : 'none';
        }

        function markChangelogSeen() {
            if (changelogData.length === 0) return;
            localStorage.setItem(CHANGELOG_SEEN_KEY, changelogData[0].version);
            const badge = document.getElementById('changelogBadge');
            if (badge) badge.style.display = 'none';
        }

        function openChangelogModal() {
            markChangelogSeen();

            const changelogHtml = changelogData.map(entry => {
                const changesHtml = entry.changes.map(change => {
                    const badgeClass = `badge-${change.type}`;
                    const typeLabel = change.type.charAt(0).toUpperCase() + change.type.slice(1);
                    return `<li><span class="changelog-type-badge ${badgeClass}">${typeLabel}</span>${change.text}</li>`;
                }).join('');

                return `
                    <div class="changelog-entry">
                        <div class="changelog-date">
                            📅 ${entry.date}
                            <span class="changelog-version">${entry.version}</span>
                        </div>
                        <div class="changelog-title">${entry.title}</div>
                        <ul class="changelog-changes">
                            ${changesHtml}
                        </ul>
                    </div>
                `;
            }).join('');

            const modalHtml = `
                <div class="modal" id="changelogModal">
                    <div class="modal-content" style="max-width: 800px; max-height: 90vh; overflow-y: auto;">
                        <button class="close-btn" onclick="closeChangelogModal()">×</button>
                        <h2>📜 Changelog</h2>
                        <p style="color: #666; margin-bottom: 20px;">Recent updates and improvements to the Unsociables Bingo Board</p>
                        ${changelogHtml}
                    </div>
                </div>
            `;

            // Remove existing modal if present
            const existingModal = document.getElementById('changelogModal');
            if (existingModal) {
                existingModal.remove();
            }

            // Add modal to body
            document.body.insertAdjacentHTML('beforeend', modalHtml);

            // Show modal
            const changelogModal = document.getElementById('changelogModal');
            changelogModal.classList.add('active');

            // Close when clicking the backdrop (outside the modal-content box).
            // This modal is created after DOMContentLoaded, so it misses the
            // page's global backdrop-click listener and needs its own.
            changelogModal.addEventListener('click', function(e) {
                if (e.target === this) closeChangelogModal();
            });
        }

        function closeChangelogModal() {
            const modal = document.getElementById('changelogModal');
            if (modal) {
                modal.classList.remove('active');
                setTimeout(() => modal.remove(), 300);
            }
        }

        // ============================================
        // CONGRATS POPUP & CONFETTI
        // (Bump the key's suffix whenever a new achievement should re-trigger the popup)
        // ============================================

        const CONGRATS_SEEN_KEY = 'bingoSeenCongrats_mothersfeet_infernoQuiver_v1';

        let confettiAnimationId = null;
        let confettiParticles = [];

        function resizeConfettiCanvas() {
            const canvas = document.getElementById('confettiCanvas');
            if (!canvas) return;
            canvas.width = window.innerWidth;
            canvas.height = window.innerHeight;
        }
        window.addEventListener('resize', resizeConfettiCanvas);

        function launchConfetti() {
            const canvas = document.getElementById('confettiCanvas');
            if (!canvas) return;
            resizeConfettiCanvas();
            const ctx = canvas.getContext('2d');

            const colors = ['#FFD700', '#FF8C00', '#e6360d', '#4CAF50', '#3498db', '#f4e4c1', '#ffffff'];
            // Blast from a few points near the top so it rains down across the whole screen
            const origins = [
                { x: canvas.width * 0.15, y: canvas.height * 0.1 },
                { x: canvas.width * 0.85, y: canvas.height * 0.1 },
                { x: canvas.width * 0.5, y: canvas.height * 0.05 }
            ];

            origins.forEach(origin => {
                for (let i = 0; i < 55; i++) {
                    const angle = (Math.random() * Math.PI * 0.6) + Math.PI * 0.2;
                    const speed = 4 + Math.random() * 8;
                    confettiParticles.push({
                        x: origin.x,
                        y: origin.y,
                        vx: Math.cos(angle) * speed * (Math.random() < 0.5 ? -1 : 1),
                        vy: -Math.abs(Math.sin(angle) * speed) - 3,
                        size: 5 + Math.random() * 6,
                        color: colors[Math.floor(Math.random() * colors.length)],
                        rotation: Math.random() * 360,
                        rotationSpeed: (Math.random() - 0.5) * 12,
                        shape: Math.random() < 0.5 ? 'rect' : 'circle',
                        life: 0,
                        maxLife: 180 + Math.random() * 60
                    });
                }
            });

            // If the animation loop is already running, the new particles above
            // will just get picked up on the next frame — no need for a second loop.
            if (confettiAnimationId) return;

            function animate() {
                ctx.clearRect(0, 0, canvas.width, canvas.height);

                confettiParticles.forEach(p => {
                    p.life++;
                    p.vy += 0.18; // gravity
                    p.vx *= 0.99; // air drag
                    p.x += p.vx;
                    p.y += p.vy;
                    p.rotation += p.rotationSpeed;

                    const fadeStart = p.maxLife * 0.75;
                    const opacity = p.life > fadeStart
                        ? Math.max(0, 1 - (p.life - fadeStart) / (p.maxLife - fadeStart))
                        : 1;

                    ctx.save();
                    ctx.translate(p.x, p.y);
                    ctx.rotate(p.rotation * Math.PI / 180);
                    ctx.globalAlpha = opacity;
                    ctx.fillStyle = p.color;
                    if (p.shape === 'rect') {
                        ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
                    } else {
                        ctx.beginPath();
                        ctx.arc(0, 0, p.size / 2, 0, Math.PI * 2);
                        ctx.fill();
                    }
                    ctx.restore();
                });

                confettiParticles = confettiParticles.filter(p => p.life <= p.maxLife);

                if (confettiParticles.length > 0) {
                    confettiAnimationId = requestAnimationFrame(animate);
                } else {
                    confettiAnimationId = null;
                }
            }

            confettiAnimationId = requestAnimationFrame(animate);
        }

        function openCongratsModal() {
            const modal = document.getElementById('congratsModal');
            if (!modal) return;
            modal.classList.add('active');
            launchConfetti();
            // A couple of follow-up bursts so it keeps blasting for a bit rather than one quick puff
            setTimeout(launchConfetti, 700);
            setTimeout(launchConfetti, 1500);
        }

        function closeCongratsModal() {
            const modal = document.getElementById('congratsModal');
            if (modal) modal.classList.remove('active');

            if (confettiAnimationId) {
                cancelAnimationFrame(confettiAnimationId);
                confettiAnimationId = null;
            }
            confettiParticles = [];

            const canvas = document.getElementById('confettiCanvas');
            if (canvas) {
                const ctx = canvas.getContext('2d');
                ctx.clearRect(0, 0, canvas.width, canvas.height);
            }
        }

        function checkForCongrats() {
            if (localStorage.getItem(CONGRATS_SEEN_KEY)) return;
            localStorage.setItem(CONGRATS_SEEN_KEY, '1');
            setTimeout(openCongratsModal, 600);
        }

        function addCloseButtonsToModals() {
            const modals = [
                { id: 'loginModal', closeFunc: 'closeLoginModal()' },
                { id: 'manualOverrideModal', closeFunc: 'closeManualOverrideModal()' },
                { id: 'boardSizeModal', closeFunc: 'closeBoardSizeModal()' },
                { id: 'editModal', closeFunc: 'closeModal()' },
                { id: 'bonusModal', closeFunc: 'closeBonusModal()' },
                { id: 'historyModal', closeFunc: 'closeHistoryModal()' },
                { id: 'analyticsModal', closeFunc: 'closeAnalyticsModal()' },
                { id: 'deathsModal', closeFunc: 'closeDeathsModal()' },
                { id: 'apiModal', closeFunc: 'closeApiModal()' }
            ];

            modals.forEach(modal => {
                const modalEl = document.getElementById(modal.id);
                if (modalEl) {
                    const modalContent = modalEl.querySelector('.modal-content');
                    if (modalContent) {
                        // Check if close button already exists
                        if (!modalContent.querySelector('.close-btn')) {
                            const closeBtn = document.createElement('button');
                            closeBtn.className = 'close-btn';
                            closeBtn.innerHTML = '×';
                            closeBtn.setAttribute('onclick', modal.closeFunc);
                            modalContent.insertBefore(closeBtn, modalContent.firstChild);
                        }
                    }
                }
            });
        }


        // ============================================
        // GIM HIGHSCORE
        // ============================================

        async function loadGroupHighscore() {
            try {
                // Check localStorage cache first
                const cacheKey = 'gim_highscore_cache';
                const cached = localStorage.getItem(cacheKey);

                if (cached) {
                    const data = JSON.parse(cached);
                    const cacheAge = Date.now() - data.timestamp;
                    const oneHour = 60 * 60 * 1000;

                    // If cache is less than 1 hour old, use it
                    if (cacheAge < oneHour) {
                        console.log(`✅ Using cached GIM data (${Math.round(cacheAge / 60000)} minutes old)`);
                        displayGimData(data);
                        return;
                    } else {
                        console.log('⏰ Cache expired, fetching new data...');
                    }
                } else {
                    console.log('📥 No cache found, fetching data for first time...');
                }

                // Show loading state
                document.getElementById('groupName').textContent = 'Unsociables';
                document.getElementById('groupRank').textContent = 'Overall: Loading...';
                document.getElementById('groupPrestige').textContent = 'Prestige: Loading...';
                document.getElementById('groupXP').textContent = 'Total XP: Loading...';

                console.log('📊 Fetching latest GIM rank data from backend...');

                // Fetch latest rank snapshot (updated hourly by GitHub Actions)
                const response = await fetch(`${API_URL}/rank/latest`);

                if (!response.ok) {
                    throw new Error('Failed to fetch GIM data from backend');
                }

                const result = await response.json();

                if (!result.success || !result.data) {
                    throw new Error('No GIM data available');
                }

                const gimData = result.data;

                console.log('✅ GIM data loaded from cache');
                console.log(`   Last updated: ${gimData.last_updated}`);
                console.log(`   Overall: #${gimData.overall_rank.toLocaleString()}`);
                if (gimData.prestige_rank) {
                    console.log(`   Prestige: #${gimData.prestige_rank.toLocaleString()} ⭐`);
                }
                console.log(`   XP: ${gimData.total_xp.toLocaleString()}`);

                // Format data for display
                const cacheData = {
                    overallRank: gimData.overall_rank,
                    prestigeRank: gimData.prestige_rank,
                    totalXp: gimData.total_xp,
                    timestamp: Date.now()
                };

                // Cache in localStorage
                localStorage.setItem(cacheKey, JSON.stringify(cacheData));

                // Display the data
                displayGimData(cacheData);

            } catch (error) {
                console.error('Failed to load GIM highscore:', error);
                document.getElementById('groupName').textContent = 'Unsociables';
                document.getElementById('groupRank').textContent = 'Overall: Error';
                document.getElementById('groupPrestige').textContent = 'Prestige: Error';
                document.getElementById('groupXP').textContent = 'Total XP: Try refresh';
            }
        }

        // Save rank snapshot automatically
        async function saveRankSnapshot(rankData) {
            try {
                // Calculate changes from previous data
                const previousData = localStorage.getItem('previousRankData');
                let changes = { rankChange: 0, prestigeRankChange: 0, xpChange: 0 };

                if (previousData) {
                    const prev = JSON.parse(previousData);
                    changes.rankChange = prev.rank - rankData.rank; // Negative = rank went down (worse)
                    changes.prestigeRankChange = prev.prestigeRank - rankData.prestigeRank;
                    changes.xpChange = rankData.totalXp - prev.totalXp;
                }

                // Save to backend
                await fetch(`${API_URL}/rank/snapshot`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        rank: rankData.rank,
                        prestigeRank: rankData.prestigeRank,
                        totalXp: rankData.totalXp,
                        ...changes
                    })
                });

                // Store current as previous for next time
                localStorage.setItem('previousRankData', JSON.stringify(rankData));

                console.log('📊 Rank snapshot saved');
            } catch (error) {
                console.error('Failed to save rank snapshot:', error);
            }
        }

        function openRankHistoryModal() {
            document.getElementById('rankHistoryModal').classList.add('active');
            loadRankHistory();
        }

        function closeRankHistoryModal() {
            document.getElementById('rankHistoryModal').classList.remove('active');
        }

        async function loadRankHistory() {
            const loadingDiv = document.getElementById('rankHistoryLoading');
            const contentDiv = document.getElementById('rankHistoryContent');

            loadingDiv.style.display = 'block';
            contentDiv.style.display = 'none';

            try {
                const response = await fetch(`${API_URL}/rank/history`);
                const data = await response.json();

                if (!data.success || !data.history || data.history.length === 0) {
                    loadingDiv.innerHTML = '<div style="text-align: center; padding: 60px; color: #8b7355;">No rank history data yet! Data is saved automatically as you use the site.</div>';
                    return;
                }

                const history = data.history.reverse(); // Oldest to newest for chart

                // Show current stats with changes
                const latest = history[history.length - 1];
                const previous = history[history.length - 2];

                document.getElementById('currentRank').textContent = latest.rank.toLocaleString();
                document.getElementById('currentPrestige').textContent = latest.prestigeRank.toLocaleString();
                document.getElementById('currentXP').textContent = formatXp(latest.totalXp);

                if (previous) {
                    const rankDiff = previous.rank - latest.rank;
                    const prestigeDiff = previous.prestigeRank - latest.prestigeRank;
                    const xpDiff = latest.totalXp - previous.totalXp;

                    document.getElementById('rankChange').innerHTML = rankDiff > 0
                        ? `<span style="color: #4CAF50;">⬆ +${rankDiff} (improved)</span>`
                        : rankDiff < 0
                        ? `<span style="color: #8B0000;">⬇ ${rankDiff} (dropped)</span>`
                        : '<span style="color: #8b7355;">No change</span>';

                    document.getElementById('prestigeChange').innerHTML = prestigeDiff > 0
                        ? `<span style="color: #4CAF50;">⬆ +${prestigeDiff}</span>`
                        : prestigeDiff < 0
                        ? `<span style="color: #8B0000;">⬇ ${prestigeDiff}</span>`
                        : '<span style="color: #8b7355;">No change</span>';

                    document.getElementById('xpChange').innerHTML = xpDiff > 0
                        ? `<span style="color: #4CAF50;">+${formatXp(xpDiff)}</span>`
                        : '<span style="color: #8b7355;">No change</span>';
                }

                // Compute peak ranks (lowest number = best rank)
                const peakRankRecord = history.reduce((best, h) => h.rank < best.rank ? h : best, history[0]);
                const peakPrestigeRecord = history.reduce((best, h) => h.prestigeRank < best.prestigeRank ? h : best, history[0]);
                document.getElementById('peakRank').textContent = peakRankRecord.rank.toLocaleString();
                document.getElementById('peakRankDate').textContent = new Date(peakRankRecord.timestamp).toLocaleDateString();
                document.getElementById('peakPrestige').textContent = peakPrestigeRecord.prestigeRank.toLocaleString();
                document.getElementById('peakPrestigeDate').textContent = new Date(peakPrestigeRecord.timestamp).toLocaleDateString();

                // Render chart
                renderRankHistoryChart(history);

                // Render table
                renderRankHistoryTable(history.slice().reverse()); // Newest first for table

                loadingDiv.style.display = 'none';
                contentDiv.style.display = 'block';

            } catch (error) {
                console.error('Failed to load rank history:', error);
                loadingDiv.innerHTML = '<div style="text-align: center; padding: 60px; color: #8B0000;">❌ Failed to load rank history</div>';
            }
        }

        function renderRankHistoryChart(history) {
            const ctx = document.getElementById('rankHistoryChart').getContext('2d');

            // Destroy existing chart if it exists
            if (window.rankHistoryChartInstance) {
                window.rankHistoryChartInstance.destroy();
            }

            window.rankHistoryChartInstance = new Chart(ctx, {
                type: 'line',
                data: {
                    labels: history.map(h => new Date(h.timestamp).toLocaleDateString()),
                    datasets: [
                        {
                            label: 'Overall Rank',
                            data: history.map(h => h.rank),
                            borderColor: '#cd8b2d',
                            backgroundColor: 'rgba(205, 139, 45, 0.1)',
                            yAxisID: 'y',
                            tension: 0.3
                        },
                        {
                            label: 'Prestige Rank',
                            data: history.map(h => h.prestigeRank),
                            borderColor: '#c4614b',
                            backgroundColor: 'rgba(255, 215, 0, 0.1)',
                            yAxisID: 'y',
                            tension: 0.3
                        }
                    ]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    interaction: {
                        mode: 'index',
                        intersect: false
                    },
                    plugins: {
                        title: {
                            display: true,
                            text: 'Rank Progression Over Time',
                            color: '#6d5635',
                            font: { size: 16 }
                        },
                        legend: {
                            labels: { color: '#6d5635' }
                        }
                    },
                    scales: {
                        y: {
                            type: 'linear',
                            display: true,
                            position: 'left',
                            reverse: true, // Lower rank = better
                            title: {
                                display: true,
                                text: 'Rank (lower is better)',
                                color: '#6d5635'
                            },
                            ticks: { color: '#6d5635' }
                        },
                        x: {
                            ticks: { color: '#6d5635' }
                        }
                    }
                }
            });
        }

        function renderRankHistoryTable(history) {
            const tbody = document.getElementById('rankHistoryTable');

            let html = '';
            history.forEach((record, index) => {
                const date = new Date(record.timestamp);
                const dateStr = date.toLocaleDateString() + ' ' + date.toLocaleTimeString();

                const nextRecord = history[index + 1]; // Next in array = previous in time

                let changeHtml = '';
                if (nextRecord) {
                    const rankDiff = nextRecord.rank - record.rank;
                    const prestigeDiff = nextRecord.prestigeRank - record.prestigeRank;

                    if (rankDiff !== 0 || prestigeDiff !== 0) {
                        changeHtml = '<div style="font-size: 11px;">';
                        if (rankDiff > 0) changeHtml += `<div style="color: #4CAF50;">Rank: +${rankDiff} ⬆</div>`;
                        if (rankDiff < 0) changeHtml += `<div style="color: #8B0000;">Rank: ${rankDiff} ⬇</div>`;
                        if (prestigeDiff > 0) changeHtml += `<div style="color: #4CAF50;">Prestige: +${prestigeDiff} ⬆</div>`;
                        if (prestigeDiff < 0) changeHtml += `<div style="color: #8B0000;">Prestige: ${prestigeDiff} ⬇</div>`;
                        changeHtml += '</div>';
                    }
                }

                html += `
                    <tr style="border-bottom: 1px solid rgba(205, 139, 45, 0.2);">
                        <td style="padding: 12px; color: #6d5635;">${dateStr}</td>
                        <td style="padding: 12px; text-align: center; color: #cd8b2d; font-weight: bold;">${record.rank.toLocaleString()}</td>
                        <td style="padding: 12px; text-align: center; color: #c4614b; font-weight: bold;">${record.prestigeRank.toLocaleString()}</td>
                        <td style="padding: 12px; text-align: center; color: #6d5635;">${formatXp(record.totalXp)}</td>
                        <td style="padding: 12px; text-align: center;">${changeHtml || '-'}</td>
                    </tr>
                `;
            });

            tbody.innerHTML = html;
        }

        // Format XP
        function formatXp(xp) {
            if (!xp) return null;
            if (xp >= 1_000_000_000) {
                return `${(xp / 1_000_000_000).toFixed(2)}B`;
            } else if (xp >= 1_000_000) {
                return `${(xp / 1_000_000).toFixed(1)}M`;
            } else {
                return xp.toLocaleString();
            }
        }

        function displayGimData(data) {

            document.getElementById('groupName').textContent = 'Unsociables';
            document.getElementById('groupRank').textContent = `Overall: #${data.overallRank.toLocaleString()}`;

            if (data.prestigeRank) {
                document.getElementById('groupPrestige').textContent = `Prestige: #${data.prestigeRank.toLocaleString()} ⭐`;
            } else {
                document.getElementById('groupPrestige').textContent = 'Prestige: Lost';
            }

            document.getElementById('groupXP').textContent = `Total XP: ${formatXp(data.totalXp)}`;

            // Note: Rank snapshots are now saved by GitHub Actions every 3 days
            // (throttled to stay within the ScraperAPI usage limit — see fetch-gim.yml)
            // Frontend only displays cached data, doesn't save
        }

        // ============================================
        // EVENT TIMER SYSTEM
        // ============================================

        let eventTimerInterval = null;

        // The event running now (an older API only knows the main event's config).
        async function fetchCurrentEvent() {
            let response = await fetch(`${API_URL}/event/current`);
            if (response.status === 404) response = await fetch(`${API_URL}/event/config`);
            return response.json();
        }

        async function loadEventConfig() {
            try {
                const config = await fetchCurrentEvent();
                currentEventConfig = config;
                updateEventTimer();
            } catch (error) {
                console.error('Failed to load event config:', error);
                currentEventConfig = null;
                hideEventTimer();
            }

            // Recap button is gated on event-over state, which just changed
            updateFavoriteButton();
        }

        // The countdown follows the board being viewed: its dates, which may be shorter than its event's.
        // Without a board list (single-board sites) it counts down the current event.
        function updateEventTimer() {
            const board = typeof BoardsUI !== 'undefined' ? BoardsUI.current() : null;
            let timer = currentEventConfig;
            if (board) {
                const [start, end] = BoardsUI.currentWindow();
                timer = {
                    enabled: board.event.enabled && board.meta.enabled !== false,
                    eventName: board.event.eventName,
                    boardName: (board.event.boards || []).length > 1 ? board.meta.name : '',
                    startDate: start,
                    endDate: end
                };
            }

            if (timer && timer.enabled && timer.startDate && timer.endDate) {
                displayEventTimer(timer);
                startEventCountdown(timer);
            } else {
                hideEventTimer();
            }
        }

        // True once the current event's endDate has passed (or there's no event
        // configured for it to even be gating against).
        function isEventOver() {
            if (!currentEventConfig || !currentEventConfig.enabled || !currentEventConfig.endDate) {
                return true;
            }
            return new Date() > new Date(currentEventConfig.endDate);
        }

        function displayEventTimer(config) {
            const widget = document.getElementById('eventTimerWidget');
            const nameEl = document.getElementById('eventName');

            const name = config.eventName || 'Unsociables Bingo';
            nameEl.textContent = config.boardName ? `${name} · ${config.boardName}` : name;
            document.title = name;
            const heading = document.querySelector('h1');
            if (heading) heading.textContent = `⚔️ ${name} ⚔️`;

            widget.classList.add('active'); // Use class instead of inline style
        }

        function hideEventTimer() {
            const widget = document.getElementById('eventTimerWidget');
            widget.classList.remove('active');

            if (eventTimerInterval) {
                clearInterval(eventTimerInterval);
                eventTimerInterval = null;
            }
        }

function startEventCountdown(config) {
            if (eventTimerInterval) {
                clearInterval(eventTimerInterval);
            }

            function updateCountdown() {
                const now = new Date();
                const start = new Date(config.startDate);
                const end = new Date(config.endDate);

                const countdownEl = document.getElementById('eventCountdown');
                const statusEl = document.getElementById('eventStatus');
                const badgeEl = statusEl.closest('.event-timer-status-badge');

                // Check if event hasn't started
                if (now < start) {
                    const timeUntilStart = start - now;
                    countdownEl.textContent = formatTimeRemaining(timeUntilStart);
                    statusEl.textContent = 'Starts In';
                    badgeEl.className = 'event-timer-status-badge status-pending';
                }
                // Check if event is active
                else if (now >= start && now <= end) {
                    const timeRemaining = end - now;

                    if (timeRemaining <= 0) {
                        countdownEl.textContent = '00:00:00';
                        statusEl.textContent = 'Event Ended';
                        badgeEl.className = 'event-timer-status-badge status-ended';
                        clearInterval(eventTimerInterval);
                        return;
                    }

                    countdownEl.textContent = formatTimeRemaining(timeRemaining);
                    statusEl.textContent = 'Event Active';
                    badgeEl.className = 'event-timer-status-badge status-active';
                }
                // Event has ended
                else {
                    countdownEl.textContent = '00:00:00';
                    statusEl.textContent = 'Event Ended';
                    badgeEl.className = 'event-timer-status-badge status-ended';
                    clearInterval(eventTimerInterval);
                }
            }

            updateCountdown();
            eventTimerInterval = setInterval(updateCountdown, 1000);
        }

        function formatTimeRemaining(milliseconds) {
            const totalSeconds = Math.floor(milliseconds / 1000);
            const days = Math.floor(totalSeconds / 86400);
            const hours = Math.floor((totalSeconds % 86400) / 3600);
            const minutes = Math.floor((totalSeconds % 3600) / 60);
            const seconds = totalSeconds % 60;

            if (days > 0) {
                return `${days}d ${hours}h ${minutes}m`;
            } else if (hours > 0) {
                return `${hours}h ${minutes}m ${seconds}s`;
            } else {
                return `${minutes}:${seconds.toString().padStart(2, '0')}`;
            }
        }

        function openEventConfigModal() {
            if (!isAdmin) {
                alert('⛔ Admin access required!');
                return;
            }

            // Load current config
            loadCurrentEventConfig();
            document.getElementById('eventConfigModal').classList.add('active');
        }

        function closeEventConfigModal() {
            document.getElementById('eventConfigModal').classList.remove('active');
        }

        async function loadCurrentEventConfig() {
            try {
                const response = await fetch(`${API_URL}/event/config`);
                const config = await response.json();

                document.getElementById('eventEnabled').checked = config.enabled || false;
                document.getElementById('eventNameInput').value = config.eventName || 'Unsociables 2026 Bingo';

                if (config.startDate) {
                    // Convert ISO string to datetime-local format
                    const startDate = new Date(config.startDate);
                    document.getElementById('eventStartDate').value = formatDateForInput(startDate);
                }

                if (config.endDate) {
                    const endDate = new Date(config.endDate);
                    document.getElementById('eventEndDate').value = formatDateForInput(endDate);
                }

                toggleEventFields();
            } catch (error) {
                console.error('Failed to load event config:', error);
            }
        }

        function formatDateForInput(date) {
            const year = date.getFullYear();
            const month = String(date.getMonth() + 1).padStart(2, '0');
            const day = String(date.getDate()).padStart(2, '0');
            const hours = String(date.getHours()).padStart(2, '0');
            const minutes = String(date.getMinutes()).padStart(2, '0');
            return `${year}-${month}-${day}T${hours}:${minutes}`;
        }

        function toggleEventFields() {
            const enabled = document.getElementById('eventEnabled').checked;
            document.getElementById('eventFields').style.display = enabled ? 'block' : 'none';
        }

        async function saveEventConfig() {
            const password = sessionStorage.getItem('adminPassword');
            if (!password) {
                alert('Session expired. Please log in again.');
                return;
            }

            const enabled = document.getElementById('eventEnabled').checked;
            const eventName = document.getElementById('eventNameInput').value.trim();
            const startDateInput = document.getElementById('eventStartDate');
            const endDateInput = document.getElementById('eventEndDate');

            // Get the actual values
            const startDate = startDateInput ? startDateInput.value : '';
            const endDate = endDateInput ? endDateInput.value : '';

            console.log('Event Config Debug:');
            console.log('Enabled:', enabled);
            console.log('Event Name:', eventName);
            console.log('Start Date:', startDate);
            console.log('End Date:', endDate);

            if (enabled) {
                // Only validate if event is enabled
                if (!eventName) {
                    alert('Please enter an event name!');
                    return;
                }

                if (!startDate || startDate === '') {
                    alert('Please set a start date!');
                    return;
                }

                if (!endDate || endDate === '') {
                    alert('Please set an end date!');
                    return;
                }

                // Validate dates
                const start = new Date(startDate);
                const end = new Date(endDate);

                console.log('Parsed Start:', start);
                console.log('Parsed End:', end);

                if (isNaN(start.getTime())) {
                    alert('Invalid start date!');
                    return;
                }

                if (isNaN(end.getTime())) {
                    alert('Invalid end date!');
                    return;
                }

                if (end <= start) {
                    alert('End date must be after start date!');
                    return;
                }
            }

            try {
                const payload = {
                    password: password,
                    enabled: enabled,
                    eventName: eventName || 'Unsociables 2026 Bingo',
                    startDate: startDate ? new Date(startDate).toISOString() : null,
                    endDate: endDate ? new Date(endDate).toISOString() : null
                };

                console.log('Sending payload:', payload);

                const response = await fetch(`${API_URL}/event/config`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify(payload)
                });

                const result = await response.json();
                console.log('Server response:', result);

                if (response.ok && result.success) {
                    alert('✅ Event configuration saved!');
                    closeEventConfigModal();
                    loadEventConfig(); // Reload timer
                } else {
                    alert(`❌ ${result.error || result.message || 'Failed to save configuration'}`);
                }
            } catch (error) {
                console.error('Save event config error:', error);
                alert('❌ Could not connect to server: ' + error.message);
            }
        }

        // Load event config on page load
        loadEventConfig();


        // Load on page load
        loadGroupHighscore();

        // Auto-refresh every 1 hour (to match cache expiry)
        setInterval(loadGroupHighscore, 60 * 60 * 1000);

        // Total Value Looted widget (main board, quick-glance)
        async function loadTotalValueLooted() {
            const amountEl = document.getElementById('totalValueLootedMain');
            if (!amountEl) return;

            try {
                // Scoped to the board being viewed, so a finished bingo's board keeps showing its own loot.
                const board = typeof BoardsUI !== 'undefined' ? BoardsUI.current() : null;
                const response = await fetch(`${API_URL}/history/total-value${board ? `?scope=board:${encodeURIComponent(currentBoardId())}` : ''}`);
                if (!response.ok) throw new Error('Failed to fetch total value');

                const data = await response.json();
                amountEl.textContent = `${formatGP(data.total_value || 0)} gp`;

                const labelEl = document.getElementById('valueLootedLabel');
                if (labelEl) {
                    labelEl.textContent = data.since ? 'Total Value Looted' : 'Total Value Looted (All Time)';
                }
            } catch (error) {
                console.error('Failed to load total value looted:', error);
                amountEl.textContent = '?';
            }
        }

        loadTotalValueLooted();
        setInterval(loadTotalValueLooted, 60 * 1000);


        // Run this when the page loads
        document.addEventListener('DOMContentLoaded', function() {
            addCloseButtonsToModals();
            checkForNewChangelog();
            checkForCongrats();

            // Close any modal by clicking on the backdrop (outside the modal-content box)
            document.querySelectorAll('.modal').forEach(modal => {
                modal.addEventListener('click', function(e) {
                    if (e.target === this) {
                        const closeBtn = this.querySelector('.close-btn');
                        if (closeBtn) closeBtn.click();
                    }
                });
            });

            // Also handle the expanded chart overlay (uses inline display, not .modal class)
            const expandedOverlay = document.getElementById('expandedChartOverlay');
            if (expandedOverlay) {
                expandedOverlay.addEventListener('click', function(e) {
                    if (e.target === this) closeExpandedChart();
                });
            }

            // Left-hand nav: restore the collapsed/expanded choice from last visit
            let navStartsCollapsed = false;
            try { navStartsCollapsed = localStorage.getItem(SIDE_NAV_COLLAPSED_KEY) === '1'; } catch (e) {}
            if (navStartsCollapsed) applySideNavState(true);

            const sideNav = document.getElementById('sideNav');
            if (sideNav) {
                // Clicking a category icon while collapsed should expand the rail back
                // out AND land on that category open - force it open rather than letting
                // the native toggle run, since the category may have been left open (and
                // would otherwise just toggle shut) before the rail was last collapsed
                sideNav.querySelectorAll('summary').forEach(summary => {
                    summary.addEventListener('click', function(e) {
                        if (sideNav.classList.contains('collapsed')) {
                            e.preventDefault();
                            applySideNavState(false);
                            try { localStorage.setItem(SIDE_NAV_COLLAPSED_KEY, '0'); } catch (e) {}
                            summary.parentElement.open = true;
                        }
                    });
                });

                // On the narrow/mobile layout the expanded nav is an overlay - collapse
                // it back to the rail after picking an action so it gets out of the way
                sideNav.addEventListener('click', function(e) {
                    if (e.target.closest('button') && window.innerWidth <= 640) {
                        closeSideNav();
                    }
                });
            }
        });

        (async () => {
            await initBoard();
            loadEventConfig(); // Load and display event timer
            loadTotalValueLooted(); // again now that the board being viewed is known
        })();