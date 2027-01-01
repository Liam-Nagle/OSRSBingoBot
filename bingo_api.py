from flask import Flask, jsonify, request, Response
from flask_cors import CORS
from flask_limiter import Limiter
from flask_limiter.util import get_remote_address
from werkzeug.security import check_password_hash
import json
import os
import re
import csv
import hashlib
import secrets
from raid_luck import compute_raid_luck, compute_raid_luck_event
from doom_luck import compute_doom_luck
import multiboard
from multiboard import MAIN_ID
import io
from datetime import datetime, timedelta, timezone
from pymongo import MongoClient
from bson import ObjectId
import requests
import random
from datetime import datetime
try:
    import cloudscraper
    HAS_CLOUDSCRAPER = True
except ImportError:
    HAS_CLOUDSCRAPER = False

app = Flask(__name__)
CORS(app)  # Allow cross-origin requests from GitHub Pages

# Render puts a reverse proxy in front of the app, so without this every request appears to come from
# the proxy's address and ALL visitors share one rate-limit bucket (one abuser could lock out everyone).
# Trusting exactly one proxy hop makes request.remote_addr the real client address (from X-Forwarded-For).
from werkzeug.middleware.proxy_fix import ProxyFix
app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1)

# No request body should be anywhere near this big; refuse it before it is read.
app.config['MAX_CONTENT_LENGTH'] = 5 * 1024 * 1024

# Rate limiting. Every route gets a generous per-client default (a normal page load is a couple of dozen
# calls); routes that do heavy work or accept writes carry their own tighter limits. In-memory storage
# is fine as long as this runs as a single Render instance; if it's ever scaled to multiple instances
# this stops being per-app-wide and would need a shared backend (e.g. Redis) to stay accurate.
limiter = Limiter(get_remote_address, app=app, default_limits=["300 per minute"])

# MongoDB Configuration
MONGODB_URI = os.environ.get('MONGODB_URI', 'mongodb://localhost:27017/')
mongo_client = MongoClient(MONGODB_URI)
db = mongo_client['osrs_bingo']

# ============================================
# MULTI-TENANT SYSTEM
# ============================================

# Tenants collection
tenants_collection = db['tenants']

# Default tenant (your personal board - backward compatibility)
DEFAULT_TENANT_ID = 'unsociables_001'

# Legacy collections (kept for backward compatibility during transition)
bingo_collection = db['bingo_board']
history_collection = db['drop_history']
deaths_collection = db['deaths']
rank_history_collection = db['rank_history']


def get_tenant_by_id(tenant_id):
    """Get tenant document by ID"""
    return tenants_collection.find_one({'tenant_id': tenant_id})


def get_tenant_by_api_key(api_key):
    """Get tenant by API key"""
    return tenants_collection.find_one({'api_key': api_key})


def get_tenant_by_subdomain(subdomain):
    """Get tenant by subdomain"""
    return tenants_collection.find_one({'subdomain': subdomain.lower()})


def get_tenant_from_request():
    """
    Identify tenant from the current request, for read access and as the
    "which tenant is this browser talking to" starting point for admin
    actions (see verify_admin_password below).
    Priority: API key header > subdomain > default tenant

    Deliberately does NOT trust a `?tenant_id=` query param: that's an
    unauthenticated field anyone can set to any value, so honoring it here
    let any request impersonate any tenant on every endpoint that used this
    for its identity. Reads are public data by design, so browsers/scripts
    without a matching Origin or API key just fall through to the default
    tenant. Endpoints that actually change data must not rely on this
    function alone - see get_authenticated_tenant_by_api_key/
    get_authenticated_tenant/verify_admin_password for the write path.
    """
    # Check for API key in header
    api_key = request.headers.get('X-API-Key') or request.headers.get('Authorization')
    if api_key:
        if api_key.startswith('Bearer '):
            api_key = api_key[7:]
        tenant = get_tenant_by_api_key(api_key)
        if tenant:
            return tenant

    # Check for subdomain in Origin/Referer header
    origin = request.headers.get('Origin') or request.headers.get('Referer') or ''
    if origin:
        # Extract subdomain from origin (e.g., "https://unsociables.osrsbingo.com")
        import re
        match = re.search(r'https?://([^.]+)\.', origin)
        if match:
            subdomain = match.group(1)
            if subdomain not in ['www', 'api']:
                tenant = get_tenant_by_subdomain(subdomain)
                if tenant:
                    return tenant

    # Default to your personal tenant (backward compatibility)
    return get_tenant_by_id(DEFAULT_TENANT_ID)


def verify_admin_password(tenant, password):
    """
    Check a submitted admin password against the given tenant's own
    credential. A tenant gets its own hashed password once one is set via
    manage_tenant_credentials.py; until then this falls back to the single
    global ADMIN_PASSWORD env var, so the existing deployment keeps working
    without a forced migration step. Once every tenant has its own hash,
    the global fallback stops being reachable.
    """
    if not tenant or not password:
        return False
    pw_hash = tenant.get('admin_password_hash')
    if pw_hash:
        return check_password_hash(pw_hash, password)
    return password == ADMIN_PASSWORD


def get_authenticated_tenant_by_api_key():
    """
    Strict tenant resolution for bot/automation writes: the tenant is
    identified ONLY by a valid X-API-Key/Authorization header matching that
    tenant's own stored api_key - never by an Origin header or a tenant_id
    query param, both of which a non-browser client can set to anything.
    Returns the tenant dict, or None if no valid key was supplied (caller
    should respond 401).
    """
    api_key = request.headers.get('X-API-Key') or request.headers.get('Authorization')
    if not api_key:
        return None
    if api_key.startswith('Bearer '):
        api_key = api_key[7:]
    if not api_key:
        return None
    return get_tenant_by_api_key(api_key)


def _hash_plugin_token(token):
    """Plugin tokens are 256-bit random values, so an unsalted SHA-256 is sufficient."""
    return hashlib.sha256(token.encode('utf-8')).hexdigest()


def get_authenticated_tenant_by_plugin_token():
    """
    Auth for the BingoLuckSync RuneLite plugin ONLY. The token lives in
    X-Plugin-Token, is stored hashed on the tenant, and is deliberately not
    accepted anywhere else, so a leaked plugin token cannot write drops,
    deaths or admin data. Returns the tenant dict or None.
    """
    token = request.headers.get('X-Plugin-Token')
    if not token or len(token) > 200:
        return None
    return tenants_collection.find_one({'plugin_token_hash': _hash_plugin_token(token)})


def _plugin_rate_key():
    """Rate-limit plugin endpoints per token (falling back to IP when absent)."""
    return (request.headers.get('X-Plugin-Token') or '')[:200] or get_remote_address()


def get_authenticated_tenant():
    """
    Combined auth for endpoints triggered by BOTH automation (a valid
    tenant API key) and the admin UI (a valid admin password) - e.g. the
    "fetch KC now" button, which a scheduled GitHub Action also hits.
    Tries the API key first, then falls back to a password checked against
    the tenant resolved from the request (Origin subdomain, or default).
    """
    tenant = get_authenticated_tenant_by_api_key()
    if tenant:
        return tenant
    data = request.get_json(silent=True) or {}
    password = data.get('password') or request.args.get('password')
    candidate = get_tenant_from_request()
    if verify_admin_password(candidate, password):
        return candidate
    return None


# Collections are queried with .sort('timestamp', ...) (and sometimes filtered
# by player) all over this file - without an index that's a full collection
# scan plus an in-memory sort on every request, which gets slow (and on
# Atlas's free M0 tier, can hit its 32MB in-memory sort limit) as history grows.
# Indexes are created lazily, once per tenant per process, the first time that
# tenant's collections are touched - avoids a separate migration step while
# keeping these queries fast. create_index() is a no-op if the index already
# exists, so this is safe to (rarely) call more than once.
_indexed_tenant_subdomains = set()


def _ensure_tenant_indexes(collections, subdomain):
    if subdomain in _indexed_tenant_subdomains:
        return
    try:
        collections['history'].create_index([('timestamp', -1)])
        collections['history'].create_index([('player', 1)])
        collections['deaths'].create_index([('timestamp', -1)])
        collections['deaths'].create_index([('player', 1)])
        collections['rank_history'].create_index([('timestamp', -1)])
        collections['kc'].create_index([('player', 1), ('timestamp', -1)])
        collections['personal_bests'].create_index([('player', 1), ('boss', 1)])
        collections['personal_bests'].create_index([('time_seconds', 1)])
        collections['plugin_clog'].create_index([('player', 1), ('page', 1)], unique=True)
        collections['plugin_kc'].create_index([('player', 1)], unique=True)
        collections['plugin_kc_history'].create_index([('player', 1), ('timestamp', -1)])
        collections['plugin_doom'].create_index([('player', 1)], unique=True)
        collections['plugin_doom_history'].create_index([('player', 1), ('timestamp', -1)])
        collections['plugin_raids'].create_index([('player', 1), ('raid', 1), ('mode', 1), ('kill_count', 1)])
        collections['plugin_raids'].create_index([('raid', 1), ('mode', 1), ('completed_at', 1)])
        _indexed_tenant_subdomains.add(subdomain)
    except Exception as e:
        print(f"[!] Failed to create indexes for tenant '{subdomain}': {e}")


SECRET_BOARD_KEYS = ('password', 'adminPassword')


def _strip_secrets(board):
    for key in SECRET_BOARD_KEYS:
        board.pop(key, None)
    return board


_scrubbed_tenant_subdomains = set()


def _scrub_stored_secrets(collections, subdomain):
    if subdomain in _scrubbed_tenant_subdomains:
        return
    try:
        for key in SECRET_BOARD_KEYS:
            collections['bingo'].update_many({key: {'$exists': True}}, {'$unset': {key: ''}})
            collections['archive'].update_many({f'board.{key}': {'$exists': True}},
                                               {'$unset': {f'board.{key}': ''}})
            for archive in collections['archive'].find({f'boards.board.{key}': {'$exists': True}}):
                for frozen in archive['boards']:
                    frozen.get('board', {}).pop(key, None)
                collections['archive'].update_one({'_id': archive['_id']}, {'$set': {'boards': archive['boards']}})
        _scrubbed_tenant_subdomains.add(subdomain)
    except Exception as e:
        print(f"[!] Failed to scrub stored secrets for tenant '{subdomain}': {e}")


def get_tenant_collections(tenant_id=None):
    """
    Get MongoDB collections for a specific tenant.
    Returns dict with all tenant-specific collections.
    """
    if tenant_id is None:
        tenant = get_tenant_from_request()
        tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID

    # Get tenant subdomain for collection naming
    tenant = get_tenant_by_id(tenant_id)
    if not tenant:
        # Fallback to default tenant
        tenant = get_tenant_by_id(DEFAULT_TENANT_ID)

    subdomain = tenant['subdomain'] if tenant else 'unsociables'

    collections = {
        'bingo': db[f'tenant_{subdomain}_bingo'],
        'history': db[f'tenant_{subdomain}_history'],
        'deaths': db[f'tenant_{subdomain}_deaths'],
        'rank_history': db[f'tenant_{subdomain}_rank_history'],
        'kc': db[f'tenant_{subdomain}_kc'],
        'personal_bests': db[f'tenant_{subdomain}_personal_bests'],
        'archive': db[f'tenant_{subdomain}_archive'],
        'gained_cache': db[f'tenant_{subdomain}_gained_cache'],
        'gained_windows': db[f'tenant_{subdomain}_gained_windows'],
        'collection_log_cache': db[f'tenant_{subdomain}_collection_log_cache'],
        'plugin_clog': db[f'tenant_{subdomain}_plugin_clog'],
        'plugin_kc': db[f'tenant_{subdomain}_plugin_kc'],
        'plugin_kc_history': db[f'tenant_{subdomain}_plugin_kc_history'],
        'plugin_doom': db[f'tenant_{subdomain}_plugin_doom'],
        'plugin_doom_history': db[f'tenant_{subdomain}_plugin_doom_history'],
        'plugin_raids': db[f'tenant_{subdomain}_plugin_raids']
    }
    _ensure_tenant_indexes(collections, subdomain)
    _scrub_stored_secrets(collections, subdomain)
    return collections


def parse_rarity_denominator(raw):
    """
    Extract the numeric denominator from Dink's "Item Rarity"/"Rank" field text,
    e.g. '```\\n1 in 12.8 (7.81%)\\n```' -> 12.8. Returns None if unparseable/absent.
    Higher value = rarer.
    """
    if not raw:
        return None
    match = re.search(r'1\s*in\s*([\d,]+(?:\.\d+)?)', raw, re.IGNORECASE)
    if not match:
        return None
    try:
        return float(match.group(1).replace(',', ''))
    except ValueError:
        return None


def check_tenant_feature(tenant, feature):
    """Check if tenant has access to a specific feature"""
    if not tenant:
        return False

    # Owner plan has all features
    if tenant.get('plan') == 'owner':
        return True

    # Check settings
    settings = tenant.get('settings', {})
    features = settings.get('features', [])

    return 'all' in features or feature in features


# ============================================
# END MULTI-TENANT SYSTEM
# ============================================

# Fallback to file-based storage if MongoDB not available
USE_MONGODB = True
try:
    # Test MongoDB connection
    mongo_client.admin.command('ping')
    print("[OK] Connected to MongoDB")

    # Check if default tenant exists
    default_tenant = get_tenant_by_id(DEFAULT_TENANT_ID)
    if default_tenant:
        print(f"[OK] Default tenant: {default_tenant['name']} ({DEFAULT_TENANT_ID})")
    else:
        print(f"[!] Default tenant not found - run migrate_to_tenant.py first!")

except Exception as e:
    print(f"[!] MongoDB not available, falling back to file storage: {e}")
    USE_MONGODB = False
    BINGO_FILE = '/data/bingo_data.json' if os.path.exists('/data') else 'bingo_data.json'

# Configuration
# ADMIN_PASSWORD is the legacy global fallback verify_admin_password() uses
# for any tenant that hasn't been given its own admin_password_hash yet (see
# manage_tenant_credentials.py). DROP_API_KEY is no longer checked directly
# anywhere - each tenant's own 'api_key' field is what get_tenant_by_api_key
# matches against - but it's kept here because it's still the value
# migrate_to_tenant.py seeds new/legacy tenants' api_key with, and the value
# DinkParser.py/fetch_gim_data.py send as X-API-Key.
ADMIN_PASSWORD = os.environ.get('BINGO_ADMIN_PASSWORD', 'bingo2025')
DROP_API_KEY = os.environ.get('DROP_API_KEY', 'your_secret_drop_key_here')

# groupiron.men (the group's own GIM tracker, fed by the Collection Log
# RuneLite plugin) - see fetch_groupironmen_collection_log. Not tenant-aware
# like the rest of this file; only used to supplement the All Time luck calc
# for this one deployment's group, so a single global credential is enough.
GROUPIRONMEN_TOKEN = os.environ.get('GROUPIRONMEN_TOKEN', '')
GROUPIRONMEN_GROUP_NAME = os.environ.get('GROUPIRONMEN_GROUP_NAME', 'Unsociables')

print(
    f"🔐 Fallback admin password is set {'from environment variable' if os.environ.get('BINGO_ADMIN_PASSWORD') else 'to default (change this!)'} (only used by tenants without their own admin_password_hash)")
print(
    f"🔑 Legacy drop API key env var is set {'from environment variable' if os.environ.get('DROP_API_KEY') else 'to default (change this!)'} (only relevant as the seed value for tenants' own api_key)")
print()


# Bosses excluded from all tracking and display
WOM_EXCLUDED_BOSSES = {'Brutus'}

# WiseOldMan uses different keys for bosses - map them to our display format.
# Shared between fetch_osrs_highscores (current KC) and fetch_wom_gained
# (KC gained over a date range) so both resolve the same metric to the same
# display name.
WOM_BOSS_MAPPING = {
    'abyssal_sire': 'Abyssal Sire',
    'alchemical_hydra': 'Alchemical Hydra',
    'amoxliatl': 'Amoxliatl',
    'araxxor': 'Araxxor',
    'artio': 'Artio',
    'barrows_chests': 'Barrows Chests',
    'bryophyta': 'Bryophyta',
    'callisto': 'Callisto',
    'calvarion': "Cal'varion",
    'cerberus': 'Cerberus',
    'chambers_of_xeric': 'Chambers of Xeric',
    'chambers_of_xeric_challenge_mode': 'Chambers of Xeric: Challenge Mode',
    'chaos_elemental': 'Chaos Elemental',
    'chaos_fanatic': 'Chaos Fanatic',
    'commander_zilyana': 'Commander Zilyana',
    'corporeal_beast': 'Corporeal Beast',
    'crazy_archaeologist': 'Crazy Archaeologist',
    'dagannoth_prime': 'Dagannoth Prime',
    'dagannoth_rex': 'Dagannoth Rex',
    'dagannoth_supreme': 'Dagannoth Supreme',
    'deranged_archaeologist': 'Deranged Archaeologist',
    'doom_of_mokhaiotl': 'Doom of Mokhaiotl',
    'duke_sucellus': 'Duke Sucellus',
    'general_graardor': 'General Graardor',
    'giant_mole': 'Giant Mole',
    'grotesque_guardians': 'Grotesque Guardians',
    'hespori': 'Hespori',
    'kalphite_queen': 'Kalphite Queen',
    'king_black_dragon': 'King Black Dragon',
    'kraken': 'Kraken',
    'kreearra': "Kree'Arra",
    'kril_tsutsaroth': "K'ril Tsutsaroth",
    'lunar_chests': "Moons",
    'mimic': 'Mimic',
    'nex': 'Nex',
    'nightmare': 'Nightmare',
    'phosanis_nightmare': "Phosani's Nightmare",
    'obor': 'Obor',
    'phantom_muspah': 'Phantom Muspah',
    'sarachnis': 'Sarachnis',
    'scorpia': 'Scorpia',
    'scurrius': 'Scurrius',
    'skotizo': 'Skotizo',
    'shellbane_gryphon': 'Shellbane Gryphon',
    'sol_heredit': 'Sol Heredit',
    'spindel': 'Spindel',
    'tempoross': 'Tempoross',
    'the_gauntlet': 'The Gauntlet',
    'the_corrupted_gauntlet': 'The Corrupted Gauntlet',
    'the_hueycoatl': 'The Hueycoatl',
    'the_leviathan': 'The Leviathan',
    'the_whisperer': 'The Whisperer',
    'the_royal_titans': 'Royal Titans',
    'theatre_of_blood': 'Theatre of Blood',
    'theatre_of_blood_hard_mode': 'Theatre of Blood: Hard Mode',
    'thermonuclear_smoke_devil': 'Thermonuclear Smoke Devil',
    'tombs_of_amascut': 'Tombs of Amascut',
    'tombs_of_amascut_expert': 'Tombs of Amascut: Expert Mode',
    'tzkal_zuk': 'TzKal-Zuk',
    'tztok_jad': 'TzTok-Jad',
    'vardorvis': 'Vardorvis',
    'venenatis': 'Venenatis',
    'vetion': "Vet'ion",
    'vorkath': 'Vorkath',
    'wintertodt': 'Wintertodt',
    'yama': 'Yama',
    'zalcano': 'Zalcano',
    'zulrah': 'Zulrah'
}


def fetch_osrs_highscores(player_name):
    """Fetch player's KC from WiseOldMan API - returns (kc_data, debug_log)"""
    debug = []

    try:
        # WiseOldMan API endpoint
        url = f"https://api.wiseoldman.net/v2/players/{player_name.replace(' ', '_')}"
        debug.append(f"🌐 Fetching from WiseOldMan: {url}")

        headers = {
            'User-Agent': 'OSRS-Bingo-Tracker/1.0'
        }

        response = requests.get(url, headers=headers, timeout=10)
        debug.append(f"📡 HTTP Status: {response.status_code}")

        if response.status_code == 404:
            debug.append(f"⚠️ Player not tracked on WiseOldMan yet")
            debug.append(f"💡 Players need to be added to WiseOldMan first")
            return None, debug

        if response.status_code != 200:
            debug.append(f"❌ Error: {response.text[:200]}")
            return None, debug

        data = response.json()
        debug.append(f"✅ Got player data")

        # DEBUG: Log what keys we actually got
        debug.append(f"🔍 Response keys: {list(data.keys())[:10]}")

        # Extract boss KC from latestSnapshot
        if 'latestSnapshot' not in data:
            debug.append(f"⚠️ No 'latestSnapshot' key in response")
            debug.append(f"Available keys: {list(data.keys())}")
            return None, debug

        if 'data' not in data['latestSnapshot']:
            debug.append(f"⚠️ No 'data' key in latestSnapshot")
            debug.append(f"latestSnapshot keys: {list(data['latestSnapshot'].keys())}")
            return None, debug

        snapshot_data = data['latestSnapshot']['data']
        debug.append(f"🔍 Snapshot data keys: {list(snapshot_data.keys())}")

        # Boss data is inside the 'bosses' key!
        if 'bosses' not in snapshot_data:
            debug.append(f"⚠️ No 'bosses' key in snapshot data")
            return None, debug

        bosses_data = snapshot_data['bosses']
        debug.append(f"🔍 Bosses data keys (first 10): {list(bosses_data.keys())[:10]}")

        # DEBUG: Check what one boss entry looks like
        if 'zulrah' in bosses_data:
            debug.append(f"🔍 Sample (zulrah): {bosses_data['zulrah']}")
        elif len(bosses_data) > 0:
            first_key = list(bosses_data.keys())[0]
            debug.append(f"🔍 Sample ({first_key}): {bosses_data[first_key]}")

        boss_data = {}

        # Extract KC from snapshot - iterate WiseOldMan's full response so new bosses
        # are picked up automatically without needing a code change.
        # The mapping overrides display names for special cases (apostrophes, abbreviations);
        # anything not in the mapping gets an auto-derived name (underscores → title case).
        for wom_key, boss_value in bosses_data.items():
            kc = boss_value.get('kills', 0)
            if not kc or kc <= 0:
                continue
            display_name = WOM_BOSS_MAPPING.get(wom_key) or wom_key.replace('_', ' ').title()
            if display_name in WOM_EXCLUDED_BOSSES:
                continue
            boss_data[display_name] = kc

        debug.append(f"✅ Found {len(boss_data)} bosses with KC > 0")
        if boss_data:
            sample = list(boss_data.items())[:3]
            debug.append(f"Sample: {sample}")

        return (boss_data if boss_data else None), debug

    except Exception as e:
        debug.append(f"💥 Exception: {type(e).__name__}: {str(e)}")
        return None, debug


def fetch_wom_gained(player_name, start_date, end_date):
    """
    Fetch a player's KC gained per boss over an exact date range, straight
    from WiseOldMan's own /gained endpoint - which computes the delta from
    WOM's own historical snapshot data, not from two single snapshots we
    captured ourselves.

    This replaces diffing our own 'start' vs 'current' KC snapshots, which
    turned out to be unreliable in multiple ways: a boss can be missing
    from our 'start' snapshot entirely (defaulting the gain to the
    player's whole lifetime KC instead of 0), or our 'start' snapshot can
    simply have been captured later than intended (showing 0 gained when
    real gains happened before it was taken). WOM's own numbers aren't
    subject to either failure mode.

    Returns {display_name: {'start': int, 'end': int, 'gained': int}, ...},
    or (None, debug_log) on failure. A boss WOM reports as unranked (its
    "-1" sentinel for kills it doesn't track a leaderboard rank for) is
    skipped rather than guessed at.
    """
    debug = []
    try:
        url = f"https://api.wiseoldman.net/v2/players/{player_name.replace(' ', '_')}/gained"
        debug.append(f"🌐 Fetching gained KC from WiseOldMan: {url}")

        response = requests.get(url, headers={'User-Agent': 'OSRS-Bingo-Tracker/1.0'},
                                 params={'startDate': start_date, 'endDate': end_date}, timeout=15)
        debug.append(f"📡 HTTP Status: {response.status_code}")

        if response.status_code != 200:
            debug.append(f"❌ Error: {response.text[:200]}")
            return None, debug

        boss_data = response.json().get('data', {}).get('bosses', {})
        gained_by_boss = {}
        for wom_key, entry in boss_data.items():
            kills = entry.get('kills', {})
            # Trust WOM's own precomputed "gained" directly rather than
            # recomputing end-start ourselves - it stays correct even when
            # start or end individually show WOM's -1 "unranked" sentinel
            # (e.g. a player who wasn't on that boss's leaderboard yet at
            # the start date still has a perfectly valid gained count).
            gained = kills.get('gained', 0)
            if gained <= 0:
                continue
            start_kc = kills.get('start', -1)
            end_kc = kills.get('end', -1)
            display_name = WOM_BOSS_MAPPING.get(wom_key) or wom_key.replace('_', ' ').title()
            if display_name in WOM_EXCLUDED_BOSSES:
                continue
            gained_by_boss[display_name] = {'start': start_kc, 'end': end_kc, 'gained': gained}

        debug.append(f"✅ Found {len(gained_by_boss)} bosses with KC gained > 0")
        return gained_by_boss, debug

    except Exception as e:
        debug.append(f"💥 Exception: {type(e).__name__}: {str(e)}")
        return None, debug


@app.route('/kc/fetch/<player_name>', methods=['POST'])
@limiter.limit("20 per minute")
def fetch_player_kc(player_name):
    """Fetch and store a player's current KC"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    tenant = get_authenticated_tenant()
    if not tenant:
        return jsonify({'error': 'Unauthorized'}), 401
    tenant_id = tenant['tenant_id']
    collections = get_tenant_collections(tenant_id)

    # Fetch from OSRS
    kc_data, _ = fetch_osrs_highscores(player_name)

    if not kc_data:
        return jsonify({'error': f'Could not fetch KC for {player_name}'}), 404

    # Store snapshot in tenant's KC collection
    try:
        collections['kc'].insert_one({
            'player': player_name,
            'timestamp': datetime.utcnow(),
            'snapshot_type': 'current',
            'bosses': kc_data
        })

        return jsonify({
            'success': True,
            'player': player_name,
            'kc_count': len(kc_data),
            'bosses': kc_data
        })
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/kc/snapshot', methods=['POST'])
@limiter.limit("10 per minute")
def create_kc_snapshot():
    """Create KC snapshot for all players"""
    debug_log = []
    debug_log.append("[*] KC Snapshot endpoint called")

    if not USE_MONGODB:
        return jsonify({
            'success': False,
            'error': 'MongoDB not available',
            'debug': debug_log
        }), 503

    tenant = get_authenticated_tenant()
    if not tenant:
        return jsonify({'success': False, 'error': 'Unauthorized', 'debug': debug_log}), 401
    tenant_id = tenant['tenant_id']
    collections = get_tenant_collections(tenant_id)

    data = request.json
    snapshot_type = data.get('type', 'manual')
    debug_log.append(f"[*] Snapshot type: {snapshot_type}")

    # Get all unique players from tenant's history
    try:
        players = collections['history'].distinct('player')
        debug_log.append(f"[OK] Found {len(players)} players: {players}")
    except Exception as e:
        debug_log.append(f"[X] Error getting players: {str(e)}")
        return jsonify({
            'success': False,
            'error': str(e),
            'debug': debug_log
        }), 500

    if not players:
        debug_log.append("[!] No players in history!")
        return jsonify({
            'success': False,
            'message': 'No players found in drop history',
            'snapshots': 0,
            'results': [],
            'debug': debug_log
        })

    results = []

    for player in players:
        player_debug = []
        player_debug.append(f"[*] Fetching KC for: {player}")

        kc_data, fetch_debug = fetch_osrs_highscores(player)  # Returns tuple
        player_debug.extend(fetch_debug)  # Add all fetch debug info

        if kc_data:
            player_debug.append(f"[OK] Got {len(kc_data)} boss KCs")

            try:
                result = collections['kc'].insert_one({
                    'player': player,
                    'timestamp': datetime.utcnow(),
                    'snapshot_type': snapshot_type,
                    'bosses': kc_data
                })
                player_debug.append(f"[OK] SAVED to MongoDB! ID: {result.inserted_id}")
                results.append({
                    'player': player,
                    'success': True,
                    'kc_count': len(kc_data),
                    'debug': player_debug
                })
            except Exception as e:
                player_debug.append(f"[X] MongoDB save failed: {str(e)}")
                results.append({
                    'player': player,
                    'success': False,
                    'error': str(e),
                    'debug': player_debug
                })
        else:
            player_debug.append(f"[X] No KC data")
            results.append({
                'player': player,
                'success': False,
                'error': 'No KC data',
                'debug': player_debug
            })

        debug_log.extend(player_debug)

    successful = sum(1 for r in results if r.get('success'))
    debug_log.append(f"[*] FINAL: {successful}/{len(results)} succeeded")

    return jsonify({
        'success': True,
        'snapshots': len(results),
        'successful': successful,
        'results': results,
        'debug': debug_log
    })


# ---------------------------------------------------------------------------
# BingoLuckSync RuneLite plugin ingest.
# Each player's plugin sends ONLY their own data, authenticated by the tenant's
# plugin token (X-Plugin-Token) - a separate, rotatable credential that only
# works on /plugin/*. Everything is validated and size-capped because the
# token sits in every member's RuneLite settings.
# ---------------------------------------------------------------------------
PLUGIN_RAIDS = {'COX', 'TOB', 'TOA'}
PLUGIN_RAID_MODES = {
    'COX': {'NORMAL', 'CHALLENGE'},
    'TOB': {'NORMAL', 'STORY', 'HARD'},
    'TOA': {'NORMAL', 'ENTRY', 'EXPERT'},
}


def _plugin_int(value, lo=-1, hi=10_000_000):
    """Coerce to an int within [lo, hi], or None if it isn't one."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    value = int(value)
    return value if lo <= value <= hi else None


def _plugin_name(value):
    """RSNs are 1-12 chars of letters, digits, spaces, hyphens and underscores."""
    if not isinstance(value, str):
        return None
    value = value.replace(' ', ' ').strip()
    if not re.fullmatch(r'[A-Za-z0-9 _-]{1,12}', value):
        return None
    return value


@app.route('/admin/plugin-token/status', methods=['POST'])
@limiter.limit("20 per minute")
def plugin_token_status():
    """Whether this group has a plugin token yet, and when it was last rotated (admin only)."""
    data = request.get_json(silent=True) or {}
    tenant = get_tenant_from_request()
    if not verify_admin_password(tenant, data.get('password')):
        return jsonify({'error': 'Unauthorized'}), 401
    rotated_at = tenant.get('plugin_token_rotated_at')
    return jsonify({
        'success': True,
        'has_token': bool(tenant.get('plugin_token_hash')),
        'rotated_at': rotated_at.isoformat() + 'Z' if rotated_at else None,
    })


def _later(a, b):
    """The later of two datetimes, either of which may be None."""
    if a is None:
        return b
    if b is None:
        return a
    return a if a >= b else b


@app.route('/admin/plugin-sync-status', methods=['POST'])
@limiter.limit("20 per minute")
def plugin_sync_status():
    """
    What the RuneLite plugin has actually sent, per player, so an admin can see who is syncing and who
    isn't without a console (admin only). Players seen in the drop history but with nothing from the
    plugin are included as "never".
    """
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    data = request.get_json(silent=True) or {}
    tenant = get_tenant_from_request()
    if not verify_admin_password(tenant, data.get('password')):
        return jsonify({'error': 'Unauthorized'}), 401
    collections = get_tenant_collections(tenant['tenant_id'])

    rows = {}

    def row(name):
        return rows.setdefault(name, {
            'player': name, 'clog_pages': 0, 'clog_last': None, 'kc_counters': 0, 'kc_last': None,
            'doom_completions': 0, 'doom_last': None, 'doom_levels': [], 'doom_past8': 0,
            'raids_plugin': 0, 'raids_screenshot': 0, 'raids_last': None,
        })

    master_pages = set()
    player_pages = {}
    for d in collections['plugin_clog'].find({}, {'player': 1, 'page': 1, 'updated_at': 1, 'items': 1}):
        r = row(d.get('player'))
        r['clog_pages'] += 1
        r['clog_last'] = _later(r['clog_last'], d.get('updated_at'))
        page = d.get('page')
        if page:
            master_pages.add(page)
            items = d.get('items') or []
            player_pages.setdefault(d.get('player'), []).append({
                'page': page,
                'updated_at': (d['updated_at'].isoformat() + 'Z') if d.get('updated_at') else None,
                'obtained': sum(1 for it in items if it.get('obtained')),
                'total': len(items),
            })
    for d in collections['plugin_kc'].find({}, {'player': 1, 'counts': 1, 'updated_at': 1}):
        r = row(d.get('player'))
        r['kc_counters'] = len(d.get('counts') or [])
        r['kc_last'] = _later(r['kc_last'], d.get('updated_at'))
    for d in collections['plugin_doom'].find({}, {'player': 1, 'levels': 1, 'past8': 1, 'updated_at': 1}):
        r = row(d.get('player'))
        r['doom_completions'] = sum(d.get('levels') or []) + (d.get('past8') or 0)
        r['doom_levels'] = list(d.get('levels') or [])
        r['doom_past8'] = d.get('past8') or 0
        r['doom_last'] = _later(r['doom_last'], d.get('updated_at'))
    for d in collections['plugin_raids'].find({}, {'player': 1, 'source': 1, 'received_at': 1}):
        r = row(d.get('player'))
        r['raids_screenshot' if d.get('source') == 'screenshot' else 'raids_plugin'] += 1
        r['raids_last'] = _later(r['raids_last'], d.get('received_at'))
    try:
        for name in collections['history'].distinct('player'):
            if name:
                row(name)                      # known to the bingo; stays "never" if nothing came from the plugin
    except Exception as e:
        print(f"[!] sync status: couldn't list bingo players: {e}")

    now = datetime.utcnow()
    out = []
    for r in rows.values():
        # How recently the plugin itself has been heard from. Screenshot uploads don't count: they come
        # from the one-off reader program, not from a player's RuneLite.
        times = [t for t in (r['clog_last'], r['kc_last'], r['doom_last']) if t]
        if r['raids_plugin']:
            times.append(r['raids_last'])
        last = max(times) if times else None
        if last is None:
            status = 'never'
        else:
            age = (now - last).days
            status = 'active' if age <= 7 else ('quiet' if age <= 30 else 'stale')
        iso = lambda t: (t.isoformat() + 'Z') if t else None
        out.append({
            'player': r['player'], 'status': status, 'last_activity': iso(last),
            'clog_pages': r['clog_pages'], 'clog_last': iso(r['clog_last']),
            'kc_counters': r['kc_counters'], 'kc_last': iso(r['kc_last']),
            'doom_completions': r['doom_completions'], 'doom_last': iso(r['doom_last']),
            'doom_levels': r['doom_levels'], 'doom_past8': r['doom_past8'],
            'raids_plugin': r['raids_plugin'], 'raids_screenshot': r['raids_screenshot'], 'raids_last': iso(r['raids_last']),
            'pages': sorted(player_pages.get(r['player'], []), key=lambda x: x['page'].lower()),
        })
    order = {'active': 0, 'quiet': 1, 'stale': 2, 'never': 3}
    # Python's sort is stable, so: name, then newest activity first, then grouped by status.
    out.sort(key=lambda r: r['player'].lower())
    out.sort(key=lambda r: r['last_activity'] or '', reverse=True)
    out.sort(key=lambda r: order[r['status']])
    return jsonify({
        'success': True, 'generated_at': now.isoformat() + 'Z', 'players': out,
        # Every collection log page any player has sent, with the game's own names. A page nobody has opened
        # yet isn't known here, so one account clicking through the whole log completes the list.
        'master_pages': sorted(master_pages, key=str.lower),
        'has_token': bool(tenant.get('plugin_token_hash')),
    })


@app.route('/admin/plugin-token/rotate', methods=['POST'])
@limiter.limit("5 per minute")
def plugin_token_rotate():
    """
    Create or replace this group's plugin token (admin only). The new token is
    returned ONCE and only its hash is stored; the previous token stops working
    immediately.
    """
    data = request.get_json(silent=True) or {}
    tenant = get_tenant_from_request()
    if not verify_admin_password(tenant, data.get('password')):
        return jsonify({'error': 'Unauthorized'}), 401

    token = 'bls_' + secrets.token_urlsafe(32)
    tenants_collection.update_one(
        {'tenant_id': tenant['tenant_id']},
        {'$set': {
            'plugin_token_hash': _hash_plugin_token(token),
            'plugin_token_rotated_at': datetime.utcnow(),
        }},
    )
    return jsonify({'success': True, 'token': token})


def _plugin_default_board(boards, events, now):
    """The board to show when the plugin doesn't ask for one: the live board that started most recently,
    else the original board (the same pick the website makes on a first visit)."""
    live = []
    for b in boards:
        meta = b['meta']
        event = events.get(meta['event_id']) or {}
        if meta['board_id'] == MAIN_ID or not meta['enabled'] or not event.get('enabled', True):
            continue
        start = multiboard.parse_iso_utc(meta.get('startDate') or event.get('startDate'))
        end = multiboard.parse_iso_utc(meta.get('endDate') or event.get('endDate'))
        if (start and now < start) or (end and now > end):
            continue
        live.append((start or datetime.min, meta['board_id']))
    return max(live)[1] if live else MAIN_ID


@app.route('/plugin/board', methods=['GET'])
@limiter.limit("60 per minute", key_func=_plugin_rate_key)
@limiter.limit("120 per minute")
def plugin_board():
    """
    Read-only bingo board for the RuneLite plugin: ?player=<RSN>&board=<id>. Returns the boards the plugin may
    offer, then one board's tiles with that player's progress, their score and rank, and the latest completions.
    Draft boards are never included.
    """
    if not USE_MONGODB:
        return jsonify({'success': False, 'error': 'MongoDB not available'}), 503
    tenant = get_authenticated_tenant_by_plugin_token()
    if not tenant:
        return jsonify({'success': False, 'error': 'Unauthorized'}), 401
    player = _plugin_name(request.args.get('player'))
    if not player:
        return jsonify({'success': False, 'error': 'Invalid player'}), 400

    collections = get_tenant_collections(tenant['tenant_id'])
    hidden = draft_board_ids(collections)
    events = {e['event_id']: e for e in list_events(collections)}
    boards = [b for b in list_boards(collections, include_tiles=True) if b['meta']['board_id'] not in hidden]
    listing = [{'id': b['meta']['board_id'], 'name': b['meta']['name'],
                'event': (events.get(b['meta']['event_id']) or {}).get('eventName')} for b in boards]

    wanted = request.args.get('board') or _plugin_default_board(boards, events, datetime.utcnow())
    board = next((b for b in boards if b['meta']['board_id'] == wanted), None)
    if not board:
        return jsonify({'success': False, 'error': 'Board not found'}), 404
    meta = board['meta']
    size = board.get('boardSize', 5)

    lower = player.lower()
    tiles, recent = [], []
    for index, tile in enumerate(board.get('tiles', [])):
        mine = next((n for n in tile.get('completedBy') or [] if n.lower() == lower), None)
        entry = {
            'index': index,
            'name': _tile_name(tile),
            'items': tile.get('items') or [],
            'value': tile.get('value', 0),
            'free': bool(tile.get('free')),
            'done': mine is not None,
            'multiplier': (tile.get('completedMult') or {}).get(mine, 1) if mine else 1,
            'progress': [] if mine else [{'item': i, 'count': c, 'need': n}
                                         for i, c, n in _progress_rows(tile, player)],
        }
        tiles.append(entry)
        for who, when in (tile.get('completedAt') or {}).items():
            recent.append({'player': who, 'tile': index, 'name': entry['name'], 'at': _iso(when)})
    recent.sort(key=lambda r: str(r['at'] or ''), reverse=True)

    scores = multiboard.board_scores(board, meta)
    holder = player
    if meta['teamMode']:
        holder = next((t for t, members in (meta['teams'] or {}).items()
                       if any(m.lower() == lower for m in members)), None)
    me = next((v for k, v in scores.items() if holder and k.lower() == holder.lower()), None)
    ranked = sorted(scores.values(), key=lambda v: -v.get('points', 0))
    rank = (1 + sum(1 for v in ranked if v.get('points', 0) > me.get('points', 0))) if me else None

    return jsonify({
        'success': True,
        'boards': listing,
        'board': {'id': meta['board_id'], 'name': meta['name'], 'size': size, 'teamMode': meta['teamMode'],
                  'tiles': tiles},
        'you': {'player': player, 'points': me.get('points', 0) if me else 0,
                'tiles': me.get('tiles', 0) if me else 0, 'lines': me.get('lines', 0) if me else 0,
                'rank': rank, 'of': len(scores)},
        'recent': recent[:10],
    })


@app.route('/plugin/collection-log', methods=['POST'])
@limiter.limit("120 per minute", key_func=_plugin_rate_key)
@limiter.limit("200 per minute")
def plugin_collection_log():
    """One collection log page from the RuneLite plugin (items, quantities, KC lines)."""
    if not USE_MONGODB:
        return jsonify({'success': False, 'error': 'MongoDB not available'}), 503
    tenant = get_authenticated_tenant_by_plugin_token()
    if not tenant:
        return jsonify({'success': False, 'error': 'Unauthorized'}), 401

    data = request.get_json(silent=True) or {}
    player = _plugin_name(data.get('player'))
    page = data.get('page')
    items_in = data.get('items')
    kcs_in = data.get('killCounts') or []
    if (not player or not isinstance(page, str) or not (1 <= len(page) <= 80)
            or not isinstance(items_in, list) or not (1 <= len(items_in) <= 500)
            or not isinstance(kcs_in, list) or len(kcs_in) > 10):
        return jsonify({'success': False, 'error': 'Invalid payload'}), 400

    items = []
    for it in items_in:
        if not isinstance(it, dict):
            return jsonify({'success': False, 'error': 'Invalid item'}), 400
        item_id = _plugin_int(it.get('id'), 1, 100_000)
        quantity = _plugin_int(it.get('quantity'), 0, 2_147_483_647)
        name = it.get('name')
        if item_id is None or quantity is None or not isinstance(name, str) or len(name) > 100:
            return jsonify({'success': False, 'error': 'Invalid item'}), 400
        items.append({
            'id': item_id,
            'name': name,
            'quantity': quantity,
            'obtained': bool(it.get('obtained')),
        })

    kill_counts = [str(k)[:80] for k in kcs_in if isinstance(k, str)]

    collections = get_tenant_collections(tenant['tenant_id'])
    now = datetime.utcnow()
    collections['plugin_clog'].update_one(
        {'player': player, 'page': page},
        {
            '$set': {'items': items, 'kill_counts': kill_counts, 'updated_at': now},
            # Frozen at the first sync: raid luck only counts raids after this and
            # drops beyond these quantities (see raid_luck.compute_raid_luck).
            '$setOnInsert': {'first_seen_at': now, 'baseline': {str(i['id']): i['quantity'] for i in items}},
        },
        upsert=True,
    )
    return jsonify({'success': True})


@app.route('/plugin/kc', methods=['POST'])
@limiter.limit("60 per minute", key_func=_plugin_rate_key)
@limiter.limit("200 per minute")
def plugin_kc():
    """The player's own kill/completion counters from the RuneLite plugin."""
    if not USE_MONGODB:
        return jsonify({'success': False, 'error': 'MongoDB not available'}), 503
    tenant = get_authenticated_tenant_by_plugin_token()
    if not tenant:
        return jsonify({'success': False, 'error': 'Unauthorized'}), 401

    data = request.get_json(silent=True) or {}
    player = _plugin_name(data.get('player'))
    counts_in = data.get('counts')
    if not player or not isinstance(counts_in, list) or not (1 <= len(counts_in) <= 400):
        return jsonify({'success': False, 'error': 'Invalid payload'}), 400

    incoming = {}
    for c in counts_in:
        if not isinstance(c, dict):
            return jsonify({'success': False, 'error': 'Invalid count'}), 400
        name = c.get('name')
        kc = _plugin_int(c.get('kc'), 0, 10_000_000)
        if not isinstance(name, str) or not (1 <= len(name) <= 80) or kc is None:
            return jsonify({'success': False, 'error': 'Invalid count'}), 400
        incoming[name] = kc

    collections = get_tenant_collections(tenant['tenant_id'])
    existing = collections['plugin_kc'].find_one({'player': player}) or {}
    # Kill counts only go up, so a stale or out-of-order upload must never lower one.
    merged = {c['name']: c['kc'] for c in existing.get('counts', []) if isinstance(c, dict)}
    for name, kc in incoming.items():
        merged[name] = max(kc, merged.get(name, 0))
    collections['plugin_kc'].update_one(
        {'player': player},
        {'$set': {'counts': [{'name': n, 'kc': k} for n, k in merged.items()], 'updated_at': datetime.utcnow()}},
        upsert=True,
    )
    # At most one history snapshot per player per day, so event-window KC ("gained since
    # the event started") can be worked out later by subtracting an earlier snapshot.
    now = datetime.utcnow()
    last = collections['plugin_kc_history'].find_one({'player': player, 'timestamp': {'$gte': now - timedelta(hours=24)}})
    if not last:
        collections['plugin_kc_history'].insert_one({
            'player': player, 'timestamp': now,
            'counts': [{'name': n, 'kc': k} for n, k in merged.items()],
        })
    return jsonify({'success': True})


@app.route('/plugin/doom', methods=['POST'])
@limiter.limit("60 per minute", key_func=_plugin_rate_key)
@limiter.limit("200 per minute")
def plugin_doom():
    """The player's own Doom of Mokhaiotl completions per delve level, from the RuneLite plugin."""
    if not USE_MONGODB:
        return jsonify({'success': False, 'error': 'MongoDB not available'}), 503
    tenant = get_authenticated_tenant_by_plugin_token()
    if not tenant:
        return jsonify({'success': False, 'error': 'Unauthorized'}), 401

    data = request.get_json(silent=True) or {}
    player = _plugin_name(data.get('player'))
    levels_in = data.get('levels')
    past8 = _plugin_int(data.get('past8'), 0, 10_000_000)
    if (not player or past8 is None or not isinstance(levels_in, list) or len(levels_in) != 8):
        return jsonify({'success': False, 'error': 'Invalid payload'}), 400
    levels = [_plugin_int(v, 0, 10_000_000) for v in levels_in]
    if None in levels:
        return jsonify({'success': False, 'error': 'Invalid payload'}), 400

    collections = get_tenant_collections(tenant['tenant_id'])
    existing = collections['plugin_doom'].find_one({'player': player}) or {}
    # Completions only ever go up, so a stale or out-of-order upload must never lower one.
    old_levels = existing.get('levels') or [0] * 8
    levels = [max(new, old_levels[i] if i < len(old_levels) else 0) for i, new in enumerate(levels)]
    past8 = max(past8, existing.get('past8', 0))
    now = datetime.utcnow()
    collections['plugin_doom'].update_one(
        {'player': player},
        {'$set': {'levels': levels, 'past8': past8, 'updated_at': now}},
        upsert=True,
    )
    # One snapshot a day, so Doom luck for an event window can be worked out later.
    if not collections['plugin_doom_history'].find_one({'player': player, 'timestamp': {'$gte': now - timedelta(hours=24)}}):
        collections['plugin_doom_history'].insert_one({'player': player, 'timestamp': now, 'levels': levels, 'past8': past8})
    return jsonify({'success': True})


@app.route('/plugin/raid', methods=['POST'])
@limiter.limit("60 per minute", key_func=_plugin_rate_key)
@limiter.limit("200 per minute")
def plugin_raid():
    """One raid completion from the RuneLite plugin (the player's own result)."""
    if not USE_MONGODB:
        return jsonify({'success': False, 'error': 'MongoDB not available'}), 503
    tenant = get_authenticated_tenant_by_plugin_token()
    if not tenant:
        return jsonify({'success': False, 'error': 'Unauthorized'}), 401

    data = request.get_json(silent=True) or {}
    player = _plugin_name(data.get('player'))
    raid = data.get('raid')
    mode = data.get('mode')
    if not player or raid not in PLUGIN_RAIDS or mode not in PLUGIN_RAID_MODES[raid]:
        return jsonify({'success': False, 'error': 'Invalid payload'}), 400

    kill_count = _plugin_int(data.get('killCount'), -1, 1_000_000)
    completed_at = _plugin_int(data.get('completedAt'), 1_500_000_000, 4_000_000_000)
    total_points = _plugin_int(data.get('totalPoints'))
    personal_points = _plugin_int(data.get('personalPoints'))
    raid_level = _plugin_int(data.get('raidLevel'), -1, 1000)
    team_size = _plugin_int(data.get('teamSize'), -1, 100)
    deaths = _plugin_int(data.get('deaths', -1), -1, 1000)
    team_deaths = _plugin_int(data.get('teamDeaths', -1), -1, 5000)
    mvp = _plugin_int(data.get('mvp', -1), -1, 1)
    if None in (kill_count, completed_at, total_points, personal_points, raid_level, team_size,
                deaths, team_deaths, mvp):
        return jsonify({'success': False, 'error': 'Invalid payload'}), 400

    # 'screenshot' = read from an old RuneLite screenshot by tools/raid_screenshot_reader.py. Those
    # points are approximate, so they only ever fill a gap and never overwrite exact plugin data.
    source = data.get('source', 'plugin')
    if source not in ('plugin', 'screenshot'):
        return jsonify({'success': False, 'error': 'Invalid payload'}), 400

    team_label = data.get('teamSizeLabel')
    if team_label is not None and (not isinstance(team_label, str) or len(team_label) > 20):
        return jsonify({'success': False, 'error': 'Invalid payload'}), 400

    doc = {
        'player': player, 'raid': raid, 'mode': mode, 'kill_count': kill_count,
        'completed_at': completed_at, 'total_points': total_points,
        'personal_points': personal_points, 'raid_level': raid_level,
        'team_size': team_size, 'team_size_label': team_label,
        'deaths': deaths, 'team_deaths': team_deaths, 'mvp': mvp,
        'source': source, 'received_at': datetime.utcnow(),
    }

    collections = get_tenant_collections(tenant['tenant_id'])
    if kill_count >= 0:
        # A player's completion count is unique per raid+mode, so a re-send just updates it.
        key = {'player': player, 'raid': raid, 'mode': mode, 'kill_count': kill_count}
        if source == 'screenshot':
            collections['plugin_raids'].update_one(key, {'$setOnInsert': doc}, upsert=True)
        else:
            collections['plugin_raids'].update_one(key, {'$set': doc}, upsert=True)
    else:
        collections['plugin_raids'].insert_one(doc)
    return jsonify({'success': True})


@app.route('/kc/refresh-gained', methods=['POST'])
@limiter.limit("10 per minute")
def refresh_kc_gained():
    """
    Refreshes the WOM-authoritative "KC gained per boss" cache for every
    tracked player, for the current event's date window. Replaces diffing
    our own 'start'/'current' KC snapshots (see fetch_wom_gained for why
    that was unreliable) as the source for KC-gained everywhere it's used
    (recap/luck badges, /kc/player, /kc/effort). Triggered periodically by
    a GitHub Action (same pattern as /kc/snapshot), not on every page
    view - WOM's API has rate limits, and this data only needs to be as
    fresh as the last few hours.
    """
    debug_log = []
    if not USE_MONGODB:
        return jsonify({'success': False, 'error': 'MongoDB not available', 'debug': debug_log}), 503

    tenant = get_authenticated_tenant()
    if not tenant:
        return jsonify({'success': False, 'error': 'Unauthorized', 'debug': debug_log}), 401
    tenant_id = tenant['tenant_id']
    collections = get_tenant_collections(tenant_id)

    current = current_event_config(collections)
    if not current or not current.get('enabled'):
        return jsonify({'success': False, 'error': 'No event is currently configured', 'debug': debug_log}), 404
    if not current.get('startDate'):
        return jsonify({'success': False, 'error': 'Event has no startDate configured', 'debug': debug_log}), 400

    # The current event, plus any finished one still waiting to be archived (the archive job calls this first).
    targets = [current]
    for event in list_events(collections):
        config = _event_config_for(collections, event['event_id'])
        if (config and config.get('enabled') and config.get('startDate') and event['event_id'] != current['event_id']
                and _event_has_ended(config) and not _find_archive(collections, config)):
            targets.append(config)

    try:
        players = collections['history'].distinct('player')
    except Exception as e:
        return jsonify({'success': False, 'error': str(e), 'debug': debug_log}), 500
    debug_log.append(f"[*] Found {len(players)} players: {players}")

    results = []
    for event_config in targets:
        start_date = event_config.get('startDate')
        configured_end = event_config.get('endDate')
        now_iso = datetime.utcnow().isoformat() + 'Z'
        # Don't ask WOM to compute "gained" up to a date in the future - cap the
        # window at now for an event that's still ongoing.
        end_date = min(configured_end, now_iso) if configured_end else now_iso
        name = event_config.get('eventName', 'Bingo Event')
        debug_log.append(f"[*] Refreshing KC gained for {name} from {start_date} to {end_date}")

        for player in players:
            gained_by_boss, fetch_debug = fetch_wom_gained(player, start_date, end_date)
            if gained_by_boss is None:
                results.append({'player': player, 'event': name, 'success': False, 'error': 'fetch failed',
                                'debug': fetch_debug})
                continue
            try:
                # One entry per player per event, so a new bingo never overwrites the last one's numbers.
                collections['gained_cache'].update_one(
                    {'player': player, 'event_start': start_date},
                    {'$set': {
                        'player': player,
                        'event_start': start_date,
                        'event_end': end_date,
                        'bosses': gained_by_boss,
                        'fetched_at': datetime.utcnow()
                    }},
                    upsert=True
                )
                results.append({'player': player, 'event': name, 'success': True, 'boss_count': len(gained_by_boss)})
            except Exception as e:
                results.append({'player': player, 'event': name, 'success': False, 'error': str(e)})

    successful = sum(1 for r in results if r.get('success'))
    debug_log.append(f"[*] FINAL: {successful}/{len(results)} succeeded")

    return jsonify({
        'success': True,
        'players_processed': len(results),
        'successful': successful,
        'results': results,
        'debug': debug_log
    })


def fetch_groupironmen_collection_log():
    """
    Pulls each player's real collection log - item name -> quantity ever
    obtained - from groupiron.men, the group's own GIM tracker site, fed by
    the Collection Log RuneLite plugin.

    Why this exists: Dink's own drop history only goes back to whenever
    Dink was actually installed, so a player's All Time luck score was
    being computed against a badly incomplete "actual" count - missing
    every real drop from before then. The in-game Collection Log has no
    such gap; groupiron.men already has it synced for this group.

    This is ONLY ever used as a supplemental source for the All Time luck
    calc (see compute_luck_breakdown) - never stored into or merged with
    drop history, and never used for anything date-based (Drop History,
    Analytics, Recap, Current Bingo luck), because collection log entries
    carry no timestamp and no per-drop source at all, just a running total.

    Returns {player: {item_name_lower: quantity}}, or None if not
    configured (no GROUPIRONMEN_TOKEN) or the request failed.
    """
    if not GROUPIRONMEN_TOKEN:
        return None
    try:
        group_resp = requests.get(
            f'https://groupiron.men/api/group/{GROUPIRONMEN_GROUP_NAME}/get-group-data',
            params={'from_time': '1970-01-01T00:00:00.000Z'},
            headers={'Authorization': GROUPIRONMEN_TOKEN},
            timeout=20
        )
        if group_resp.status_code != 200:
            print(f"[!] groupiron.men group-data request failed: HTTP {group_resp.status_code}")
            return None

        items_resp = requests.get('https://groupiron.men/data/item_data.json', timeout=20)
        if items_resp.status_code != 200:
            print(f"[!] groupiron.men item_data.json request failed: HTTP {items_resp.status_code}")
            return None
        item_names = {k: v.get('name', '') for k, v in items_resp.json().items()}

        result = {}
        for player_doc in group_resp.json():
            player = player_doc.get('name')
            cl = player_doc.get('collection_log_v2') or []
            if not player or not cl:
                continue
            # Flat [itemId, qty, itemId, qty, ...] list (see
            # CollectionLogV2Manager.java's List<Integer> - it's a JSON
            # array, not an object, even though it happens to also respond
            # to string-indexed/Object.keys() access in JS).
            owned = {}
            for i in range(0, len(cl) - 1, 2):
                item_id = str(cl[i])
                qty = cl[i + 1]
                name = item_names.get(item_id)
                if name and qty:
                    name = name.lower()
                    owned[name] = owned.get(name, 0) + qty
            if owned:
                result[player] = owned
        return result
    except Exception as e:
        print(f"[!] groupiron.men fetch failed: {e}")
        return None


@app.route('/kc/refresh-collection-log', methods=['POST'])
@limiter.limit("10 per minute")
def refresh_collection_log():
    """
    Refreshes the collection_log_cache from groupiron.men (see
    fetch_groupironmen_collection_log). Triggered periodically by a GitHub
    Action, not fetched live per request - groupiron.men is an external
    service we don't control the availability/rate limits of, and this
    data (a lifetime total) doesn't need to be fresher than a few hours.
    """
    if not USE_MONGODB:
        return jsonify({'success': False, 'error': 'MongoDB not available'}), 503

    tenant = get_authenticated_tenant()
    if not tenant:
        return jsonify({'success': False, 'error': 'Unauthorized'}), 401
    tenant_id = tenant['tenant_id']
    collections = get_tenant_collections(tenant_id)

    data = fetch_groupironmen_collection_log()
    if data is None:
        return jsonify({'success': False, 'error': 'Fetch from groupiron.men failed (not configured, or request failed) - see server logs'}), 502

    for player, items in data.items():
        collections['collection_log_cache'].update_one(
            {'player': player},
            {'$set': {'player': player, 'items': items, 'fetched_at': datetime.utcnow()}},
            upsert=True
        )

    return jsonify({'success': True, 'players_updated': len(data)})


@app.route('/kc/player/<player_name>', methods=['GET'])
def get_player_kc(player_name):
    """Get a player's KC history"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    # Get tenant collections
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        # Get all snapshots for this player
        snapshots = list(collections['kc'].find(
            {'player': player_name},
            sort=[('timestamp', -1)]
        ))

        # Convert ObjectId to string
        for snapshot in snapshots:
            snapshot['_id'] = str(snapshot['_id'])
            snapshot['timestamp'] = snapshot['timestamp'].isoformat()

        # Get starting snapshot (still used for has_start/UI purposes, but no
        # longer for the effort calculation below)
        start_snapshot = collections['kc'].find_one(
            {'player': player_name, 'snapshot_type': 'start'},
            sort=[('timestamp', 1)]
        )

        # KC gained per boss comes from the WOM-authoritative gained_cache
        # (refreshed periodically by /kc/refresh-gained), not from diffing
        # our own 'start' vs 'current' snapshots - that diff was unreliable
        # (a boss missing from 'start' entirely credited a player's whole
        # lifetime KC as "gained", and a late-captured 'start' snapshot
        # could show 0 gained when real gains happened first).
        cached = _current_gained(collections).get(player_name)
        effort = {}
        if cached:
            for boss, boss_gained in cached.get('bosses', {}).items():
                effort[boss] = {
                    'start': boss_gained['start'],
                    'current': boss_gained['end'],
                    'gained': boss_gained['gained']
                }

        return jsonify({
            'player': player_name,
            'snapshots': snapshots,
            'effort': effort,
            'has_start': start_snapshot is not None
        })
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/kc/leaderboard/<boss_name>', methods=['GET'])
def get_boss_leaderboard(boss_name):
    """Get KC leaderboard for a specific boss"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    # Get tenant collections
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        # Get latest snapshot for each player
        pipeline = [
            {'$sort': {'timestamp': -1}},
            {'$group': {
                '_id': '$player',
                'latest_snapshot': {'$first': '$$ROOT'}
            }},
            {'$project': {
                'player': '$_id',
                'kc': f'$latest_snapshot.bosses.{boss_name}',
                'timestamp': '$latest_snapshot.timestamp'
            }},
            {'$match': {'kc': {'$exists': True, '$ne': None}}},
            {'$sort': {'kc': -1}}
        ]

        results = list(collections['kc'].aggregate(pipeline))

        # Convert to simple format
        leaderboard = []
        for result in results:
            leaderboard.append({
                'player': result['player'],
                'kc': result['kc'],
                'timestamp': result['timestamp'].isoformat()
            })

        return jsonify({
            'boss': boss_name,
            'leaderboard': leaderboard
        })
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/kc/all', methods=['GET'])
def get_all_kc():
    """Get current KC for all players"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    # Get tenant collections
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        # Get latest snapshot for each player
        pipeline = [
            {'$sort': {'timestamp': -1}},
            {'$group': {
                '_id': '$player',
                'latest_snapshot': {'$first': '$$ROOT'}
            }}
        ]

        results = list(collections['kc'].aggregate(pipeline))

        _excluded = {'Brutus'}
        all_kc = {}
        for result in results:
            player = result['_id']
            snapshot = result['latest_snapshot']
            all_kc[player] = {
                'bosses': {k: v for k, v in snapshot['bosses'].items() if k not in _excluded},
                'timestamp': snapshot['timestamp'].isoformat(),
                'snapshot_type': snapshot['snapshot_type']
            }

        apply_doom_delve_rows(collections, {p: d['bosses'] for p, d in all_kc.items()})
        return jsonify(all_kc)
    except Exception as e:
        return jsonify({'error': str(e)}), 500

def count_unique_drops(docs, window_seconds=60):
    """
    Count real drop events from history docs, collapsing paired 'loot' + 'collection_log'
    entries that Dink can send for the same physical item pickup (one item, two Discord
    messages) into a single count. Docs are NOT modified or removed - this only affects
    how many "actual drops" we report, not what's stored in history.

    window_seconds default is 60, not 5 - checking real history showed loot/collection_log
    pairs for the same pickup arriving anywhere from under a second up to ~47 seconds apart
    (notable/rare drops seem to take longer), so 5s was under-collapsing some of them and
    inflating counts. An independent second drop of the same item within 60s of the first
    would require another full kill that fast, which isn't realistic, so this is safe in the
    other direction too. Matches js/app.js's dedupeDropsForAnalytics, which had the same bug.
    """
    # Group by player so timestamps are only compared within the same player's drops
    by_player = {}
    for doc in docs:
        by_player.setdefault(doc['player'], []).append(doc['timestamp'])

    total = 0
    for timestamps in by_player.values():
        timestamps.sort()
        last_counted = None
        for ts in timestamps:
            if last_counted is not None and (ts - last_counted).total_seconds() <= window_seconds:
                continue  # same physical drop as the previous one we counted (loot + collection_log pair)
            total += 1
            last_counted = ts

    return total


@app.route('/kc/notable-drops', methods=['GET'])
def get_notable_drops():
    """Count actual drops of a notable item (e.g. Enhanced crystal weapon seed) from drop history"""
    item_name = request.args.get('item', '')
    if not item_name:
        return jsonify({'error': 'Missing item parameter'}), 400

    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        docs = list(collections['history'].find(
            {'item': {'$regex': f'^{item_name}$', '$options': 'i'}},
            {'player': 1, 'timestamp': 1}
        ))
        count = count_unique_drops(docs)
        return jsonify({'item': item_name, 'count': count})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

# OSRS counts a Doom kill from delve 8 onwards (delve 8 itself, then each level past it), so only those
# two rows go into the KC pages; delves 1-7 are too easy to count as kills (they show on the Luck tab).
DOOM_ROW_NAMES = ['Doom of Mokhaiotl (Delve 8)', 'Doom of Mokhaiotl (Delve 9+)']


def apply_doom_delve_rows(collections, bosses_by_player, event_start=None, event_end=None):
    """
    Replace each player's single Doom of Mokhaiotl row (the hiscores only count deep delves) with one row
    for delve 8 and for delves past 8, from the plugin's exact completions. Players whose plugin hasn't synced Doom keep
    the original row. `bosses_by_player` is {player: {boss: kc}} and is edited in place.

    With `event_start` (ISO string) the counts are gains since then, using the latest daily snapshot at
    or before the start; with no such snapshot every delve counts as inside the window (as Doom luck does).
    """
    start_dt = None
    if event_start:
        try:
            start_dt = datetime.fromisoformat(str(event_start).replace('Z', '+00:00')).replace(tzinfo=None)
        except ValueError:
            start_dt = None
    end_dt = None
    if event_end:
        try:
            end_dt = datetime.fromisoformat(str(event_end).replace('Z', '+00:00')).replace(tzinfo=None)
        except ValueError:
            end_dt = None
    if end_dt and end_dt >= datetime.utcnow():
        end_dt = None  # window still running: "now" is the end
    for doc in collections['plugin_doom'].find({}):
        player = doc.get('player')
        levels = list(doc.get('levels') or [])
        if player not in bosses_by_player or len(levels) != 8:
            continue
        counts = levels + [doc.get('past8') or 0]
        if end_dt:
            # A finished window: count delves up to its end, from the latest snapshot at or before it.
            at_end = collections['plugin_doom_history'].find_one(
                {'player': player, 'timestamp': {'$lte': end_dt}}, sort=[('timestamp', -1)])
            if at_end and len(at_end.get('levels') or []) == 8:
                counts = list(at_end['levels']) + [at_end.get('past8') or 0]
        if start_dt:
            base = collections['plugin_doom_history'].find_one(
                {'player': player, 'timestamp': {'$lte': start_dt}}, sort=[('timestamp', -1)])
            if base and len(base.get('levels') or []) == 8:
                counts = [max(0, n - o) for n, o in zip(counts, list(base['levels']) + [base.get('past8') or 0])]
        bosses = bosses_by_player[player]
        for name in [b for b in bosses if normalize_boss_name(b) == 'doom_of_mokhaiotl']:
            del bosses[name]
        for name, n in zip(DOOM_ROW_NAMES, counts[7:]):
            if n > 0:
                bosses[name] = n


GAINED_WINDOW_REFRESH = timedelta(hours=3)


def _scope_single_window(collections, scope):
    """
    (label, start_dt, end_dt, is_hull) for views that can only look at ONE contiguous span (KC gained, luck).
    A scope made of several separate windows (e.g. a January board and a March board) is covered by the span
    from the earliest start to the latest end, and is_hull says so - the gap between them is included.
    """
    label, windows = _scope_windows(collections, scope)
    if not windows:
        return label, None, None, False
    starts = [w[0] for w in windows]
    ends = [w[1] for w in windows]
    start = None if any(x is None for x in starts) else min(starts)
    end = None if any(x is None for x in ends) else max(ends)
    return label, start, end, len(windows) > 1


def _iso_z(dt_):
    return dt_.isoformat() + 'Z' if dt_ else None


def gained_for_window(collections, start_dt, end_dt, players):
    """
    KC gained per boss over an arbitrary window, from WiseOldMan, cached per (player, window).
    Returns ({player: {boss: {start, end, gained}}}, missing_players). A window that has ended is fetched once
    and kept; one still running is refreshed when its cached copy is a few hours old.
    """
    from concurrent.futures import ThreadPoolExecutor
    now = datetime.utcnow()
    start_dt = start_dt or datetime(2013, 1, 1)
    if start_dt >= now:
        return {}, []
    ended = bool(end_dt) and end_dt <= now
    fetch_end = end_dt if ended else now
    skey, ekey = _iso_z(start_dt), _iso_z(end_dt) if end_dt else None

    result, todo = {}, []
    for player in players:
        doc = collections['gained_windows'].find_one({'player': player, 'start': skey, 'end': ekey})
        fresh = doc and ((ended and doc.get('final')) or (not ended and doc.get('fetched_at') and now - doc['fetched_at'] < GAINED_WINDOW_REFRESH))
        if fresh:
            result[player] = doc.get('bosses') or {}
        else:
            todo.append(player)

    missing = []
    if todo:
        with ThreadPoolExecutor(max_workers=5) as pool:
            fetched = list(pool.map(lambda pl: (pl, fetch_wom_gained(pl, _iso_z(start_dt), _iso_z(fetch_end))[0]), todo))
        for player, bosses in fetched:
            if bosses is None:
                stale = collections['gained_windows'].find_one({'player': player, 'start': skey, 'end': ekey})
                if stale:
                    result[player] = stale.get('bosses') or {}  # better stale than nothing
                missing.append(player)
                continue
            collections['gained_windows'].update_one(
                {'player': player, 'start': skey, 'end': ekey},
                {'$set': {'player': player, 'start': skey, 'end': ekey, 'bosses': bosses,
                          'fetched_at': now, 'final': ended}},
                upsert=True)
            result[player] = bosses
    return result, missing


# Raid modes WiseOldMan has no metric for. The other raid modes (CoX, CoX CM, ToB, ToB hard, ToA, ToA expert) come
# from WiseOldMan, so the plugin's counters for those are skipped rather than double counted.
PLUGIN_ONLY_RAID_COUNTERS = {'theatre_of_blood_entry', 'tombs_of_amascut_entry'}


def _plugin_only_kc_key(name):
    """Boss key for a plugin kill counter WiseOldMan doesn't cover (Tormented Demon, gorillas, raid entry modes), else None."""
    key = normalize_boss_name(name)
    if not key:
        return None
    if key in PLUGIN_ONLY_RAID_COUNTERS:
        return key
    wom_keys = {normalize_boss_name(v) for v in WOM_BOSS_MAPPING.values()} | set(WOM_BOSS_MAPPING)
    if key in wom_keys or key == 'doom_of_mokhaiotl':
        return None
    return key if key in BOSS_DROP_RATES else None


def plugin_only_kc_gained(collections, start_dt, end_dt):
    """
    KC gained over [start, end] for the bosses only the RuneLite plugin counts, as {player: {boss name: gained}}.
    Taken from the plugin's daily counter snapshots: the count at the window's end (the latest snapshot at or
    before it, or the live counter while it is still running) minus the count at its start (the latest snapshot at
    or before it; failing that, the first snapshot inside the window). Kills before a player's first sync can't be
    known, so this can undercount slightly, and a boss with no usable snapshot is left out rather than guessed.
    """
    now = datetime.utcnow()
    over = bool(end_dt) and end_dt < now
    result = {}
    for doc in collections['plugin_kc'].find({}):
        player = doc.get('player')
        if not player:
            continue
        snapshots = list(collections['plugin_kc_history'].find({'player': player}, sort=[('timestamp', 1)]))

        def count_in(snap, name):
            return next((c.get('kc', 0) for c in snap.get('counts') or [] if isinstance(c, dict) and c.get('name') == name), None)

        for entry in doc.get('counts') or []:
            if not isinstance(entry, dict):
                continue
            name = entry.get('name')
            if not _plugin_only_kc_key(name):
                continue
            with_boss = [sn for sn in snapshots if count_in(sn, name) is not None]
            if over:
                before_end = [sn for sn in with_boss if sn['timestamp'] <= end_dt]
                if not before_end:
                    continue
                end_kc = count_in(before_end[-1], name)
                pool = before_end
            else:
                end_kc = entry.get('kc', 0)
                pool = with_boss
            base_kc = None
            if start_dt:
                earlier = [sn for sn in pool if sn['timestamp'] <= start_dt]
                if earlier:
                    base_kc = count_in(earlier[-1], name)
            if base_kc is None:
                inside = [sn for sn in pool if not start_dt or sn['timestamp'] >= start_dt]
                if not inside:
                    continue
                base_kc = count_in(inside[0], name)
            if end_kc - base_kc > 0:
                result.setdefault(player, {})[name] = end_kc - base_kc
    return result


@app.route('/kc/effort', methods=['GET'])
def get_kc_effort():
    """Calculate KC effort (gains since bingo start)"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    # Get tenant collections
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        # Get all players
        players = collections['kc'].distinct('player')

        if request.args.get('scope') and request.args.get('scope') != 'all':
            # Any board / event / date range: gains over that window, straight from WiseOldMan (cached).
            label, start_dt, end_dt, hull = _scope_single_window(collections, request.args['scope'])
            gained, missing = gained_for_window(collections, start_dt, end_dt, players)
            plugin_extra = plugin_only_kc_gained(collections, start_dt, end_dt)
            scoped = []
            for player in sorted(set(gained) | set(plugin_extra)):
                effort = {boss: d['gained'] for boss, d in (gained.get(player) or {}).items() if d.get('gained', 0) > 0}
                effort.update(plugin_extra.get(player, {}))
                if effort:
                    scoped.append({'player': player, 'effort': effort, 'start_timestamp': _iso_z(start_dt),
                                   'current_timestamp': datetime.utcnow().isoformat()})
            if scoped:
                apply_doom_delve_rows(collections, {r['player']: r['effort'] for r in scoped},
                                      _iso_z(start_dt), _iso_z(end_dt))
            return jsonify({'success': bool(scoped), 'players': scoped, 'label': label, 'spans_gaps': hull,
                            'unavailable': missing,
                            **({} if scoped else {'message': 'No KC gained in that period.'})})

        effort_results = []

        # KC gained per boss comes from the WOM-authoritative gained_cache
        # (refreshed periodically by /kc/refresh-gained) rather than diffing
        # our own 'start'/'current' KC snapshots - see fetch_wom_gained for
        # why that diff was unreliable (missing bosses, late-captured starts).
        current_gained = _current_gained(collections)
        for player in players:
            cached = current_gained.get(player)
            if not cached or not cached.get('bosses'):
                continue  # Skip if no gained data cached yet for this player

            effort = {boss: data['gained'] for boss, data in cached['bosses'].items()}

            effort_results.append({
                'player': player,
                'effort': effort,
                'start_timestamp': cached.get('event_start'),
                'current_timestamp': cached.get('fetched_at').isoformat() if cached.get('fetched_at') else None
            })

        # Bosses only the plugin counts (Tormented Demon, gorillas, raid entry modes), over the same window.
        if effort_results:
            first = effort_results[0]
            plugin_extra = plugin_only_kc_gained(collections, _parse_iso_utc(first.get('start_timestamp')),
                                                 _parse_iso_utc((current_gained.get(first['player']) or {}).get('event_end')))
            by_player = {r['player']: r for r in effort_results}
            for player, extra in plugin_extra.items():
                if player in by_player:
                    by_player[player]['effort'].update(extra)
                else:
                    effort_results.append({'player': player, 'effort': dict(extra),
                                           'start_timestamp': first.get('start_timestamp'),
                                           'current_timestamp': first.get('current_timestamp')})

        if effort_results:
            apply_doom_delve_rows(collections, {r['player']: r['effort'] for r in effort_results},
                                  effort_results[0].get('start_timestamp'))

        if not effort_results:
            return jsonify({
                'success': False,
                'message': 'No KC gained data cached yet. Trigger /kc/refresh-gained to populate it.',
                'players': []
            })

        return jsonify({
            'success': True,
            'players': effort_results
        })

    except ValueError as e:
        return jsonify({'success': False, 'error': str(e)}), 400
    except Exception as e:
        return jsonify({
            'success': False,
            'error': str(e)
        }), 500


@app.route('/players', methods=['GET'])
def get_players():
    """Get list of all players from history"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    # Get tenant collections
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        players = collections['history'].distinct('player')
        return jsonify({'players': players})
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/kc/save', methods=['POST'])
@limiter.limit("60 per minute")
def save_kc():
    """Save KC data (called from browser)"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    tenant = get_authenticated_tenant()
    if not tenant:
        return jsonify({'error': 'Unauthorized'}), 401
    tenant_id = tenant['tenant_id']
    collections = get_tenant_collections(tenant_id)

    data = request.json
    player = data.get('player')
    bosses = data.get('bosses')
    snapshot_type = data.get('snapshot_type', 'current')

    if not player or not bosses:
        return jsonify({'success': False, 'error': 'Missing player or bosses'}), 400

    try:
        result = collections['kc'].insert_one({
            'player': player,
            'timestamp': datetime.utcnow(),
            'snapshot_type': snapshot_type,
            'bosses': bosses
        })

        return jsonify({
            'success': True,
            'id': str(result.inserted_id)
        })
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


# Legacy KC collection reference (kept for backward compatibility)
if USE_MONGODB:
    kc_collection = db['kc_snapshots']


def check_duplicate_in_history(player, item, message_timestamp, seconds=5):
    """Check if this drop already exists in history (within N seconds of the message timestamp)"""
    if not USE_MONGODB:
        return False  # Skip deduplication for file storage

    try:
        tenant = get_tenant_from_request()
        tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
        collections = get_tenant_collections(tenant_id)

        # Parse timestamp if it's a string
        if isinstance(message_timestamp, str):
            msg_time = datetime.fromisoformat(message_timestamp.replace('Z', '+00:00'))
        else:
            msg_time = message_timestamp

        # Calculate time window around the message timestamp
        time_start = msg_time - timedelta(seconds=seconds)
        time_end = msg_time + timedelta(seconds=seconds)

        # CHANGE THIS LINE: history_collection → collections['history']
        duplicate = collections['history'].find_one({
            'player': player,
            'item': item,
            'timestamp': {
                '$gte': time_start,
                '$lte': time_end
            }
        })

        return duplicate is not None
    except Exception as e:
        print(f"Error checking duplicate: {e}")
        return False


def _board_query(board_id):
    """Mongo filter for a board document. "main" is the original single board, kept where it always lived."""
    if not board_id or board_id == MAIN_ID:
        return {'type': 'current_board'}
    return {'type': 'board', 'board_id': board_id}


def load_bingo_data(tenant_id=None, board_id=None):
    """Load bingo board data from MongoDB or file. board_id None/"main" is the original board."""
    if USE_MONGODB:
        try:
            # Get tenant-specific collection
            collections = get_tenant_collections(tenant_id)
            bingo_coll = collections['bingo']

            board = bingo_coll.find_one(_board_query(board_id))
            if board:
                board.pop('_id', None)
                board.pop('type', None)
                return _strip_secrets(board)
            if board_id and board_id != MAIN_ID:
                return None
        except Exception as e:
            print(f"Error loading from MongoDB: {e}")

    # Fallback to file storage
    if os.path.exists(BINGO_FILE):
        with open(BINGO_FILE, 'r') as f:
            data = json.load(f)
            if 'boardSize' not in data:
                data['boardSize'] = 5
            if 'adminPassword' in data:
                del data['adminPassword']
            if 'lineBonuses' not in data:
                data['lineBonuses'] = multiboard.blank_line_bonuses(data['boardSize'])
            return data

    # Return default empty board
    return {
        'boardSize': 5,
        'tiles': [{'items': [], 'value': 10, 'completedBy': [], 'completedAt': {}, 'displayTitle': ''} for _ in range(25)],
        'completions': {},
        'lineBonuses': multiboard.blank_line_bonuses(5)
    }


def save_bingo_data(data, tenant_id=None, board_id=None):
    """Save bingo board data to MongoDB or file. board_id None/"main" is the original board."""
    _strip_secrets(data)
    if USE_MONGODB:
        try:
            # Get tenant-specific collection
            collections = get_tenant_collections(tenant_id)
            bingo_coll = collections['bingo']
            query = _board_query(board_id)

            # The editor round-trips whole boards; never let a save drop the board's own settings
            # (name, dates, team setup, weight...) just because the client didn't send them back.
            existing = bingo_coll.find_one(query, {k: 1 for k in multiboard.BOARD_META_KEYS})
            if existing:
                for key in multiboard.BOARD_META_KEYS:
                    if key in multiboard.ADMIN_ONLY_META_KEYS:
                        # Modifiers, duplicate decay and draft are only ever changed through /admin/boards and
                        # /admin/modifiers - a stale copy in the editor's payload must not overwrite them.
                        data.pop(key, None)
                    if key not in data and key in existing:
                        data[key] = existing[key]

            data['type'] = query['type']
            if 'board_id' in query:
                data['board_id'] = query['board_id']
            bingo_coll.replace_one(query, data, upsert=True)
            print("[OK] Saved to MongoDB")
            return
        except Exception as e:
            print(f"Error saving to MongoDB: {e}")

    # Fallback to file storage
    with open(BINGO_FILE, 'w') as f:
        json.dump(data, f, indent=2)


# ============================================
# EVENTS + BOARDS (multi-board)
# ============================================
# An event is the container (name + dates); boards live inside it. The original event/board are event/board
# "main": the event is the long-standing {_id: 'event_config'} document and the board is {type: 'current_board'},
# so existing data and every older endpoint keep working untouched. Extra events/boards are additional documents
# in the same collection: {type: 'event', event_id, ...} and {type: 'board', board_id, event_id, ...}.

def _event_view(doc):
    return {
        'event_id': doc.get('event_id') or MAIN_ID,
        'eventName': doc.get('eventName', 'Bingo Event'),
        'enabled': bool(doc.get('enabled', False)),
        'startDate': doc.get('startDate'),
        'endDate': doc.get('endDate'),
        'draft': bool(doc.get('draft', False)),
    }


def _can_see_drafts():
    """Draft boards/events are hidden from everyone but the admin, who proves it with X-Admin-Password."""
    try:
        return verify_admin_password(get_tenant_from_request(), request.headers.get('X-Admin-Password'))
    except Exception:
        return False


def draft_board_ids(collections):
    """Ids of boards that are drafts themselves or sit inside a draft event."""
    draft_events = {e['event_id'] for e in list_events(collections) if e['draft']}
    return {b['meta']['board_id'] for b in list_boards(collections)
            if b['meta']['draft'] or b['meta']['event_id'] in draft_events}


def list_events(collections):
    """All events, "main" first."""
    events = []
    main = collections['bingo'].find_one({'_id': 'event_config'})
    if main:
        events.append(_event_view(main))
    extras = sorted(collections['bingo'].find({'type': 'event'}), key=lambda d: d.get('startDate') or '')
    events.extend(_event_view(d) for d in extras)
    return events


def get_event(collections, event_id):
    for event in list_events(collections):
        if event['event_id'] == (event_id or MAIN_ID):
            return event
    return None


def current_event_config(collections):
    """
    The event the site treats as "the current bingo": of the enabled, non-draft events, the most recently started
    one that is running now, else the most recently started one. Falls back to the main event's config (which may
    be None or disabled) when no event has started. Includes 'event_id'.
    """
    now = datetime.utcnow()
    started = []
    for event in list_events(collections):
        start = multiboard.parse_iso_utc(event['startDate'])
        if event['enabled'] and not event['draft'] and start and start <= now:
            end = multiboard.parse_iso_utc(event['endDate'])
            started.append((not end or now <= end, start, event['event_id']))
    return _event_config_for(collections, max(started)[2] if started else MAIN_ID)


def list_boards(collections, event_id=None, include_tiles=False):
    """
    Board documents with normalized settings under 'meta', "main" first then by order/name.
    include_tiles=False drops the heavy tile data for list/picker views.
    """
    docs = []
    main = collections['bingo'].find_one({'type': 'current_board'})
    if main:
        docs.append(main)
    docs.extend(sorted(collections['bingo'].find({'type': 'board'}),
                       key=lambda d: (d.get('order', 0), (d.get('name') or '').lower())))
    boards = []
    for doc in docs:
        meta = multiboard.normalize_board_meta(doc)
        if event_id and meta['event_id'] != event_id:
            continue
        doc.pop('_id', None)
        doc.pop('type', None)
        _strip_secrets(doc)
        if not include_tiles:
            summary = {k: v for k, v in doc.items() if k not in ('tiles', 'completions')}
            summary['meta'] = meta
            summary['tileCount'] = len(doc.get('tiles', []))
            boards.append(summary)
        else:
            doc['meta'] = meta
            boards.append(doc)
    return boards


def get_board(collections, board_id):
    wanted = board_id or MAIN_ID
    for board in list_boards(collections, include_tiles=True):
        if board['meta']['board_id'] == wanted:
            return board
    return None


def active_boards_at(collections, when):
    """
    Boards that should receive a drop timestamped `when` (naive UTC): the board is enabled, its event is enabled,
    and `when` is inside the board's window (its own dates, else the event's). The original main board follows
    the historical rule - it always takes drops the event window already let through - unless the admin has
    given it dates of its own.
    """
    events = {e['event_id']: e for e in list_events(collections)}
    active = []
    for board in list_boards(collections, include_tiles=True):
        meta = board['meta']
        if not meta['enabled'] or meta['draft']:
            continue
        event = events.get(meta['event_id'])
        if meta['board_id'] == MAIN_ID:
            has_own_dates = bool(meta['startDate'] or meta['endDate'])
            if has_own_dates and not multiboard.window_contains(multiboard.board_window(meta, event), when):
                continue
            active.append(board)
            continue
        if not event or not event['enabled']:
            continue
        if multiboard.window_contains(multiboard.board_window(meta, event), when):
            active.append(board)
    return active


@app.route('/bingo', methods=['GET'])
def get_bingo():
    """Get a bingo board's state (?board=<id>; the original board when omitted)"""
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    board_id = request.args.get('board') or MAIN_ID
    if board_id != MAIN_ID and not _can_see_drafts() and             board_id in draft_board_ids(get_tenant_collections(tenant_id)):
        return jsonify({'error': 'Board not found'}), 404
    board = load_bingo_data(tenant_id, board_id)
    if board is None:
        return jsonify({'error': 'Board not found'}), 404
    return jsonify(board)

@app.route('/login', methods=['POST'])
@limiter.limit("10 per minute")
def admin_login():
    """Authenticate admin user"""
    data = request.json
    password = data.get('password')
    tenant = get_tenant_from_request()

    if verify_admin_password(tenant, password):
        return jsonify({'success': True, 'message': 'Login successful'})
    else:
        return jsonify({'success': False, 'message': 'Incorrect password'}), 401


def _apply_drop_to_board(bingo_data, player_name, item_name, completed_at_iso, source=None, quantity=1):
    """
    Check one drop against one board's tiles, marking any tile it completes. Mutates bingo_data.
    Returns (updated, completed_tiles). The board's modifiers decide the multiplier stamped on each completion;
    when the board has duplicate decay set, a repeat of an already-completed single-item tile scores a share of it
    (recorded in tile['dupMults'], never in completed_tiles - it isn't a new completion).
    """
    updated = False
    completed_tiles = []
    modifiers = bingo_data.get('modifiers') or []
    decay = multiboard.clean_decay(bingo_data.get('duplicateDecay'))
    drop_when = multiboard.parse_iso_utc(completed_at_iso) or datetime.utcnow()

    def multiplier_for(index):
        return multiboard.drop_multiplier(modifiers, drop_when, item=item_name, source=source,
                                          tile_index=index, same_item=_same_item)

    def stamp_completion(tile, index):
        mult = multiplier_for(index)
        if mult != 1:
            tile.setdefault('completedMult', {})[player_name] = mult
        return mult

    for index, tile in enumerate(bingo_data['tiles']):
        if tile.get('free'):
            continue   # a free square is already done for everyone
        if tile.get('rule'):
            # Counting tile (SUM / EACH / AND_OR / OR_AND): every matching drop adds to this player's counters.
            repeating = player_name in tile['completedBy']
            if repeating and not (tile.get('ruleRepeat')
                                  and len((tile.get('dupMults') or {}).get(player_name) or []) < len(decay)):
                continue
            try:
                rule = multiboard.normalize_rule(tile['rule'])
            except ValueError:
                continue
            if repeating:
                # Opted-in repeats: count the rule again from zero; each full round is a scoring duplicate.
                counts = tile.setdefault('repeatProgress', {}).setdefault(player_name, {})
                if multiboard.rule_apply(rule, counts, item_name, quantity, _same_item):
                    updated = True
                    if multiboard.rule_progress(rule, counts)[2]:
                        tile.setdefault('dupMults', {}).setdefault(player_name, []).append(multiplier_for(index))
                        tile['repeatProgress'].pop(player_name, None)
                        print(f"   Tile {index + 1}: {player_name} completed the rule again (duplicate)")
                continue
            counts = tile.setdefault('ruleProgress', {}).setdefault(player_name, {})
            if not multiboard.rule_apply(rule, counts, item_name, quantity, _same_item):
                continue
            updated = True
            have, need, done = multiboard.rule_progress(rule, counts)
            print(f"   Tile {index + 1}: {player_name} now {have}/{need} ({rule['mode']})")
            if done:
                tile['completedBy'].append(player_name)
                tile.setdefault('completedAt', {})[player_name] = completed_at_iso
                stamp_completion(tile, index)
                completed_tiles.append({'tile': index + 1, 'items': tile['items'], 'value': tile['value']})
                print(f"   ✅ Tile {index + 1} COMPLETED by {player_name} ({rule['mode']} rule)!")
            continue

        if not tile['items']:
            continue

        # Check if this is a multi-item requirement tile
        if tile.get('requiredItems') and len(tile['requiredItems']) > 1:
            # Multi-item tile - track progress
            if 'itemProgress' not in tile:
                tile['itemProgress'] = {}

            if player_name not in tile['itemProgress']:
                tile['itemProgress'][player_name] = []

            player_items = tile['itemProgress'][player_name]

            # Check if this item is required and not yet collected
            for req_item in tile['requiredItems']:
                req_item_clean = req_item.strip().lower()
                item_name_clean = item_name.strip().lower()

                if (req_item_clean == item_name_clean or
                        req_item_clean in item_name_clean or
                        item_name_clean in req_item_clean or
                        _same_item(req_item, item_name)):

                    # Add to progress if not already there
                    if item_name not in player_items:
                        player_items.append(item_name)
                        print(
                            f"   Tile {index + 1}: Added {item_name} to {player_name}'s progress ({len(player_items)}/{len(tile['requiredItems'])})")
                        updated = True

                    # Check if all items collected
                    has_all = all(
                        any(_same_item(req_item, pi) for pi in player_items)
                        for req_item in tile['requiredItems']
                    )

                    if has_all and player_name not in tile['completedBy']:
                        tile['completedBy'].append(player_name)
                        tile.setdefault('completedAt', {})[player_name] = completed_at_iso
                        stamp_completion(tile, index)
                        completed_tiles.append({
                            'tile': index + 1,
                            'items': tile['items'],
                            'value': tile['value']
                        })
                        print(f"   ✅ Tile {index + 1} COMPLETED by {player_name} (all items collected)!")

                    break
        else:
            # Regular tile - any matching item completes it
            for tile_item in tile['items']:
                tile_item_clean = tile_item.strip().lower()
                item_name_clean = item_name.strip().lower()

                if _same_item(tile_item, item_name):
                    print(f"      ✓ MATCH: '{item_name}' matches '{tile_item}'")

                    if player_name not in tile['completedBy']:
                        tile['completedBy'].append(player_name)
                        tile.setdefault('completedAt', {})[player_name] = completed_at_iso
                        stamp_completion(tile, index)
                        completed_tiles.append({
                            'tile': index + 1,
                            'items': tile['items'],
                            'value': tile['value']
                        })
                        updated = True
                        print(f"      → Added {player_name} to completedBy list")
                    else:
                        existing = tile.setdefault('dupMults', {}).setdefault(player_name, [])
                        if len(existing) < len(decay):
                            existing.append(multiplier_for(index))
                            updated = True
                            print(f"      → Duplicate #{len(existing)} of tile {index + 1} for {player_name}")
                        else:
                            print(f"      → {player_name} already completed this tile")
                    break

    # Line capture: on a board that banks completed lines, finishing one banks its points and resets its tiles.
    if completed_tiles and bingo_data.get('lineReset') and not bingo_data.get('teamMode'):
        multiboard.capture_lines(bingo_data, player_name, completed_at_iso, decay)

    return updated, completed_tiles


def _apply_drop_everywhere(tenant_id, player_name, item_name, completed_at_iso, source=None, quantity=1):
    """
    Fan a drop out to every board that is live at the drop's time: the original board plus any extra boards
    (a year-long, a 6-month, monthly...) whose window contains it. The same item on several boards scores on
    each of them. Returns (updated, completed_tiles).
    """
    collections = get_tenant_collections(tenant_id)
    try:
        drop_when = multiboard.parse_iso_utc(completed_at_iso) or datetime.utcnow()
    except Exception:
        drop_when = datetime.utcnow()
    try:
        target_boards = active_boards_at(collections, drop_when)
    except Exception as e:
        print(f"[!] Could not resolve active boards, falling back to the main board: {e}")
        target_boards = [{'meta': multiboard.normalize_board_meta({'board_id': MAIN_ID})}]
    if not any(b['meta']['board_id'] == MAIN_ID for b in target_boards) and not USE_MONGODB:
        target_boards.append({'meta': multiboard.normalize_board_meta({'board_id': MAIN_ID})})

    updated = False
    completed_tiles = []
    for target in target_boards:
        board_id = target['meta']['board_id']
        bingo_data = load_bingo_data(tenant_id, board_id)
        if not bingo_data:
            continue
        print(f"[*] Checking {len(bingo_data['tiles'])} tiles on board '{target['meta']['name']}'...")
        board_updated, board_completed = _apply_drop_to_board(bingo_data, player_name, item_name, completed_at_iso,
                                                              source=source, quantity=quantity)
        if board_updated:
            save_bingo_data(bingo_data, tenant_id, board_id)
            updated = True
        for entry in board_completed:
            if board_id != MAIN_ID:
                entry['board'] = target['meta']['name']
                entry['board_id'] = board_id
            completed_tiles.append(entry)
    return updated, completed_tiles


@app.route('/drop', methods=['POST'])
@limiter.limit("300 per minute")
def record_drop():
    """Receive drop from Discord bot - checks tiles AND saves to history"""
    data = request.json
    player_name = data.get('player')
    item_name = data.get('item')
    drop_type = data.get('drop_type', 'loot')  # 'loot' or 'collection_log'
    source = data.get('source')
    value = data.get('value', 0)  #Get value from bot
    value_string = data.get('value_string', '')  #Original value text (e.g., "2.95M")
    rarity = data.get('rarity')  # Raw "1 in X" text from Dink, when known (single-item drops only)
    rarity_1_in = parse_rarity_denominator(rarity)
    quantity = data.get('quantity', 1)  # How many of the item this single drop event was for
    timestamp = data.get('timestamp', datetime.utcnow().isoformat())

    tenant = get_authenticated_tenant_by_api_key()
    if not tenant:
        return jsonify({'error': 'Unauthorized'}), 401
    tenant_id = tenant['tenant_id']
    collections = get_tenant_collections(tenant_id)

    # Check if within event window
    if not is_within_event_window(tenant_id=tenant_id):
        event_config = current_event_config(collections)
        event_name = event_config.get('eventName', 'Event') if event_config else 'Event'
        print(f"[!] Drop rejected: Outside event window ({event_name})")
        return jsonify({
            'success': False,
            'message': f'Drop rejected: Outside {event_name} event window'
        })

    print(f"\n{'=' * 60}")
    print(f"[DROP] Received from Discord bot:")
    print(f"   Tenant: {tenant['name'] if tenant else 'default'}")
    print(f"   Player: {player_name}")
    print(f"   Item: {item_name}")
    print(f"   Type: {drop_type}")
    print(f"   Value: {value_string} ({value:,.0f} gp)")
    print(f"{'=' * 60}")

    if not player_name or not item_name:
        return jsonify({'error': 'Missing player or item'}), 400

    # Save to tenant's history collection
    if USE_MONGODB:
        try:
            collections['history'].insert_one({
                'player': player_name,
                'item': item_name,
                'drop_type': drop_type,
                'source': source,
                'value': value,
                'value_string': value_string,
                'rarity': rarity,
                'rarity_1_in': rarity_1_in,
                'quantity': quantity,
                'timestamp': datetime.fromisoformat(timestamp.replace('Z', '+00:00')) if isinstance(timestamp,
                                                                                                    str) else timestamp
            })
            print(f"[OK] Saved to history collection (type: {drop_type})")
        except Exception as e:
            print(f"[X] Error saving to history: {e}")

    # Normalize the drop timestamp once so it can be stamped onto any tile
    # this drop completes (see completedAt below).
    try:
        completed_at_iso = (datetime.fromisoformat(timestamp.replace('Z', '+00:00'))
                             if isinstance(timestamp, str) else timestamp).isoformat()
    except (ValueError, AttributeError):
        completed_at_iso = datetime.utcnow().isoformat()

    updated, completed_tiles = _apply_drop_everywhere(tenant_id, player_name, item_name, completed_at_iso,
                                                      source=source, quantity=quantity)

    if updated:
        print(f"[OK] Saved updated board data")
        print(f"{'=' * 60}\n")
        return jsonify({
            'success': True,
            'message': (f'{player_name} completed {len(completed_tiles)} tile(s)!' if completed_tiles
                        else f'{player_name} scored a duplicate drop'),
            'completedTiles': completed_tiles,
            'duplicate': False
        })

    print(f"[X] No matching tiles found or already completed")
    print(f"{'=' * 60}\n")
    return jsonify({
        'success': False,
        'message': 'No matching tiles found or already completed',
        'duplicate': False
    })


@app.route('/manual-drop', methods=['POST'])
@limiter.limit("30 per minute")
def manual_drop():
    """Admin logs a drop the bot missed. With applyToBoard it also counts exactly like a bot drop."""
    data = request.json
    password = data.get('password')
    tenant = get_tenant_from_request()

    # Verify admin password
    if not verify_admin_password(tenant, password):
        print(f"[X] Unauthorized manual drop attempt")
        return jsonify({'error': 'Unauthorized'}), 401

    # Get tenant collections
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    player_name = data.get('playerName')  # Note: playerName, not player
    item_name = data.get('itemName')  # Note: itemName, not item

    if not player_name or not item_name:
        print(f"[X] Missing data. Received: {data}")
        return jsonify({'error': 'Missing player or item'}), 400

    source = (data.get('source') or '').strip() or None
    apply_to_board = bool(data.get('applyToBoard'))
    try:
        quantity = max(1, int(data.get('quantity') or 1))
    except (TypeError, ValueError):
        return jsonify({'error': 'Quantity must be a whole number'}), 400
    when = datetime.utcnow()
    if data.get('timestamp'):
        when = multiboard.parse_iso_utc(data['timestamp'])
        if not when:
            return jsonify({'error': 'Could not read the date'}), 400

    print(f"\n{'=' * 60}")
    print(f"[MANUAL DROP]")
    print(f"   Player: {player_name}")
    print(f"   Item: {item_name}")
    print(f"{'=' * 60}")

    # Save to tenant's history collection (no tile checking)
    if USE_MONGODB:
        try:
            collections['history'].insert_one({
                'player': player_name,
                'item': item_name,
                'drop_type': 'loot',
                'source': source or 'Manual Entry',
                'manual': True,
                'value': 0,
                'value_string': '',
                'quantity': quantity,
                'timestamp': when
            })
            print(f"[OK] Saved to history collection")
            print(f"{'=' * 60}\n")
            message = f'Added {item_name} to {player_name}\'s history'
            completed_tiles = []
            if apply_to_board:
                updated, completed_tiles = _apply_drop_everywhere(
                    tenant_id, player_name, item_name, when.isoformat(), source=source, quantity=quantity)
                if completed_tiles:
                    message += f' and completed {len(completed_tiles)} tile(s)'
                elif updated:
                    message += ' and counted it towards the board'
                else:
                    message += '. It did not match any open tile on a board that was live then'
            return jsonify({'success': True, 'message': message, 'completedTiles': completed_tiles})
        except Exception as e:
            print(f"[X] Error saving to history: {e}")
            return jsonify({'error': f'Failed to save: {str(e)}'}), 500
    else:
        return jsonify({'error': 'MongoDB not available'}), 503

@app.route('/history-only', methods=['POST'])
@limiter.limit("600 per minute")
def record_history_only():
    """Save drop to history ONLY (no tile checking) - for historical imports"""
    data = request.json
    player_name = data.get('player')
    item_name = data.get('item')
    drop_type = data.get('drop_type', 'loot')
    source = data.get('source')
    timestamp = data.get('timestamp', datetime.utcnow().isoformat())
    value = data.get('value', 0)
    value_string = data.get('value_string', '')
    rarity = data.get('rarity')
    rarity_1_in = parse_rarity_denominator(rarity)
    quantity = data.get('quantity', 1)

    tenant = get_authenticated_tenant_by_api_key()
    if not tenant:
        return jsonify({'error': 'Unauthorized'}), 401
    tenant_id = tenant['tenant_id']
    collections = get_tenant_collections(tenant_id)

    if not player_name or not item_name:
        return jsonify({'error': 'Missing player or item'}), 400

    # Save to tenant's history collection
    if USE_MONGODB:
        try:
            collections['history'].insert_one({
                'player': player_name,
                'item': item_name,
                'drop_type': drop_type,
                'source': source,
                'timestamp': datetime.fromisoformat(timestamp.replace('Z', '+00:00')) if isinstance(timestamp,
                                                                                                    str) else timestamp,
                'value': value,
                'value_string': value_string,
                'rarity': rarity,
                'rarity_1_in': rarity_1_in,
                'quantity': quantity,
            })
            return jsonify({
                'success': True,
                'message': f'Saved {player_name} - {item_name} to history (type: {drop_type})',
                'duplicate': False
            })
        except Exception as e:
            return jsonify({'error': f'Failed to save: {str(e)}'}), 500
    else:
        return jsonify({'error': 'MongoDB not available'}), 503


@app.route('/history/backfill-rarity', methods=['POST'])
@limiter.limit("60 per minute")
def backfill_rarity():
    """
    Enrich already-saved history documents with rarity/value/quantity/source
    data re-scraped from old Discord messages (see DinkParser.py's
    !backfill_rarity command). This never inserts new history entries and
    never overwrites a document that already has a field set - it only
    fills gaps left by drops logged before that field existed, or (for
    source) logged before Loot Drop embeds' "From:" line - which lives in
    the description, not a dedicated field - was parsed at all.

    Each candidate is matched to an existing history doc by player + item +
    closest timestamp within a short window (drops predating rarity tracking
    were saved with the API-receipt time, not the exact Discord message time,
    so an exact timestamp match isn't expected).

    Auth: same X-API-Key the bot already sends on every drop post — this is
    a bot-driven data-correction pass, not an admin-panel action.
    """
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    tenant = get_authenticated_tenant_by_api_key()
    if not tenant:
        return jsonify({'error': 'Unauthorized'}), 401

    data = request.json or {}
    drops = data.get('drops', [])
    if not isinstance(drops, list):
        return jsonify({'error': 'drops must be a list'}), 400

    tenant_id = tenant['tenant_id']
    collections = get_tenant_collections(tenant_id)

    MATCH_WINDOW_SECONDS = 120

    matched = 0
    updated = 0
    unmatched = 0

    for candidate in drops:
        player = candidate.get('player')
        item = candidate.get('item')
        ts_raw = candidate.get('timestamp')
        if not player or not item or not ts_raw:
            unmatched += 1
            continue

        try:
            ts = datetime.fromisoformat(ts_raw.replace('Z', '+00:00'))
            # Discord timestamps parse as timezone-aware (they carry a +00:00
            # offset), but MongoClient() here isn't configured with tz_aware=True,
            # so every timestamp read back from history is naive UTC. Subtracting
            # a naive datetime from an aware one below (docs.sort()) raises
            # TypeError and crashes the whole request with an unhandled 500 -
            # normalize to naive UTC here so it matches what history actually
            # stores, for both that subtraction and the query bounds below.
            if ts.tzinfo is not None:
                ts = ts.replace(tzinfo=None)
        except (ValueError, AttributeError):
            unmatched += 1
            continue

        # One bad/unexpected candidate (or a transient Mongo hiccup) shouldn't
        # take down the other ~199 in this same batch with an unhandled 500 -
        # count it as unmatched and move on, same as any other "couldn't
        # confidently match this one" case above.
        try:
            rarity = candidate.get('rarity')
            rarity_1_in = parse_rarity_denominator(rarity)
            total_value_numeric = candidate.get('total_value_numeric')
            total_value = candidate.get('total_value')
            quantity = candidate.get('quantity')
            source = candidate.get('source')

            query = {
                'player': player,
                'item': item,
                'timestamp': {
                    '$gte': ts - timedelta(seconds=MATCH_WINDOW_SECONDS),
                    '$lte': ts + timedelta(seconds=MATCH_WINDOW_SECONDS)
                },
                '$or': [
                    {'rarity': {'$in': [None, '']}},
                    {'value': {'$in': [0, None]}},
                    {'quantity': {'$exists': False}},
                    {'source': {'$in': [None, '']}}
                ]
            }

            docs = list(collections['history'].find(query))
            if not docs:
                unmatched += 1
                continue

            # Multiple candidates near the same time (e.g. repeat drops of a common
            # item) — take the closest match so we don't guess wrong on an unrelated one.
            docs.sort(key=lambda d: abs((d['timestamp'] - ts).total_seconds()))
            target_doc = docs[0]
            matched += 1

            update_fields = {}
            if rarity and not target_doc.get('rarity'):
                update_fields['rarity'] = rarity
                update_fields['rarity_1_in'] = rarity_1_in
            if total_value_numeric and not target_doc.get('value'):
                update_fields['value'] = total_value_numeric
                if total_value:
                    update_fields['value_string'] = total_value
            if quantity and 'quantity' not in target_doc:
                update_fields['quantity'] = quantity
            if source and not target_doc.get('source'):
                update_fields['source'] = source

            if update_fields:
                collections['history'].update_one({'_id': target_doc['_id']}, {'$set': update_fields})
                updated += 1
        except Exception as e:
            print(f"[!] backfill_rarity: skipping one candidate after an error: {e}")
            unmatched += 1

    return jsonify({
        'success': True,
        'received': len(drops),
        'matched': matched,
        'updated': updated,
        'unmatched': unmatched
    })


@app.route('/death', methods=['POST'])
@limiter.limit("300 per minute")
def record_death():
    """Record player death"""
    data = request.json
    player_name = data.get('player')
    npc = data.get('npc')
    timestamp = data.get('timestamp', datetime.utcnow().isoformat())

    tenant = get_authenticated_tenant_by_api_key()
    if not tenant:
        return jsonify({'error': 'Unauthorized'}), 401
    tenant_id = tenant['tenant_id']
    collections = get_tenant_collections(tenant_id)

    npc_text = f" to {npc}" if npc else ""
    print(f"\n[DEATH] {player_name}{npc_text}")

    if not player_name:
        return jsonify({'error': 'Missing player name'}), 400

    # Check if within event window
    if not is_within_event_window(tenant_id=tenant_id):
        event_config = current_event_config(collections)
        event_name = event_config.get('eventName', 'Event') if event_config else 'Event'
        print(f"[!] Death rejected: Outside event window ({event_name})")
        return jsonify({
            'success': False,
            'message': f'Death rejected: Outside {event_name} event window'
        })

    if USE_MONGODB:
        try:
            collections['deaths'].insert_one({
                'player': player_name,
                'npc': npc,
                'timestamp': datetime.fromisoformat(timestamp.replace('Z', '+00:00')) if isinstance(timestamp,
                                                                                                    str) else timestamp
            })
            return jsonify({
                'success': True,
                'message': f'{player_name} death recorded'
            })
        except Exception as e:
            return jsonify({'error': f'Failed to save death: {str(e)}'}), 500
    else:
        return jsonify({'error': 'MongoDB not available'}), 503


@app.route('/deaths/cleanup-markdown', methods=['POST'])
@limiter.limit("5 per minute")
def cleanup_death_markdown():
    """Clean markdown links from existing death data (admin only)"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    data = request.json or {}
    tenant = get_tenant_from_request()
    if not verify_admin_password(tenant, data.get('password')):
        return jsonify({'error': 'Unauthorized'}), 401
    tenant_id = tenant['tenant_id']
    collections = get_tenant_collections(tenant_id)

    try:
        import re

        # Get all deaths with NPC names
        deaths = list(collections['deaths'].find({'npc': {'$exists': True, '$ne': None}}))

        updated_count = 0

        for death in deaths:
            npc_name = death['npc']
            original_npc = npc_name

            # Step 1: Remove complete markdown links [text](url)
            cleaned_npc = re.sub(r'\[([^\]]+)\]\([^\)]*\)', r'\1', npc_name)

            # Step 2: Remove incomplete markdown [text](
            cleaned_npc = re.sub(r'\[([^\]]+)\]\(', r'\1', cleaned_npc)

            # Step 3: Remove just brackets [text]
            cleaned_npc = re.sub(r'\[([^\]]+)\]', r'\1', cleaned_npc)

            # Step 4: Remove any remaining brackets or parentheses
            cleaned_npc = cleaned_npc.replace('[', '').replace(']', '')
            cleaned_npc = cleaned_npc.replace('(', '').replace(')', '')

            # Step 5: Remove any URLs
            cleaned_npc = re.sub(r'https?://[^\s]+', '', cleaned_npc)

            # Step 6: Clean up whitespace
            cleaned_npc = cleaned_npc.strip()

            # Only update if it changed and result is not empty
            if cleaned_npc != original_npc and cleaned_npc:
                collections['deaths'].update_one(
                    {'_id': death['_id']},
                    {'$set': {'npc': cleaned_npc}}
                )
                updated_count += 1
                print(f"Cleaned: '{original_npc}' → '{cleaned_npc}'")

        return jsonify({
            'success': True,
            'message': f'Cleaned {updated_count} death records',
            'updated': updated_count,
            'total_checked': len(deaths)
        })

    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/deaths', methods=['GET'])
def get_deaths():
    """Get death statistics"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    # Get tenant collections
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        # Sort by timestamp BEFORE grouping
        scope_match = _request_scope_query(collections)
        pipeline = ([{'$match': scope_match}] if scope_match else []) + [
            {
                '$sort': {'timestamp': -1}  # Sort newest first
            },
            {
                '$group': {
                    '_id': '$player',
                    'deaths': {'$sum': 1},
                    'last_death': {'$first': '$timestamp'},  # First = most recent
                    'last_npc': {'$first': '$npc'}  # Get NPC from most recent death
                }
            },
            {
                '$sort': {'deaths': -1}  # Sort by death count
            }
        ]

        results = list(collections['deaths'].aggregate(pipeline))

        # Format results
        death_stats = []
        total_deaths = 0

        for result in results:
            deaths = result['deaths']
            total_deaths += deaths
            death_stats.append({
                'player': result['_id'],
                'deaths': deaths,
                'last_death': result['last_death'].isoformat() if result.get('last_death') else None,
                'last_npc': result.get('last_npc')
            })

        return jsonify({
            'total_deaths': total_deaths,
            'player_stats': death_stats
        })

    except Exception as e:
        return jsonify({'error': f'Failed to get deaths: {str(e)}'}), 500


@app.route('/deaths/by-npc', methods=['GET'])
def get_deaths_by_npc():
    """Get death statistics grouped by NPC/location"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    # Get tenant collections
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        # Aggregate deaths by NPC
        pipeline = [
            {
                '$match': {'npc': {'$ne': None}, **_request_scope_query(collections)}  # Only include deaths with NPC
            },
            {
                '$sort': {'timestamp': -1}  # Sort by timestamp descending (newest first)
            },
            {
                '$group': {
                    '_id': '$npc',
                    'deaths': {'$sum': 1},
                    'players': {'$addToSet': '$player'},
                    'last_victim': {'$first': '$player'},  # First player (most recent)
                    'last_death_time': {'$first': '$timestamp'}  # First timestamp (most recent)
                }
            },
            {
                '$sort': {'deaths': -1}
            },
            {
                '$limit': 50  # Top 50 most deadly NPCs
            }
        ]

        results = list(collections['deaths'].aggregate(pipeline))
        
        # Format results
        npc_stats = []
        for result in results:
            npc_stats.append({
                'npc': result['_id'],
                'deaths': result['deaths'],
                'unique_players': len(result['players']),
                'players': result['players'],
                'last_victim': result.get('last_victim'),
                'last_death_time': result['last_death_time'].isoformat() if result.get('last_death_time') else None
            })
        
        return jsonify({
            'npc_stats': npc_stats,
            'count': len(npc_stats)
        })
        
    except Exception as e:
        return jsonify({'error': f'Failed to get NPC deaths: {str(e)}'}), 500


@app.route('/rank/history', methods=['GET'])
def get_rank_history():
    """Get historical rank data"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    # Get tenant collections
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        # Get all rank snapshots, sorted by date
        history = list(collections['rank_history'].find(
            {},
            {'_id': 0}  # Exclude MongoDB ID
        ).sort('timestamp', -1).limit(100))  # Last 100 snapshots

        return jsonify({
            'success': True,
            'history': history
        })

    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/rank/snapshot', methods=['POST'])
@limiter.limit("10 per minute")
def save_rank_snapshot():
    """Save current rank data (called by fetch_gim_data.py)"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    tenant = get_authenticated_tenant_by_api_key()
    if not tenant:
        return jsonify({'error': 'Unauthorized'}), 401
    tenant_id = tenant['tenant_id']
    collections = get_tenant_collections(tenant_id)

    try:
        data = request.json

        # Validate data
        required_fields = ['rank', 'prestigeRank', 'totalXp']
        if not all(field in data for field in required_fields):
            return jsonify({'error': 'Missing required fields'}), 400

        # Create snapshot
        snapshot = {
            'timestamp': datetime.utcnow(),
            'rank': data['rank'],
            'prestigeRank': data['prestigeRank'],
            'totalXp': data['totalXp'],
            'rankChange': data.get('rankChange', 0),
            'prestigeRankChange': data.get('prestigeRankChange', 0),
            'xpChange': data.get('xpChange', 0)
        }

        # Check if we already have a snapshot from today
        today_start = datetime.utcnow().replace(hour=0, minute=0, second=0, microsecond=0)
        existing = collections['rank_history'].find_one({
            'timestamp': {'$gte': today_start}
        })

        if existing:
            # Update today's snapshot
            collections['rank_history'].update_one(
                {'_id': existing['_id']},
                {'$set': snapshot}
            )
            print(f"[OK] Updated today's rank snapshot")
        else:
            # Insert new snapshot
            collections['rank_history'].insert_one(snapshot)
            print(f"[OK] Saved new rank snapshot")

        return jsonify({'success': True})

    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/history', methods=['GET'])
def get_history():
    """Get drop history with optional filters"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    # Get tenant collections
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        # Get query parameters
        player = request.args.get('player')
        start_date = request.args.get('start_date')
        end_date = request.args.get('end_date')
        drop_type = request.args.get('type')  # 'loot' or 'collection_log'
        min_value = request.args.get('minValue')  # minimum value filter
        max_value = request.args.get('maxValue')  # maximum value filter
        search = request.args.get('search')  # item name search
        limit = int(request.args.get('limit', 100))

        # Build query
        query = {}
        if player:
            query['player'] = player
        if start_date or end_date:
            query['timestamp'] = {}
            if start_date:
                query['timestamp']['$gte'] = datetime.fromisoformat(start_date)
            if end_date:
                query['timestamp']['$lte'] = datetime.fromisoformat(end_date)

        # Drop type filter
        if drop_type:
            query['drop_type'] = drop_type

        # Board/event/custom-range scope (analytics). Replaces any plain start/end dates.
        if request.args.get('scope'):
            query.pop('timestamp', None)
            query.update(_request_scope_query(collections))

        # Value range filter (either bound optional, combined into one $gte/$lte dict
        # so both can be supplied together - e.g. the History page's "100k-1m" range
        # filter, or its "=500k" filter translated to a ±10% band)
        if min_value or max_value:
            query['value'] = {}
            if min_value:
                query['value']['$gte'] = float(min_value)
            if max_value:
                query['value']['$lte'] = float(max_value)

        # Item search filter (case-insensitive)
        if search:
            query['item'] = {'$regex': search, '$options': 'i'}

        # skip supports the History page's lazy-loading - it fetches page after
        # page (newest first) rather than everything at once, so this is how it
        # asks for "the next batch after what I've already got".
        skip = int(request.args.get('skip', 0))

        # Total documents matching the filters (NOT capped by limit) - the
        # frontend needs this to know when it's reached the end and to show an
        # accurate "X of Y" count while only a subset has actually been loaded.
        total = collections['history'].count_documents(query)

        # Fetch history from tenant collection
        history = list(collections['history'].find(query).sort('timestamp', -1).skip(skip).limit(limit))

        # Format results (remove MongoDB _id)
        for item in history:
            item['_id'] = str(item['_id'])
            if isinstance(item['timestamp'], datetime):
                item['timestamp'] = item['timestamp'].isoformat()

        return jsonify({
            'history': history,
            'count': len(history),
            'total': total
        })

    except ValueError as e:
        return jsonify({'error': str(e)}), 400
    except Exception as e:
        return jsonify({'error': f'Failed to get history: {str(e)}'}), 500


@app.route('/history/total-value', methods=['GET'])
def get_total_value_looted():
    """
    Sum of GP value looted, for the board page's quick-glance widget.
    Scoped to ?scope= when given (the board being viewed), else to the current
    event (since its startDate); pass ?all_time=true to sum across all history.
    A drop logged twice (loot + collection log) counts once, as in the recaps
    and archives.
    """
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        all_time = request.args.get('all_time', 'false').lower() == 'true'

        match_query = {}
        since = None
        if request.args.get('scope'):
            match_query.update(_request_scope_query(collections))
            _, windows = _scope_windows(collections, request.args['scope'])
            if windows:
                since = _iso_z(windows[0][0])
            all_time = True  # an explicit scope replaces the "since the current event started" default
        if not all_time:
            event_config = current_event_config(collections)
            if event_config and event_config.get('enabled') and event_config.get('startDate'):
                since = event_config['startDate']
                match_query['timestamp'] = {'$gte': datetime.fromisoformat(since.replace('Z', '+00:00'))}

        drops = collections['history'].find(match_query, {'_id': 0, 'player': 1, 'item': 1, 'timestamp': 1, 'value': 1})
        total = sum(d.get('value') or 0 for d in _dedupe_drops_for_recap(list(drops)))
        return jsonify({'total_value': total, 'since': since})

    except Exception as e:
        return jsonify({'error': f'Failed to get total value: {str(e)}'}), 500


@app.route('/update', methods=['POST'])
@limiter.limit("60 per minute")
def update_board():
    """Update entire board (admin only)"""
    data = request.json
    tenant = get_tenant_from_request()
    if not data or not verify_admin_password(tenant, data.get('password')):
        return jsonify({'error': 'Unauthorized'}), 401
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    board_id = data.pop('boardId', None) or MAIN_ID
    if board_id != MAIN_ID and load_bingo_data(tenant_id, board_id) is None:
        return jsonify({'error': 'Board not found'}), 404
    for number, tile in enumerate(data.get('tiles') or [], start=1):
        if not isinstance(tile, dict):
            continue
        if tile.get('rule'):
            try:
                tile['rule'] = multiboard.normalize_rule(tile['rule'])
            except ValueError as e:
                return jsonify({'error': f'Tile {number}: {e}'}), 400
            # The tile's item list is what the board shows and searches by; keep it in step with the rule.
            tile['items'] = multiboard.rule_items(tile['rule'])
            tile.pop('requiredItems', None)
            tile.pop('requireAllItems', None)
        else:
            tile.pop('rule', None)
            tile.pop('ruleProgress', None)
        if not (tile.get('rule') and tile.get('ruleRepeat')):
            tile.pop('ruleRepeat', None)
            tile.pop('repeatProgress', None)
    save_bingo_data(data, tenant_id=tenant_id, board_id=board_id)
    return jsonify({'success': True})


@app.route('/admin/swap-tiles', methods=['POST'])
@limiter.limit("60 per minute")
def swap_two_tiles():
    """Swap two tiles on a board (admin): {boardId, a, b} with 0-based tile numbers."""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    data, tenant_id, collections, err = _admin_context()
    if err:
        return err
    query = _board_query(data.get('boardId'))
    board = collections['bingo'].find_one(query)
    if not board:
        return jsonify({'error': 'Board not found'}), 404
    try:
        a, b = int(data.get('a')), int(data.get('b'))
    except (TypeError, ValueError):
        return jsonify({'error': 'Pick two tiles'}), 400
    count = len(board.get('tiles', []))
    if a == b or not (0 <= a < count and 0 <= b < count):
        return jsonify({'error': 'Pick two different tiles on the board'}), 400
    multiboard.swap_tiles(board, a, b)
    changes = {key: board[key] for key in ('tiles', 'setBonuses', 'modifiers', 'captures') if key in board}
    collections['bingo'].update_one(query, {'$set': changes})
    return jsonify({'success': True})


@app.route('/shuffle-board', methods=['POST'])
@limiter.limit("20 per minute")
def shuffle_board():
    """Shuffle board tiles randomly (admin only)"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    # Get tenant collections
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        data = request.json
        password = data.get('password')

        # Verify admin password
        if not verify_admin_password(tenant, password):
            print(f"[X] Unauthorized shuffle attempt")
            return jsonify({'error': 'Unauthorized'}), 401

        # Get current board from tenant collection
        shuffle_query = _board_query(data.get('boardId'))
        bingo_doc = collections['bingo'].find_one(shuffle_query)
        if not bingo_doc:
            return jsonify({'error': 'No board found'}), 404

        # Get tiles and shuffle them
        tiles = bingo_doc.get('tiles', [])

        if not tiles:
            return jsonify({'error': 'No tiles to shuffle'}), 400

        # Shuffle the tiles array
        import random
        random.shuffle(tiles)

        # Update the board with shuffled tiles
        collections['bingo'].update_one(
            shuffle_query,
            {'$set': {'tiles': tiles}}
        )

        print(f"[OK] Board shuffled successfully - {len(tiles)} tiles reordered")

        return jsonify({
            'success': True,
            'message': f'Board shuffled! {len(tiles)} tiles reordered',
            'tiles': tiles
        })

    except Exception as e:
        print(f"[X] Error shuffling board: {e}")
        return jsonify({'error': str(e)}), 500


# ============================================
# EVENT TIMER CONFIGURATION
# ============================================

@app.route('/event/config', methods=['GET'])
def get_event_config():
    """Get current event configuration"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    # Get tenant collections
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        # Get event config from tenant's bingo collection
        event_config = collections['bingo'].find_one({'_id': 'event_config'})

        if not event_config:
            # No event configured - return empty config
            return jsonify({
                'enabled': False,
                'startDate': None,
                'endDate': None
            })

        return jsonify({
            'enabled': event_config.get('enabled', False),
            'startDate': event_config.get('startDate'),
            'endDate': event_config.get('endDate'),
            'eventName': event_config.get('eventName', 'Bingo Event')
        })

    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/event/current', methods=['GET'])
def get_current_event():
    """The event the site shows as the current bingo (same shape as /event/config, plus event_id)."""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    try:
        config = current_event_config(get_tenant_collections(tenant_id))
        if not config:
            return jsonify({'enabled': False, 'startDate': None, 'endDate': None})
        return jsonify({
            'event_id': config['event_id'],
            'enabled': config.get('enabled', False),
            'startDate': config.get('startDate'),
            'endDate': config.get('endDate'),
            'eventName': config.get('eventName', 'Bingo Event')
        })
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/event/config', methods=['POST'])
@limiter.limit("20 per minute")
def set_event_config():
    """Set event configuration (admin only)"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    # Get tenant collections
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        data = request.json
        password = data.get('password')

        # Verify admin password
        if not verify_admin_password(tenant, password):
            print(f"[X] Unauthorized event config attempt")
            return jsonify({'error': 'Unauthorized'}), 401

        enabled = data.get('enabled', False)
        start_date = data.get('startDate')
        end_date = data.get('endDate')
        event_name = data.get('eventName', 'Bingo Event')

        # Validate dates if enabled
        if enabled:
            if not start_date or not end_date:
                return jsonify({'error': 'Start and end dates required when enabled'}), 400

            # Parse dates to ensure they're valid
            from datetime import datetime
            try:
                start = datetime.fromisoformat(start_date.replace('Z', '+00:00'))
                end = datetime.fromisoformat(end_date.replace('Z', '+00:00'))

                if end <= start:
                    return jsonify({'error': 'End date must be after start date'}), 400
            except Exception as e:
                return jsonify({'error': f'Invalid date format: {str(e)}'}), 400

        # Safety net: starting a different event replaces this config, so freeze the finished one first if the
        # scheduled auto-archive hasn't reached it yet. Best effort - never blocks saving the new config.
        previous = collections['bingo'].find_one({'_id': 'event_config'})
        if previous and previous.get('startDate') and previous.get('startDate') != start_date and _event_has_ended(previous):
            try:
                status, _ = archive_event_snapshot(collections, previous)
                print(f"[OK] Archive {status} for '{previous.get('eventName', 'Bingo Event')}' before replacing its config")
            except Exception as archive_error:
                print(f"[!] Could not archive previous event before replacing its config: {archive_error}")

        # Save event config to tenant's bingo collection
        event_config = {
            '_id': 'event_config',
            'enabled': enabled,
            'startDate': start_date,
            'endDate': end_date,
            'eventName': event_name
        }

        collections['bingo'].replace_one(
            {'_id': 'event_config'},
            event_config,
            upsert=True
        )

        print(f"[OK] Event config updated: {event_name} ({start_date} to {end_date}, enabled={enabled})")

        return jsonify({
            'success': True,
            'message': 'Event configuration saved',
            'config': event_config
        })

    except Exception as e:
        print(f"[X] Error setting event config: {e}")
        return jsonify({'error': str(e)}), 500


def is_within_event_window(timestamp=None, tenant_id=None):
    """
    Is a moment (default: now) inside a live event? With no event configured/enabled everything is allowed.
    Otherwise the moment must fall inside the main event's dates or any other enabled event's.

    All times are compared as naive UTC. (This used to compare a naive "now" against timezone-aware event dates,
    which raised, was swallowed by the fail-open handler below, and so let every drop through regardless of dates.)
    """
    try:
        collections = get_tenant_collections(tenant_id)
        event_config = collections['bingo'].find_one({'_id': 'event_config'})

        # If no event or event disabled, allow all
        if not event_config or not event_config.get('enabled', False):
            return True

        check_time = multiboard.parse_iso_utc(timestamp) if timestamp is not None else None
        if check_time is None:
            check_time = datetime.utcnow()

        start = multiboard.parse_iso_utc(event_config.get('startDate'))
        end = multiboard.parse_iso_utc(event_config.get('endDate'))
        if not start or not end:
            return True
        if start <= check_time <= end:
            return True

        # Outside the main event's dates - still fine if another event (e.g. a year-long running underneath,
        # or a later seasonal) is live at that moment.
        for other in collections['bingo'].find({'type': 'event', 'enabled': True}):
            other_start = multiboard.parse_iso_utc(other.get('startDate'))
            other_end = multiboard.parse_iso_utc(other.get('endDate'))
            if other_start and other_end and other_start <= check_time <= other_end:
                return True
        return False

    except Exception as e:
        print(f"[!] Error checking event window: {e}")
        # On error, allow the action (fail open)
        return True


# ============================================
# MULTI-BOARD ROUTES
# ============================================

def _slug(text):
    return re.sub(r'[^a-z0-9]+', '-', (text or '').lower()).strip('-') or 'board'


def _unique_id(existing_ids, base):
    candidate, n = base, 2
    while candidate in existing_ids or candidate == MAIN_ID:
        candidate = f'{base}-{n}'
        n += 1
    return candidate


def _normalized_modifiers(raw_list):
    """Validate a modifier list and give each a stable id. Raises ValueError for the admin to read."""
    out, seen = [], set()
    for raw in raw_list or []:
        mod = multiboard.normalize_modifier(raw)
        mod_id = mod['id'] if mod['id'] and mod['id'] not in seen else secrets.token_hex(4)
        mod['id'] = mod_id
        seen.add(mod_id)
        out.append(mod)
    return out


@app.route('/admin/modifiers', methods=['POST'])
@limiter.limit("60 per minute")
def admin_modifiers():
    """
    Add, change or remove one scoring modifier on a board (admin). Actions:
      save        {boardId, modifier}  - create (no id) or replace (id) one modifier
      delete      {boardId, id}
      roll_tiles  {boardId, count, multiplier, startDate, endDate, label?}  - pick `count` random tiles that have
                  an item and add a 'tile' modifier for them ("double-points tiles this month")
    A modifier only affects drops that arrive afterwards; completions already stamped keep their multiplier.
    """
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    data, tenant_id, collections, err = _admin_context()
    if err:
        return err
    try:
        board_id = data.get('boardId') or MAIN_ID
        board = get_board(collections, board_id)
        if not board:
            return jsonify({'error': 'Board not found'}), 404
        modifiers = list(board['meta']['modifiers'])
        action = data.get('action', 'save')

        if action == 'delete':
            before = len(modifiers)
            modifiers = [m for m in modifiers if m.get('id') != data.get('id')]
            if len(modifiers) == before:
                return jsonify({'error': 'Modifier not found'}), 404
        elif action == 'roll_tiles':
            try:
                count = int(data.get('count'))
            except (TypeError, ValueError):
                return jsonify({'error': 'How many tiles to roll must be a number'}), 400
            picked = multiboard.roll_tile_set(board.get('tiles', []), count, _modifier_rng)
            raw = {'type': 'tile', 'targets': picked, 'multiplier': data.get('multiplier', 2),
                   'startDate': data.get('startDate'), 'endDate': data.get('endDate'),
                   'label': data.get('label') or 'Random tiles'}
            modifiers = _normalized_modifiers(modifiers + [raw])
        elif action == 'save':
            raw = data.get('modifier') or {}
            if raw.get('type') == 'tile':
                size = len(board.get('tiles', []))
                if any(int(t) >= size for t in raw.get('targets') or [] if str(t).lstrip('-').isdigit()):
                    return jsonify({'error': 'A tile number is past the end of the board'}), 400
            if raw.get('id') and not any(m.get('id') == raw['id'] for m in modifiers):
                return jsonify({'error': 'Modifier not found'}), 404
            modifiers = [m for m in modifiers if m.get('id') != raw.get('id')] if raw.get('id') else modifiers
            modifiers = _normalized_modifiers(modifiers + [raw])
        else:
            return jsonify({'error': f'Unknown action "{action}"'}), 400

        collections['bingo'].update_one(_board_query(board_id), {'$set': {'modifiers': modifiers}})
        return jsonify({'success': True, 'modifiers': modifiers})
    except ValueError as e:
        return jsonify({'error': str(e)}), 400
    except Exception as e:
        print(f"[X] Error saving modifier: {e}")
        return jsonify({'error': str(e)}), 500


_modifier_rng = random.SystemRandom()


def _blank_board(size):
    return {
        'boardSize': size,
        'tiles': [{'items': [], 'value': 10, 'completedBy': [], 'completedAt': {}, 'displayTitle': ''}
                  for _ in range(size * size)],
        'completions': {},
        'lineBonuses': multiboard.blank_line_bonuses(size),
    }


def _admin_context():
    """(tenant, tenant_id, collections, error_response) for an admin-only multi-board write."""
    data = request.get_json(silent=True) or {}
    tenant = get_tenant_from_request()
    if not verify_admin_password(tenant, data.get('password')):
        return data, None, None, (jsonify({'error': 'Unauthorized'}), 401)
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    return data, tenant_id, get_tenant_collections(tenant_id), None


def _read_collections():
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    return tenant_id, get_tenant_collections(tenant_id)


@app.route('/events', methods=['GET'])
@limiter.limit("120 per minute")
def get_events():
    """Every event with the boards inside it (no tile data) - drives the board/leaderboard/analytics pickers."""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    try:
        _, collections = _read_collections()
        events = list_events(collections)
        boards = list_boards(collections)
        if not _can_see_drafts():
            hidden = draft_board_ids(collections)
            boards = [b for b in boards if b['meta']['board_id'] not in hidden]
            events = [e for e in events if not e['draft']]
        for event in events:
            event['boards'] = [b for b in boards if b['meta']['event_id'] == event['event_id']]
        orphans = [b for b in boards if b['meta']['event_id'] not in {e['event_id'] for e in events}]
        return jsonify({'events': events, 'orphan_boards': orphans})
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/boards/<board_id>', methods=['GET'])
@limiter.limit("120 per minute")
def get_one_board(board_id):
    """One board's full document (tiles included) with its settings under 'meta'."""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    try:
        _, collections = _read_collections()
        board = get_board(collections, board_id)
        if not board or (board_id in draft_board_ids(collections) and not _can_see_drafts()):
            return jsonify({'error': 'Board not found'}), 404
        return jsonify(board)
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/admin/events', methods=['POST'])
@limiter.limit("30 per minute")
def admin_save_event():
    """Create/update/delete an extra event (admin). The main event is still edited through /event/config."""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    data, tenant_id, collections, err = _admin_context()
    if err:
        return err
    try:
        action = data.get('action', 'save')
        event = data.get('event') or {}
        existing_ids = {e['event_id'] for e in list_events(collections)}

        if action == 'delete':
            event_id = event.get('event_id')
            if not event_id or event_id == MAIN_ID:
                return jsonify({'error': 'The main event cannot be deleted'}), 400
            if event_id not in existing_ids:
                return jsonify({'error': 'Event not found'}), 404
            if list_boards(collections, event_id=event_id) and not data.get('force'):
                return jsonify({'error': 'Event still has boards. Delete them first or pass force.',
                                'code': 'has_boards'}), 409
            collections['bingo'].delete_many({'type': 'board', 'event_id': event_id})
            collections['bingo'].delete_one({'type': 'event', 'event_id': event_id})
            return jsonify({'success': True})

        name = (event.get('eventName') or '').strip()
        start, end = event.get('startDate'), event.get('endDate')
        if not name:
            return jsonify({'error': 'Event name is required'}), 400
        s_dt, e_dt = multiboard.parse_iso_utc(start), multiboard.parse_iso_utc(end)
        if not s_dt or not e_dt:
            return jsonify({'error': 'Valid start and end dates are required'}), 400
        if e_dt <= s_dt:
            return jsonify({'error': 'End date must be after start date'}), 400

        event_id = event.get('event_id')
        if event_id == MAIN_ID:
            return jsonify({'error': 'Edit the main event with /event/config'}), 400
        if not event_id:
            event_id = _unique_id(existing_ids, _slug(name))
        elif event_id not in existing_ids:
            return jsonify({'error': 'Event not found'}), 404

        doc = {'type': 'event', 'event_id': event_id, 'eventName': name,
               'enabled': bool(event.get('enabled', True)), 'startDate': start, 'endDate': end,
               'draft': bool(event.get('draft', False))}
        collections['bingo'].replace_one({'type': 'event', 'event_id': event_id}, doc, upsert=True)
        doc.pop('type')
        return jsonify({'success': True, 'event': doc})
    except Exception as e:
        print(f"[X] Error saving event: {e}")
        return jsonify({'error': str(e)}), 500


def _resize_fields(collections, board_id, incoming, data):
    """
    Fields to $set when an admin changes an existing board's grid size, {} when the size is unchanged, or an
    (error response, status) tuple. Only boards nobody has played on can be resized, and cutting tiles that are
    already designed needs data['allowShrink'].
    """
    if incoming.get('boardSize') in (None, ''):
        return {}
    try:
        size = int(incoming['boardSize'])
    except (TypeError, ValueError):
        return jsonify({'error': 'Board size must be a number'}), 400
    if size < 2 or size > 12:
        return jsonify({'error': 'Board size must be between 2 and 12'}), 400
    doc = collections['bingo'].find_one(_board_query(board_id)) or {}
    if size == doc.get('boardSize', 5):
        return {}
    if multiboard.board_has_activity(doc):
        return jsonify({'error': 'This board already has completions, so its size can no longer change. '
                                 'Make a new board at the size you want and copy its tiles instead.'}), 400
    resized = multiboard.resize_board(doc, size)
    if resized.pop('lost') and not data.get('allowShrink'):
        return jsonify({'error': 'Making the board smaller would remove tiles you have already set up.'}), 400
    return resized


@app.route('/admin/boards', methods=['POST'])
@limiter.limit("60 per minute")
def admin_save_board():
    """
    Create/update/delete a board (admin). Only settings are written here (name, dates, team setup, weight, ...);
    tiles are edited through /update like always. New boards start blank, or copy another board's tiles
    (without anyone's completions) via copyFrom.
    """
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    data, tenant_id, collections, err = _admin_context()
    if err:
        return err
    try:
        action = data.get('action', 'save')
        incoming = data.get('board') or {}
        board_id = incoming.get('board_id')
        boards = list_boards(collections)
        existing_ids = {b['meta']['board_id'] for b in boards}

        if action == 'delete':
            if not board_id or board_id == MAIN_ID:
                return jsonify({'error': 'The main board cannot be deleted'}), 400
            if board_id not in existing_ids:
                return jsonify({'error': 'Board not found'}), 404
            collections['bingo'].delete_one({'type': 'board', 'board_id': board_id})
            return jsonify({'success': True})

        creating = not board_id or board_id not in existing_ids
        if board_id == MAIN_ID:
            creating = False
        if creating and board_id and board_id != MAIN_ID and board_id in existing_ids:
            creating = False

        current = next((b for b in boards if b['meta']['board_id'] == (board_id or '')), None)
        merged_meta = {**(current['meta'] if current else {}), **{k: v for k, v in incoming.items()
                                                                   if k in multiboard.BOARD_META_KEYS}}
        name = (merged_meta.get('name') or '').strip()
        if not name:
            return jsonify({'error': 'Board name is required'}), 400

        event_id = merged_meta.get('event_id') or MAIN_ID
        event = get_event(collections, event_id)
        if not event:
            return jsonify({'error': f'Event "{event_id}" not found'}), 404

        window = multiboard.board_window(merged_meta, event)
        problem = multiboard.validate_board_in_event(window, (multiboard.parse_iso_utc(event['startDate']),
                                                              multiboard.parse_iso_utc(event['endDate'])))
        if problem:
            return jsonify({'error': problem}), 400

        try:
            merged_meta['weight'] = float(merged_meta.get('weight', 1))
        except (TypeError, ValueError):
            return jsonify({'error': 'Weight must be a number'}), 400
        if merged_meta['weight'] < 0:
            return jsonify({'error': 'Weight cannot be negative'}), 400
        merged_meta['draft'] = bool(merged_meta.get('draft', False))
        if merged_meta['draft'] and board_id == MAIN_ID:
            return jsonify({'error': 'The main board cannot be a draft'}), 400
        if 'modifiers' in incoming:
            try:
                merged_meta['modifiers'] = _normalized_modifiers(incoming.get('modifiers'))
            except ValueError as e:
                return jsonify({'error': str(e)}), 400
        if 'duplicateDecay' in incoming:
            merged_meta['duplicateDecay'] = multiboard.clean_decay(incoming.get('duplicateDecay'))
        merged_meta['lineReset'] = bool(merged_meta.get('lineReset', False))
        if merged_meta['lineReset'] and merged_meta.get('teamMode'):
            return jsonify({'error': 'Line capture is for individual boards, not team boards'}), 400
        if 'setBonuses' in incoming:
            tile_count = current.get('tileCount', 0) if current else (
                int(incoming.get('boardSize') or 5) ** 2)
            if data.get('copyFrom') and not current:
                source_doc = load_bingo_data(tenant_id, data['copyFrom']) or {}
                tile_count = len(source_doc.get('tiles', [])) or tile_count
            try:
                merged_meta['setBonuses'] = multiboard.normalize_set_bonuses(incoming.get('setBonuses'), tile_count)
            except ValueError as e:
                return jsonify({'error': str(e)}), 400
        teams = merged_meta.get('teams') or {}
        if not isinstance(teams, dict) or any(not isinstance(v, list) for v in teams.values()):
            return jsonify({'error': 'Teams must map a team name to a list of players'}), 400
        seen = {}
        for team, members in teams.items():
            for member in members:
                if member in seen and seen[member] != team:
                    return jsonify({'error': f'{member} is on both "{seen[member]}" and "{team}"'}), 400
                seen[member] = team

        meta_fields = {k: merged_meta[k] for k in multiboard.BOARD_META_KEYS
                       if k in merged_meta and k not in ('board_id', 'adjustments')}
        meta_fields['event_id'] = event_id

        if board_id == MAIN_ID:
            if not current:
                return jsonify({'error': 'Main board does not exist yet'}), 404
            resize = _resize_fields(collections, MAIN_ID, incoming, data)
            if isinstance(resize, tuple):
                return resize
            collections['bingo'].update_one({'type': 'current_board'}, {'$set': {**meta_fields, **resize}})
            return jsonify({'success': True, 'board': get_board(collections, MAIN_ID)['meta']})

        if creating:
            board_id = _unique_id(existing_ids, _slug(name))
            source = None
            if data.get('copyFrom'):
                source = load_bingo_data(tenant_id, data['copyFrom'])
            if source:
                doc = {k: v for k, v in source.items()
                       if k not in multiboard.BOARD_META_KEYS and k not in ('itemProgress', 'captures')}
                # The board's design carries over (tile numbers are unchanged); modifiers are dated, so they don't.
                for design_key in ('duplicateDecay', 'setBonuses', 'lineReset'):
                    if design_key in source and design_key not in incoming:
                        meta_fields[design_key] = source[design_key]
                doc['tiles'] = []
                for tile in source.get('tiles', []):
                    fresh = {k: v for k, v in tile.items()
                             if k not in ('completedBy', 'completedAt', 'itemProgress', 'completedMult', 'dupMults',
                                          'ruleProgress', 'repeatProgress')}
                    fresh['completedBy'] = []
                    fresh['completedAt'] = {}
                    doc['tiles'].append(fresh)
                doc['completions'] = {}
            else:
                size = int(incoming.get('boardSize') or 5)
                if size < 2 or size > 12:
                    return jsonify({'error': 'Board size must be between 2 and 12'}), 400
                doc = _blank_board(size)
            doc.update(meta_fields)
            doc['type'] = 'board'
            doc['board_id'] = board_id
            collections['bingo'].insert_one(doc)
        else:
            resize = _resize_fields(collections, board_id, incoming, data)
            if isinstance(resize, tuple):
                return resize
            collections['bingo'].update_one({'type': 'board', 'board_id': board_id}, {'$set': {**meta_fields, **resize}})

        return jsonify({'success': True, 'board': get_board(collections, board_id)['meta']})
    except Exception as e:
        print(f"[X] Error saving board: {e}")
        return jsonify({'error': str(e)}), 500


def _leaderboard_scope_boards(collections, scope):
    """
    Resolve a scope string to (label, [(board_doc, meta), ...], is_combined). Scopes:
      board:<id>           one board
      event:<id>           every board in that event that counts toward its combined leaderboard
      boards:<id>,<id>...  an explicit set (ad-hoc combination)
    """
    kind, _, value = (scope or f'board:{MAIN_ID}').partition(':')
    hidden = set() if _can_see_drafts() else draft_board_ids(collections)
    if kind == 'board':
        board = get_board(collections, value or MAIN_ID)
        if board and board['meta']['board_id'] in hidden:
            board = None
        return (board['meta']['name'], [(board, board['meta'])], False) if board else (None, [], False)
    if kind == 'event':
        event = get_event(collections, value or MAIN_ID)
        if not event:
            return None, [], True
        boards = [b for b in list_boards(collections, event_id=event['event_id'], include_tiles=True)
                  if b['meta']['inCombined'] and b['meta']['board_id'] not in hidden]
        return event['eventName'], [(b, b['meta']) for b in boards], True
    if kind == 'boards':
        boards = [get_board(collections, bid) for bid in value.split(',') if bid]
        boards = [b for b in boards if b and b['meta']['board_id'] not in hidden]
        return 'Selected boards', [(b, b['meta']) for b in boards], True
    return None, [], False


def _scope_windows(collections, scope):
    """
    Resolve an analytics scope to (label, merged [(start, end), ...] naive-UTC windows), or (None, None) when the
    scope is "all"/absent. Overlapping windows are merged so a drop made while two boards run is only ever
    counted once. Scopes:
      all | board:<id> | event:<id> | boards:<id>,<id>... | range:<start>,<end>
    """
    if not scope or scope == 'all':
        return None, None
    kind, _, value = scope.partition(':')
    if kind == 'range':
        start, _, end = value.partition(',')
        s_dt, e_dt = multiboard.parse_iso_utc(start), multiboard.parse_iso_utc(end)
        if not s_dt and not e_dt:
            raise ValueError('range needs a start and/or end date')
        return 'Custom range', [(s_dt, e_dt)]

    events = {e['event_id']: e for e in list_events(collections)}
    if kind == 'event':
        event = events.get(value or MAIN_ID)
        if not event:
            raise ValueError('Unknown event')
        boards = [b for b in list_boards(collections, event_id=event['event_id']) if b['meta']['inCombined']]
        windows = [multiboard.board_window(b['meta'], event) for b in boards]
        if not windows:
            windows = [(multiboard.parse_iso_utc(event['startDate']), multiboard.parse_iso_utc(event['endDate']))]
        return event['eventName'], multiboard.merge_windows(windows)
    if kind in ('board', 'boards'):
        ids = [v for v in value.split(',') if v] or [MAIN_ID]
        windows, names = [], []
        for board_id in ids:
            board = get_board(collections, board_id)
            if not board:
                raise ValueError(f'Unknown board "{board_id}"')
            event = events.get(board['meta']['event_id'])
            windows.append(multiboard.board_window(board['meta'], event))
            names.append(board['meta']['name'])
        return ', '.join(names), multiboard.merge_windows(windows)
    raise ValueError(f'Unknown scope "{scope}"')


def _scope_timestamp_query(windows, field='timestamp'):
    """Mongo filter for "inside any of these windows". Empty filter when windows is None (all time)."""
    if windows is None:
        return {}
    clauses = []
    for start, end in windows:
        bounds = {}
        if start:
            bounds['$gte'] = start
        if end:
            bounds['$lte'] = end
        clauses.append({field: bounds} if bounds else {})
    if any(not c for c in clauses):
        return {}
    return clauses[0] if len(clauses) == 1 else {'$or': clauses}


def _request_scope_query(collections):
    """Timestamp filter for the request's ?scope=, or {} (and no error) when it isn't given."""
    scope = request.args.get('scope')
    if not scope:
        return {}
    _, windows = _scope_windows(collections, scope)
    return _scope_timestamp_query(windows)


@app.route('/scope/windows', methods=['GET'])
@limiter.limit("120 per minute")
def get_scope_windows():
    """What dates a scope covers - lets the page label analytics and know when a scope has no end yet."""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    try:
        _, collections = _read_collections()
        label, windows = _scope_windows(collections, request.args.get('scope'))
        return jsonify({
            'label': label or 'All time',
            'windows': None if windows is None else [
                {'start': w[0].isoformat() + 'Z' if w[0] else None, 'end': w[1].isoformat() + 'Z' if w[1] else None}
                for w in windows],
        })
    except ValueError as e:
        return jsonify({'error': str(e)}), 400
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/leaderboard', methods=['GET'])
@limiter.limit("120 per minute")
def get_leaderboard():
    """
    Ranked standings for a scope (see _leaderboard_scope_boards). A single team-mode board ranks teams; anything
    combined ranks players, summing each board's own points times the board's weight.
    """
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    try:
        _, collections = _read_collections()
        label, boards, is_combined = _leaderboard_scope_boards(collections, request.args.get('scope'))
        if not boards:
            return jsonify({'error': 'Nothing to rank for that scope'}), 404
        if is_combined:
            rows = multiboard.combined_leaderboard(boards)
        else:
            board, meta = boards[0]
            rows = multiboard.board_leaderboard(board, meta)
        return jsonify({
            'label': label,
            'combined': is_combined,
            'teamMode': (not is_combined) and boards[0][1]['teamMode'],
            'boards': [{'board_id': m['board_id'], 'name': m['name'], 'weight': m['weight']} for _, m in boards],
            'rows': rows,
        })
    except Exception as e:
        return jsonify({'error': str(e)}), 500


# ============================================
# EVENT RECAP + ARCHIVE
# ============================================

# A handful of Dink's NPC source names don't reduce to their WiseOldMan boss
# key under the generic normalization below (WOM drops a leading "Barrows
# Chest(s)" down to "barrows_chests" but Dink's source text varies) — mapped
# by hand rather than guessed, since a wrong guess would attribute KC to the
# wrong boss instead of just skipping it.
BOSS_NAME_ALIASES = {
    'barrows': 'barrows_chests',
    'barrows_chest': 'barrows_chests',
    'hydra': 'alchemical_hydra',
}


def _load_notable_item_names():
    """
    Item names (lowercase) from gear-data/boss-unique-items.json - the
    curated "is this actually the chase drop" list also used by gear
    tracking. A drop having a droprate Dink will show (e.g. Muspah's Frozen
    cache, Duke's Frozen tablet) doesn't mean it's the item people grind the
    boss for, so the luck badges only count items on this list rather than
    anything with a rarity_1_in.
    """
    path = os.path.join(os.path.dirname(__file__), 'gear-data', 'boss-unique-items.json')
    try:
        with open(path, encoding='utf-8') as f:
            items = json.load(f)
        return {name for name, info in items.items() if info.get('_notable', True)}
    except (OSError, json.JSONDecodeError) as e:
        print(f"[!] Could not load boss-unique-items.json for luck badges: {e}")
        return set()


NOTABLE_ITEM_NAMES = _load_notable_item_names()


def _strip_uncharged(name):
    """'Eye of ayak (uncharged)' -> 'Eye of ayak'. The game names some drops with this suffix; board tiles
    and the curated unique-item list use the plain name."""
    n = (name or '').strip()
    return n[:-len(' (uncharged)')].rstrip() if n.lower().endswith(' (uncharged)') else n


def _same_item(a, b):
    """Case-insensitive item-name match that ignores a trailing '(uncharged)' on either side."""
    a, b = (a or '').strip().lower(), (b or '').strip().lower()
    return a == b or _strip_uncharged(a) == _strip_uncharged(b)


def _notable_name(name):
    """The curated-list spelling of a dropped item's name, or its own lowercase name when not curated."""
    n = (name or '').strip()
    if n.lower() in NOTABLE_ITEM_NAMES:
        return n
    stripped = _strip_uncharged(n)
    return stripped if stripped.lower() in NOTABLE_ITEM_NAMES else n


def _load_notable_item_sources():
    """
    item_name (lowercase) -> curated boss/source string from
    boss-unique-items.json. Collection Log embeds don't always carry a
    Source field (Dink omits it when it can't resolve the kill itself, e.g.
    BigNumLock's Araxyte fang/venom sack), leaving that history doc's
    source blank even though the item is only ever droppable by one boss.
    Used as a fallback boss lookup so a genuinely notable drop isn't
    silently excluded from the luck badges just because Dink's message
    happened to omit the field.
    """
    path = os.path.join(os.path.dirname(__file__), 'gear-data', 'boss-unique-items.json')
    try:
        with open(path, encoding='utf-8') as f:
            items = json.load(f)
        return {name: info['source'] for name, info in items.items() if info.get('source')}
    except (OSError, json.JSONDecodeError) as e:
        print(f"[!] Could not load boss-unique-items.json for source fallback: {e}")
        return {}


def _load_ambiguous_source_items():
    """
    Item names (lowercase) flagged _ambiguous_source: true - a curated
    "source" boss that's real for live Dink drops (which carry their own
    verified per-drop source) but not safe to trust blind for the All Time
    collection-log boost, which has no per-drop source at all. e.g. Granite
    maul's curated source is Grotesque Guardians, but it's also dropped by
    ordinary Gargoyles - a collection log total can't tell which one a copy
    came from, so compute_luck_breakdown excludes these from that boost
    specifically rather than silently crediting the wrong boss.
    """
    path = os.path.join(os.path.dirname(__file__), 'gear-data', 'boss-unique-items.json')
    try:
        with open(path, encoding='utf-8') as f:
            items = json.load(f)
        return {name for name, info in items.items() if info.get('_ambiguous_source')}
    except (OSError, json.JSONDecodeError) as e:
        print(f"[!] Could not load boss-unique-items.json for ambiguous-source list: {e}")
        return set()


def _load_quantity_per_drop():
    """
    {item_lower: n} for curated items that drop as a stack of n in a single
    drop (_quantity_per_drop in boss-unique-items.json, e.g. Hueycoatl hide
    x3). A live Dink record is one record per drop regardless of stack size,
    but the collection log counts items RECEIVED - so its quantity has to be
    divided by this to get a drop count comparable to everything else.
    """
    path = os.path.join(os.path.dirname(__file__), 'gear-data', 'boss-unique-items.json')
    try:
        with open(path, encoding='utf-8') as f:
            items = json.load(f)
        return {name: info['_quantity_per_drop'] for name, info in items.items() if info.get('_quantity_per_drop', 1) > 1}
    except (OSError, json.JSONDecodeError) as e:
        print(f"[!] Could not load boss-unique-items.json for quantity-per-drop list: {e}")
        return {}


NOTABLE_ITEM_SOURCES = _load_notable_item_sources()
AMBIGUOUS_SOURCE_ITEMS = _load_ambiguous_source_items()
QUANTITY_PER_DROP = _load_quantity_per_drop()


def _split_multi_boss_source(source, player_kc):
    """
    For a curated source naming several bosses (e.g. "Callisto/Artio" or
    "General Graardor/Commander Zilyana/Kree'arra/K'ril Tsutsaroth"), pick
    whichever of those specific bosses this player has more KC at - a
    reasonable signal for which one a given copy most likely came from,
    since splitting time close to evenly between two+ such bosses is rare.
    Returns None if source isn't multi-boss, or the player has no KC at
    any named candidate (nothing to disambiguate with).
    """
    if '/' not in source:
        return None
    candidates = [c for c in (normalize_boss_name(p) for p in re.split(r'\s*/\s*', source)) if c]
    if not candidates:
        return None
    best = max(candidates, key=lambda c: player_kc.get(c, 0))
    return best if player_kc.get(best, 0) > 0 else None


def _boss_key_for_drop(d, item_name, player_kc=None):
    """
    Resolve a history doc to a boss key. Dink's own per-drop source field
    is always tried first and wins when present (it reports the specific
    NPC actually killed, e.g. "Dagannoth Rex") - the curated item source
    in NOTABLE_ITEM_SOURCES is only a fallback for when that field is
    blank. If that curated source names several bosses (a shared item like
    Crystal weapon seed) and player_kc is given, it's split the same way
    the All Time collection-log boost is (see _split_multi_boss_source).
    Without player_kc - e.g. seeding boss_item_rarity from every player's
    history at once, where there's no single player to disambiguate for -
    a multi-boss source just won't resolve to one specific key.
    """
    boss_key = normalize_boss_name(d.get('source'))
    if boss_key:
        return boss_key
    source = NOTABLE_ITEM_SOURCES.get(item_name.lower()) or ''
    if player_kc is not None and '/' in source:
        return _split_multi_boss_source(source, player_kc)
    return normalize_boss_name(source)


def _load_boss_drop_rates():
    """
    Per-boss real droprates scraped from the OSRS Wiki (see
    scrape_boss_drop_rates.py) - {boss_key: {item_lower: rarity_1_in}}.
    Used as the preferred source for the luck badges' "expected" baseline,
    since it covers a boss even when nobody on the team has pulled its
    notable item live through Dink yet. Not auto-refreshed; re-run the
    scraper by hand when boss-unique-items.json changes.
    """
    path = os.path.join(os.path.dirname(__file__), 'gear-data', 'boss-drop-rates.json')
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        print(f"[!] Could not load boss-drop-rates.json for luck badges: {e}")
        return {}


BOSS_DROP_RATES = _load_boss_drop_rates()


def normalize_boss_name(name):
    """
    Best-effort reduction of a free-text NPC/source name (as Dink sends it,
    e.g. "K'ril Tsutsaroth", "The Nightmare") to the snake_case boss key
    WiseOldMan uses (e.g. "kril_tsutsaroth", "nightmare"). Used only to join
    drop history to KC-gained-per-boss for the recap's luck badges — a name
    that doesn't resolve to a known boss key just fails the lookup later and
    is excluded from that calculation, rather than being misattributed.
    """
    if not name:
        return None
    slug = name.strip().lower()
    slug = slug.replace("'", '')
    slug = re.sub(r'^the\s+', '', slug)
    slug = re.sub(r'[^a-z0-9]+', '_', slug).strip('_')
    return BOSS_NAME_ALIASES.get(slug, slug)


def _dedupe_drops_for_recap(docs, window_seconds=60):
    """
    Loot Drop and Collection Log are two separate Discord messages - and two
    separate history documents - for the same real pickup, arriving up to
    ~60s apart. Ports js/app.js's dedupeDropsForAnalytics so the recap's own
    server-side stats (drop counts, GP totals, rarest drop, luck badges)
    don't double-count a drop just because it exists in both forms, merging
    together whichever fields each twin happens to carry.
    """
    by_player = {}
    for d in docs:
        by_player.setdefault(d.get('player'), []).append(d)

    result = []
    for player_docs in by_player.values():
        player_docs.sort(key=lambda d: d.get('timestamp') or datetime.min)
        kept = []
        for d in player_docs:
            match = next((
                k for k in kept
                if k.get('item') == d.get('item') and k.get('timestamp') and d.get('timestamp')
                and abs((k['timestamp'] - d['timestamp']).total_seconds()) <= window_seconds
            ), None)
            if match:
                if not match.get('value') and d.get('value'):
                    match['value'] = d['value']
                    match['value_string'] = d.get('value_string')
                if not match.get('quantity') and d.get('quantity'):
                    match['quantity'] = d['quantity']
                if not match.get('source') and d.get('source'):
                    match['source'] = d['source']
                if not match.get('rarity_1_in') and d.get('rarity_1_in'):
                    match['rarity_1_in'] = d['rarity_1_in']
                    match['rarity'] = d.get('rarity')
            else:
                kept.append(dict(d))
        result.extend(kept)
    return result


def compute_luck_breakdown(collections, start_date, end_date, all_time=False, kc_gained_override=None):
    """
    Expected-vs-actual notable drops per player per boss. Backs both the
    Event Recap's tiny_violin/silver_spoon badges (compute_event_recap below
    just needs the final luck_score) and the live Luck tab (which also needs
    the full per-boss expected/actual/diff rows).

    By default this is scoped to the given event window: KC from the
    WOM-authoritative gained_cache, actual drops from history between
    start_date/end_date. With all_time=True it instead compares each
    player's TOTAL account KC per boss (same source as /kc/all) against
    ALL-TIME notable drops, ignoring start_date/end_date entirely - this
    backs the Luck tab's "All Time" toggle, mirroring how Effort/Boss
    Contribution already have their own Current Bingo vs. All Time modes.
    All Time's "actual" side also pulls from collection_log_cache (see
    fetch_groupironmen_collection_log) to cover real drops from before
    Dink was installed, which drop history alone can't have.

    Returns {player: {'luck_score': kills, 'bosses': [
        {'boss': display name, 'kc_gained': int, 'expected': float, 'actual': int,
         'diff': kills, 'items': [{'item', 'rarity_1_in', 'expected', 'actual', 'diff'}]}
    ]}} - scores are in kills ahead (+) / behind (-) drop rate, see the
    scoring loop below. A player only appears if they have KC at a boss the team also has
    a known droprate for; bosses with no usable droprate are simply omitted
    rather than guessed at.
    """
    match_query = {}
    if not all_time:
        if start_date:
            match_query.setdefault('timestamp', {})['$gte'] = datetime.fromisoformat(start_date.replace('Z', '+00:00'))
        if end_date:
            match_query.setdefault('timestamp', {})['$lte'] = datetime.fromisoformat(end_date.replace('Z', '+00:00'))

    # Per-boss droprates, built from ALL-TIME history (see compute_event_recap
    # for why) - wiki-scraped rates first, Dink-observed all-time rates fill gaps.
    boss_item_rarity = {boss_key: dict(items) for boss_key, items in BOSS_DROP_RATES.items()}
    for d in _dedupe_drops_for_recap(list(collections['history'].find({}))):
        r1 = d.get('rarity_1_in')
        item_name = (d.get('item') or '').strip()
        item_name = _notable_name(item_name)
        if not r1 or item_name.lower() not in NOTABLE_ITEM_NAMES:
            continue
        boss_key = _boss_key_for_drop(d, item_name)
        if not boss_key:
            continue
        rates = boss_item_rarity.setdefault(boss_key, {})
        rates.setdefault(item_name.lower(), r1)

    # KC per player per boss - WOM-authoritative "gained since event start"
    # from gained_cache, or each player's latest total-KC snapshot (same
    # aggregation /kc/all uses) when all_time. Computed before the actual-
    # drops section below because the All Time collection-log supplement
    # needs it to disambiguate an item shared between two specific bosses.
    kc_by_boss = {}
    boss_display_names = {}  # boss_key -> the display name WOM/the snapshot uses
    if all_time:
        pipeline = [
            {'$sort': {'timestamp': -1}},
            {'$group': {'_id': '$player', 'latest_snapshot': {'$first': '$$ROOT'}}}
        ]
        for result in collections['kc'].aggregate(pipeline):
            snap_player = result['_id']
            boss_kcs = (result.get('latest_snapshot') or {}).get('bosses', {})
            player_bosses = {}
            for boss, kc in boss_kcs.items():
                if boss in WOM_EXCLUDED_BOSSES or not kc:
                    continue
                boss_key = normalize_boss_name(boss)
                if boss_key:
                    player_bosses[boss_key] = player_bosses.get(boss_key, 0) + kc
                    boss_display_names.setdefault(boss_key, boss)
            if player_bosses:
                kc_by_boss[snap_player] = player_bosses
    else:
        if kc_gained_override is not None:
            cached_docs = ({'player': pl, 'bosses': bosses} for pl, bosses in kc_gained_override.items())
        else:
            cached_docs = _gained_cache_docs(collections, start_date)
        for cached in cached_docs:
            snap_player = cached.get('player')
            boss_gains = cached.get('bosses', {})
            if not snap_player or not boss_gains:
                continue
            player_bosses = {}
            for boss, boss_gained in boss_gains.items():
                gained = boss_gained.get('gained', 0)
                if gained > 0:
                    boss_key = normalize_boss_name(boss)
                    if boss_key:
                        player_bosses[boss_key] = player_bosses.get(boss_key, 0) + gained
                        boss_display_names.setdefault(boss_key, boss)
            if player_bosses:
                kc_by_boss[snap_player] = player_bosses

    # All Time only: bosses WiseOldMan doesn't track (Tormented Demons, the gorillas, ...)
    # get their KC from the BingoLuckSync plugin's own counters (a collection log page
    # opened once, then kept current by NPC loot events). Only bosses with known
    # droprates are added, and only where WiseOldMan has no KC for that boss - the
    # plugin's counter advances per loot event and can drift, so it never overrules WOM.
    if all_time:
        for kc_doc in collections['plugin_kc'].find({}):
            player = kc_doc.get('player')
            if not player:
                continue
            for entry in kc_doc.get('counts') or []:
                boss_key = normalize_boss_name(entry.get('name'))
                if not boss_key or boss_key not in boss_item_rarity:
                    continue
                player_bosses = kc_by_boss.setdefault(player, {})
                if entry.get('kc', 0) > 0 and boss_key not in player_bosses:
                    player_bosses[boss_key] = entry['kc']
                    boss_display_names.setdefault(boss_key, entry['name'])

    # Event window: the same plugin-only bosses, counted from each player's first plugin snapshot
    # inside the window (the baseline) to their latest count. Approximate by design - kills before a
    # player's first sync are unknown - so only drops dated after that baseline count (see below),
    # otherwise an earlier drop would be credited with none of the kills that produced it.
    plugin_since = {}  # (player, boss_key) -> baseline datetime
    if not all_time:
        window_start = datetime.fromisoformat(start_date.replace('Z', '+00:00')) if start_date else None
        window_start = window_start.replace(tzinfo=None) if window_start else None
        window_end = _parse_iso_utc(end_date)
        window_over = bool(window_end) and window_end < datetime.utcnow()  # finished: count to its end, not to now
        for kc_doc in collections['plugin_kc'].find({}):
            player = kc_doc.get('player')
            if not player:
                continue
            snap_query = {'player': player}
            bounds = {}
            if window_start:
                bounds['$gte'] = window_start
            if window_over:
                bounds['$lte'] = window_end
            if bounds:
                snap_query['timestamp'] = bounds
            snapshots = list(collections['plugin_kc_history'].find(snap_query, sort=[('timestamp', 1)]))
            if not snapshots:
                continue
            for entry in kc_doc.get('counts') or []:
                boss_key = normalize_boss_name(entry.get('name'))
                if not boss_key or boss_key not in boss_item_rarity:
                    continue
                player_bosses = kc_by_boss.setdefault(player, {})
                if boss_key in player_bosses:
                    continue  # WiseOldMan has this boss and stays authoritative
                # Baseline = the first snapshot that actually contains this boss. If the first snapshot
                # lacked it, treating its count as 0 would credit the whole lifetime counter as
                # in-window kills while ignoring every drop before the baseline date.
                baseline = next((s for s in snapshots
                                 if any(isinstance(c, dict) and c.get('name') == entry.get('name') for c in s.get('counts') or [])), None)
                if not baseline:
                    continue
                base_kc = next(c.get('kc', 0) for c in baseline['counts'] if isinstance(c, dict) and c.get('name') == entry.get('name'))
                end_kc = entry.get('kc', 0)
                if window_over:
                    # Latest count at or before the window's end, not today's.
                    last = next((s for s in reversed(snapshots)
                                 if any(isinstance(c, dict) and c.get('name') == entry.get('name') for c in s.get('counts') or [])), None)
                    end_kc = next((c.get('kc', 0) for c in (last or baseline)['counts']
                                   if isinstance(c, dict) and c.get('name') == entry.get('name')), base_kc)
                gained = end_kc - base_kc
                if gained > 0:
                    player_bosses[boss_key] = gained
                    boss_display_names.setdefault(boss_key, entry['name'])
                    plugin_since[(player, boss_key)] = baseline['timestamp']

    # Actual notable drops, per player per boss per item - event-windowed,
    # or every drop on record when all_time (match_query is {} in that
    # case). Tracked per item rather than summed straight to a boss total
    # so the All Time collection-log supplement below can raise one item's
    # count without clobbering a different notable item at the same boss.
    player_boss_item_notable = {}  # player -> {boss_key: {item_name_lower: count}}
    window_drops = _dedupe_drops_for_recap(list(collections['history'].find(match_query)))
    for d in window_drops:
        player = d.get('player')
        if not player:
            continue
        item_name = _notable_name((d.get('item') or '').strip())
        item_key = item_name.lower()
        if item_key not in NOTABLE_ITEM_NAMES:
            continue
        boss_key = _boss_key_for_drop(d, item_name, player_kc=kc_by_boss.get(player, {}))
        if not boss_key:
            continue
        since = plugin_since.get((player, boss_key))
        drop_ts = d.get('timestamp')
        if since and isinstance(drop_ts, datetime) and drop_ts.replace(tzinfo=None) < since:
            continue  # before this boss's tracking started for the player
        per_boss = player_boss_item_notable.setdefault(player, {}).setdefault(boss_key, {})
        per_boss[item_key] = per_boss.get(item_key, 0) + 1

    # All Time only: groupiron.men's collection log (see
    # fetch_groupironmen_collection_log) covers real drops from before Dink
    # was installed, which Dink's own history can never have. It carries no
    # timestamp or per-drop source though, so attribution falls back to the
    # curated source: a single-boss source resolves directly; a source
    # naming several bosses (e.g. "The Gauntlet / Corrupted Gauntlet") goes
    # to whichever of those specific bosses this player has more KC at -
    # people who split time close to evenly between two such modes are
    # rare, so this is a reasonable signal, not a guess from nothing. An
    # item flagged _ambiguous_source (shared with a monster outside this
    # set entirely, e.g. Granite maul/Gargoyles) is skipped rather than
    # guessed at either way. This only ever RAISES an item's count to what's
    # actually logged - it can't lower a count Dink already captured, and
    # never double-counts since it's a max() against the same per-item slot.
    if all_time:
        # Both the groupiron.men cache and the plugin's own pages (which carry exact
        # quantities per page) raise an item's count to what's logged; the max()
        # below means overlap between them can't double count.
        cl_sources = [(d.get('player'), d.get('items', {})) for d in collections['collection_log_cache'].find({})]
        plugin_owned = {}
        for page_doc in collections['plugin_clog'].find({}):
            for it in page_doc.get('items') or []:
                if it.get('obtained') and it.get('quantity', 0) > 0:
                    per_player = plugin_owned.setdefault(page_doc.get('player'), {})
                    per_player[it['name']] = max(per_player.get(it['name'], 0), it['quantity'])
        cl_sources.extend(plugin_owned.items())
        for player, owned in cl_sources:
            if not player or not owned:
                continue
            player_kc = kc_by_boss.get(player, {})
            for item_name, qty in owned.items():
                item_key = _notable_name(item_name).lower()
                if item_key not in NOTABLE_ITEM_NAMES or not qty or item_key in AMBIGUOUS_SOURCE_ITEMS:
                    continue
                source = NOTABLE_ITEM_SOURCES.get(item_key) or ''
                boss_key = _split_multi_boss_source(source, player_kc) if '/' in source else normalize_boss_name(source)
                if not boss_key:
                    continue
                qty = -(-qty // QUANTITY_PER_DROP.get(item_key, 1))  # ceil: items received -> drops
                per_boss = player_boss_item_notable.setdefault(player, {}).setdefault(boss_key, {})
                if qty > per_boss.get(item_key, 0):
                    per_boss[item_key] = qty

    # Scored per item in "kills": each drop is worth its own 1-in-X, so
    # (actual - expected) * rate = how many kills ahead of (or behind) rate
    # that item is. A 1/400 drop therefore counts 8x a 1/50 one, rather than
    # every notable drop counting the same 1. Still averages to zero for a
    # player with exactly normal luck.
    breakdown = {}
    for player, boss_kc in kc_by_boss.items():
        total = 0.0
        bosses_out = []
        for boss_key, kc in boss_kc.items():
            rates = boss_item_rarity.get(boss_key)
            if not rates:
                continue
            got = dict(player_boss_item_notable.get(player, {}).get(boss_key, {}))
            # Anti-duplicate bosses (scrape_boss_drop_rates.py's
            # ANTI_DUP_COMBINED_RATES) carry one combined "any X unique" rate
            # instead of per-piece ones - every piece counts toward that.
            combined = next((k for k in rates if k.startswith('any ')), None)
            if combined:
                got = {combined: sum(got.values())}
            items_out = []
            boss_kills = 0.0
            for item, rate in rates.items():
                expected = kc / rate
                actual = got.pop(item, 0)
                kills = (actual - expected) * rate
                boss_kills += kills
                items_out.append({
                    'item': item,
                    'rarity_1_in': rate,
                    'expected': round(expected, 3),
                    'actual': actual,
                    'diff': round(kills),
                })
            total += boss_kills
            items_out.sort(key=lambda i: i['diff'])
            bosses_out.append({
                'boss': boss_display_names.get(boss_key, boss_key.replace('_', ' ').title()),
                'kc_gained': kc,
                'expected': round(sum(i['expected'] for i in items_out), 3),
                'actual': sum(i['actual'] for i in items_out),
                'diff': round(boss_kills),
                'items': items_out,
                **({'tracked_since': plugin_since[(player, boss_key)].isoformat()} if (player, boss_key) in plugin_since else {}),
            })
        if bosses_out:
            bosses_out.sort(key=lambda b: b['diff'])
            breakdown[player] = {'luck_score': round(total), 'bosses': bosses_out}

    # Doom of Mokhaiotl from exact per-level delve completions (see doom_luck.py). The hiscores only count
    # deep delves and the old row used the lowest unique rates, so for anyone whose plugin has read the
    # delve scoreboard this replaces that row. In an event window the delve counts are treated as all
    # having happened inside it (see doom_luck.compute_doom_luck) and the actual drops are the window's.
    doom_actual = {p: boss_items.get('doom_of_mokhaiotl', {}) for p, boss_items in player_boss_item_notable.items()}
    doom_start = doom_end = None
    if not all_time:
        doom_start = _parse_iso_utc(start_date)
        doom_end = _parse_iso_utc(end_date)
    for player, info in compute_doom_luck(collections, doom_actual, use_clog=all_time,
                                          start=doom_start, end=doom_end).items():
        entry = breakdown.setdefault(player, {'luck_score': 0, 'bosses': []})
        for old in [b for b in entry['bosses'] if normalize_boss_name(b['boss']) == 'doom_of_mokhaiotl']:
            entry['bosses'].remove(old)
            entry['luck_score'] -= old['diff']
        entry['bosses'].append({
            'boss': 'Doom of Mokhaiotl',
            'kc_gained': info['completions'],
            'expected': info['expected_uniques'],
            'actual': info['actual_uniques'],
            'diff': info['luck_kills'],
            'items': info['items'],
            'basis': 'delves',
            'delve_levels': info['levels'],
            'delves_past_8': info['past8'],
        })
        entry['luck_score'] += info['luck_kills']
        entry['bosses'].sort(key=lambda b: b['diff'])

    # CoX / ToB / ToA from the RuneLite plugin's raid reports and old raid screenshots (see
    # raid_luck.py); they have no WiseOldMan-based rows, so this can't double count.
    #   All Time: lifetime where enough of a player's raids are known, otherwise just the raids
    #             since their plugin first synced ('basis' says which, 'coverage' how complete).
    #   Event:    raids completed inside the event window vs uniques in that window's drop history.
    raid_info = None
    if all_time:
        raid_info = compute_raid_luck(collections)
    elif start_date or end_date:
        raid_info = compute_raid_luck_event(
            collections,
            datetime.fromisoformat(start_date.replace('Z', '+00:00')).timestamp() if start_date else 0,
            datetime.fromisoformat(end_date.replace('Z', '+00:00')).timestamp() if end_date else 4102444800,  # 2100
            window_drops)
    if raid_info:
        raid_names = {'COX': 'Chambers of Xeric', 'TOB': 'Theatre of Blood', 'TOA': 'Tombs of Amascut'}
        for player, raids in raid_info.items():
            entry = breakdown.setdefault(player, {'luck_score': 0, 'bosses': []})
            for raid, info in raids.items():
                row = {
                    'boss': raid_names[raid],
                    'kc_gained': info.get('kc', info['raids_scored']),
                    'expected': info['expected_uniques'],
                    'actual': info['actual_uniques'],
                    'diff': info['luck_kills'],
                    'items': info['items'],
                    'basis': info['basis'],
                    'unscored_raids': info['unscored'],
                    'modes': info.get('modes', []),
                }
                if 'coverage' in info:
                    row['coverage'] = info['coverage']
                    row['uncovered_modes'] = info['uncovered_modes']
                entry['bosses'].append(row)
                entry['luck_score'] += info['luck_kills']
            entry['bosses'].sort(key=lambda b: b['diff'])

    return breakdown


# Time-of-day / day-of-week badges (Night Owl, Weekend/Weekday Warrior) need a wall-clock timezone,
# and drop timestamps are stored in UTC. Defaults to the UK; override with the RECAP_TIMEZONE env var.
try:
    from zoneinfo import ZoneInfo
    RECAP_TZ = ZoneInfo(os.environ.get('RECAP_TIMEZONE', 'Europe/London'))
except Exception:
    RECAP_TZ = timezone.utc

RECAP_NIGHT_HOURS = range(0, 6)   # 00:00-05:59 local time counts as "late hours"
RECAP_MIN_DROPS_FOR_DAY_BADGES = 10   # Weekend/Weekday Warrior compare shares, so need a real sample


def _local_dt(ts):
    """Naive-UTC datetime (how Mongo hands timestamps back) -> aware datetime in RECAP_TZ."""
    return ts.replace(tzinfo=timezone.utc).astimezone(RECAP_TZ)


def _max_in_window(times, hours=24):
    """Largest number of datetimes falling inside any rolling window of `hours` (timezone-independent)."""
    times = sorted(times)
    best, lo = 0, 0
    for hi, t in enumerate(times):
        while (t - times[lo]).total_seconds() > hours * 3600:
            lo += 1
        best = max(best, hi - lo + 1)
    return best


def _top_players(values, minimum=1):
    """{player: number} -> set of the player(s) tied on the highest value, or empty if nobody reaches `minimum`."""
    top = max(values.values(), default=0)
    return {p for p, v in values.items() if top >= minimum and v == top}


def _attach_places(recap):
    """
    Adds, to every player's recap: `place` (rank by points, ties share a place - same rule as
    _rank_leaderboard), `gp_rank` (rank by GP looted, ties share) and `field_size`. The recap card shows
    the points place big and uses the GP rank to pick its joke about the GP total.
    """
    n = len(recap)
    for r in recap.values():
        pts, gp = r.get('points', 0), r.get('gp_total', 0)
        r['place'] = 1 + sum(1 for o in recap.values() if o.get('points', 0) > pts)
        r['gp_rank'] = 1 + sum(1 for o in recap.values() if o.get('gp_total', 0) > gp)
        r['field_size'] = n
    return recap


def compute_event_recap(collections, start_date, end_date, board_doc=None):
    """
    Compute per-player recap stats + team-wide superlative badges for the given
    event window. Mirrors the client-side scoring in js/app.js's
    updatePlayerStats()/checkLineCompletion() (tile value + line bonuses) so
    "points"/MVP match the live leaderboard. Used for both the live
    /event/recap endpoint and frozen /event/archive snapshots.
    Returns {player_name: {...stats, badges: [...]}}.
    """
    board = board_doc if board_doc is not None else (collections['bingo'].find_one({'type': 'current_board'}) or {})
    tiles = board.get('tiles', [])
    board_size = board.get('boardSize', 5)
    line_bonuses = board.get('lineBonuses', {}) or {}
    decay = multiboard.clean_decay(board.get('duplicateDecay'))

    def tile_at(row, col):
        idx = row * board_size + col
        return tiles[idx] if 0 <= idx < len(tiles) else {}

    # --- points: the same scorer the leaderboard uses (multipliers, duplicates, free squares, set bonuses,
    # banked lines), so the recap can never disagree with the standings ---
    board_meta = multiboard.normalize_board_meta({**board, 'teamMode': False})
    player_scores = {}
    for player, sc in multiboard.board_scores(board, board_meta).items():
        player_scores[player] = {
            'tiles': sc['tiles'], 'points': sc['points'],
            'bonus': round(sc['line_bonus'] + sc.get('set_bonus', 0), 2), 'lines': sc['lines'],
        }

    # --- first/last tile completed per player + event-wide earliest/latest (First Blood/Closer) ---
    first_last = {}
    event_earliest = None  # (iso, player)
    event_latest = None
    completion_times = {}   # player -> [naive-UTC datetimes], for Speed Demon / Last-Minute Hero
    lone_tiles = {}         # player -> tiles nobody else completed, for Lone Wolf
    banked = {}   # tile index -> [(player, completedAt)] for completions cleared by line capture
    for player, records in (board.get('captures') or {}).items():
        for record in records:
            for index, saved in (record.get('removed') or {}).items():
                banked.setdefault(int(index), []).append((player, saved.get('completedAt')))
    for index, tile in enumerate(tiles):
        completers = set(tile.get('completedBy') or []) | {player for player, _ in banked.get(index, [])}
        if len(completers) == 1:
            only = next(iter(completers))
            lone_tiles[only] = lone_tiles.get(only, 0) + 1
        first_item = (tile.get('items') or [None])[0]
        first_item_name = first_item.get('name') if isinstance(first_item, dict) else first_item
        title = tile.get('displayTitle') or first_item_name or 'a tile'
        for player, iso in list((tile.get('completedAt') or {}).items()) + banked.get(index, []):
            if not iso:
                continue
            done_at = _parse_iso_utc(iso)
            if done_at:
                completion_times.setdefault(player, []).append(done_at)
            entry = first_last.setdefault(player, {'first': iso, 'first_tile': title, 'first_item': first_item_name,
                                                   'last': iso, 'last_tile': title, 'last_item': first_item_name})
            if iso < entry['first']:
                entry['first'], entry['first_tile'], entry['first_item'] = iso, title, first_item_name
            if iso > entry['last']:
                entry['last'], entry['last_tile'], entry['last_item'] = iso, title, first_item_name
            if event_earliest is None or iso < event_earliest[0]:
                event_earliest = (iso, player)
            if event_latest is None or iso > event_latest[0]:
                event_latest = (iso, player)

    # --- drop history aggregation ---
    match_query = {}
    if start_date:
        match_query.setdefault('timestamp', {})['$gte'] = datetime.fromisoformat(start_date.replace('Z', '+00:00'))
    if end_date:
        match_query.setdefault('timestamp', {})['$lte'] = datetime.fromisoformat(end_date.replace('Z', '+00:00'))

    drop_stats = {}
    biggest_drop = None  # (value, player, item)
    for d in _dedupe_drops_for_recap(list(collections['history'].find(match_query))):
        player = d.get('player')
        if not player:
            continue
        stats = drop_stats.setdefault(player, {
            'drop_count': 0, 'gp_total': 0, 'days': set(), 'most_valuable': None, 'rarest_drop': None,
            'night': 0, 'weekend': 0, 'weekday': 0, 'top': {}, 'rare': {}
        })
        stats['drop_count'] += 1
        value = d.get('value', 0) or 0
        stats['gp_total'] += value
        ts = d.get('timestamp')
        if isinstance(ts, datetime):
            stats['days'].add(ts.date().isoformat())
            local = _local_dt(ts)
            if local.hour in RECAP_NIGHT_HOURS:
                stats['night'] += 1
            stats['weekend' if local.weekday() >= 5 else 'weekday'] += 1
        if value > 0 and (stats['most_valuable'] is None or value > stats['most_valuable'][0]):
            stats['most_valuable'] = (value, d.get('item'))
        if value > 0 and (biggest_drop is None or value > biggest_drop[0]):
            biggest_drop = (value, player, d.get('item'))
        if value > 0 and d.get('item'):
            # one row per item (best single value + times received), for the story's top 5
            row = stats['top'].setdefault(d['item'], {'item': d['item'], 'value': 0, 'count': 0})
            row['value'] = max(row['value'], value)
            row['count'] += 1

        # A drop can carry a rarity_1_in Dink happens to show without being the
        # actual chase item for that boss (e.g. Muspah's Frozen cache, Duke's
        # Frozen tablet) - only count it as "notable" if it's on the curated
        # boss-unique-items list, so neither the Rarest Drop badge nor the luck
        # badges below can be swayed by a common item that happens to have odds.
        r1 = d.get('rarity_1_in')
        item_name = (d.get('item') or '').strip()
        item_name = _notable_name(item_name)
        is_curated_item = item_name.lower() in NOTABLE_ITEM_NAMES
        if is_curated_item and r1 and (stats['rarest_drop'] is None or r1 > stats['rarest_drop'][0]):
            stats['rarest_drop'] = (r1, item_name, d.get('rarity'))
        if is_curated_item and r1:
            row = stats['rare'].setdefault(item_name.lower(), {'item': item_name, 'rarity_1_in': 0, 'count': 0})
            if r1 > row['rarity_1_in']:
                row['rarity_1_in'], row['rarity'] = r1, d.get('rarity')
            row['count'] += 1

    rarest_drop_overall = None  # (rarity_1_in, player)
    for player, stats in drop_stats.items():
        if stats['rarest_drop'] and (rarest_drop_overall is None or stats['rarest_drop'][0] > rarest_drop_overall[0]):
            rarest_drop_overall = (stats['rarest_drop'][0], player)

    # --- KC gained per player, from the WOM-authoritative gained_cache (see
    # fetch_wom_gained) rather than diffing our own 'start'/'current' KC
    # snapshots - that diff was unreliable (a boss missing from 'start'
    # entirely credited a player's whole lifetime KC as "gained", and a
    # late-captured 'start' snapshot could show 0 gained when real gains
    # happened before it was taken). ---
    kc_gained = {}
    bosses_killed = {}      # player -> number of different bosses with KC gained (Boss Hopper)
    top_single_boss = {}    # player -> most KC gained at any one boss (Specialist)
    # Bosses only the plugin counts (Tormented Demon, ...) are added on top, so these totals match the Effort tab.
    gained_by_player = {}
    for cached in _gained_cache_docs(collections, start_date):
        if cached.get('player'):
            gained_by_player[cached['player']] = {boss: bg.get('gained', 0)
                                                  for boss, bg in (cached.get('bosses') or {}).items()}
    plugin_extra = plugin_only_kc_gained(collections, _parse_iso_utc(start_date), _parse_iso_utc(end_date))
    for snap_player, extra in plugin_extra.items():
        gained_by_player.setdefault(snap_player, {}).update(extra)
    for snap_player, boss_gains in gained_by_player.items():
        gains = [gained for gained in boss_gains.values() if gained > 0]
        total_gained = sum(gains)
        if total_gained > 0:
            kc_gained[snap_player] = total_gained
            bosses_killed[snap_player] = len(gains)
            top_single_boss[snap_player] = max(gains)

    # --- luck score (tiny_violin/silver_spoon): expected-vs-actual notable
    # drops, per boss, summed per player. See compute_luck_breakdown, which
    # also backs the live Luck page's full per-boss breakdown.
    luck_breakdown = compute_luck_breakdown(collections, start_date, end_date)
    luck_score = {player: data['luck_score'] for player, data in luck_breakdown.items()}

    tiny_violin_player = None
    silver_spoon_player = None
    if len(luck_score) >= 2:
        tiny_violin_player = min(luck_score, key=luck_score.get)
        silver_spoon_player = max(luck_score, key=luck_score.get)

    # Dry Spell Survivor: the most kills at a single boss without one notable drop from it.
    dry_spell = {}
    for player, data in luck_breakdown.items():
        dry_spell[player] = max((b.get('kc_gained', 0) for b in data.get('bosses', []) if b.get('actual', 0) == 0),
                                default=0)

    roster = set(player_scores) | set(drop_stats) | set(kc_gained)

    # --- team-wide superlatives ---
    top_points = max((s['points'] for s in player_scores.values()), default=0)
    mvps = {p for p, s in player_scores.items() if top_points > 0 and s['points'] == top_points}

    top_days = max((len(s['days']) for s in drop_stats.values()), default=0)
    most_consistent = {p for p, s in drop_stats.items() if top_days > 0 and len(s['days']) == top_days}

    top_kc = max(kc_gained.values(), default=0)
    top_grinders = {p for p, v in kc_gained.items() if top_kc > 0 and v == top_kc}

    # --- badges added after the original nine; a tie shares the badge, like the originals ---
    completionists = _top_players({p: sc['tiles'] for p, sc in player_scores.items()})
    bingo_players = {p for p, sc in player_scores.items() if sc.get('lines', 0) >= 1}
    gold_hoarders = _top_players({p: st['gp_total'] for p, st in drop_stats.items()})
    boss_hoppers = _top_players(bosses_killed)
    specialists = _top_players(top_single_boss)
    end_dt = _parse_iso_utc(end_date)
    last_minute = _top_players({
        p: sum(1 for t in times if end_dt and t >= end_dt - timedelta(days=30))
        for p, times in completion_times.items()
    })
    speed_demons = _top_players({p: _max_in_window(times, hours=24 * 7) for p, times in completion_times.items()})
    lone_wolves = _top_players(lone_tiles)
    night_owls = _top_players({p: st['night'] for p, st in drop_stats.items()})
    dry_spellers = _top_players(dry_spell)

    def _share_winners(key):
        shares = {p: st[key] / st['drop_count'] for p, st in drop_stats.items()
                  if st['drop_count'] >= RECAP_MIN_DROPS_FOR_DAY_BADGES and st[key] > 0}
        top = max(shares.values(), default=0)
        return {p for p, v in shares.items() if v == top}
    weekend_warriors = _share_winners('weekend')
    weekday_warriors = _share_winners('weekday')

    recap = {}
    for player in roster:
        badges = []
        if player in mvps:
            badges.append('mvp')
        if biggest_drop and biggest_drop[1] == player:
            badges.append('biggest_drop')
        if rarest_drop_overall and rarest_drop_overall[1] == player:
            badges.append('rarest_drop')
        if player in most_consistent:
            badges.append('most_consistent')
        if player in top_grinders:
            badges.append('top_grinder')
        if event_earliest and event_earliest[1] == player:
            badges.append('first_blood')
        if event_latest and event_latest[1] == player:
            badges.append('closer')
        if tiny_violin_player == player:
            badges.append('tiny_violin')
        if silver_spoon_player == player:
            badges.append('silver_spoon')
        for key, winners in (
            ('completionist', completionists), ('bingo', bingo_players), ('gold_hoarder', gold_hoarders),
            ('boss_hopper', boss_hoppers), ('specialist', specialists), ('last_minute', last_minute),
            ('speed_demon', speed_demons), ('lone_wolf', lone_wolves), ('night_owl', night_owls),
            ('dry_spell', dry_spellers), ('weekend', weekend_warriors), ('weekday', weekday_warriors),
        ):
            if player in winners:
                badges.append(key)

        stats = drop_stats.get(player, {})
        most_valuable = stats.get('most_valuable')
        rarest = stats.get('rarest_drop')
        tile_dates = first_last.get(player, {})

        recap[player] = {
            'points': player_scores.get(player, {}).get('points', 0),
            'line_bonus': player_scores.get(player, {}).get('bonus', 0),
            'tiles_completed': player_scores.get(player, {}).get('tiles', 0),
            'drop_count': stats.get('drop_count', 0),
            'gp_total': stats.get('gp_total', 0),
            'distinct_days': len(stats.get('days', set())),
            'most_valuable_drop': {'item': most_valuable[1], 'value': most_valuable[0]} if most_valuable else None,
            'rarest_drop': {'item': rarest[1], 'rarity': rarest[2]} if rarest else None,
            'top_drops': sorted(stats.get('top', {}).values(), key=lambda r: r['value'], reverse=True)[:5],
            'rarest_drops': sorted(stats.get('rare', {}).values(), key=lambda r: r['rarity_1_in'], reverse=True)[:3],
            'kc_gained': kc_gained.get(player, 0),
            'luck_score': round(luck_score[player], 2) if player in luck_score else None,
            'first_tile': tile_dates.get('first_tile'),
            'first_tile_item': tile_dates.get('first_item'),
            'first_tile_at': tile_dates.get('first'),
            'last_tile': tile_dates.get('last_tile'),
            'last_tile_item': tile_dates.get('last_item'),
            'last_tile_at': tile_dates.get('last'),
            'badges': badges
        }

    return _attach_places(recap)


@app.route('/event/luck', methods=['GET'])
@limiter.limit("30 per minute")
def get_event_luck():
    """
    Live per-boss luck breakdown (expected vs. actual notable drops) for
    every player, for the Luck tab. Unlike /event/recap this is NOT gated
    behind the event ending - it's meant to be checked mid-event, same as
    the KC Effort/Boss Contribution pages.

    ?all_time=true switches to the same scope as /kc/all - total account KC
    per boss vs. ALL-TIME notable drops, independent of any event window -
    mirroring Effort/Boss Contribution's own Current Bingo vs. All Time
    toggle. That mode doesn't need an event configured at all.
    """
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)
    all_time = request.args.get('all_time', '').lower() == 'true'

    try:
        if all_time:
            breakdown = compute_luck_breakdown(collections, None, None, all_time=True)
            return jsonify({'players': breakdown})

        if request.args.get('scope') and request.args.get('scope') != 'all':
            # Luck is computed over one span, so a combined scope (e.g. several months) uses the span from its
            # earliest start to its latest end.
            label, start_dt, end_dt, hull = _scope_single_window(collections, request.args['scope'])
            gained, missing = gained_for_window(collections, start_dt, end_dt, collections['kc'].distinct('player'))
            breakdown = compute_luck_breakdown(collections, _iso_z(start_dt), _iso_z(end_dt),
                                               kc_gained_override=gained)
            return jsonify({'eventName': label, 'startDate': _iso_z(start_dt), 'endDate': _iso_z(end_dt),
                            'players': breakdown, 'spans_gaps': hull, 'unavailable': missing})

        event_config = current_event_config(collections)
        if not event_config or not event_config.get('enabled'):
            return jsonify({'error': 'No event is currently configured'}), 404

        breakdown = compute_luck_breakdown(
            collections,
            event_config.get('startDate'),
            event_config.get('endDate')
        )

        return jsonify({
            'eventName': event_config.get('eventName', 'Bingo Event'),
            'startDate': event_config.get('startDate'),
            'endDate': event_config.get('endDate'),
            'players': breakdown
        })
    except ValueError as e:
        return jsonify({'error': str(e)}), 400
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/event/raid-luck', methods=['GET'])
@limiter.limit("30 per minute")
def get_raid_luck():
    """
    Per-player CoX/ToB/ToA unique luck from the RuneLite plugin's data (see
    raid_luck.py). Covers each player's raids since their collection log page
    was first synced, so it only includes players running the plugin.
    """
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)
    try:
        return jsonify({'players': compute_raid_luck(collections)})
    except Exception as e:
        print(f"[X] raid luck failed: {e}")
        return jsonify({'error': 'Failed to compute raid luck'}), 500


@app.route('/event/recap/<player_name>', methods=['GET'])
@limiter.limit("30 per minute")
def get_event_recap(player_name):
    """
    Live per-player event recap, scoped to the current event and its primary board.
    Locked to admins only until the event's endDate has passed — players
    shouldn't see final-stats/badges (MVP, biggest drop, etc.) while the
    event is still in progress. Pass the admin password in an
    X-Admin-Password header to preview early — deliberately not a query
    param, since query strings end up in server logs, browser history, and
    the Referer header sent to any resource the recap page loads.
    """
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        event_config = current_event_config(collections)
        if not event_config or not event_config.get('enabled'):
            return jsonify({'error': 'No event is currently configured'}), 404

        end_date = event_config.get('endDate')
        event_over = False
        if end_date:
            # .replace(tzinfo=None): endDate is always stored as a UTC ISO string (JS
            # toISOString(), always 'Z'-suffixed) — strip the offset fromisoformat adds
            # so this compares safely against the naive datetime.utcnow() below.
            end_dt = datetime.fromisoformat(end_date.replace('Z', '+00:00')).replace(tzinfo=None)
            event_over = datetime.utcnow() > end_dt
        is_admin = verify_admin_password(tenant, request.headers.get('X-Admin-Password'))

        if not event_over and not is_admin:
            event_name = event_config.get('eventName', 'Bingo Event')
            return jsonify({'error': f'Recaps unlock once {event_name} ends'}), 403

        # The same primary board the archive uses (the event's first).
        boards = [b for b in list_boards(collections, event_id=event_config['event_id'], include_tiles=True)
                  if not b['meta']['draft']]
        recap = compute_event_recap(
            collections,
            event_config.get('startDate'),
            event_config.get('endDate'),
            board_doc={k: v for k, v in boards[0].items() if k != 'meta'} if boards else {}
        )

        player_recap = recap.get(player_name)
        if not player_recap:
            return jsonify({'error': f'No recorded activity for {player_name} this event'}), 404

        return jsonify({
            'player': player_name,
            'eventName': event_config.get('eventName', 'Bingo Event'),
            'startDate': event_config.get('startDate'),
            'endDate': event_config.get('endDate'),
            **player_recap
        })
    except Exception as e:
        return jsonify({'error': str(e)}), 500


ARCHIVE_SCHEMA_VERSION = 2
# Heavy parts of an archive document, left out of the list/summary reads and served by their own endpoints.
ARCHIVE_HEAVY_FIELDS = ('players', 'tiles_snapshot', 'board', 'luck', 'kc', 'deaths', 'personal_bests', 'top_drops',
                        'leaderboard', 'boards', 'combined_leaderboard')
# URL section name -> field in the archive document
ARCHIVE_SECTIONS = {
    'luck': 'luck',
    'kc': 'kc',
    'deaths': 'deaths',
    'personal-bests': 'personal_bests',
}


def _parse_iso_utc(iso):
    """ISO string (Z-suffixed or with an offset) -> naive UTC datetime, or None if absent/unparseable."""
    if not iso:
        return None
    try:
        dt = datetime.fromisoformat(str(iso).replace('Z', '+00:00'))
    except ValueError:
        return None
    return dt.astimezone(timezone.utc).replace(tzinfo=None) if dt.tzinfo else dt


def _window_query(start_date, end_date):
    """Mongo filter for documents whose 'timestamp' falls inside an event window."""
    bounds = {}
    start, end = _parse_iso_utc(start_date), _parse_iso_utc(end_date)
    if start:
        bounds['$gte'] = start
    if end:
        bounds['$lte'] = end
    return {'timestamp': bounds} if bounds else {}


def _gained_cache_docs(collections, start_date):
    """
    KC-gained cache entries that belong to the event starting at start_date. The cache holds one document per
    player per event, so other events' numbers must not be counted in this one.
    """
    start_dt = _parse_iso_utc(start_date)
    for cached in collections['gained_cache'].find({}):
        if start_dt and _parse_iso_utc(cached.get('event_start')) != start_dt:
            continue
        yield cached


def _current_gained(collections):
    """{player: KC-gained cache entry} for the current event."""
    start_date = (current_event_config(collections) or {}).get('startDate')
    return {doc.get('player'): doc for doc in _gained_cache_docs(collections, start_date)}


def _iso(value):
    return value.isoformat() if hasattr(value, 'isoformat') else value


def _rank_leaderboard(recap):
    """Players ranked by points (ties share a rank; tiles then name only fix the display order)."""
    rows = [{
        'player': player,
        'points': r.get('points', 0),
        'tile_points': r.get('points', 0) - r.get('line_bonus', 0),
        'line_bonus': r.get('line_bonus', 0),
        'tiles_completed': r.get('tiles_completed', 0),
        'kc_gained': r.get('kc_gained', 0),
        'luck_score': r.get('luck_score'),
        'drop_count': r.get('drop_count', 0),
        'gp_total': r.get('gp_total', 0),
        'badges': r.get('badges', []),
    } for player, r in recap.items()]
    rows.sort(key=lambda r: (-r['points'], -r['tiles_completed'], r['player'].lower()))
    previous_points = None
    rank = 0
    for position, row in enumerate(rows, start=1):
        if row['points'] != previous_points:
            rank = position
            previous_points = row['points']
        row['rank'] = rank
    return rows


def _archive_summary(leaderboard):
    """Short card-sized summary for the past-bingos picker."""
    return {
        'winners': [r['player'] for r in leaderboard if r['rank'] == 1 and r['points'] > 0],
        'top_points': leaderboard[0]['points'] if leaderboard else 0,
        'player_count': len(leaderboard),
        'total_tiles_completed': sum(r['tiles_completed'] for r in leaderboard),
        'total_gp': sum(r['gp_total'] for r in leaderboard),
        'total_drops': sum(r['drop_count'] for r in leaderboard),
        'total_kc_gained': sum(r['kc_gained'] for r in leaderboard),
    }


def build_archive_snapshot(collections, event_config):
    """
    Freeze everything the past-bingos pages need for the given event into one document, so the archive
    never depends on data that later gets overwritten (the board, event_config, gained_cache) or
    recomputed with different luck/droprate files. Returns the document (without an _id).
    """
    start_date = event_config.get('startDate')
    end_date = event_config.get('endDate')
    window = _window_query(start_date, end_date)
    warnings = []

    # The event's boards. The top-level board/leaderboard/players/badges keep describing the event's primary board
    # (the original board for the main event) exactly as before, so existing archive readers are unaffected; every
    # board - primary included - is also frozen under `boards`, with a weighted `combined_leaderboard` on top.
    event_id = event_config.get('event_id') or MAIN_ID
    event_boards = list_boards(collections, event_id=event_id, include_tiles=True)
    # Freeze automatic line bonuses as the numbers they were worth, so the archive shows and keeps them.
    for b in event_boards:
        b['lineBonuses'] = {**multiboard.line_bonuses(b), 'custom': True}
    if event_boards:
        primary = event_boards[0]
        board = {k: v for k, v in primary.items() if k != 'meta'}
    else:
        board = {}
    tiles = board.get('tiles', [])
    if not any(t.get('completedBy') for t in tiles):
        warnings.append('board_empty')

    recap = compute_event_recap(collections, start_date, end_date, board_doc=board)
    luck = compute_luck_breakdown(collections, start_date, end_date)
    leaderboard = _rank_leaderboard(recap)

    # KC gained per boss, frozen from the WOM-authoritative gained_cache. That cache is rewritten for
    # whatever event is current, so _gained_cache_docs only returns entries for this event's window.
    end_dt = _parse_iso_utc(end_date)
    kc_players = {}
    kc_not_final = False
    for cached in _gained_cache_docs(collections, start_date):
        player = cached.get('player')
        gained = {boss: d.get('gained', 0) for boss, d in (cached.get('bosses') or {}).items() if d.get('gained', 0) > 0}
        if not player or not gained:
            continue
        cached_end = _parse_iso_utc(cached.get('event_end'))
        if end_dt and cached_end and cached_end < end_dt:
            kc_not_final = True
        kc_players[player] = gained
    if kc_not_final:
        warnings.append('kc_not_final')
    for player, extra in plugin_only_kc_gained(collections, _parse_iso_utc(start_date), end_dt).items():
        kc_players.setdefault(player, {}).update(extra)
    apply_doom_delve_rows(collections, kc_players, start_date)

    # Biggest drops of the event; the full log is served live from drop history by date window.
    drops = [d for d in _dedupe_drops_for_recap(list(collections['history'].find(window))) if (d.get('value') or 0) > 0]
    drops.sort(key=lambda d: d.get('value') or 0, reverse=True)
    top_drops = [{
        'player': d.get('player'), 'item': d.get('item'), 'value': d.get('value'), 'source': d.get('source'),
        'rarity': d.get('rarity'), 'timestamp': _iso(d.get('timestamp')),
    } for d in drops[:25]]

    deaths_by_player, deaths_by_npc = {}, {}
    total_deaths = 0
    for d in collections['deaths'].find(window):
        player, npc = d.get('player'), d.get('npc')
        if not player:
            continue
        total_deaths += 1
        entry = deaths_by_player.setdefault(player, {'deaths': 0, 'npcs': {}})
        entry['deaths'] += 1
        if npc:
            entry['npcs'][npc] = entry['npcs'].get(npc, 0) + 1
            npc_entry = deaths_by_npc.setdefault(npc, {'deaths': 0, 'players': set()})
            npc_entry['deaths'] += 1
            npc_entry['players'].add(player)
    deaths = {
        'total': total_deaths,
        'players': sorted(({
            'player': p,
            'deaths': e['deaths'],
            'top_npcs': [{'npc': n, 'count': c} for n, c in sorted(e['npcs'].items(), key=lambda kv: -kv[1])[:3]],
        } for p, e in deaths_by_player.items()), key=lambda r: -r['deaths']),
        'npcs': sorted(({'npc': n, 'deaths': e['deaths'], 'players': sorted(e['players'])}
                        for n, e in deaths_by_npc.items()), key=lambda r: -r['deaths'])[:15],
    }

    personal_bests = []
    for rec in collections['personal_bests'].find(window, {'_id': 0}):
        if rec.get('boss') and rec.get('player'):
            rec['timestamp'] = _iso(rec.get('timestamp'))
            personal_bests.append(rec)
    personal_bests.sort(key=lambda r: (r['boss'].lower(), r.get('invocation_level') or 0, r['time_seconds']))

    frozen_boards = []
    for b in event_boards:
        meta = b['meta']
        frozen_boards.append({
            'board_id': meta['board_id'], 'name': meta['name'], 'label': meta['label'],
            'start_date': meta['startDate'] or start_date, 'end_date': meta['endDate'] or end_date,
            'weight': meta['weight'], 'in_combined': meta['inCombined'],
            'team_mode': meta['teamMode'], 'teams': meta['teams'],
            'board': {k: v for k, v in b.items() if k != 'meta'},
            'leaderboard': multiboard.board_leaderboard(b, meta),
        })
    combined = multiboard.combined_leaderboard([(b, b['meta']) for b in event_boards if b['meta']['inCombined']])

    return {
        'schema_version': ARCHIVE_SCHEMA_VERSION,
        'event_id': event_id,
        'event_name': event_config.get('eventName', 'Bingo Event'),
        'start_date': start_date,
        'end_date': end_date,
        'boards_meta': [{'board_id': b['board_id'], 'name': b['name'], 'label': b['label']} for b in frozen_boards],
        'boards': frozen_boards,
        'combined_leaderboard': combined,
        'archived_at': datetime.utcnow().isoformat(),
        'summary': _archive_summary(leaderboard),
        'totals': {
            'tiles_total': len(tiles),
            'tiles_with_completions': sum(1 for t in tiles if t.get('completedBy')),
            'total_points': sum(r['points'] for r in leaderboard),
            'total_deaths': total_deaths,
        },
        'leaderboard': leaderboard,
        'players': recap,
        'player_names': sorted(recap.keys()),
        'board': board,
        'luck': luck,
        'kc': {'window_start': start_date, 'window_end': end_date, 'players': kc_players},
        'top_drops': top_drops,
        'deaths': deaths,
        'personal_bests': personal_bests,
        'warnings': warnings,
    }


def _archive_key(event_config):
    event_id = event_config.get('event_id') or MAIN_ID
    key = {'start_date': event_config.get('startDate'), 'end_date': event_config.get('endDate')}
    # Archives taken before multi-board carry no event_id and belong to the main event.
    key['event_id'] = {'$in': [MAIN_ID, None]} if event_id == MAIN_ID else event_id
    return key


def _find_archive(collections, event_config):
    return collections['archive'].find_one(_archive_key(event_config), {'_id': 1})


def _event_config_for(collections, event_id):
    """Config dict for an event: the main event's stored config, or an extra event's document."""
    event_id = event_id or MAIN_ID
    if event_id == MAIN_ID:
        doc = collections['bingo'].find_one({'_id': 'event_config'})
        return {**doc, 'event_id': MAIN_ID} if doc else None
    doc = collections['bingo'].find_one({'type': 'event', 'event_id': event_id})
    return doc


def archive_event_snapshot(collections, event_config, replace_existing=False):
    """
    Archive the given event unless that exact window is already archived (or replace_existing).
    Returns (status, archive_id): status is 'created', 'replaced' or 'exists'.
    """
    existing = _find_archive(collections, event_config)
    if existing and not replace_existing:
        return 'exists', str(existing['_id'])
    doc = build_archive_snapshot(collections, event_config)
    if existing:
        collections['archive'].replace_one({'_id': existing['_id']}, doc)
        return 'replaced', str(existing['_id'])
    result = collections['archive'].insert_one(doc)
    return 'created', str(result.inserted_id)


def _event_has_ended(event_config):
    end_dt = _parse_iso_utc((event_config or {}).get('endDate'))
    return bool(end_dt) and datetime.utcnow() > end_dt


@app.route('/event/archive', methods=['POST'])
@limiter.limit("10 per minute")
def archive_event():
    """
    Freeze the current event (board, leaderboard, luck, KC gained, deaths, PBs, top drops) into the archive
    (admin only). Refuses before the event's end date, or to duplicate an already-archived event, unless
    {"force": true} - which for a duplicate replaces that archive in place.
    """
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    data = request.json or {}
    tenant = get_tenant_from_request()
    if not verify_admin_password(tenant, data.get('password')):
        return jsonify({'error': 'Unauthorized'}), 401

    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)
    force = bool(data.get('force'))

    try:
        event_id = data.get('event_id') or (current_event_config(collections) or {}).get('event_id')
        event_config = _event_config_for(collections, event_id)
        if not event_config or not event_config.get('startDate'):
            return jsonify({'error': 'No event is currently configured'}), 404

        if not force and not _event_has_ended(event_config):
            return jsonify({'error': 'The event has not ended yet. Archive anyway with force.',
                            'code': 'event_not_ended'}), 409

        status, archive_id = archive_event_snapshot(collections, event_config, replace_existing=force)
        if status == 'exists':
            return jsonify({'error': 'This event is already archived. Re-archive with force to replace it.',
                            'code': 'already_archived', 'archive_id': archive_id}), 409

        name = event_config.get('eventName', 'Bingo Event')
        print(f"[OK] Archive {status}: '{name}'")
        return jsonify({
            'success': True,
            'message': f"{'Replaced archive of' if status == 'replaced' else 'Archived'} '{name}'",
            'archive_id': archive_id,
        })
    except Exception as e:
        print(f"[X] Error archiving event: {e}")
        return jsonify({'error': str(e)}), 500


@app.route('/event/archive/auto', methods=['POST'])
@limiter.limit("20 per minute")
def auto_archive_event():
    """
    Called on a schedule by a GitHub Action (API key): archives the configured event once its end date has
    passed, if that exact window isn't archived yet. Safe to call repeatedly - every other case is a no-op.
    """
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    tenant = get_authenticated_tenant_by_api_key()
    if not tenant:
        return jsonify({'error': 'Unauthorized'}), 401
    collections = get_tenant_collections(tenant['tenant_id'])

    try:
        # Every enabled event (the main one plus any extras) whose end date has passed gets its own archive,
        # with all of its boards frozen inside. Events that are still running, or already archived, are skipped.
        candidates = []
        for event in list_events(collections):
            config = _event_config_for(collections, event['event_id'])
            if config and config.get('enabled') and config.get('startDate'):
                candidates.append(config)
        if not candidates:
            return jsonify({'archived': False, 'reason': 'no_event'})
        ended = [c for c in candidates if _event_has_ended(c)]
        if not ended:
            return jsonify({'archived': False, 'reason': 'not_ended'})
        pending = [c for c in ended if not _find_archive(collections, c)]

        if (request.get_json(silent=True) or {}).get('dry_run'):
            # Lets the scheduled job ask "is there anything to do?" before spending a WiseOldMan refresh on it.
            return jsonify({'archived': False, 'needs_archive': bool(pending),
                            **({} if pending else {'reason': 'already_archived'})})
        if not pending:
            existing = _find_archive(collections, ended[0])
            return jsonify({'archived': False, 'reason': 'already_archived',
                            'archive_id': str(existing['_id']) if existing else None})

        archive_ids = []
        for config in pending:
            status, archive_id = archive_event_snapshot(collections, config)
            if status != 'exists':
                archive_ids.append(archive_id)
                print(f"[OK] Auto-archived '{config.get('eventName', 'Bingo Event')}'")
        return jsonify({'archived': bool(archive_ids), 'archive_id': archive_ids[0] if archive_ids else None,
                        'archive_ids': archive_ids})
    except Exception as e:
        print(f"[X] Auto-archive failed: {e}")
        return jsonify({'error': str(e)}), 500


def _legacy_archive_view(doc):
    """Fill in leaderboard/summary/board for an archive taken before schema_version 2 (recaps + tiles only)."""
    doc['leaderboard'] = _rank_leaderboard(doc.get('players') or {})
    doc['summary'] = _archive_summary(doc['leaderboard'])
    tiles = doc.get('tiles_snapshot') or []
    doc['board'] = {'tiles': tiles, 'boardSize': round(len(tiles) ** 0.5) or 5}
    doc['legacy'] = True
    return doc


def _load_archive(collections, archive_id, projection=None):
    from bson import ObjectId
    try:
        oid = ObjectId(archive_id)
    except Exception:
        return None
    return collections['archive'].find_one({'_id': oid}, projection)


def _archive_collections():
    tenant = get_tenant_from_request()
    return get_tenant_collections(tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID)


@app.route('/event/archive/list', methods=['GET'])
@limiter.limit("60 per minute")
def list_event_archives():
    """Past events, newest first, each with a short summary (winners, player count, totals) for the picker."""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    collections = _archive_collections()

    try:
        archives = list(collections['archive'].find({}, {f: 0 for f in ARCHIVE_HEAVY_FIELDS}).sort('start_date', -1))
        for a in archives:
            if not a.get('schema_version'):
                a['summary'] = _legacy_archive_view(collections['archive'].find_one({'_id': a['_id']}))['summary']
            a['_id'] = str(a['_id'])
        return jsonify({'archives': archives})
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/event/archive/<archive_id>', methods=['GET'])
@limiter.limit("60 per minute")
def get_event_archive(archive_id):
    """One past event: dates, summary, totals, ranked leaderboard, the frozen board and the biggest drops."""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    collections = _archive_collections()

    try:
        doc = _load_archive(collections, archive_id, {f: 0 for f in ('luck', 'kc', 'deaths', 'personal_bests', 'players')})
        if not doc:
            return jsonify({'error': 'Archive not found'}), 404
        if not doc.get('schema_version'):
            doc = _legacy_archive_view(_load_archive(collections, archive_id))
            for f in ('players', 'tiles_snapshot', 'luck', 'kc', 'deaths', 'personal_bests'):
                doc.pop(f, None)
        doc['_id'] = str(doc['_id'])
        doc['sections'] = [] if doc.get('legacy') else list(ARCHIVE_SECTIONS) + ['drops']
        return jsonify(doc)
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/event/archive/<archive_id>/<section>', methods=['GET'])
@limiter.limit("60 per minute")
def get_event_archive_section(archive_id, section):
    """
    One frozen section of a past event, shaped like the live endpoint it replaces so the existing pages can render it:
      luck           -> like /event/luck   {eventName, startDate, endDate, players}
      kc             -> like /kc/effort    {success, players: [{player, effort, ...}]}
      deaths         -> {eventName, startDate, endDate, total, players, npcs}
      personal-bests -> like /pbs          {success, personal_bests}
    """
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    field = ARCHIVE_SECTIONS.get(section)
    if not field:
        return jsonify({'error': f'Unknown section "{section}". Choose from: {", ".join(list(ARCHIVE_SECTIONS) + ["drops"])}'}), 404
    collections = _archive_collections()

    try:
        doc = _load_archive(collections, archive_id,
                            {field: 1, 'event_name': 1, 'start_date': 1, 'end_date': 1, 'schema_version': 1})
        if not doc:
            return jsonify({'error': 'Archive not found'}), 404
        if not doc.get('schema_version') or field not in doc:
            return jsonify({'error': 'This archive was taken before detailed snapshots existed', 'code': 'legacy_archive'}), 404

        meta = {'eventName': doc.get('event_name', 'Bingo Event'), 'startDate': doc.get('start_date'), 'endDate': doc.get('end_date')}
        data = doc[field]
        if section == 'luck':
            return jsonify({**meta, 'players': data})
        if section == 'kc':
            return jsonify({
                'success': True,
                'players': [{'player': p, 'effort': effort, 'start_timestamp': data.get('window_start'),
                             'current_timestamp': data.get('window_end')} for p, effort in data.get('players', {}).items()],
            })
        if section == 'personal-bests':
            return jsonify({'success': True, 'personal_bests': data})
        return jsonify({**meta, **data})
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/event/archive/<archive_id>/drops', methods=['GET'])
@limiter.limit("60 per minute")
def get_event_archive_drops(archive_id):
    """
    Drop log for a past event: the live drop history re-sliced to the archived event's dates (drops are
    timestamped and never overwritten, so they aren't copied into the archive). Same filters/paging/shape
    as /history: player, type, search, minValue, maxValue, skip, limit.
    """
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    collections = _archive_collections()

    try:
        doc = _load_archive(collections, archive_id, {'start_date': 1, 'end_date': 1})
        if not doc:
            return jsonify({'error': 'Archive not found'}), 404

        query = _window_query(doc.get('start_date'), doc.get('end_date'))
        if request.args.get('player'):
            query['player'] = request.args['player']
        if request.args.get('type'):
            query['drop_type'] = request.args['type']
        if request.args.get('search'):
            query['item'] = {'$regex': re.escape(request.args['search']), '$options': 'i'}
        if request.args.get('minValue') or request.args.get('maxValue'):
            query['value'] = {}
            if request.args.get('minValue'):
                query['value']['$gte'] = float(request.args['minValue'])
            if request.args.get('maxValue'):
                query['value']['$lte'] = float(request.args['maxValue'])
        skip = max(0, int(request.args.get('skip', 0)))
        limit = min(max(1, int(request.args.get('limit', 100))), 500)

        total = collections['history'].count_documents(query)
        history = list(collections['history'].find(query).sort('timestamp', -1).skip(skip).limit(limit))
        for item in history:
            item['_id'] = str(item['_id'])
            item['timestamp'] = _iso(item.get('timestamp'))
        return jsonify({'history': history, 'count': len(history), 'total': total})
    except ValueError:
        return jsonify({'error': 'Invalid numeric parameter'}), 400
    except Exception as e:
        return jsonify({'error': f'Failed to get archived drops: {str(e)}'}), 500


@app.route('/event/player-history/<player_name>', methods=['GET'])
@limiter.limit("60 per minute")
def get_player_event_history(player_name):
    """One player's result in every archived bingo, newest first: rank, points, tiles, KC, luck, GP and badges."""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    collections = _archive_collections()

    try:
        wanted = player_name.strip().lower()
        light = {'event_name': 1, 'start_date': 1, 'end_date': 1, 'leaderboard': 1, 'players': 1, 'schema_version': 1}
        rows = []
        for doc in collections['archive'].find({}, light).sort('start_date', -1):
            leaderboard = doc.get('leaderboard') or _rank_leaderboard(doc.get('players') or {})
            entry = next((r for r in leaderboard if r['player'].lower() == wanted), None)
            if not entry:
                continue
            rows.append({
                'archive_id': str(doc['_id']),
                'event_name': doc.get('event_name', 'Bingo Event'),
                'start_date': doc.get('start_date'),
                'end_date': doc.get('end_date'),
                'field_size': len(leaderboard),
                **entry,
            })
        return jsonify({'player': player_name, 'events': rows})
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/event/archive/<archive_id>/player/<player_name>', methods=['GET'])
def get_archived_player_recap(archive_id, player_name):
    """A single player's frozen recap from a past archived event."""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    collections = _archive_collections()

    try:
        archive_doc = _load_archive(collections, archive_id)
        if not archive_doc:
            return jsonify({'error': 'Archive not found'}), 404

        players = archive_doc.get('players', {})
        player_recap = players.get(player_name)
        if not player_recap:
            return jsonify({'error': f'No recorded activity for {player_name} in this event'}), 404
        if 'place' not in player_recap:
            # archived before the redesigned recap card: work the places out from the frozen recaps
            player_recap = _attach_places({p: dict(r) for p, r in players.items()})[player_name]

        return jsonify({
            'player': player_name,
            'eventName': archive_doc.get('event_name', 'Bingo Event'),
            'startDate': archive_doc.get('start_date'),
            'endDate': archive_doc.get('end_date'),
            **player_recap
        })
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/deaths/by-player-npc', methods=['GET'])
def get_deaths_by_player_npc():
    """Get detailed death statistics: how many times each player died to each NPC"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    # Get tenant collections
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        # Aggregate to get death counts per player per NPC
        pipeline = [
            {
                '$match': {'npc': {'$ne': None}, **_request_scope_query(collections)}  # Only deaths with NPC
            },
            {
                '$group': {
                    '_id': {
                        'player': '$player',
                        'npc': '$npc'
                    },
                    'deaths': {'$sum': 1}
                }
            },
            {
                '$sort': {'deaths': -1}
            }
        ]

        results = list(collections['deaths'].aggregate(pipeline))

        # Format as: {player: {npc: death_count}}
        player_npc_deaths = {}
        for result in results:
            player = result['_id']['player']
            npc = result['_id']['npc']
            deaths = result['deaths']

            if player not in player_npc_deaths:
                player_npc_deaths[player] = {}

            player_npc_deaths[player][npc] = deaths

        return jsonify({
            'player_npc_deaths': player_npc_deaths
        })

    except Exception as e:
        return jsonify({'error': f'Failed to get player-NPC deaths: {str(e)}'}), 500



@app.route('/pb', methods=['POST'])
@limiter.limit("300 per minute")
def record_pb():
    """Record a personal best from the Discord bot"""
    data = request.json
    player_name = data.get('player')
    boss_name = data.get('boss')
    time_seconds = data.get('time_seconds')
    time_string = data.get('time_string', '')
    party_size = data.get('party_size', 1)
    invocation_level = data.get('invocation_level')  # TOA only, None for other bosses
    timestamp = data.get('timestamp', datetime.utcnow().isoformat())

    if not player_name or not boss_name or time_seconds is None:
        return jsonify({'error': 'Missing player, boss, or time'}), 400

    tenant = get_authenticated_tenant_by_api_key()
    if not tenant:
        return jsonify({'error': 'Unauthorized'}), 401
    tenant_id = tenant['tenant_id']
    collections = get_tenant_collections(tenant_id)

    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    try:
        ts = datetime.fromisoformat(timestamp.replace('Z', '+00:00')) if isinstance(timestamp, str) else timestamp

        # Check for exact duplicate (same player, boss, time, party size, invocation, within 10s)
        existing = collections['personal_bests'].find_one({
            'player': player_name,
            'boss': boss_name,
            'time_seconds': time_seconds,
            'party_size': party_size,
            'invocation_level': invocation_level
        })
        if existing:
            return jsonify({'success': True, 'duplicate': True, 'message': 'PB already recorded'})

        collections['personal_bests'].insert_one({
            'player': player_name,
            'boss': boss_name,
            'time_seconds': time_seconds,
            'time_string': time_string,
            'party_size': party_size,
            'invocation_level': invocation_level,
            'timestamp': ts
        })

        print(f"[PB] {player_name} - {boss_name} in {time_string}"
              + (f" @ {invocation_level} invocations" if invocation_level else "")
              + f" (party: {party_size})")

        return jsonify({'success': True, 'message': f'PB recorded: {player_name} - {boss_name} {time_string}'})

    except Exception as e:
        return jsonify({'error': f'Failed to save PB: {str(e)}'}), 500


@app.route('/pbs', methods=['GET'])
def get_personal_bests():
    """
    Get personal bests.
    Query params: player, boss
    Returns the current best (fastest) time per (player, boss, party_size, invocation_level) group.
    """
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    player_filter = request.args.get('player')
    boss_filter = request.args.get('boss')

    try:
        query = {}
        if player_filter:
            query['player'] = {'$regex': f'^{re.escape(player_filter)}$', '$options': 'i'}
        if boss_filter:
            query['boss'] = {'$regex': boss_filter, '$options': 'i'}

        if request.args.get('scope') and request.args.get('scope') != 'all':
            query.update(_request_scope_query(collections))  # only PBs set inside the chosen board/event/range

        all_records = list(collections['personal_bests'].find(query, {'_id': 0}).sort('time_seconds', 1))

        # Keep the best time per (player, boss, party_size, invocation_level) group
        best = {}
        for rec in all_records:
            if not rec.get('boss') or not rec.get('player'):
                continue
            key = (
                rec['player'].lower(),
                rec['boss'].lower(),
                rec.get('party_size', 1),
                rec.get('invocation_level')
            )
            if key not in best or rec['time_seconds'] < best[key]['time_seconds']:
                # Convert timestamp to ISO string for JSON serialisation
                if hasattr(rec.get('timestamp'), 'isoformat'):
                    rec['timestamp'] = rec['timestamp'].isoformat()
                best[key] = rec

        result = sorted(best.values(), key=lambda x: (x['boss'].lower(), x.get('invocation_level') or 0, x['time_seconds']))

        return jsonify({'success': True, 'personal_bests': result})

    except ValueError as e:
        return jsonify({'error': str(e)}), 400
    except Exception as e:
        return jsonify({'error': f'Failed to fetch PBs: {str(e)}'}), 500


def _complete_tile_by_hand(bingo_data, tile_index, player_name, when, item='', source=None):
    """
    Mark a tile done without a drop, with whatever bonus applies and line capture. The bonus is worked out from
    what we know: the tile, the date, the tile's items (narrowed to one if the admin says which) and the boss if
    given. Returns a short description of the extras, for the admin's message.
    """
    tile = bingo_data['tiles'][tile_index]
    mult = max(multiboard.drop_multiplier(bingo_data.get('modifiers') or [], when, item=name, source=source,
                                          tile_index=tile_index, same_item=_same_item)
               for name in ([item] if item else (tile.get('items') or [None])))
    tile.setdefault('completedBy', []).append(player_name)
    tile.setdefault('completedAt', {})[player_name] = when.isoformat()
    tile.setdefault('completedMult', {}).pop(player_name, None)
    message = ''
    if mult != 1:
        tile['completedMult'][player_name] = mult
        message += f' with a x{mult:g} bonus'
    if bingo_data.get('lineReset') and not bingo_data.get('teamMode'):
        record = multiboard.capture_lines(bingo_data, player_name, when.isoformat(),
                                          multiboard.clean_decay(bingo_data.get('duplicateDecay')))
        if record:
            message += f". That finished a line: {record['tile_points'] + record['line_bonus']:g} points banked and its tiles reset"
    return message


@app.route('/manual-override', methods=['POST'])
@limiter.limit("60 per minute")
def manual_override():
    """Manual tile completion override (admin only)"""
    data = request.json
    password = data.get('password')
    tenant = get_tenant_from_request()

    # Verify admin password
    if not verify_admin_password(tenant, password):
        print(f"[X] Unauthorized manual override attempt")
        return jsonify({'error': 'Unauthorized'}), 401

    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID

    tile_index = data.get('tileIndex')
    player_name = data.get('playerName')
    action = data.get('action')  # 'add' or 'remove'

    if tile_index is None or not player_name or not action:
        return jsonify({'error': 'Missing required fields'}), 400

    override_board = data.get('boardId') or MAIN_ID
    bingo_data = load_bingo_data(tenant_id, override_board)
    if bingo_data is None:
        return jsonify({'error': 'Board not found'}), 404

    if tile_index < 0 or tile_index >= len(bingo_data['tiles']):
        return jsonify({'error': 'Invalid tile index'}), 400

    tile = bingo_data['tiles'][tile_index]

    if action == 'add':
        if player_name in tile['completedBy']:
            return jsonify({'success': False, 'message': f'{player_name} already completed this tile'})
        when = datetime.utcnow()
        if data.get('timestamp'):
            when = multiboard.parse_iso_utc(data['timestamp'])
            if not when:
                return jsonify({'error': 'Could not read the date'}), 400
        message = f'Added {player_name} to tile {tile_index + 1}' + _complete_tile_by_hand(
            bingo_data, tile_index, player_name, when, item=(data.get('item') or '').strip(),
            source=(data.get('source') or '').strip() or None)
        save_bingo_data(bingo_data, tenant_id, override_board)
        print(f"[OK] Manual override: {message}")
        return jsonify({'success': True, 'message': message})

    elif action == 'remove':
        if player_name not in tile['completedBy']:
            return jsonify({'success': False, 'message': f'{player_name} has not completed this tile'})
        multiboard.remove_from_tile(tile, player_name)
        save_bingo_data(bingo_data, tenant_id, override_board)
        print(f"[OK] Manual override: Removed {player_name} from tile {tile_index + 1}")
        return jsonify({'success': True, 'message': f'Removed {player_name} from tile {tile_index + 1}'})

    return jsonify({'error': 'Invalid action'}), 400


def _tile_name(tile):
    return tile.get('displayTitle') or (tile.get('items') or ['Empty tile'])[0]


def _progress_rows(tile, player):
    """[(item, count, need)] for a tile that counts towards completion; [] for an ordinary tile."""
    if tile.get('rule'):
        try:
            rule = multiboard.normalize_rule(tile['rule'])
        except ValueError:
            return []
        counts = (tile.get('ruleProgress') or {}).get(player) or {}
        if rule['mode'] == 'SUM':
            needs = {name: rule['target'] for name in rule['items']}
        else:
            entries = rule['items'] if rule['mode'] == 'EACH' else [
                e for group in (rule.get('groups') or rule.get('options')) for e in group]
            needs = {e['name']: e['need'] for e in entries}
        return [(name, int(counts.get(name, 0)), need) for name, need in needs.items()]
    required = tile.get('requiredItems') or []
    if len(required) > 1:
        got = (tile.get('itemProgress') or {}).get(player) or []
        return [(name, int(any(_same_item(name, g) for g in got)), 1) for name in required]
    return []


def _manual_drop_query(player):
    # Only drops an admin typed in can be removed here (older ones are recognised by their source).
    return {'player': player, '$or': [{'manual': True}, {'source': 'Manual Entry'}]}


def _manual_drops(collections, player):
    rows = collections['history'].find(_manual_drop_query(player)).sort('timestamp', -1).limit(50)
    return [{'id': str(d['_id']), 'item': d.get('item'), 'quantity': d.get('quantity', 1),
             'at': _iso(d.get('timestamp'))} for d in rows]


def _player_view(board, meta, player):
    """Everything one player has on one board, for the admin's fix screen."""
    completions, progress = [], []
    for index, tile in enumerate(board.get('tiles', [])):
        if player in (tile.get('completedBy') or []):
            completions.append({
                'tile': index, 'name': _tile_name(tile), 'at': (tile.get('completedAt') or {}).get(player),
                'multiplier': (tile.get('completedMult') or {}).get(player, 1),
                'repeats': len((tile.get('dupMults') or {}).get(player) or [])})
        else:
            rows = _progress_rows(tile, player)
            if any(count for _, count, _ in rows):
                progress.extend({'tile': index, 'name': _tile_name(tile), 'item': item, 'count': count,
                                 'need': need} for item, count, need in rows)
    captures = []
    for record in (board.get('captures') or {}).get(player) or []:
        names = [f"Row {ln['index'] + 1}" if ln['kind'] == 'rows'
                 else f"Column {ln['index'] + 1}" if ln['kind'] == 'cols' else 'Diagonal'
                 for ln in record.get('lines') or []]
        captures.append({'id': record.get('id'), 'at': record.get('at'), 'lines': ', '.join(names),
                         'points': round(record.get('tile_points', 0) + record.get('line_bonus', 0), 2),
                         'tiles': [i + 1 for i in record.get('tileIdx') or []], 'canUndo': 'removed' in record})
    mine = multiboard.board_scores(board, {**meta, 'teamMode': False}).get(player) or {}
    return {'points': mine.get('points', 0), 'tiles': mine.get('tiles', 0), 'completions': completions,
            'progress': progress, 'captures': captures,
            'adjustments': [a for a in meta['adjustments'] if a.get('player') == player]}


@app.route('/admin/fix', methods=['POST'])
@limiter.limit("120 per minute")
def admin_fix():
    """
    See and correct one player's state on one board (admin). {boardId, player, action, ...}:
      view
      edit_completion    {tile, multiplier, repeats}
      remove_completion  {tile}
      set_progress       {tile, item, count}   - completes the tile if that reaches the target
      undo_capture       {captureId}
      add_adjustment     {points, reason}      - points may be negative
      remove_adjustment  {adjustmentId}
      remove_drop        {dropId}              - a drop an admin added by hand; tiles are not touched
    """
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503
    data, tenant_id, collections, err = _admin_context()
    if err:
        return err
    board_id = data.get('boardId') or MAIN_ID
    player = (data.get('player') or '').strip()
    action = data.get('action', 'view')
    if not player:
        return jsonify({'error': 'Choose a player'}), 400
    bingo_data = load_bingo_data(tenant_id, board_id)
    stored = get_board(collections, board_id)
    if bingo_data is None or not stored:
        return jsonify({'error': 'Board not found'}), 404
    meta = stored['meta']
    message = ''

    def tile_from_request():
        index = data.get('tile')
        if not isinstance(index, int) or not 0 <= index < len(bingo_data['tiles']):
            raise ValueError('Invalid tile')
        return index, bingo_data['tiles'][index]

    try:
        if action == 'view':
            pass
        elif action == 'remove_completion':
            index, tile = tile_from_request()
            multiboard.remove_from_tile(tile, player)
            save_bingo_data(bingo_data, tenant_id, board_id)
            message = f'Removed tile {index + 1}'
        elif action == 'edit_completion':
            index, tile = tile_from_request()
            if player not in (tile.get('completedBy') or []):
                raise ValueError('That tile is not completed by this player')
            mult, repeats = float(data.get('multiplier')), int(data.get('repeats'))
            if not 0 < mult <= 10 or not 0 <= repeats <= 20:
                raise ValueError('The bonus must be between 0.25 and 10, and repeats between 0 and 20')
            tile.setdefault('completedMult', {}).pop(player, None)
            if mult != 1:
                tile['completedMult'][player] = mult
            dups = list((tile.get('dupMults') or {}).get(player) or [])
            dups = dups[:repeats] + [1.0] * max(0, repeats - len(dups))
            tile.setdefault('dupMults', {}).pop(player, None)
            if dups:
                tile['dupMults'][player] = dups
            save_bingo_data(bingo_data, tenant_id, board_id)
            message = f'Updated tile {index + 1}'
        elif action == 'set_progress':
            index, tile = tile_from_request()
            item, count = data.get('item'), int(data.get('count'))
            if count < 0 or item not in [row[0] for row in _progress_rows(tile, player)]:
                raise ValueError('Invalid progress value')
            if tile.get('rule'):
                counts = tile.setdefault('ruleProgress', {}).setdefault(player, {})
                counts[item] = count
                done = multiboard.rule_progress(multiboard.normalize_rule(tile['rule']), counts)[2]
            else:
                got = tile.setdefault('itemProgress', {}).setdefault(player, [])
                got[:] = [g for g in got if not _same_item(g, item)] + ([item] if count else [])
                done = all(any(_same_item(r, g) for g in got) for r in tile['requiredItems'])
            message = f'Updated progress on tile {index + 1}'
            if done and player not in (tile.get('completedBy') or []):
                message += '. It is now complete' + _complete_tile_by_hand(
                    bingo_data, index, player, datetime.utcnow(), item=item)
            save_bingo_data(bingo_data, tenant_id, board_id)
        elif action == 'undo_capture':
            result = multiboard.undo_capture(bingo_data, player, data.get('captureId'))
            if result is None:
                raise ValueError('That banked line cannot be undone')
            save_bingo_data(bingo_data, tenant_id, board_id)
            message = 'Line undone and its tiles given back. Now remove any tile that should not be ticked'
            if result[1]:
                message += f" (not restored, changed or completed again since: tile {', '.join(str(i + 1) for i in result[1])})"
        elif action == 'remove_drop':
            drop_id = data.get('dropId')
            if not ObjectId.is_valid(drop_id or '') or not collections['history'].delete_one(
                    {**_manual_drop_query(player), '_id': ObjectId(drop_id)}).deleted_count:
                raise ValueError('That drop was not found')
            message = 'Drop removed from the history. If it ticked a tile, remove that above'
        elif action in ('add_adjustment', 'remove_adjustment'):
            adjustments = list(meta['adjustments'])
            if action == 'add_adjustment':
                points = float(data.get('points'))
                if not 0 < abs(points) <= 100000:
                    raise ValueError('Enter the points to add or take away')
                adjustments.append({'id': secrets.token_hex(6), 'player': player, 'points': round(points, 2),
                                    'reason': (data.get('reason') or '').strip()[:120],
                                    'at': datetime.utcnow().isoformat()})
                message = 'Adjustment added'
            else:
                adjustments = [a for a in adjustments if a.get('id') != data.get('adjustmentId')]
                message = 'Adjustment removed'
            collections['bingo'].update_one(_board_query(board_id), {'$set': {'adjustments': adjustments}})
            meta = {**meta, 'adjustments': adjustments}
        else:
            return jsonify({'error': f'Unknown action "{action}"'}), 400
    except (TypeError, ValueError) as e:
        return jsonify({'error': str(e) if isinstance(e, ValueError) else 'Enter a number'}), 400

    view = _player_view(load_bingo_data(tenant_id, board_id), meta, player)
    view['drops'] = _manual_drops(collections, player)
    return jsonify({'success': True, 'message': message, 'view': view})


@app.route('/api/tenant/info', methods=['GET'])
def get_tenant_info():
    """Get current tenant information and plan details"""
    tenant = get_tenant_from_request()

    if not tenant:
        return jsonify({
            'error': 'Tenant not found'
        }), 404

    # Get plan details
    plan = tenant.get('plan', 'free')
    settings = tenant.get('settings', {})
    features = settings.get('features', [])

    # Determine what features are available
    is_premium = plan in ['premium', 'owner']

    return jsonify({
        'success': True,
        'tenant': {
            'id': tenant.get('tenant_id'),
            'name': tenant.get('name'),
            'subdomain': tenant.get('subdomain'),
            'plan': plan
        },
        'features': {
            'analytics': is_premium or 'analytics' in features,
            'death_tracking': is_premium or 'death_tracking' in features,
            'boss_kc': is_premium or 'boss_kc' in features,
            'event_timer': is_premium or 'event_timer' in features,
            'export_data': is_premium or 'export_data' in features,
            'custom_colors': is_premium or 'custom_colors' in features,
            'view_history': is_premium or 'view_history' in features,  # NEW
            'rank_history': is_premium or 'rank_history' in features,  # NEW
            'unlimited_history': is_premium,
            'unlimited_board_size': is_premium
        },
        'limits': {
            'board_size': 9 if is_premium else 3,
            'drop_history': None if is_premium else 50,
            'admins': 10 if is_premium else 1
        }
    })


@app.route('/rank/latest', methods=['GET'])
def get_latest_rank():
    """Get the most recent rank snapshot (for quick widget loading)"""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    # Get tenant collections
    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        # Get the most recent snapshot
        latest = collections['rank_history'].find_one(
            {},
            {'_id': 0},
            sort=[('timestamp', -1)]
        )

        if not latest:
            return jsonify({
                'error': 'No rank data available',
                'message': 'No rank snapshots found. Data will be available after first fetch.'
            }), 404

        return jsonify({
            'success': True,
            'data': {
                'overall_rank': latest.get('rank'),
                'prestige_rank': latest.get('prestigeRank'),
                'total_xp': latest.get('totalXp'),
                'last_updated': latest.get('timestamp').isoformat() if latest.get('timestamp') else None
            }
        })

    except Exception as e:
        return jsonify({
            'error': 'Failed to fetch latest rank',
            'message': str(e)
        }), 500


@app.route('/api/gim-proxy', methods=['GET'])
def gim_proxy():
    """
    Proxy endpoint for fetching GIM highscores.
    Bypasses CORS and Cloudflare protection by fetching server-side.
    """
    page = request.args.get('page', '1')
    group_size = request.args.get('groupSize', '5')

    url = f'https://secure.runescape.com/m=hiscore_oldschool_ironman/group-ironman/?groupSize={group_size}&page={page}'

    try:
        if HAS_CLOUDSCRAPER:
            # Use cloudscraper to bypass Cloudflare
            scraper = cloudscraper.create_scraper(
                browser={
                    'browser': 'chrome',
                    'platform': 'windows',
                    'desktop': True
                }
            )
            response = scraper.get(url, timeout=10)
        else:
            # Fallback to requests with browser-like headers
            headers = {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.9',
                'Accept-Encoding': 'gzip, deflate, br',
                'DNT': '1',
                'Connection': 'keep-alive',
                'Upgrade-Insecure-Requests': '1',
            }
            response = requests.get(url, headers=headers, timeout=10)

        if response.status_code == 200:
            return response.text, 200, {'Content-Type': 'text/html'}
        else:
            print(f'❌ RuneScape returned {response.status_code} for page {page}')
            print(f'Response content: {response.text[:500]}')
            return jsonify({
                'error': f'Failed to fetch page {page}',
                'status': response.status_code,
                'using_cloudscraper': HAS_CLOUDSCRAPER
            }), response.status_code

    except Exception as e:
        print(f'❌ Exception in gim_proxy: {str(e)}')
        import traceback
        traceback.print_exc()
        return jsonify({
            'error': 'Request failed',
            'message': str(e),
            'using_cloudscraper': HAS_CLOUDSCRAPER
        }), 500


# ============================================
# DATA EXPORT (public CSV downloads)
# ============================================
# Lets anyone pull the raw data behind the board (drop history, boss KC,
# personal bests, rank history) as CSV, to build their own analytics in
# Excel/Sheets/etc. Read-only and unauthenticated, same as the other GET
# endpoints these datasets are drawn from (/history, /kc/all, /pbs, /rank/history).

EXPORT_DATASETS = {
    'history': 'Drop History',
    'kc': 'Boss Kill Counts',
    'personal_bests': 'Personal Bests',
    'rank_history': 'Rank History',
}


def _csv_response(rows, fieldnames, filename):
    """Build a Flask CSV file-download response from a list of dict rows."""
    buffer = io.StringIO()
    writer = csv.DictWriter(buffer, fieldnames=fieldnames, extrasaction='ignore')
    writer.writeheader()
    for row in rows:
        writer.writerow(row)

    return Response(
        buffer.getvalue(),
        mimetype='text/csv',
        headers={'Content-Disposition': f'attachment; filename="{filename}"'}
    )


@app.route('/export/meta', methods=['GET'])
@limiter.limit("20 per minute")
def export_meta():
    """Record counts per exportable dataset, so the UI can show what's available before downloading."""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        datasets = [
            {
                'key': 'history',
                'label': 'Drop History',
                'description': 'Every recorded drop and collection log entry.',
                'count': collections['history'].count_documents({})
            },
            {
                'key': 'kc',
                'label': 'Boss Kill Counts',
                'description': "Each player's latest kill count per boss.",
                'count': len(collections['kc'].distinct('player'))
            },
            {
                'key': 'personal_bests',
                'label': 'Personal Bests',
                'description': 'Fastest recorded time per player/boss.',
                'count': collections['personal_bests'].count_documents({})
            },
            {
                'key': 'rank_history',
                'label': 'Group Rank History',
                'description': 'GIM group rank/prestige/XP snapshots over time.',
                'count': collections['rank_history'].count_documents({})
            }
        ]
        return jsonify({'datasets': datasets})
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/export/<dataset>', methods=['GET'])
@limiter.limit("10 per minute")
def export_dataset(dataset):
    """Download a full dataset as CSV, for players who want to build their own analytics."""
    if not USE_MONGODB:
        return jsonify({'error': 'MongoDB not available'}), 503

    if dataset not in EXPORT_DATASETS:
        return jsonify({'error': f'Unknown dataset "{dataset}". Choose from: {", ".join(EXPORT_DATASETS)}'}), 404

    tenant = get_tenant_from_request()
    tenant_id = tenant['tenant_id'] if tenant else DEFAULT_TENANT_ID
    collections = get_tenant_collections(tenant_id)

    try:
        if dataset == 'history':
            docs = list(collections['history'].find({}, {'_id': 0}).sort('timestamp', -1))
            rows = []
            for d in docs:
                ts = d.get('timestamp')
                rows.append({
                    'timestamp': ts.isoformat() if hasattr(ts, 'isoformat') else ts,
                    'player': d.get('player'),
                    'item': d.get('item'),
                    'drop_type': d.get('drop_type'),
                    'value': d.get('value'),
                    'value_string': d.get('value_string'),
                    'rarity': d.get('rarity'),
                    'rarity_1_in': d.get('rarity_1_in'),
                    'source': d.get('source'),
                })
            fieldnames = ['timestamp', 'player', 'item', 'drop_type', 'value', 'value_string', 'rarity', 'rarity_1_in', 'source']

        elif dataset == 'kc':
            pipeline = [
                {'$sort': {'timestamp': -1}},
                {'$group': {'_id': '$player', 'latest_snapshot': {'$first': '$$ROOT'}}}
            ]
            results = list(collections['kc'].aggregate(pipeline))
            _excluded = {'Brutus'}
            rows = []
            for result in results:
                player = result['_id']
                snapshot = result['latest_snapshot']
                ts = snapshot.get('timestamp')
                ts_iso = ts.isoformat() if hasattr(ts, 'isoformat') else ts
                for boss, kc in snapshot.get('bosses', {}).items():
                    if boss in _excluded:
                        continue
                    rows.append({
                        'player': player,
                        'boss': boss,
                        'kill_count': kc,
                        'snapshot_type': snapshot.get('snapshot_type'),
                        'snapshot_timestamp': ts_iso,
                    })
            rows.sort(key=lambda r: (r['player'].lower(), r['boss'].lower()))
            fieldnames = ['player', 'boss', 'kill_count', 'snapshot_type', 'snapshot_timestamp']

        elif dataset == 'personal_bests':
            all_records = list(collections['personal_bests'].find({}, {'_id': 0}).sort('time_seconds', 1))
            best = {}
            for rec in all_records:
                if not rec.get('boss') or not rec.get('player'):
                    continue
                key = (rec['player'].lower(), rec['boss'].lower(), rec.get('party_size', 1), rec.get('invocation_level'))
                if key not in best or rec['time_seconds'] < best[key]['time_seconds']:
                    best[key] = rec
            result = sorted(best.values(), key=lambda x: (x['boss'].lower(), x['player'].lower()))
            rows = []
            for rec in result:
                ts = rec.get('timestamp')
                rows.append({
                    'player': rec.get('player'),
                    'boss': rec.get('boss'),
                    'time_string': rec.get('time_string'),
                    'time_seconds': rec.get('time_seconds'),
                    'party_size': rec.get('party_size'),
                    'invocation_level': rec.get('invocation_level'),
                    'timestamp': ts.isoformat() if hasattr(ts, 'isoformat') else ts,
                })
            fieldnames = ['player', 'boss', 'time_string', 'time_seconds', 'party_size', 'invocation_level', 'timestamp']

        elif dataset == 'rank_history':
            docs = list(collections['rank_history'].find({}, {'_id': 0}).sort('timestamp', 1))
            rows = []
            for d in docs:
                ts = d.get('timestamp')
                rows.append({
                    'timestamp': ts.isoformat() if hasattr(ts, 'isoformat') else ts,
                    'rank': d.get('rank'),
                    'prestige_rank': d.get('prestigeRank'),
                    'total_xp': d.get('totalXp'),
                    'rank_change': d.get('rankChange'),
                    'prestige_rank_change': d.get('prestigeRankChange'),
                    'xp_change': d.get('xpChange'),
                })
            fieldnames = ['timestamp', 'rank', 'prestige_rank', 'total_xp', 'rank_change', 'prestige_rank_change', 'xp_change']

        filename = f'{dataset}_export_{datetime.utcnow().strftime("%Y%m%d")}.csv'
        return _csv_response(rows, fieldnames, filename)

    except Exception as e:
        return jsonify({'error': f'Failed to export {dataset}: {str(e)}'}), 500


if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5000))
    print(f"🚀 Bingo API Server running on port {port}")
    print(f"Discord bot will send drops to: /drop endpoint")
    print(f"History imports to: /history-only endpoint")
    print(f"Deaths tracked at: /death endpoint")
    print(f"Website can fetch data from: /bingo, /history, /deaths, /deaths/by-npc endpoints")
    print(f"GIM proxy available at: /api/gim-proxy")
    print()
    app.run(host='0.0.0.0', port=port, debug=False)