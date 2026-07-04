const mineflayer = require('mineflayer');

// ------------------------------------------------------------
// Configuration
// ------------------------------------------------------------
const SERVER_HOST = 'play.minegens.id';
const SERVER_VERSION = '1.20.1';
const USERNAME = 'ditnshyky';
const PASSWORD = 'kuyashii777';

const ATTACK_RANGE = 4;         // blocks
const ATTACK_COOLDOWN_MS = 650; // roughly one sword swing
const LOG_THROTTLE_MS = 10000;   // exactly 1 second between status logs

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function waitForWindow(bot, timeout = 20000) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            bot.off('windowOpen', handler);
            resolve(null);
        }, timeout);

        const handler = (window) => {
            clearTimeout(timer);
            resolve(window);
        };

        bot.once('windowOpen', handler);
    });
}

function findHotbarSword(bot) {
    const hotbarStart = bot.inventory.hotbarStart;
    for (let slot = hotbarStart; slot < hotbarStart + 9; slot++) {
        const item = bot.inventory.slots[slot];
        if (item && item.name.endsWith('_sword')) {
            return item;
        }
    }
    return null;
}

function hasLineOfSight(bot, entity) {
    const eyePos = bot.entity.position.offset(0, bot.entity.height, 0);
    const targetPos = entity.position.offset(0, entity.height / 2, 0);
    const direction = targetPos.minus(eyePos);
    const distance = direction.norm();
    if (distance === 0) return true;

    const block = bot.world.raycast(eyePos, direction.normalize(), distance);
    return block === null;
}

function findNearestHostileMob(bot) {
    return bot.nearestEntity((entity) => {
        if (entity === bot.entity) return false;
        if (entity.type !== 'mob' && entity.type !== 'hostile') return false; 
        if (entity.name && (entity.name.includes('minecart') || entity.name.includes('display'))) return false;

        const distance = bot.entity.position.distanceTo(entity.position);
        if (distance > ATTACK_RANGE) return false;
        
        return hasLineOfSight(bot, entity);
    });
}

function printDataDump(bot, title) {
    const sword = findHotbarSword(bot);
    const swordName = sword ? (sword.nbt && sword.customName ? sword.customName : sword.displayName) : 'None Found';
    const xpLevel = bot.experience.level;
    const currentHealth = bot.health ? Math.round(bot.health) : 0;

    const nearbyEntities = Object.values(bot.entities)
        .filter(e => e !== bot.entity && bot.entity.position.distanceTo(e.position) <= 32)
        .map(e => {
            const type = e.type || 'unknown';
            const name = e.name || 'unnamed';
            const dist = Math.round(bot.entity.position.distanceTo(e.position));
            return `${name}[${type}](${dist}m)`;
        });

    console.log(`============ [ ${title} ] ============`);
    console.log(`CURRENT HEALTH: ${currentHealth} HP`);
    console.log(`CURRENT SWORD : "${swordName}"`);
    console.log(`CURRENT XP    : Level ${xpLevel}`);
    console.log(`NEARBY ENTITIES (${nearbyEntities.length}):`);
    if (nearbyEntities.length > 0) {
        console.log(`  -> ${nearbyEntities.join(', ')}`);
    } else {
        console.log('  -> None detected nearby.');
    }
    console.log('====================================================');
}

// ------------------------------------------------------------
// Bot Logic Loop
// ------------------------------------------------------------
startBot();

function startBot() {
    const bot = mineflayer.createBot({
        host: SERVER_HOST,
        username: USERNAME,
        auth: 'offline',
        version: SERVER_VERSION,
        
        // NETWORK OPTIMIZATIONS
        viewDistance: 'tiny',       
        physicsEnabled: false,      
    });

    // --- PACKET FILTERING & CHAT DISABLING ---
    bot.on('inject_allowed', () => {
        // Disallowed background packets + regular player chat streams
        // 'player_chat' and 'disguised_chat' are dropped completely so the bot doesn't spend CPU parsing player text.
        const ignoredPackets = [
            'entity_equipment', 
            'sound_effect', 
            'named_sound_effect', 
            'world_particles', 
            'spawn_entity_experience_orb',
            'player_chat',
            'disguised_chat',
            'entity_metadata',
            'entity_head_rotation',
            'entity_status'
        ];
        
        ignoredPackets.forEach(packet => {
            bot._client.on(packet, (data, metadata) => {
                metadata.state = 'ignored'; 
            });
        });
    });

    // Advanced silent-drop protocol filter
    bot._client.on('packet', (data, metadata) => {
        if ([
            'map_chunk', 
            'update_light', 
            'entity_velocity', 
            'rel_entity_move', 
            'entity_move_look'
        ].includes(metadata.name)) {
            metadata.state = 'ignored';
        }
    });

    let hasNavigated = false;
    let inSurvival = false;
    let lastActionBarTime = 0;
    let navTimeout = null;
    let authInterval = null;
    let authDone = false;
    let presenceCheckInterval = null;
    let combatInterval = null;
    let lastAttackTime = 0;
    let lastLogTime = 0;
    let hasEverSpawned = false;

    function scheduleNav(delay) {
        clearTimeout(navTimeout);
        navTimeout = setTimeout(() => {
            if (!hasNavigated) navigateToSurvival();
        }, delay);
    }

    function authBurst() {
        if (!authDone) {
            console.log('Registering...');
            bot.chat(`/register ${PASSWORD}`);
        }
        setTimeout(() => {
            console.log('Logging in...');
            bot.chat(`/login ${PASSWORD}`);
        }, 3000);
    }

    async function navigateToSurvival() {
        if (hasNavigated || inSurvival) return;
        try {
            console.log('Navigating to survival...');
            bot.setQuickBarSlot(0);
            await sleep(500);
            bot.activateItem(false);

            const window = await waitForWindow(bot, 5000);
            if (!window) {
                console.log("Window didn't open. Retrying in 3s...");
                scheduleNav(3000);
                return;
            }
            await sleep(500);
            await bot.clickWindow(12, 0, 0); 
            console.log('Clicked survival GUI option, awaiting confirmation...');
        } catch (e) {
            console.log(`Nav error: ${e.message}`);
            scheduleNav(3000);
        }
    }

    function startPresenceCheck() {
        clearInterval(presenceCheckInterval);
        presenceCheckInterval = setInterval(() => {
            const elapsed = Date.now() - lastActionBarTime;
            if (elapsed > 10000) {
                if (inSurvival) {
                    console.log('Lost survival HUD signal. Assuming hub — retrying nav.');
                }
                inSurvival = false;
                hasNavigated = false;
                scheduleNav(2000);
            }
        }, 5000);
    }

    function startCombatLoop() {
        clearInterval(combatInterval);
        let warnedNoSword = false;

        combatInterval = setInterval(async () => {
            if (!inSurvival) return;

            const now = Date.now();
            
            if (now - lastLogTime >= LOG_THROTTLE_MS) {
                lastLogTime = now;
                printDataDump(bot, "COMBAT STATUS LOG (1s INTERVAL)");
            }

            const sword = findHotbarSword(bot);
            if (!sword) {
                if (!warnedNoSword) {
                    console.log('No sword in hotbar.');
                    warnedNoSword = true;
                }
                return;
            }
            warnedNoSword = false;

            const held = bot.heldItem;
            if (!held || held.slot !== sword.slot) {
                try {
                    await bot.equip(sword, 'hand');
                } catch (e) {
                    console.log(`Equip error: ${e.message}`);
                    return;
                }
            }

            const target = findNearestHostileMob(bot);
            if (!target) return;

            if (now - lastAttackTime < ATTACK_COOLDOWN_MS) return;
            lastAttackTime = now;

            bot.lookAt(target.position.offset(0, target.height / 2, 0), true);
            bot.attack(target);
        }, 300);
    }

    bot.on('spawn', () => {
        if (!hasEverSpawned) {
            hasEverSpawned = true;
            console.log('Spawned (first join).');
            authBurst();
            authInterval = setInterval(authBurst, 15 * 60 * 1000);
            startPresenceCheck();
            startCombatLoop();
            scheduleNav(8000);
        }
    });

    bot.on('respawn', () => {
        console.log('Bot died and respawned! Re-confirming area... Give it 5s to load...');
        clearTimeout(navTimeout); 
        if (!inSurvival) {
            scheduleNav(5000); 
        }
    });

    bot.on('actionBar', (jsonMsg) => {
        const raw = jsonMsg.toString();
        if (/❤|★|⛨|⚡|🛡||HP/i.test(raw)) {
            lastActionBarTime = Date.now();
            if (!inSurvival) {
                inSurvival = true;
                hasNavigated = true;
                clearTimeout(navTimeout);
                console.log('Confirmed in survival (actionbar detected).');
                printDataDump(bot, "SURVIVAL INITIAL LOAD STATUS");
            }
        }
    });

    // This handles ONLY system chat messages (e.g. plugin responses, auth status)
    // Regular player text is already blacklisted above and will never hit this event.
    bot.on('message', (jsonMsg) => {
        const raw = jsonMsg.toString();
        const msg = raw.toLowerCase();
        if (msg.includes('already logged in') || msg.includes('wrong password') || msg.includes('invalid password')) {
            console.log(`AUTH FAILURE: ${raw}`);
        }
        if (msg.includes('successful') || msg.includes('logged in')) {
            authDone = true;
        }
    });

    bot.on('kicked', (reason) => {
        console.log(`KICKED: ${reason}`);
    });

    bot._client.on('end', (reason) => {
        console.log(`Connection ended: ${reason}`);
    });

    bot._client.on('error', (err) => {
        console.log(`Protocol error: ${err.message}`);
    });

    bot.on('end', (reason) => {
        console.log(`Disconnected: ${reason}. Reconnecting in 10s...`);
        clearInterval(authInterval);
        clearInterval(presenceCheckInterval);
        clearInterval(combatInterval);
        clearTimeout(navTimeout);
        bot.end();
        setTimeout(() => startBot(), 10000);
    });

    bot.on('error', (err) => {
        console.log(`Error: ${err.message}`);
    });
}

