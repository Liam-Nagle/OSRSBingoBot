// ============================================
// YEAR IN REVIEW STORY
// Full-screen slides shown before the shareable card (js/recap-card.js), which is the last slide.
// Slides are skipped when there's nothing to put on them, so older archived bingos still work.
//
// Cabinet artwork: save it as img/recap/cabinet.png (900x1400) and it replaces the CSS cabinet.
// Badges stand on four shelves whose top edges are at y = 448, 728, 1008 and 1288,
// between x = 81 and x = 819. The "Trophy Cabinet" title goes above y = 168.
// ============================================

const RS_SHELVES = 4;
const RS_CABINET_ART = `${RECAP_ART}cabinet.png`;
let rsState = null;

function rsIcon(item) {
    return `<div class="rs-icon"><img alt="" data-item="${recapEsc(item)}"></div>`;
}

// data-count elements tick up from zero while the slide plays
function rsCount(value, format) {
    return `<span data-count="${Number(value) || 0}" data-format="${format}">0</span>`;
}

function rsFormat(value, format) {
    if (format === 'gp') return formatRecapGp(Math.round(value));
    return Math.round(value).toLocaleString();
}

// --i staggers the entrance animation
function rsIn(i, extra = '') {
    return `class="rs-in ${extra}" style="--i:${i}"`;
}

function rsHaulSlide(data) {
    const drops = data.top_drops || (data.most_valuable_drop ? [data.most_valuable_drop] : []);
    if (!data.gp_total && !drops.length) return null;
    return {
        duration: 9000,
        html: `
            <div ${rsIn(0, 'rs-eyebrow')}>${recapEsc(data.eventName || 'Bingo Event')}</div>
            <h2 ${rsIn(1)}>The Haul</h2>
            <div ${rsIn(2, 'rs-big rs-hero')}>${rsCount(data.gp_total, 'gp')}</div>
            <div ${rsIn(3, 'rs-sub')}>looted across ${rsCount(data.drop_count, 'number')} drops</div>
            ${drops.length ? `<h3 ${rsIn(4)}>${drops.length > 1 ? `Top ${drops.length} drops` : 'Biggest drop'}</h3>` : ''}
            <div class="rs-list">${drops.map((d, i) => `
                <div ${rsIn(5 + i, 'rs-row')}>
                    <b class="rs-rank">${i + 1}</b>
                    ${rsIcon(d.item)}
                    <div class="rs-name">${recapEsc(d.item)}${d.count > 1 ? `<em>received ×${d.count}</em>` : ''}</div>
                    <strong>${recapEsc(formatRecapGp(d.value))}</strong>
                </div>`).join('')}
            </div>`
    };
}

function rsLuckSlide(data, seed) {
    const rares = data.rarest_drops || (data.rarest_drop ? [data.rarest_drop] : []);
    const hasLuck = typeof data.luck_score === 'number';
    if (!rares.length && !hasLuck) return null;
    let luck = '';
    if (hasLuck) {
        const unlucky = data.luck_score < 0;
        const quote = pickRecapQuote(unlucky ? RECAP_QUOTES.unlucky : RECAP_QUOTES.lucky, seed, 'luck');
        luck = `
            <div ${rsIn(6, 'rs-panel')}>
                <small>Luck</small>
                <div class="rs-mid ${unlucky ? 'rs-bad' : 'rs-good'}">${rsCount(Math.abs(data.luck_score), 'number')} kills ${unlucky ? 'behind' : 'ahead of'} drop rate</div>
                <p>${recapEsc(quote)}</p>
            </div>`;
    }
    return {
        duration: 8000,
        html: `
            <h2 ${rsIn(0)}>Luck &amp; Rarity</h2>
            ${rares.length ? `<h3 ${rsIn(1)}>${rares.length > 1 ? 'Your rarest drops' : 'Your rarest drop'}</h3>` : ''}
            <div class="rs-list">${rares.map((d, i) => `
                <div ${rsIn(2 + i, 'rs-row rs-tall')}>
                    <b class="rs-rank">${i + 1}</b>
                    ${rsIcon(d.item)}
                    <div class="rs-name">${recapEsc(d.item)}<em>${recapEsc(formatRarityText(d.rarity))}${d.count > 1 ? ` · ×${d.count}` : ''}</em></div>
                </div>`).join('')}
            </div>
            ${luck}`
    };
}

// Gold, silver or bronze cup for the top three; nothing for anyone else
function rsTrophy(place) {
    const metal = { 1: ['#fff3b8', '#f0bc3c', '#8a5a10'], 2: ['#ffffff', '#c3ccd6', '#5f6b78'], 3: ['#ffd2a8', '#cd7f32', '#6e3d12'] }[place];
    if (!metal) return '';
    const [light, mid, dark] = metal;
    return `<svg class="rs-cup" viewBox="0 0 64 72" aria-hidden="true" style="--rs-glow:${mid}">
        <defs><linearGradient id="rsMetal${place}" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="${light}"/><stop offset="0.5" stop-color="${mid}"/><stop offset="1" stop-color="${dark}"/>
        </linearGradient></defs>
        <path d="M14 10H6c0 14 6 22 15 23M50 10h8c0 14-6 22-15 23" fill="none" stroke="url(#rsMetal${place})" stroke-width="5"/>
        <path d="M13 4h38v18c0 13-8 22-19 22S13 35 13 22zM28 42h8v13h-8zM19 54h26v7H19zM14 61h36v8H14z"
              fill="url(#rsMetal${place})" stroke="${dark}" stroke-width="1.5"/>
        <path d="M32 12l3 7 7 .5-5.500 4.500 2 7-6.500-4-6.500 4 2-7-5.500-4.500 7-.5z" fill="${light}"/>
    </svg>`;
}

function rsJourneySlide(data) {
    if (!data.first_tile && !data.kc_gained && !data.tiles_completed) return null;
    // older archives have no tile item, so fall back to the tile's name (the icon hides if that isn't an item)
    const step = (i, label, tile, item, at) => `
        <div ${rsIn(i, 'rs-panel rs-step')}>
            ${rsIcon(item || tile)}
            <div>
                <small>${label}</small>
                <div class="rs-mid">${recapEsc(tile)}</div>
                <p>${recapEsc(formatRecapDate(at) || '')}</p>
            </div>
        </div>`;
    const place = data.place && data.field_size ? recapOrdinalParts(data.place) : null;
    return {
        duration: 8000,
        html: `
            <h2 ${rsIn(0)}>The Journey</h2>
            <div class="rs-stats">
                <div ${rsIn(1)}><b>${rsCount(data.tiles_completed, 'number')}</b><i>Tiles</i></div>
                <div ${rsIn(2)}><b>${rsCount(data.kc_gained, 'number')}</b><i>KC gained</i></div>
                <div ${rsIn(3)}><b>${rsCount(data.points, 'number')}</b><i>Points</i></div>
            </div>
            ${data.first_tile ? step(4, 'It started with', data.first_tile, data.first_tile_item, data.first_tile_at) : ''}
            ${data.last_tile && data.last_tile_at !== data.first_tile_at ? step(5, 'And ended with', data.last_tile, data.last_tile_item, data.last_tile_at) : ''}
            ${place ? `<div ${rsIn(6, 'rs-sub')}>Which left you</div>
                <div ${rsIn(7, 'rs-finish')}>
                    ${rsTrophy(data.place)}
                    <div class="rs-big">${place.number}<sup>${place.suffix}</sup></div>
                    ${rsTrophy(data.place)}
                </div>
                <div ${rsIn(8, 'rs-sub')}>of ${data.field_size}</div>` : ''}`
    };
}

function rsCabinetSlide(data) {
    const owned = (data.badges || []).filter(key => RECAP_BADGE_INFO[key]);
    const earned = RECAP_BADGE_ORDER.filter(key => owned.includes(key));
    const perShelf = Math.max(3, Math.ceil(earned.length / RS_SHELVES));
    const shelves = Array.from({ length: RS_SHELVES }, (_, s) => earned.slice(s * perShelf, (s + 1) * perShelf));
    let i = 8;
    return {
        duration: 10000,
        html: `
            <div class="rs-cabinet" style="--rs-per:${perShelf}">
                <div class="rs-deco rs-crown"><i></i></div>
                <div class="rs-deco rs-pillar rs-left"></div>
                <div class="rs-deco rs-pillar rs-right"></div>
                <h2 ${rsIn(0)}>Trophy Cabinet</h2>
                <div class="rs-shelves">${shelves.map(keys => `
                    <div class="rs-shelf">${keys.map(key => {
                        const info = RECAP_BADGE_INFO[key];
                        return `<button type="button" ${rsIn(i++, 'rs-trophy')} data-desc="${recapEsc(info.label)}: ${recapEsc(info.desc)}">
                            <img src="${RECAP_ART}${info.file}.png" alt="">
                            <span>${recapEsc(info.label)}</span>
                        </button>`;
                    }).join('')}</div>`).join('')}
                </div>
                <div class="rs-deco rs-base"><b>${recapEsc(data.player || '')}</b></div>
                <div class="rs-deco rs-door rs-left"><i></i></div>
                <div class="rs-deco rs-door rs-right"><i></i></div>
            </div>
            <p class="rs-caption" id="rsCaption">${earned.length ? 'Tap a trophy to see what it was for.' : 'Empty. Dust included.'}</p>`
    };
}

function buildRecapSlides(data) {
    const seed = `${data.player || ''}|${data.eventName || ''}`;
    return [
        rsHaulSlide(data),
        rsLuckSlide(data, seed),
        rsJourneySlide(data),
        rsCabinetSlide(data),
        { card: true }
    ].filter(Boolean);
}

function startRecapStory(data) {
    ensureRecapFonts();
    const body = document.getElementById('recapModalBody');
    const slides = buildRecapSlides(data);
    body.innerHTML = `
        <div class="rs">
            <div class="rs-progress">${slides.map((_, i) => `<button type="button" aria-label="Page ${i + 1}" data-go="${i}"><i></i></button>`).join('')}</div>
            <div class="rs-view"></div>
        </div>`;
    rsState = {
        data, slides, index: 0, elapsed: 0, last: null, held: false, keyPaused: false, frame: null,
        root: body.querySelector('.rs'),
        autoplay: !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    };
    rsBindEvents(rsState);
    rsShow(0);
    rsState.frame = requestAnimationFrame(rsTick);
}

function stopRecapStory() {
    if (rsState) cancelAnimationFrame(rsState.frame);
    rsState = null;
}

function rsShow(index) {
    const s = rsState;
    s.index = Math.max(0, Math.min(s.slides.length - 1, index));
    s.elapsed = 0;
    s.keyPaused = false;
    const slide = s.slides[s.index];
    const view = s.root.querySelector('.rs-view');

    s.root.querySelectorAll('.rs-progress i').forEach((bar, i) => {
        bar.style.width = (i < s.index || (i === s.index && (slide.card || !s.autoplay))) ? '100%' : '0';
    });

    if (slide.card) {
        view.innerHTML = buildRecapCardHtml(s.data) + `
            <div class="recap-actions">
                <button class="rc-btn" onclick="rsShow(0)">Replay</button>
                <button class="rc-btn" onclick="downloadRecapImage()">Download PNG</button>
                <button class="rc-btn" onclick="copyRecapImage()">Copy to Clipboard</button>
            </div>
            <p id="recapActionStatus" class="rc-status"></p>`;
        prepareRecapCard();
        return;
    }

    view.innerHTML = `<div class="rs-slide">${slide.html}</div>`;
    rsAddEffects(view.querySelector('.rs-slide'));
    view.querySelectorAll('img[data-item]').forEach(img => loadItemImage(img, img.dataset.item));
    const cabinet = view.querySelector('.rs-cabinet');
    if (cabinet) {
        const art = new Image();
        art.onload = () => {
            cabinet.classList.add('rs-art');
            cabinet.style.backgroundImage = `url('${RS_CABINET_ART}')`;
        };
        art.src = RS_CABINET_ART;
    }
    rsFit();
}

// Sunburst, two swinging spotlights and twinkling stars behind each page
function rsAddEffects(slide) {
    const r = (a, b) => a + Math.random() * (b - a);
    const sparks = Array.from({ length: 40 }, () => `<i class="rs-spark" style="left:${r(3, 95)}%; top:${r(3, 96)}%;
        --d:${r(1.4, 3.5)}s; --w:${-r(0, 3)}s; --s:${r(8, 22)}px"></i>`).join('');
    slide.insertAdjacentHTML('afterbegin',
        `<div class="rs-fx"><i class="rs-rays"></i><i class="rs-spot rs-left"></i><i class="rs-spot rs-right"></i>${sparks}</div>`);
}

// Slides are laid out at the card's size and zoomed to fit the screen, like the card itself
function rsFit() {
    const slide = document.querySelector('#recapModalBody .rs-slide');
    if (slide) {
        slide.style.zoom = Math.max(0.25, Math.min(1,
            (window.innerWidth - 24) / RECAP_CARD_WIDTH, (window.innerHeight - 80) / RECAP_CARD_HEIGHT));
    }
}

function rsTick(now) {
    const s = rsState;
    if (!s || !s.root.isConnected) return;
    const slide = s.slides[s.index];
    const paused = s.held || s.keyPaused;
    const step = s.last === null ? 0 : Math.min(100, now - s.last);
    s.last = now;
    s.root.classList.toggle('rs-paused', paused);

    if (!slide.card) {
        if (!paused) s.elapsed += step;
        const progress = s.autoplay ? Math.min(1, s.elapsed / 1600) : 1;
        const eased = 1 - Math.pow(1 - progress, 3);
        s.root.querySelectorAll('[data-count]').forEach(el => {
            el.textContent = rsFormat(el.dataset.count * eased, el.dataset.format);
        });
        if (s.autoplay) {
            s.root.querySelectorAll('.rs-progress i')[s.index].style.width = `${Math.min(100, s.elapsed / slide.duration * 100)}%`;
            if (s.elapsed >= slide.duration) rsShow(s.index + 1);
        }
    }
    s.frame = requestAnimationFrame(rsTick);
}

// Tap the left third to go back, anywhere else to go on; press and hold to pause
function rsBindEvents(s) {
    let downAt = 0;
    s.root.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button') || !e.target.closest('.rs-slide')) return;
        downAt = performance.now();
        s.held = true;
    });
    const release = (e) => {
        if (!s.held) return;
        s.held = false;
        if (e.type !== 'pointerup' || performance.now() - downAt > 300) return;
        const box = s.root.querySelector('.rs-slide').getBoundingClientRect();
        rsShow(s.index + (e.clientX - box.left < box.width / 3 ? -1 : 1));
    };
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(type => s.root.addEventListener(type, release));
    s.root.addEventListener('click', (e) => {
        const go = e.target.closest('[data-go]');
        if (go) return rsShow(Number(go.dataset.go));
        const trophy = e.target.closest('.rs-trophy');
        if (trophy) {
            document.getElementById('rsCaption').textContent = trophy.dataset.desc;
            s.keyPaused = true;   // stay on the cabinet while they're reading
        }
    });
}

window.addEventListener('resize', () => { if (rsState) rsFit(); });

document.addEventListener('keydown', (e) => {
    if (!rsState) return;
    if (e.key === 'ArrowRight') rsShow(rsState.index + 1);
    else if (e.key === 'ArrowLeft') rsShow(rsState.index - 1);
    else if (e.key === ' ' && !e.target.closest('button')) { e.preventDefault(); rsState.keyPaused = !rsState.keyPaused; }
});
