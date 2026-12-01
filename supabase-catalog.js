'use strict';

// I.M.G GAMING - Supabase Public Catalog
// Supabase is used for public catalog data only.
// Firebase remains responsible for authentication and player data.

(function () {
    const db = window.IMG_SUPABASE;

    if (!db) {
        console.error(
            '[IMG] Supabase is unavailable. Check supabase-config.js.'
        );
        return;
    }

    const TABLES = Object.freeze({
        games: 'games_catalog',
        store: 'store_catalog',
        achievements: 'achievement_catalog'
    });

    const CATALOG_COLUMNS = '*';

    async function readCatalog(table, options = {}) {
        let query = db
            .from(table)
            .select(CATALOG_COLUMNS);

        if (options.enabledOnly !== false) {
            query = query.eq('enabled', true);
        }

        if (typeof options.hidden === 'boolean') {
            query = query.eq('hidden', options.hidden);
        }

        query = query.order('sort_order', {
            ascending: true,
            nullsFirst: false
        });

        const { data, error } = await query;

        if (error) {
            console.error(
                `[IMG] Failed to read ${table}:`,
                error.message
            );

            throw new Error(
                `Could not load ${table}: ${error.message}`
            );
        }

        return Array.isArray(data) ? data : [];
    }

    async function getGames() {
        return readCatalog(TABLES.games);
    }

    async function getStoreItems() {
        return readCatalog(TABLES.store);
    }

    async function getAchievements(completedCount = 0) {
        const safeCount = Number.isFinite(Number(completedCount))
            ? Math.max(0, Number(completedCount))
            : 0;

        // Normal players only receive the 150 visible achievements.
        const visible = await readCatalog(
            TABLES.achievements,
            { hidden: false }
        );

        // The secret achievement is requested only after all 150
        // achievements have been completed according to Firebase data.
        if (safeCount < 150) {
            return visible;
        }

        const secret = await readCatalog(
            TABLES.achievements,
            { hidden: true }
        );

        return [...visible, ...secret];
    }

    async function loadAllCatalogs(completedCount = 0) {
        const [games, store, achievements] = await Promise.all([
            getGames(),
            getStoreItems(),
            getAchievements(completedCount)
        ]);

        const result = {
            games,
            store,
            achievements,
            loadedAt: new Date().toISOString()
        };

        window.IMG_CATALOGS = result;

        window.dispatchEvent(
            new CustomEvent('img:catalogs-loaded', {
                detail: result
            })
        );

        console.info('[IMG] Catalogs loaded:', {
            games: games.length,
            store: store.length,
            achievements: achievements.length
        });

        return result;
    }

    window.IMG_CATALOG_API = Object.freeze({
        getGames,
        getStoreItems,
        getAchievements,
        loadAllCatalogs
    });

    console.info('[IMG] Catalog API initialized.');
})();
